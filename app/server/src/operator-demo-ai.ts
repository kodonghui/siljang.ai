import { DEMO_AI_TRACE, DEMO_CHANNEL_ID, DEMO_SHOP_ID } from "./demo-config";
import { errorFields } from "./error-name";
import { handoffSourceMatch } from "./handoff-source";
import {
  kakaoDisclosureTrace,
  prepareKakaoAiDisclosure,
  readKakaoInboundDisclosurePolicy,
} from "./kakao-ai-disclosure";
import { runKakaoAiTurn } from "./kakao-ai-turn";
import { KAKAO_CALLBACK_RETRY_SECONDS, SKILL_CALLBACK_MS } from "./kakao-callback";
import { claimKakaoCallback, finishKakaoCallback, prepareKakaoCallbackHandoff } from "./kakao-callback-store";
import { readClaimedKakaoCard } from "./kakao-card-delivery";
import { consultationReplyTrace } from "./kakao-consultation-trace";
import { deferredKakaoBatch, deferredKakaoTexts, releaseDeferredKakaoClaim } from "./kakao-deferred";
import { handoffText, replyKakaoHandoffInTransaction } from "./kakao-handoff";
import {
  amountConfirmationCardKeys,
  kakaoMessageOutputs,
  mergeKakaoAmountConfirmations,
} from "./kakao-message-content";
import { kakaoOrderReference } from "./kakao-order-reference";
import { kakaoReply } from "./kakao-reply";
import type { AuthorizedKakaoSkill } from "./kakao-skill-auth";
import { prepareKakaoTextReceipt, receiveAndHandleKakaoMessage } from "./kakao-skill-store";
import { demoOutbound } from "./operator-demo-consultation";
import { ApiError } from "./problem";
import type { ShopRequest } from "./routes";
import type { Services } from "./services";
import type { ShopDb, ShopRequestDb } from "./shop-scope";

type DemoAiStatus = "pending" | "answered" | "handed_over" | "cost_limit" | "not_received" | "no_reply";

interface DemoDraft {
  pickupDay: string | null;
  pickupTime: string | null;
  size: string | null;
  flavor: string | null;
  design: string | null;
  lettering: string | null;
}

interface DemoCost {
  cost_krw: string | null;
  calls: number;
  unpriced_calls: number;
}

const RESERVATION_SCOPE = { shopId: DEMO_SHOP_ID, purpose: "messages.operator_demo_ai" } as const;
const PENDING_RESERVATION = "kakao_callback_enc IS NOT NULL";

export function emptyDemoAiResult(status: DemoAiStatus) {
  return {
    status,
    reply: null as string | null,
    disclosure: null as string | null,
    handoff: null as string | null,
    draft: null as DemoDraft | null,
    costKrw: null as string | null,
    calls: 0,
    unpricedCalls: 0,
  };
}

export async function demoAiPending(db: ShopDb): Promise<boolean> {
  const { rowCount } = await db.run(
    `SELECT id FROM messages WHERE shop_id=$1 AND trace_id=$2 AND direction='inbound' AND ${PENDING_RESERVATION} LIMIT 1`,
    [DEMO_AI_TRACE],
  );
  return rowCount !== 0;
}

/** 호출 예약과 요청 키의 완료 기록은 같은 트랜잭션에서 커밋합니다. 봉투에는 URL이 없습니다. */
export async function reserveDemoAi(r: ShopRequest & { kakaoSkill: AuthorizedKakaoSkill }) {
  const { db, services, kakaoSkill: request } = r;
  if (db.scope.shopId !== DEMO_SHOP_ID || request.scope !== db.scope || request.channelId !== DEMO_CHANNEL_ID)
    throw new ApiError("not_found");
  const disclosurePolicy = await readKakaoInboundDisclosurePolicy(db, request, services, (error) => {
    r.log("warn", {
      event: "kakao_disclosure_policy_failed",
      traceId: r.traceId,
      code: "policy_unavailable",
      ...errorFields(error),
    });
  });
  return receiveAndHandleKakaoMessage(db, request, "text", async (tx, receipt) => {
    if (receipt.kind !== "received") return { status: "not_received" } as const;
    const admission = await prepareKakaoTextReceipt(tx, receipt, request.payload.utterance, services, (error) => {
      r.log("error", { event: "kakao_message_masking_failed", traceId: r.traceId, ...errorFields(error) });
    });
    if (admission === "rate_limited") return { status: "not_received" } as const;
    const { messageId } = receipt;
    if (admission !== "ok") {
      const outcome = admission === "ai_cost_limit" ? "ai_cost_limit_reached" : admission;
      await replyKakaoHandoffInTransaction(
        tx,
        receipt,
        services.now(),
        (previous, handoffText) => kakaoReply(r, outcome, { previous, handoffText }),
        admission,
        disclosurePolicy,
        () => services.fieldCrypto(),
        true,
        services.allergyConsentRequired,
      );
      await tx.run("UPDATE messages SET trace_id=$3 WHERE shop_id=$1 AND id=$2 AND direction='inbound'", [
        messageId,
        DEMO_AI_TRACE,
      ]);
      return { status: admission === "ai_cost_limit" ? "cost_limit" : "handed_over", messageId } as const;
    }
    const deadline = request.receivedAt.getTime() + SKILL_CALLBACK_MS;
    const envelope = await services.fieldCrypto().seal(receipt.messageId, RESERVATION_SCOPE);
    const reserved = await tx.run(
      `UPDATE messages SET trace_id=$3,kakao_callback_enc=$4,kakao_callback_deadline_at=$5
       WHERE shop_id=$1 AND id=$2 AND direction='inbound' AND kakao_callback_enc IS NULL`,
      [messageId, DEMO_AI_TRACE, envelope, new Date(deadline)],
    );
    if (reserved.rowCount !== 1) throw new Error("demo AI reservation unavailable");
    return { status: "pending", messageId, deadline } as const;
  });
}

/** 최초 요청만 커밋 후 여기에 옵니다. 같은 요청 키의 재전송은 결과 조회만 합니다. */
export async function processDemoAi(
  db: ShopRequestDb,
  messageId: string,
  deadline: number,
  text: string,
  services: Services,
  auditPrivacy = false,
) {
  const retryMs = KAKAO_CALLBACK_RETRY_SECONDS * 1000;
  for (let delay = 0; delay < SKILL_CALLBACK_MS; delay += retryMs) {
    const result = await processDemoAiAttempt(db, messageId, text, services, auditPrivacy);
    if (result !== "retry") return result;
    if (delay + retryMs >= SKILL_CALLBACK_MS || services.now().getTime() + retryMs >= deadline) return;
    await services.wait(retryMs);
  }
}

async function processDemoAiAttempt(
  db: ShopRequestDb,
  messageId: string,
  text: string,
  services: Services,
  auditPrivacy: boolean,
) {
  const now = services.now;
  const claim = await claimKakaoCallback(db, messageId, now(), { operatorDemo: true });
  if (claim === "busy") return "retry";
  if (claim === null) return;
  if ((await services.fieldCrypto().open(claim.kakao_callback_enc, RESERVATION_SCOPE)) !== messageId)
    throw new Error("demo AI reservation does not match the source message");
  const disclosure = await prepareKakaoAiDisclosure(db, claim, services);
  // 원문을 저장하거나 응답에 싣지 않고 실제 모델 인수에서 합성 전용 입력의 유무만 확인한다.
  const sensitive = auditPrivacy
    ? await db.transaction(
        async (tx) =>
          (
            await tx.run<{
              allergy_answer: string | null;
              customer_name: string | null;
              customer_phone: string | null;
            }>(
              "SELECT allergy_answer,customer_name,customer_phone FROM order_drafts WHERE shop_id=$1 AND consultation_id=$2 AND status='active' ORDER BY created_at DESC,id DESC LIMIT 1",
              [claim.consultation_id],
            )
          ).rows[0],
      )
    : undefined;
  const privacy = {
    checkedCalls: 0,
    allergyAnswerPresent: sensitive?.allergy_answer != null,
    ordererPresent: sensitive?.customer_name != null && sensitive?.customer_phone != null,
    blocked: false,
  };
  const blocked = new Error("demo privacy audit blocked model input");
  const audited: Services = auditPrivacy
    ? {
        ...services,
        aiModel(options) {
          const model = services.aiModel(options);
          return {
            ...model,
            async call(input) {
              privacy.checkedCalls++;
              const values = [
                sensitive?.allergy_answer,
                sensitive?.customer_name,
                sensitive?.customer_phone,
                sensitive?.customer_phone?.replace(/\D/g, ""),
              ].filter((value): value is string => typeof value === "string" && value.length > 2);
              const texts = [input.stableSystemPrompt ?? "", ...input.messages.map((message) => message.content)];
              if (values.some((value) => texts.some((part) => part.includes(value)))) {
                privacy.blocked = true;
                throw blocked;
              }
              return model.call(input);
            },
          };
        },
      }
    : services;
  const turn = await runKakaoAiTurn(
    db,
    messageId,
    claim,
    audited,
    now,
    disclosure ?? undefined,
    kakaoOrderReference(text),
  ).catch((error: unknown) => {
    if (error !== blocked) throw error;
    return { kind: "failure", failure: "schema_invalid" } as const;
  });
  if (turn.kind === "busy") return "retry";
  if (turn.kind === "gone") return;
  const reply = turn.kind === "reply" ? turn.reply : undefined;
  const fresh = disclosure === null ? null : await prepareKakaoAiDisclosure(db, claim, services);
  if (reply === undefined || fresh === undefined) {
    const handoff = await prepareKakaoCallbackHandoff(db, messageId, claim, now(), {
      ...(turn.kind === "masking_failure" ? { failureReason: "masking_failed" } : {}),
      ...(reply === undefined ? {} : { discardReplyId: reply.id }),
    });
    if (handoff !== false)
      await finishKakaoCallback(
        db,
        messageId,
        claim,
        await db.transaction((tx) => handoffText(tx, claim.consultation_id)),
        now(),
        [],
        undefined,
        {
          operatorDemo: true,
          ...(fresh ? { disclosure: fresh } : {}),
        },
      );
    return { ...(auditPrivacy ? { privacy } : {}), outbound: [] };
  }
  const callbackClaim = { id: crypto.randomUUID(), until: claim.kakao_callback_claim_until };
  try {
    // 실제 콜백과 같은 대기 안내의 선점·순서·전달 표시를 사용하되 외부 발신은 없다.
    const batch = await db.transaction((tx) =>
      deferredKakaoBatch(tx, claim.customer_id, {
        disclosureConsultationId: fresh?.consultationId,
        excludeMessageId: reply.id,
        now: now(),
        allowFullOrderCard: true,
        fields: () => services.fieldCrypto(),
        allergyConsentRequired: services.allergyConsentRequired,
        callbackClaim,
      }),
    );
    const previous = deferredKakaoTexts(batch.messages);
    const alreadyIncluded =
      reply.card?.amountConfirmation !== undefined &&
      mergeKakaoAmountConfirmations(previous, [reply.card]).length === previous.length;
    let replyIncluded =
      reply.deferredCard !== true &&
      (alreadyIncluded || (!batch.currentBlocked && previous.length + (fresh ? 1 : 0) < 3));
    let current = reply.contents ?? [reply.card ?? reply.dayNotice ?? reply.text];
    if (replyIncluded && (reply.card !== undefined || reply.contents !== undefined)) {
      const rendered = await readClaimedKakaoCard(
        db,
        messageId,
        claim,
        now,
        services.allergyConsentRequired,
        amountConfirmationCardKeys(previous),
      );
      if (rendered === null) return { outbound: [], ...(auditPrivacy ? { privacy } : {}) };
      current = rendered.contents ?? [rendered.card ?? rendered.text];
    }
    const combined = replyIncluded ? mergeKakaoAmountConfirmations(previous, current) : previous;
    replyIncluded =
      replyIncluded &&
      (!batch.currentBlocked || combined.length === previous.length) &&
      combined.length + (fresh ? 1 : 0) <= 3;
    await finishKakaoCallback(db, messageId, claim, reply.text, now(), batch.messages, reply.id, {
      operatorDemo: true,
      callbackClaim,
      replyIncluded,
      ...(fresh ? { disclosure: fresh } : {}),
    });
    return {
      outbound: await demoOutbound(db, kakaoMessageOutputs(replyIncluded ? combined : previous)),
      ...(auditPrivacy ? { privacy } : {}),
    };
  } finally {
    await db.transaction((tx) => releaseDeferredKakaoClaim(tx, claim.customer_id, callbackClaim));
  }
}

export async function readDemoAiResult(db: ShopDb, messageId: string) {
  const source = (
    await db.run<{ consultation_id: string; pending: boolean }>(
      `SELECT consultation_id,${PENDING_RESERVATION} AS pending
       FROM messages WHERE shop_id=$1 AND id=$2 AND trace_id=$3 AND direction='inbound'`,
      [messageId, DEMO_AI_TRACE],
    )
  ).rows[0];
  if (source === undefined) return emptyDemoAiResult("no_reply");
  if (source.pending) return emptyDemoAiResult("pending");
  const consultationId = source.consultation_id;
  const reply = (
    await db.run<{ body_masked: string }>(
      `SELECT body_masked FROM messages WHERE shop_id=$1 AND consultation_id=$2 AND ${consultationReplyTrace("$3")}
       AND direction='outbound' AND delivery='skill_response' AND body_masked IS NOT NULL ORDER BY created_at,id LIMIT 1`,
      [consultationId, messageId],
    )
  ).rows[0]?.body_masked;
  const disclosure = (
    await db.run<{ body_masked: string | null }>(
      `SELECT body_masked FROM messages WHERE shop_id=$1 AND consultation_id=$2 AND trace_id=$3
       AND direction='outbound' AND delivery='skill_response' LIMIT 1`,
      [consultationId, kakaoDisclosureTrace(consultationId, messageId)],
    )
  ).rows[0]?.body_masked;
  const handoff = (
    await db.run<{ reason: string }>(
      `SELECT coalesce(asked.reason,h.reason) AS reason FROM handoffs h
       LEFT JOIN handoff_questions asked ON asked.shop_id=$1 AND asked.handoff_id=h.id AND asked.message_id=$3
       WHERE h.shop_id=$1 AND h.consultation_id=$2 AND ${handoffSourceMatch("$3")} ORDER BY h.created_at,h.id LIMIT 1`,
      [consultationId, messageId],
    )
  ).rows[0]?.reason;
  const draft = (
    await db.run<
      Omit<DemoDraft, "pickupDay" | "pickupTime"> & { pickup_day: string | null; pickup_time: string | null }
    >(
      `SELECT d.pickup_day::text AS pickup_day,left(d.pickup_time::text,5) AS pickup_time,
         sz.name AS size,fl.name AS flavor,coalesce(ds.name,opt.name) AS design,d.lettering
       FROM order_drafts d
       LEFT JOIN price_options sz ON sz.shop_id=$1 AND sz.id=d.size_option_id
       LEFT JOIN price_options fl ON fl.shop_id=$1 AND fl.id=d.flavor_option_id
       LEFT JOIN designs ds ON ds.shop_id=$1 AND ds.id=d.design_id
       LEFT JOIN price_options opt ON opt.shop_id=$1 AND opt.id=d.design_option_id
       WHERE d.shop_id=$1 AND d.consultation_id=$2 AND d.status='active' ORDER BY d.created_at DESC,d.id DESC LIMIT 1`,
      [consultationId],
    )
  ).rows[0];
  const cost = await db.found<DemoCost>(
    `SELECT sum(cost_krw)::text AS cost_krw,count(*)::integer AS calls,
       count(*) FILTER(WHERE cost_krw IS NULL)::integer AS unpriced_calls
       FROM ai_calls WHERE shop_id=$1 AND consultation_id=$2 AND trace_id=$3`,
    [consultationId, messageId],
  );
  const status: DemoAiStatus =
    handoff === "ai_cost_limit" ? "cost_limit" : handoff ? "handed_over" : reply ? "answered" : "no_reply";
  return {
    status,
    reply: reply ?? (handoff === undefined ? null : await handoffText(db, consultationId)),
    disclosure: disclosure ?? null,
    handoff: handoff ?? null,
    draft: draft
      ? {
          pickupDay: draft.pickup_day,
          pickupTime: draft.pickup_time,
          size: draft.size,
          flavor: draft.flavor,
          design: draft.design,
          lettering: draft.lettering,
        }
      : null,
    costKrw: cost.cost_krw,
    calls: cost.calls,
    unpricedCalls: cost.unpriced_calls,
  };
}
