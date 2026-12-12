import { DEMO_AI_TRACE, DEMO_SHOP_ID } from "./demo-config";
import type { FieldCrypto } from "./field-crypto";
import { kakaoAiCostLimit } from "./kakao-ai-cost";
import { type KakaoAiDisclosure, markKakaoAiDisclosure } from "./kakao-ai-disclosure";
import { type KakaoCallback, SKILL_CALLBACK_MS } from "./kakao-callback";
import { decodeKakaoCallbackContext, encodeKakaoCallbackContext } from "./kakao-callback-context";
import {
  consultationReplyTrace,
  type DeliveredConsultationText,
  settleClosedDayReply,
} from "./kakao-consultation-trace";
import {
  type DeferredKakaoCallbackClaim,
  type DeferredKakaoMessage,
  markDeferredKakaoMessages,
  releaseDeferredKakaoClaim,
} from "./kakao-deferred";
import { formatHandoffText, handoffFriend, recordKakaoHandoff } from "./kakao-handoff";
import type { KakaoOrderReference } from "./kakao-order-reference";
import { isKakaoPhotoTrace, KAKAO_PHOTO_TEXT, kakaoPhotoTrace } from "./kakao-photo-context";
import type { ShopDb, ShopRequestDb } from "./shop-scope";

export interface KakaoCallbackJob {
  readonly shopId: string;
  readonly messageId: string;
}

export interface KakaoCallbackQueue {
  send(job: KakaoCallbackJob, options: { readonly delaySeconds: number }): Promise<void>;
}

const PURPOSE = "messages.kakao_callback";
const RESPONSE_RESERVE_MS = 200;
const QUEUE_PUBLISH_MAX_MS = 500;

async function publishCallback(
  queue: KakaoCallbackQueue,
  job: KakaoCallbackJob,
  remainingMs: number,
): Promise<boolean> {
  const limitMs = Math.min(QUEUE_PUBLISH_MAX_MS, remainingMs - RESPONSE_RESERVE_MS);
  if (limitMs <= 0) return false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      queue.send(job, { delaySeconds: 1 }).then(
        () => true,
        () => false,
      ),
      new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), limitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** 수신 트랜잭션 안에서 콜백 주소를 저장한다. 외부 큐는 여기서 부르지 않는다. */
export async function storeKakaoCallback(
  db: ShopDb,
  crypto: FieldCrypto,
  messageId: string,
  callback: KakaoCallback,
  timeLeft: () => number,
  reference?: KakaoOrderReference,
): Promise<string | null> {
  if (timeLeft() <= RESPONSE_RESERVE_MS) return null;
  const shopId = db.scope.shopId;
  const plain =
    reference === undefined ? callback.url.toString() : encodeKakaoCallbackContext(callback, messageId, reference);
  const envelope = await crypto.seal(plain, { shopId, purpose: PURPOSE });
  const result = await db.run(
    `UPDATE messages SET kakao_callback_enc = $3, kakao_callback_deadline_at = $4
      WHERE shop_id = $1 AND id = $2 AND direction = 'inbound' AND kakao_callback_enc IS NULL`,
    [messageId, envelope, new Date(callback.deadline)],
  );
  return result.rowCount === 0 ? null : envelope;
}

interface StoredKakaoCallbackSource {
  readonly messageId: string;
  readonly consultationId: string;
  readonly customerId: string;
}

/** 수신 커밋 뒤에 발행하고, 거절 때의 봉투 제거와 후속 기록은 함께 커밋한다. */
export async function publishStoredKakaoCallback<T>(
  db: ShopRequestDb,
  queue: KakaoCallbackQueue,
  source: StoredKakaoCallbackSource,
  envelope: string,
  timeLeft: () => number,
  onRejected: (tx: ShopDb) => Promise<T>,
): Promise<{ readonly kind: "callback" } | { readonly kind: "fallback"; readonly value: T }> {
  const shopId = db.scope.shopId;
  const messageId = source.messageId;
  if (await publishCallback(queue, { shopId, messageId }, timeLeft())) return { kind: "callback" };

  return db.transaction(async (tx) => {
    await tx.found("SELECT id FROM customers WHERE shop_id = $1 AND id = $2 FOR UPDATE", [source.customerId]);
    await tx.found("SELECT id FROM consultations WHERE shop_id = $1 AND id = $2 AND customer_id = $3 FOR UPDATE", [
      source.consultationId,
      source.customerId,
    ]);
    const cleared = await tx.run(
      `UPDATE messages SET kakao_callback_enc = NULL, kakao_callback_deadline_at = NULL, kakao_callback_claim_until = NULL
        WHERE shop_id = $1 AND id = $2 AND consultation_id = $3 AND kakao_callback_enc = $4 AND kakao_callback_claim_until IS NULL`,
      [messageId, source.consultationId, envelope],
    );
    // 제거하지 못했다면 소비자가 선점했거나 끝냈다. 즉시 안내를 겹쳐 만들지 않는다.
    if (cleared.rowCount === 0) return { kind: "callback" };
    return { kind: "fallback", value: await onRejected(tx) };
  });
}

export interface KakaoCallbackClaim {
  readonly customer_id: string;
  readonly consultation_id: string;
  readonly kakao_callback_enc: string;
  readonly kakao_callback_deadline_at: Date;
  readonly kakao_callback_claim_until: Date;
  readonly created_at: Date;
}

type Claim = KakaoCallbackClaim;

export async function claimKakaoCallback(
  db: ShopRequestDb,
  messageId: string,
  now: Date,
  options: { readonly maxLeaseMs?: number; readonly operatorDemo?: true } = {},
): Promise<Claim | "busy" | null> {
  if (options.operatorDemo && db.scope.shopId !== DEMO_SHOP_ID) return null;
  const leaseMs = options.maxLeaseMs ?? SKILL_CALLBACK_MS;
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 1 || leaseMs > SKILL_CALLBACK_MS)
    throw new RangeError("invalid callback lease");
  return db.transaction<Claim | "busy" | null>(async (tx) => {
    const target = await tx.run<{ customer_id: string }>(
      `SELECT c.customer_id FROM messages m
        JOIN consultations c ON c.shop_id = $1 AND c.id = m.consultation_id
        WHERE m.shop_id = $1 AND m.id = $2 AND m.direction = 'inbound'
          AND m.kakao_callback_enc IS NOT NULL AND m.kakao_callback_deadline_at > $3
          AND (m.trace_id IS NOT DISTINCT FROM $4) = $5`,
      [messageId, now, DEMO_AI_TRACE, options.operatorDemo === true],
    );
    const customerId = target.rows[0]?.customer_id;
    if (customerId === undefined) return null;
    await tx.run("SELECT id FROM customers WHERE shop_id = $1 AND id = $2 FOR UPDATE", [customerId]);
    const active = await tx.run(
      `SELECT m.id FROM messages m
        JOIN consultations c ON c.shop_id = $1 AND c.id = m.consultation_id
        WHERE m.shop_id = $1 AND c.customer_id = $2 AND m.kakao_callback_claim_until > $3 LIMIT 1`,
      [customerId, now],
    );
    if (active.rowCount > 0) return "busy";
    // 바깥 호출 동안 DB 잠금은 잡지 않고 콜백 기한까지 그 손님의 전달을 선점한다.
    const result = await tx.run<Omit<Claim, "customer_id">>(
      `UPDATE messages SET kakao_callback_claim_until = LEAST(kakao_callback_deadline_at,$4)
        WHERE shop_id = $1 AND id = $2 AND direction = 'inbound'
          AND kakao_callback_enc IS NOT NULL AND kakao_callback_deadline_at > $3
          AND (kakao_callback_claim_until IS NULL OR kakao_callback_claim_until <= $3)
        RETURNING consultation_id, kakao_callback_enc, kakao_callback_deadline_at, kakao_callback_claim_until, created_at`,
      [messageId, now, new Date(now.getTime() + leaseMs)],
    );
    const claim = result.rows[0];
    return claim === undefined ? null : { ...claim, customer_id: customerId };
  });
}

/** 예외 뒤에는 자기 선점만 풀어 다음 큐 시도가 남은 기한 안에 다시 처리하게 한다. */
export async function releaseKakaoCallback(db: ShopRequestDb, messageId: string, claim: Claim): Promise<void> {
  await db.run(
    `UPDATE messages SET kakao_callback_claim_until = NULL
      WHERE shop_id = $1 AND id = $2 AND kakao_callback_enc = $3 AND kakao_callback_claim_until = $4`,
    [messageId, claim.kakao_callback_enc, claim.kakao_callback_claim_until],
  );
}

export async function openKakaoCallbackContext(
  db: ShopRequestDb,
  crypto: FieldCrypto,
  claim: Claim,
  messageId?: string,
) {
  const plain = await crypto.open(claim.kakao_callback_enc, { shopId: db.scope.shopId, purpose: PURPOSE });
  return decodeKakaoCallbackContext(plain, claim.created_at, messageId);
}
export async function openKakaoCallback(
  db: ShopRequestDb,
  crypto: FieldCrypto,
  claim: Claim,
  messageId?: string,
): Promise<string> {
  return (await openKakaoCallbackContext(db, crypto, claim, messageId)).url;
}

/** 외부 발신 전에 자기 선점과 열린 상담을 확인하고 사장님 기록을 확정한다. */
export async function prepareKakaoCallbackHandoff(
  db: ShopRequestDb,
  messageId: string,
  claim: Claim,
  now: Date,
  options: {
    readonly failureReason?: "ai_failure" | "masking_failed";
    readonly discardReplyId?: string;
  } = {},
): Promise<false | "ai_failure" | "ai_cost_limit" | "masking_failed"> {
  const { failureReason = "ai_failure", discardReplyId } = options;
  return db.transaction(async (tx) => {
    await tx.found("SELECT id FROM customers WHERE shop_id = $1 AND id = $2 FOR UPDATE", [claim.customer_id]);
    const consultation = await tx.found<{ status: string }>(
      "SELECT status FROM consultations WHERE shop_id = $1 AND id = $2 AND customer_id = $3 FOR UPDATE",
      [claim.consultation_id, claim.customer_id],
    );
    const owned = await tx.run(
      `SELECT id FROM messages WHERE shop_id = $1 AND id = $2 AND consultation_id = $3
        AND direction = 'inbound' AND kakao_callback_enc = $4 AND kakao_callback_claim_until = $5 FOR UPDATE`,
      [messageId, claim.consultation_id, claim.kakao_callback_enc, claim.kakao_callback_claim_until],
    );
    if (owned.rowCount === 0) return false;
    if (discardReplyId !== undefined)
      await tx.run(
        `UPDATE messages SET delivery='failed' WHERE shop_id=$1 AND id=$2 AND consultation_id=$3
         AND ${consultationReplyTrace("$4")} AND direction='outbound' AND (author='ai' OR (author='system' AND kind IN ('card','text'))) AND delivery='deferred' AND sent_at IS NULL`,
        [discardReplyId, claim.consultation_id, messageId],
      );
    await tx.run(
      "UPDATE consultations SET turn_trace_id = NULL, turn_started_at = NULL WHERE shop_id = $1 AND id = $2 AND turn_trace_id = $3",
      [claim.consultation_id, messageId],
    );
    if (["ended", "deleted", "dropped"].includes(consultation.status)) {
      await tx.run(
        `UPDATE messages SET kakao_callback_enc = NULL, kakao_callback_deadline_at = NULL, kakao_callback_claim_until = NULL
          WHERE shop_id = $1 AND id = $2`,
        [messageId],
      );
      return false;
    }
    const reason = (await kakaoAiCostLimit(tx, claim.consultation_id, now)) === "ok" ? failureReason : "ai_cost_limit";
    await recordKakaoHandoff(tx, claim.consultation_id, messageId, reason, now);
    return reason;
  });
}

export async function finishKakaoCallback(
  db: ShopRequestDb,
  messageId: string,
  claim: Claim,
  text: string,
  sentAt: Date | null,
  previous: readonly DeferredKakaoMessage[] = [],
  preparedReplyId?: string,
  delivery: {
    readonly disclosure?: KakaoAiDisclosure;
    readonly replyIncluded?: boolean;
    readonly callbackClaim?: DeferredKakaoCallbackClaim;
    readonly operatorDemo?: true;
  } = {},
): Promise<void> {
  const destination = delivery.operatorDemo ? "skill_response" : "callback";
  await db.transaction(async (tx) => {
    await tx.run("SELECT id FROM customers WHERE shop_id=$1 AND id=$2 FOR UPDATE", [claim.customer_id]);
    const owned = await tx.run(
      `UPDATE messages SET kakao_callback_enc = NULL, kakao_callback_deadline_at = NULL, kakao_callback_claim_until = NULL,
        kind=CASE WHEN trace_id IN ($5,$7) THEN 'photo' WHEN trace_id=$6 THEN 'card' ELSE kind END
        WHERE shop_id = $1 AND id = $2 AND kakao_callback_enc = $3 AND kakao_callback_claim_until = $4`,
      [
        messageId,
        claim.kakao_callback_enc,
        claim.kakao_callback_claim_until,
        kakaoPhotoTrace(messageId),
        kakaoPhotoTrace(messageId, "review"),
        kakaoPhotoTrace(messageId, "issue"),
      ],
    );
    if (owned.rowCount === 0) {
      if (delivery.callbackClaim !== undefined)
        await releaseDeferredKakaoClaim(tx, claim.customer_id, delivery.callbackClaim);
      return;
    }
    if (sentAt !== null) {
      if (delivery.disclosure !== undefined)
        await markKakaoAiDisclosure(
          tx,
          claim,
          delivery.disclosure,
          sentAt,
          destination,
          delivery.operatorDemo ? messageId : undefined,
        );
      await markDeferredKakaoMessages(tx, claim.customer_id, previous, sentAt);
    }
    if (delivery.callbackClaim !== undefined)
      await releaseDeferredKakaoClaim(tx, claim.customer_id, delivery.callbackClaim);
    if (preparedReplyId !== undefined) {
      if (sentAt !== null && delivery.replyIncluded !== false) {
        const marked = await tx.run<DeliveredConsultationText>(
          `UPDATE messages SET delivery = $5, sent_at = $4
            WHERE shop_id = $1 AND id = $2 AND consultation_id = $3
              AND direction = 'outbound' AND (author = 'ai' OR (author='system' AND kind IN ('card','photo','text'))) AND delivery = 'deferred' AND sent_at IS NULL
            RETURNING id,consultation_id,trace_id`,
          [preparedReplyId, claim.consultation_id, sentAt, destination],
        );
        if (marked.rows[0] !== undefined) await settleClosedDayReply(tx, marked.rows[0], sentAt);
      }
      return;
    }
    const replySentAt = delivery.replyIncluded === false ? null : sentAt;
    await tx.run(
      `INSERT INTO messages (shop_id, consultation_id, direction, author, kind, body_masked, delivery, sent_at)
        VALUES ($1, $2, 'outbound', 'system', 'text', $3, $4, $5)`,
      [claim.consultation_id, text, replySentAt === null ? "deferred" : destination, replySentAt],
    );
  });
}

export async function deferExpiredKakaoCallback(
  db: ShopRequestDb,
  messageId: string,
  now: Date,
  text: string,
): Promise<"deferred" | "discarded" | "skipped"> {
  return db.transaction(async (tx) => {
    const target = await tx.run<{ customer_id: string; consultation_id: string; source_trace: string | null }>(
      `SELECT c.customer_id, c.id AS consultation_id,m.trace_id AS source_trace FROM messages m
        JOIN consultations c ON c.shop_id = $1 AND c.id = m.consultation_id
        WHERE m.shop_id = $1 AND m.id = $2 AND m.direction = 'inbound'
          AND m.kakao_callback_deadline_at <= $3`,
      [messageId, now],
    );
    const source = target.rows[0];
    if (source === undefined) return "skipped";
    await tx.run("SELECT id FROM customers WHERE shop_id = $1 AND id = $2 FOR UPDATE", [source.customer_id]);
    const consultation = await tx.found<{ status: string }>(
      "SELECT status FROM consultations WHERE shop_id = $1 AND id = $2 FOR UPDATE",
      [source.consultation_id],
    );
    const expired = await tx.run<{ consultation_id: string }>(
      `UPDATE messages SET kakao_callback_enc = NULL, kakao_callback_deadline_at = NULL, kakao_callback_claim_until = NULL,
        kind=CASE WHEN trace_id IN ($4,$6) THEN 'photo' WHEN trace_id=$5 THEN 'card' ELSE kind END
        WHERE shop_id = $1 AND id = $2 AND kakao_callback_enc IS NOT NULL
          AND kakao_callback_deadline_at <= $3 RETURNING consultation_id`,
      [
        messageId,
        now,
        kakaoPhotoTrace(messageId),
        kakaoPhotoTrace(messageId, "review"),
        kakaoPhotoTrace(messageId, "issue"),
      ],
    );
    const row = expired.rows[0];
    if (row === undefined) return "skipped";
    await tx.run(
      "UPDATE consultations SET turn_trace_id = NULL, turn_started_at = NULL WHERE shop_id = $1 AND id = $2 AND turn_trace_id = $3",
      [row.consultation_id, messageId],
    );
    if (
      consultation.status === "deleted" ||
      (["ended", "dropped"].includes(consultation.status) && !isKakaoPhotoTrace(source.source_trace, messageId))
    )
      return "discarded";
    const prepared = await tx.run(
      `SELECT id FROM messages WHERE shop_id = $1 AND consultation_id = $2 AND ${consultationReplyTrace("$3")}
        AND direction = 'outbound' AND (author = 'ai' OR (author='system' AND kind IN ('card','photo','text'))) AND body_masked IS NOT NULL
        AND delivery IN ('deferred', 'callback', 'delivered_later') LIMIT 1`,
      [row.consultation_id, messageId],
    );
    if (prepared.rowCount > 0) return "deferred";
    if (isKakaoPhotoTrace(source.source_trace, messageId)) {
      await tx.run(
        `INSERT INTO messages(shop_id,consultation_id,direction,author,kind,body_masked,trace_id,delivery)
        VALUES($1,$2,'outbound','system','photo',$3,$4,'deferred')`,
        [
          row.consultation_id,
          KAKAO_PHOTO_TEXT[
            source.source_trace === kakaoPhotoTrace(messageId, "issue") ? "issue_photo_retry" : "photo_download_failed"
          ],
          messageId,
        ],
      );
      return "deferred";
    }
    await recordKakaoHandoff(tx, row.consultation_id, messageId, "callback_timeout", now);
    const friend = await handoffFriend(tx, row.consultation_id);
    await tx.run(
      `INSERT INTO messages (shop_id, consultation_id, direction, author, kind, body_masked, delivery)
        VALUES ($1, $2, 'outbound', 'system', 'text', $3, 'deferred')`,
      [row.consultation_id, formatHandoffText(text, friend)],
    );
    return "deferred";
  });
}
