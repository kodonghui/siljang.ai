import { completionPhotoSigner } from "./completion-photo-card";
import { readCollectingIssue } from "./customer-issue-store";
import { errorFields } from "./error-name";
import { readKakaoInboundDisclosurePolicy } from "./kakao-ai-disclosure";
import { kakaoCallback, SKILL_WORK_MS } from "./kakao-callback";
import { publishStoredKakaoCallback, storeKakaoCallback } from "./kakao-callback-store";
import { receiveKakaoChannelCheck } from "./kakao-channel-check";
import { parseKakaoCardPress, receiveKakaoConfirmCard } from "./kakao-confirm-card";
import { replyWithDeferredKakaoMessages } from "./kakao-deferred";
import { replyKakaoHandoffInTransaction } from "./kakao-handoff";
import { receiveKakaoNotice } from "./kakao-notice";
import { kakaoOrderReference } from "./kakao-order-reference";
import { isKakaoPhotoUtterance, receiveKakaoReferencePhoto } from "./kakao-photo-inbound";
import { receiveKakaoPhotoReview } from "./kakao-photo-review-inbound";
import { kakaoAiFailureOutcome, kakaoReply } from "./kakao-reply";
import { receiveKakaoTextReview } from "./kakao-review";
import { DEDICATED_INPUT_FIELDS } from "./kakao-skill-auth";
import {
  type InboundReceipt,
  kakaoContactPhone,
  prepareKakaoTextReceipt,
  receiveAndHandleKakaoMessage,
  receiveKakaoMessage,
} from "./kakao-skill-store";
import { myOrderIntent, receiveMyOrder } from "./my-orders";
import { fieldError } from "./problem";
import { type ShopRequest, shopRoute } from "./routes";
import { ForgedScopeError } from "./shop-scope";

type SkillKind = "message" | "card" | "review" | "event";

const SKILLS: readonly SkillKind[] = ["message", "card", "review", "event"];

interface PreparedCallback {
  readonly receipt: Extract<InboundReceipt, { kind: "received" }>;
  readonly envelope: string;
}

export async function handleSkill(r: ShopRequest, kind: SkillKind, simulation = false): Promise<Response> {
  const request = r.kakaoSkill;
  if (request === undefined || request.scope !== r.scope) {
    throw new ForgedScopeError("missing authorized Kakao skill scope");
  }
  // 전용 입력은 일반 메시지·후기·안내 경로의 저장이나 콜백을 시작하기 전에 거절한다.
  if (kind !== "card" && request.status === "linked") {
    const { blockId, action, params, dedicatedDetailField } = request.payload;
    for (const field of DEDICATED_INPUT_FIELDS) {
      if (Object.hasOwn(action.params, field)) throw fieldError(`/action/params/${field}`, "not_allowed");
      if (Object.hasOwn(params, field)) throw fieldError(`/userRequest/params/${field}`, "not_allowed");
    }
    if (dedicatedDetailField) throw fieldError(`/action/detailParams/${dedicatedDetailField}`, "not_allowed");
    if (!simulation && blockId !== "") {
      const dedicated = await r.db.run(
        "SELECT id FROM kakao_channels WHERE shop_id=$1 AND id=$2 AND (allergy_block_id=$3 OR orderer_block_id=$3)",
        [request.channelId, blockId],
      );
      if (dedicated.rowCount !== 0) throw fieldError("/userRequest/block/id", "not_allowed");
    }
  }
  if (kind === "event") return receiveKakaoNotice(r);

  const messageKind = request.payload.utterance.trim() === "" ? "unsupported" : "text";
  const cardPress =
    kind === "card" && request.status === "linked" && request.payload.action.clientExtra.check === undefined
      ? parseKakaoCardPress(request.payload)
      : null;
  try {
    const trial = simulation ? null : await receiveKakaoChannelCheck(r, kind);
    if (trial !== null) return trial;
    if (cardPress !== null) return receiveKakaoConfirmCard(r, cardPress, simulation);
    if (kind === "review" && request.status === "linked") {
      if (
        request.payload.action.params.review_photos !== undefined &&
        request.payload.action.params.review_photos !== ""
      )
        return await receiveKakaoPhotoReview(r);
      const outcome = await receiveKakaoTextReview(r.db, request);
      return kakaoReply(r, outcome, {
        repeatReview: true,
        ...(outcome === "not_accepting" ? { contactPhone: await kakaoContactPhone(r.db) } : {}),
      });
    }
    if (kind !== "message" || request.status !== "linked") {
      return kakaoReply(r, "not_accepting", { contactPhone: await kakaoContactPhone(r.db) });
    }
    if (
      !simulation &&
      (request.payload.action.params.issue_photos !== undefined || isKakaoPhotoUtterance(request.payload.utterance))
    )
      return await receiveKakaoReferencePhoto(r);
    const queue = simulation ? undefined : r.services.kakaoCallbackQueue;
    const disclosurePolicy = simulation
      ? undefined
      : await readKakaoInboundDisclosurePolicy(r.db, request, r.services, (error) => {
          r.log("warn", {
            event: "kakao_disclosure_policy_failed",
            traceId: r.traceId,
            code: "policy_unavailable",
            ...errorFields(error),
          });
        });
    const callback = kakaoCallback(request.payload.callbackUrl, request.receivedAt);
    if (messageKind === "text") {
      const ackUntil = request.receivedAt.getTime() + SKILL_WORK_MS;
      const timeLeft = () => ackUntil - r.services.now().getTime();
      const prepared = await receiveAndHandleKakaoMessage<Response | PreparedCallback>(
        r.db,
        request,
        messageKind,
        async (tx, receipt) => {
          if (receipt.kind === "not_accepting")
            return kakaoReply(r, receipt.kind, { contactPhone: receipt.contactPhone });
          if (receipt.kind === "duplicate") return kakaoReply(r, receipt.kind);
          const orderIntent = myOrderIntent(request.payload.utterance);
          if (orderIntent !== null) {
            const waiting =
              orderIntent.reference.kind === "explicit"
                ? await readCollectingIssue(tx, receipt.customerId, receipt.consultationId)
                : undefined;
            if (waiting?.order_id !== null || !waiting.health_concern)
              return receiveMyOrder(tx, r, receipt, orderIntent, disclosurePolicy, simulation);
          }
          const admission = await prepareKakaoTextReceipt(
            tx,
            receipt,
            request.payload.utterance,
            r.services,
            (error) => {
              r.log("error", {
                event: "kakao_message_masking_failed",
                traceId: r.traceId,
                ...errorFields(error),
              });
            },
          );
          if (admission === "rate_limited") return kakaoReply(r, admission, { silent: receipt.limit === "silent" });
          if (admission !== "ok") {
            const outcome = admission === "ai_cost_limit" ? "ai_cost_limit_reached" : admission;
            return replyKakaoHandoffInTransaction(
              tx,
              receipt,
              r.services.now(),
              (previous, handoffText) => kakaoReply(r, outcome, { previous, handoffText }),
              admission,
              disclosurePolicy,
              () => r.services.fieldCrypto(),
              false,
              r.services.allergyConsentRequired,
              completionPhotoSigner(r.services, r.services.publicAppOrigin ?? new URL(r.req.url).origin),
            );
          }
          if (queue !== undefined && callback !== null && timeLeft() > 0) {
            const envelope = await storeKakaoCallback(
              tx,
              r.services.fieldCrypto(),
              receipt.messageId,
              callback,
              timeLeft,
              kakaoOrderReference(request.payload.utterance),
            );
            if (envelope !== null) return { receipt, envelope };
          }
          const outcome = kakaoAiFailureOutcome(!simulation && r.services.aiConfigured ? "unavailable" : "key_missing");
          return replyKakaoHandoffInTransaction(
            tx,
            receipt,
            r.services.now(),
            (previous, handoffText) => kakaoReply(r, outcome, { previous, handoffText }),
            "ai_failure",
            disclosurePolicy,
            () => r.services.fieldCrypto(),
            false,
            r.services.allergyConsentRequired,
            completionPhotoSigner(r.services, r.services.publicAppOrigin ?? new URL(r.req.url).origin),
          );
        },
      );
      if (prepared instanceof Response) return prepared;
      if (queue === undefined) throw new Error("missing prepared callback queue");
      // 큐 발행 실패의 즉시 안내. 본문 마스킹/AI 업무 처리 전에는 모델을 호출하지 않는다.
      const outcome = kakaoAiFailureOutcome(!simulation && r.services.aiConfigured ? "unavailable" : "key_missing");
      const publication = await publishStoredKakaoCallback(
        r.db,
        queue,
        prepared.receipt,
        prepared.envelope,
        timeLeft,
        (tx) =>
          replyKakaoHandoffInTransaction(
            tx,
            prepared.receipt,
            r.services.now(),
            (previous, handoffText) => kakaoReply(r, outcome, { previous, handoffText }),
            "ai_failure",
            disclosurePolicy,
            () => r.services.fieldCrypto(),
            false,
            r.services.allergyConsentRequired,
            completionPhotoSigner(r.services, r.services.publicAppOrigin ?? new URL(r.req.url).origin),
          ),
      );
      return publication.kind === "callback" ? kakaoReply(r, "callback_pending") : publication.value;
    }
    const receipt = await receiveKakaoMessage(r.db, request, messageKind);
    if (receipt.kind === "not_accepting") return kakaoReply(r, receipt.kind, { contactPhone: receipt.contactPhone });
    if (receipt.kind === "duplicate") return kakaoReply(r, receipt.kind);
    if (receipt.limit !== "ok") return kakaoReply(r, "rate_limited", { silent: receipt.limit === "silent" });
    const reply = (outcome: "unsupported_message" | "not_accepting") =>
      replyWithDeferredKakaoMessages(
        r.db,
        receipt.customerId,
        r.services.now(),
        (previous) => kakaoReply(r, outcome, { previous }),
        receipt.consultationId,
        disclosurePolicy,
        () => r.services.fieldCrypto(),
        r.services.allergyConsentRequired,
        completionPhotoSigner(r.services, r.services.publicAppOrigin ?? new URL(r.req.url).origin),
      );
    return reply("unsupported_message");
  } catch (error) {
    r.log("error", {
      event: "kakao_skill_failed",
      traceId: r.traceId,
      code: "server_error",
      ...errorFields(error),
    });
    return kakaoReply(r, "server_error");
  }
}

export const kakaoSkillRoutes = SKILLS.map((kind) =>
  shopRoute("POST", `/kakao/skills/${kind}`, "customer", (r) => handleSkill(r, kind)),
);
