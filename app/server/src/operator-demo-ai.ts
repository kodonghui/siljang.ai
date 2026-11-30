import { DEMO_AI_TRACE, DEMO_CHANNEL_ID, DEMO_SHOP_ID } from "./demo-config";
import { handoffSourceMatch } from "./handoff-source";
import { kakaoAiCostLimit } from "./kakao-ai-cost";
import { prepareKakaoAiDisclosure } from "./kakao-ai-disclosure";
import { runKakaoAiTurn } from "./kakao-ai-turn";
import { SKILL_CALLBACK_MS } from "./kakao-callback";
import { claimKakaoCallback, finishKakaoCallback, prepareKakaoCallbackHandoff } from "./kakao-callback-store";
import { consultationReplyTrace } from "./kakao-consultation-trace";
import { kakaoOrderReference } from "./kakao-order-reference";
import { KAKAO_HANDOFF_TEXT } from "./kakao-reply";
import type { AuthorizedKakaoSkill } from "./kakao-skill-auth";
import { receiveAndHandleKakaoMessage } from "./kakao-skill-store";
import { storeMaskedMessageText } from "./message-masking";
import { ApiError } from "./problem";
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
    "SELECT id FROM messages WHERE shop_id=$1 AND trace_id=$2 AND direction='inbound' AND kakao_callback_enc IS NOT NULL LIMIT 1",
    [DEMO_AI_TRACE],
  );
  return rowCount !== 0;
}

/** 호출 예약과 요청 키의 완료 기록은 같은 트랜잭션에서 커밋합니다. 봉투에는 URL이 없습니다. */
export async function reserveDemoAi(db: ShopRequestDb, request: AuthorizedKakaoSkill, services: Services) {
  if (db.scope.shopId !== DEMO_SHOP_ID || request.scope !== db.scope || request.channelId !== DEMO_CHANNEL_ID)
    throw new ApiError("not_found");
  return receiveAndHandleKakaoMessage(db, request, "text", async (tx, receipt) => {
    if (receipt.kind !== "received") return { status: "not_received" } as const;
    await storeMaskedMessageText(tx, () => services.fieldCrypto(), receipt, request.payload.utterance);
    if (receipt.limit !== "ok") return { status: "not_received" } as const;
    if ((await kakaoAiCostLimit(tx, receipt.consultationId, services.now())) !== "ok")
      return { status: "cost_limit" } as const;
    const envelope = await services.fieldCrypto().seal(receipt.messageId, RESERVATION_SCOPE);
    const reserved = await tx.run(
      `UPDATE messages SET trace_id=$3,kakao_callback_enc=$4,kakao_callback_deadline_at=$5
       WHERE shop_id=$1 AND id=$2 AND direction='inbound' AND kakao_callback_enc IS NULL`,
      [receipt.messageId, DEMO_AI_TRACE, envelope, new Date(request.receivedAt.getTime() + SKILL_CALLBACK_MS)],
    );
    if (reserved.rowCount !== 1) throw new Error("demo AI reservation unavailable");
    return { status: "pending", messageId: receipt.messageId } as const;
  });
}

/** 최초 요청만 커밋 후 여기에 옵니다. 같은 요청 키의 재전송은 결과 조회만 합니다. */
export async function processDemoAi(db: ShopRequestDb, messageId: string, text: string, services: Services) {
  const now = services.now;
  const claim = await claimKakaoCallback(db, messageId, now(), { operatorDemo: true });
  if (claim === null || claim === "busy") return;
  if ((await services.fieldCrypto().open(claim.kakao_callback_enc, RESERVATION_SCOPE)) !== messageId)
    throw new Error("demo AI reservation does not match the source message");
  const disclosure = await prepareKakaoAiDisclosure(db, claim, services);
  const turn =
    disclosure === undefined
      ? undefined
      : await runKakaoAiTurn(db, messageId, claim, services, now, disclosure ?? undefined, kakaoOrderReference(text));
  const reply = turn?.kind === "reply" ? turn.reply : undefined;
  const fresh = disclosure ? await prepareKakaoAiDisclosure(db, claim, services) : disclosure;
  if (reply === undefined || (disclosure && fresh === undefined)) {
    const handoff = await prepareKakaoCallbackHandoff(db, messageId, claim, now(), {
      ...(turn?.kind === "masking_failure" ? { failureReason: "masking_failed" } : {}),
      ...(reply === undefined ? {} : { discardReplyId: reply.id }),
    });
    if (handoff !== false)
      await finishKakaoCallback(db, messageId, claim, KAKAO_HANDOFF_TEXT, now(), [], undefined, {
        operatorDemo: true,
        ...(fresh ? { disclosure: fresh } : {}),
      });
    return;
  }
  await finishKakaoCallback(db, messageId, claim, reply.text, now(), [], reply.id, {
    operatorDemo: true,
    ...(fresh ? { disclosure: fresh } : {}),
  });
}

export async function readDemoAiResult(db: ShopDb, messageId: string, now: Date) {
  const source = (
    await db.run<{ consultation_id: string; pending: boolean }>(
      `SELECT consultation_id,kakao_callback_deadline_at IS NOT NULL AND kakao_callback_deadline_at > $4 AS pending
       FROM messages WHERE shop_id=$1 AND id=$2 AND trace_id=$3 AND direction='inbound'`,
      [messageId, DEMO_AI_TRACE, now],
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
      [consultationId, `ai-disclosure:${consultationId}`],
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
    reply: reply ?? null,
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
