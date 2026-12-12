/** API-042: 답변, 할 일 종료, 손님 안내를 하나의 명령으로 기록한다. */
import { requireJson } from "./body";
import { prepareLimitRetryCard } from "./confirm-card-store";
import {
  consultationOrderFamily,
  consultationOrderIds,
  hasPendingConsultationOrders,
} from "./consultation-order-state";
import { DEMO_OWNER_ID, DEMO_SHOP_ID } from "./demo-config";
import { eventKeys, insertOnce } from "./event-keys";
import { handoffRevision } from "./handoff-revision";
import { ownerHandoffDetails, ownerHandoffScope } from "./owner-handoff-detail";
import { ApiError, fieldError } from "./problem";
import type { AccessRequest } from "./routes";
import type { ShopDb } from "./shop-scope";
import { addAllDay } from "./time";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
type Decision = "accepted" | "declined";
export interface AnswerInput {
  readonly revision: string;
  readonly text: string | null;
  readonly day: Decision | null;
  readonly limit: Decision | null;
}

function decision(value: unknown, field: string): Decision | null {
  if (value === undefined) return null;
  if (value === "accepted" || value === "declined") return value;
  throw fieldError(field, "not_allowed");
}

export function answerInput(body: unknown): AnswerInput {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw fieldError("/", "bad_format");
  const input = body as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (!["baseRevision", "text", "dayDecision", "limitDecision"].includes(key)) throw fieldError("/", "unknown_field");
  }
  const { baseRevision, text } = input;
  if (baseRevision === undefined) throw fieldError("/baseRevision", "required");
  if (typeof baseRevision !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(baseRevision))
    throw fieldError("/baseRevision", "bad_format");
  if (text !== undefined) {
    if (typeof text !== "string" || text.includes("\0") || /[\uD800-\uDFFF]/u.test(text))
      throw fieldError("/text", "bad_format");
    if (!text.trim()) throw fieldError("/text", "too_short");
    if ([...text].length > 1000) throw fieldError("/text", "too_long");
  }
  const day = decision(input.dayDecision, "/dayDecision");
  const limit = decision(input.limitDecision, "/limitDecision");
  if (text === undefined && day === null && limit === null) throw fieldError("/text", "required");
  return { revision: baseRevision, text: text ?? null, day, limit };
}

interface Recipient {
  source_message_id: string;
  customer_id: string;
  consultation_id: string;
}

export async function lockHandoff(tx: ShopDb, id: string, owner: string) {
  const recipient = await tx.found<Recipient>(
    `SELECT h.source_message_id,c.customer_id,c.id AS consultation_id FROM handoffs h
      JOIN consultations c ON c.shop_id=$1 AND c.id=h.consultation_id
      JOIN shops s ON s.id=$1 AND s.owner_id=$3 WHERE h.shop_id=$1 AND h.id=$2`,
    [id, owner],
  );
  // 손님 → 상담 → 건 순서로 잠가 질문 추가·카드·개인정보 삭제와 같은 순서에서 비교한다.
  const customer = await tx.found<{ channel_friend: boolean; can_send: boolean }>(
    `SELECT u.channel_friend,(ch.status='linked' AND ch.event_status='ready') AS can_send
      FROM customers u JOIN kakao_channels ch ON ch.shop_id=$1 AND ch.id=u.kakao_channel_id
      WHERE u.shop_id=$1 AND u.id=$2 FOR UPDATE OF u`,
    [recipient.customer_id],
  );
  const consultation = await tx.found<{ status: string }>(
    "SELECT status FROM consultations WHERE shop_id=$1 AND id=$2 AND customer_id=$3 FOR UPDATE",
    [recipient.consultation_id, recipient.customer_id],
  );
  if (consultation.status === "deleted") throw new ApiError("not_found");
  const handoff = await tx.found<{ status: string; reason: string; revision: string }>(
    "SELECT status,reason,xmin::text AS revision FROM handoffs WHERE shop_id=$1 AND id=$2 AND consultation_id=$3 FOR UPDATE",
    [id, recipient.consultation_id],
  );
  return { ...recipient, ...customer, ...handoff };
}

function decisionText(input: AnswerInput): string | null {
  switch (input.limit) {
    case "accepted":
      return "사장님이 주문을 받기로 했어요";
    case "declined":
      return "결제를 기다리는 주문을 결제하거나 취소하면 새 주문을 요청할 수 있어요";
  }
  if (input.day === "accepted") return "사장님이 마감된 날의 주문을 추가로 받기로 했어요";
  if (input.day === "declined") return "사장님이 마감된 날의 주문을 추가로 받기 어렵다고 답했어요";
  return null;
}

async function closeHandoff(tx: ShopDb, id: string, consultationId: string, input: AnswerInput, now: Date) {
  const expires = addAllDay(now, ONE_DAY_MS);
  await tx.run(
    `UPDATE handoffs SET status='answered',answered_at=$3,answer_text=$4,
      day_decision=$5,day_accept_expires_at=$6,limit_decision=$7,limit_accept_expires_at=$8
      WHERE shop_id=$1 AND id=$2`,
    [
      id,
      now,
      input.text,
      input.day,
      input.day === "accepted" ? expires : null,
      input.limit,
      input.limit === "accepted" ? expires : null,
    ],
  );
  // 추가 질문은 건의 일부다. 원본은 보존하고 같은 건의 할 일을 종료한다.
  await tx.run("SELECT public.close_answered_handoff_tasks($1,$2) FROM shops WHERE id=$1", [id]);
  const orders = await consultationOrderIds(tx, consultationId);
  const pending = await hasPendingConsultationOrders(tx, await consultationOrderFamily(tx, orders));
  await tx.run(
    `UPDATE consultations c SET status=$3
     WHERE c.shop_id=$1 AND c.id=$2 AND c.status='awaiting_owner' AND NOT EXISTS (
       SELECT 1 FROM handoffs h WHERE h.shop_id=$1 AND h.consultation_id=c.id AND h.status='open'
     )`,
    [consultationId, pending ? "ordered" : "open"],
  );
}

async function storeReplyNotice(
  tx: ShopDb,
  recipient: Recipient,
  target: string,
  template: string,
  body: string,
  send: boolean,
  now: Date,
  afterAnswer = false,
) {
  const order = afterAnswer ? "1 microsecond" : "0 microseconds";
  await insertOnce(
    tx,
    "notifications",
    `INSERT INTO notifications (shop_id, event_key, customer_id, consultation_id, kind, template_key, body, status, next_attempt_at, created_at)
     VALUES ($1, $2, $3,$4,'owner_reply',$5,$6,$7,$8::timestamptz+$10::interval,$9::timestamptz+$10::interval)
     ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
    [
      eventKeys.notice(target, "owner_reply"),
      recipient.customer_id,
      recipient.consultation_id,
      template,
      body,
      send ? "pending" : "deferred",
      send ? now : null,
      now,
      order,
    ],
  );
}

/** API-042와 합성 시연 명령이 사용하는 동일한 트랜잭션 업무 처리기입니다. */
export async function answerHandoffInTransaction(
  tx: ShopDb,
  id: string,
  owner: string,
  input: AnswerInput,
  now: Date,
  sendEnabled: boolean,
) {
  const { scope } = tx;
  if (
    !(scope.via.kind === "owner" && scope.via.ownerId === owner) &&
    !(scope.via.kind === "operator" && scope.shopId === DEMO_SHOP_ID && owner === DEMO_OWNER_ID && !sendEnabled)
  )
    throw new ApiError("not_found");
  const handoff = await lockHandoff(tx, id, owner);
  if (handoff.status === "answered") throw new ApiError("already_decided");
  if (handoff.status === "closed_no_answer") throw new ApiError("invalid_state", { detail: "답 없어 닫혔어요" });
  if (handoff.status !== "open") throw new ApiError("invalid_state");
  if ((await handoffRevision(tx, id, handoff.revision)) !== input.revision) throw new ApiError("version_conflict");
  if (input.day !== null && handoff.reason !== "closed_day") throw fieldError("/dayDecision", "not_allowed");
  if (input.limit !== null && handoff.reason !== "order_limit") throw fieldError("/limitDecision", "not_allowed");
  if (handoff.reason === "closed_day" && input.day === null) throw fieldError("/dayDecision", "required");
  if (handoff.reason === "order_limit" && input.limit === null) throw fieldError("/limitDecision", "required");

  const send = sendEnabled && handoff.channel_friend && handoff.can_send;
  const delivery = send ? "sent" : "deferred";
  const summary = decisionText(input);
  // 새 카드를 준비하지 못하면 건을 닫지 않고 새 견적 뒤 같은 건에서 다시 답할 수 있게 한다.
  if (
    input.limit === "accepted" &&
    !(await prepareLimitRetryCard(tx, {
      handoffId: id,
      customerId: handoff.customer_id,
      consultationId: handoff.consultation_id,
      sourceMessageId: handoff.source_message_id,
      now,
    }))
  )
    throw new ApiError("invalid_state", {
      detail: "주문 내용과 견적을 다시 확인해야 해요. 손님이 새 견적을 받은 뒤 같은 건에서 다시 답해 주세요.",
    });
  await closeHandoff(tx, id, handoff.consultation_id, input, now);
  await storeReplyNotice(
    tx,
    handoff,
    id,
    summary !== null && input.text !== null ? "handoff_answer:v1:decision_and_text" : "handoff_answer:v1",
    [summary, input.text].filter((part) => part !== null).join("\n"),
    send,
    now,
  );
  if (input.limit === "accepted") {
    // 규정 글과 카드가 최대 세 출력을 쓰므로 수락 안내 뒤에 별도 안내로 전한다.
    await storeReplyNotice(
      tx,
      handoff,
      handoff.source_message_id,
      `handoff_limit_card:v1:${id}`,
      "주문 요청 확인",
      send,
      now,
      true,
    );
  }
  return { delivery, customerId: handoff.customer_id, consultationId: handoff.consultation_id } as const;
}

export async function answerOwnerHandoff(r: AccessRequest): Promise<Response> {
  const owner = ownerHandoffScope(r);
  const id = r.pathId("handoffId");
  requireJson(r.req.raw);
  const body = await r.body();
  const input = answerInput(body);
  const readDetail = ownerHandoffDetails(r, id, owner);
  const display = async (tx: ShopDb, delivery: "sent" | "deferred") => {
    const detail = await readDetail(tx);
    return {
      body: { outcome: "done", handoff: detail.body, delivery },
      subjects: detail.subjects,
    };
  };
  return r.command({
    pathIds: [id],
    body,
    async execute(tx) {
      const { delivery } = await answerHandoffInTransaction(
        tx,
        id,
        owner,
        input,
        r.services.now(),
        r.services.customerNoticeSendEnabled,
      );
      const result = await display(tx, delivery);
      return {
        result: { status: 200, code: "done", ref: { handoffId: id, delivery }, body: result.body },
        access: { action: "change", subjects: result.subjects },
      };
    },
    async render(tx, stored) {
      if (stored.ref.handoffId !== id || (stored.ref.delivery !== "sent" && stored.ref.delivery !== "deferred"))
        throw new ApiError("internal");
      const result = await display(tx, stored.ref.delivery);
      return { body: result.body, access: { action: "read", subjects: result.subjects } };
    },
  });
}
