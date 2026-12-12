import type { CompletionPhotoSigner } from "./completion-photo-card";
import { eventKeys, insertOnce } from "./event-keys";
import type { FieldCrypto } from "./field-crypto";
import { handoffSourceMatch } from "./handoff-source";
import { createHandoffTask } from "./handoff-task";
import {
  inlineKakaoDisclosure,
  type KakaoDisclosurePolicy,
  markKakaoAiDisclosure,
  prependKakaoDisclosure,
} from "./kakao-ai-disclosure";
import { KAKAO_CONSULTATION_TEXT } from "./kakao-consultation-message";
import {
  deferredKakaoBatch,
  deferredKakaoTexts,
  markDeferredKakaoMessages,
  renderDeferredKakaoReply,
} from "./kakao-deferred";
import type { KakaoMessageContent } from "./kakao-message-content";
import { KAKAO_HANDOFF_TEXT } from "./kakao-reply";
import type { InboundReceipt } from "./kakao-skill-store";
import type { ShopDb, ShopRequestDb } from "./shop-scope";
import { toShopLocal } from "./time";

type FailureReason = "callback_timeout" | "ai_failure" | "ai_cost_limit" | "masking_failed" | "cannot_answer";
export function formatHandoffText(text: string, friend: boolean | null, appendHandoff = false): string {
  const handoff = appendHandoff ? `\n${KAKAO_HANDOFF_TEXT}` : "";
  const recommendation = friend === true ? "" : `\n${KAKAO_CONSULTATION_TEXT.recommendChannel}`;
  const combined = `${text}${handoff}${recommendation}`;
  if ([...combined].length <= 1000) return combined;
  if (appendHandoff) {
    const room = 1000 - [...handoff, ...recommendation].length;
    return `${[...text].slice(0, room).join("")}${handoff}${recommendation}`;
  }
  return `${KAKAO_HANDOFF_TEXT}${recommendation}`;
}
export function handoffTextForFriend(friend: boolean | null): string {
  return formatHandoffText(KAKAO_HANDOFF_TEXT, friend);
}

export async function handoffFriend(db: ShopDb, consultationId: string): Promise<boolean> {
  const customer = await db.found<{ channel_friend: boolean | null }>(
    `SELECT c.channel_friend FROM customers c JOIN consultations s ON s.shop_id=$1 AND s.customer_id=c.id
     WHERE c.shop_id=$1 AND s.id=$2`,
    [consultationId],
  );
  return customer.channel_friend === true;
}
export async function handoffText(db: ShopDb, consultationId: string): Promise<string> {
  return handoffTextForFriend(await handoffFriend(db, consultationId));
}
export type KakaoHandoffReason =
  | FailureReason
  | "edibility"
  | "legal_medical"
  | "customer_request"
  | "pre_receipt_issue"
  | "empty_answer"
  | "other_user";

/** 현재 답의 생성·사장님 할 일·이전 답의 전달 표시를 한 트랜잭션으로 기록한다. */
export async function replyWithKakaoHandoff(
  db: ShopRequestDb,
  receipt: Extract<InboundReceipt, { kind: "received" }>,
  now: Date,
  render: (previous: readonly KakaoMessageContent[], text: string) => Response,
  fields?: () => FieldCrypto,
): Promise<Response> {
  return db.transaction((tx) =>
    replyKakaoHandoffInTransaction(tx, receipt, now, render, "ai_failure", undefined, fields),
  );
}

/** 호출자의 수신 트랜잭션을 그대로 사용해 후속 실패 때 수신도 되돌린다. */
export async function replyKakaoHandoffInTransaction(
  tx: ShopDb,
  receipt: Extract<InboundReceipt, { kind: "received" }>,
  now: Date,
  render: (previous: readonly KakaoMessageContent[], text: string) => Response,
  reason: FailureReason = "ai_failure",
  policy?: KakaoDisclosurePolicy,
  fields?: () => FieldCrypto,
  operatorDemo = false,
  allergyConsentRequired = true,
  photoSigner?: CompletionPhotoSigner,
): Promise<Response> {
  await tx.found("SELECT id FROM customers WHERE shop_id = $1 AND id = $2 FOR UPDATE", [receipt.customerId]);
  const consultation = await tx.found<{ status: string }>(
    "SELECT status FROM consultations WHERE shop_id = $1 AND id = $2 AND customer_id = $3 FOR UPDATE",
    [receipt.consultationId, receipt.customerId],
  );
  if (["ended", "deleted", "dropped"].includes(consultation.status)) throw new Error("consultation closed");
  await tx.found(
    "SELECT id FROM messages WHERE shop_id = $1 AND id = $2 AND consultation_id = $3 AND direction = 'inbound' FOR UPDATE",
    [receipt.messageId, receipt.consultationId],
  );
  await recordKakaoHandoff(tx, receipt.consultationId, receipt.messageId, reason, now);
  const replyText = await handoffText(tx, receipt.consultationId);
  const active = await tx.run(
    `SELECT m.id FROM messages m JOIN consultations c ON c.shop_id = $1 AND c.id = m.consultation_id
       WHERE m.shop_id = $1 AND c.customer_id = $2 AND m.kakao_callback_claim_until > $3 LIMIT 1`,
    [receipt.customerId, now],
  );
  const disclosure =
    active.rowCount === 0
      ? await inlineKakaoDisclosure(tx, receipt.consultationId, receipt.customerId, policy)
      : undefined;
  const previousBatch =
    active.rowCount === 0
      ? await deferredKakaoBatch(tx, receipt.customerId, {
          disclosureConsultationId: disclosure?.consultationId,
          now,
          allowFullOrderCard: true,
          fields,
          photoSigner,
          allergyConsentRequired,
        })
      : { messages: [], currentBlocked: false };
  const previous = previousBatch.messages;
  const rendered = renderDeferredKakaoReply(
    deferredKakaoTexts(previous),
    (texts) => render(texts, replyText),
    previousBatch.currentBlocked,
  );
  const disclosed = await prependKakaoDisclosure(rendered.response, disclosure);
  const response = disclosed.response;
  const currentIncluded = rendered.currentIncluded && disclosed.currentIncluded;
  if (disclosure !== undefined)
    await markKakaoAiDisclosure(
      tx,
      { consultation_id: receipt.consultationId, customer_id: receipt.customerId },
      disclosure,
      now,
      "skill_response",
      operatorDemo ? receipt.messageId : undefined,
    );
  await markDeferredKakaoMessages(tx, receipt.customerId, previous, now);
  await tx.run(
    `INSERT INTO messages (shop_id, consultation_id, direction, author, kind, body_masked, delivery, sent_at, created_at)
       VALUES ($1, $2, 'outbound', 'system', 'text', $3, $4, $5, $6)`,
    [
      receipt.consultationId,
      replyText,
      currentIncluded ? "skill_response" : "deferred",
      currentIncluded ? now : null,
      now,
    ],
  );
  return response;
}

/** 호출자는 같은 트랜잭션에서 손님·상담 행을 잠근다. 외부 알림은 여기서 보내지 않는다. */
export async function recordKakaoHandoff(
  db: ShopDb,
  consultationId: string,
  messageId: string,
  reason: KakaoHandoffReason,
  now: Date,
  orderId?: string,
): Promise<void> {
  await db.found("SELECT id FROM messages WHERE shop_id=$1 AND id=$2 AND consultation_id=$3 AND direction='inbound'", [
    messageId,
    consultationId,
  ]);
  const previous = await db.run<{ id: string }>(
    `SELECT h.id FROM handoffs h WHERE h.shop_id = $1 AND h.consultation_id = $2 AND ${handoffSourceMatch("$3")}`,
    [consultationId, messageId],
  );
  if (previous.rowCount > 0) return;

  const opened = await db.run<{ id: string }>(
    `SELECT id FROM handoffs WHERE shop_id = $1 AND consultation_id = $2 AND status = 'open'
      AND reason NOT IN ('closed_day', 'order_limit') AND (reason <> 'other_user' OR order_id IS NULL)`,
    [consultationId],
  );
  const existing = opened.rows[0];
  if (existing !== undefined) {
    await db.run(
      `INSERT INTO handoff_questions (shop_id, handoff_id, message_id, reason, created_at, order_id)
        VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (message_id) DO NOTHING`,
      [existing.id, messageId, reason, now, orderId ?? null],
    );
    await alertHandoffAppend(db, existing.id, now);
  } else {
    const handoff = await db.found<{ id: string }>(
      `INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason, created_at, order_id)
        VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [consultationId, messageId, reason, now, orderId ?? null],
    );
    await createHandoffTask(db, handoff.id, now);
  }
  await db.run("UPDATE consultations SET status = 'awaiting_owner' WHERE shop_id = $1 AND id = $2", [consultationId]);
}

/** 상담 잠금을 보유한 호출자가 한도 건을 별도로 남긴다. */
export async function recordOrderLimitHandoff(
  db: ShopDb,
  consultationId: string,
  messageId: string,
  now: Date,
): Promise<void> {
  const source = await db.run(
    "SELECT id FROM messages WHERE shop_id=$1 AND id=$2 AND consultation_id=$3 AND direction='inbound'",
    [messageId, consultationId],
  );
  if (source.rowCount !== 1) throw new Error("invalid handoff source");
  const existing = await db.run(
    "SELECT id FROM handoffs WHERE shop_id=$1 AND consultation_id=$2 AND status='open' AND reason='order_limit'",
    [consultationId],
  );
  if (existing.rowCount) return;
  const handoff = await db.found<{ id: string }>(
    "INSERT INTO handoffs(shop_id,consultation_id,source_message_id,reason,created_at) VALUES($1,$2,$3,'order_limit',$4) RETURNING id",
    [consultationId, messageId, now],
  );
  await createHandoffTask(db, handoff.id, now);
  await db.run("UPDATE consultations SET status='awaiting_owner' WHERE shop_id=$1 AND id=$2", [consultationId]);
}

/** 다른 사용자의 주문은 같은 상담·주문별로 따로 보관한다. */
export async function recordOtherUserHandoff(
  db: ShopDb,
  consultationId: string,
  messageId: string,
  orderId: string,
  now: Date,
): Promise<void> {
  const previous = await db.run<{ id: string }>(
    `SELECT h.id FROM handoffs h WHERE h.shop_id=$1 AND h.consultation_id=$2 AND ${handoffSourceMatch("$3")}`,
    [consultationId, messageId],
  );
  if (previous.rowCount) return;
  const existing = await db.run<{ id: string }>(
    "SELECT id FROM handoffs WHERE shop_id=$1 AND consultation_id=$2 AND status='open' AND reason='other_user' AND order_id=$3",
    [consultationId, orderId],
  );
  if (existing.rowCount) {
    await db.run(
      "INSERT INTO handoff_questions(shop_id,handoff_id,message_id,reason,order_id,created_at) VALUES($1,$2,$3,'other_user',$4,$5) ON CONFLICT(message_id) DO NOTHING",
      [existing.rows[0]?.id, messageId, orderId, now],
    );
    const handoff = existing.rows[0];
    if (handoff !== undefined) await alertHandoffAppend(db, handoff.id, now);
  } else {
    const h = await db.found<{ id: string }>(
      "INSERT INTO handoffs(shop_id,consultation_id,source_message_id,reason,order_id,created_at) VALUES($1,$2,$3,'other_user',$4,$5) RETURNING id",
      [consultationId, messageId, orderId, now],
    );
    await createHandoffTask(db, h.id, now);
  }
  await db.run("UPDATE consultations SET status='awaiting_owner' WHERE shop_id=$1 AND id=$2", [consultationId]);
}

async function alertHandoffAppend(db: ShopDb, handoffId: string, now: Date): Promise<void> {
  // 새 질문 알림은 가게 날짜마다 한 번만 예약한다. 실제 발송 시각을 미리 쓰지 않는다.
  const shop = await db.found<{ time_zone: string }>("SELECT time_zone FROM shops WHERE id = $1");
  const day = toShopLocal(now, shop.time_zone).date;
  const task = await db.found<{ id: string }>(
    "SELECT id FROM owner_tasks WHERE shop_id = $1 AND handoff_id = $2 AND closed_at IS NULL",
    [handoffId],
  );
  await insertOnce(
    db,
    "owner_alerts",
    `INSERT INTO owner_alerts (shop_id, event_key, owner_task_id, kind, next_attempt_at, created_at)
      VALUES ($1, $2, $3, 'handoff_appended', $4, $4)
      ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
    [eventKeys.alert("handoff_appended", handoffId, day), task.id, now],
  );
}
