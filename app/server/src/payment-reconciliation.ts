/** SPEC-034·035·036·070·071: 사장님 입금 대조 트랜잭션. */

import {
  createOrderConfirmedNotice,
  createPaymentCorrectedNotice,
  createPaymentMismatchNotice,
} from "./customer-notice-store";
import { eventKeys } from "./event-keys";
import { ownerWaitDue } from "./owner-wait";
import { readLatestPaymentVoid } from "./payment-claim-cycle";
import { expirePaymentInTransaction } from "./payment-overdue";
import { createPaymentReconciliationTask, ensurePaymentOverdueTask } from "./payment-owner-tasks";
import { ApiError, fieldError } from "./problem";
import { UnimplementedDecisionError } from "./request-key";
import type { ShopDb } from "./shop-scope";
import { fixPaidOrderSlotInTransaction } from "./slot-holds";

const results = ["received", "not_received", "mismatch", "resolved", "arrived", "void", "close_change"] as const;
type Decision = (typeof results)[number];
interface ReconciliationInput {
  baseRevision: string;
  result: Decision;
  mismatchAmount?: number;
  arrivedAmount?: number;
  voidReason?: string;
  resolution?: "shortfall_paid" | "excess_returned";
}
export function parseReconciliation(raw: unknown): ReconciliationInput {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw fieldError("/", "bad_format");
  const body = raw as Record<string, unknown>;
  const fields = ["baseRevision", "result", "mismatchAmount", "arrivedAmount", "voidReason", "resolution"];
  for (const key of Object.keys(body)) if (!fields.includes(key)) throw fieldError("/", "unknown_field");
  if (body.baseRevision === undefined) throw fieldError("/baseRevision", "required");
  if (typeof body.baseRevision !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(body.baseRevision))
    throw fieldError("/baseRevision", "bad_format");
  if (body.result === undefined) throw fieldError("/result", "required");
  if (!results.includes(body.result as Decision)) throw fieldError("/result", "not_allowed");
  const required = {
    mismatch: "mismatchAmount",
    arrived: "arrivedAmount",
    void: "voidReason",
    resolved: "resolution",
  } as Record<string, string>;
  for (const f of fields.slice(2)) {
    if (required[String(body.result)] === f) {
      if (body[f] === undefined) throw fieldError(`/${f}`, "required");
    } else if (body[f] !== undefined) throw fieldError(`/${f}`, "not_allowed");
  }
  for (const f of ["mismatchAmount", "arrivedAmount"] as const) {
    const amount = body[f];
    if (amount === undefined) continue;
    if (typeof amount !== "number" || !Number.isInteger(amount)) throw fieldError(`/${f}`, "bad_format");
    if (amount < 1 || amount > 100000000) throw fieldError(`/${f}`, "out_of_range");
  }
  if (body.resolution !== undefined && body.resolution !== "shortfall_paid" && body.resolution !== "excess_returned")
    throw fieldError("/resolution", "not_allowed");
  if (body.voidReason !== undefined) {
    if (typeof body.voidReason !== "string") throw fieldError("/voidReason", "bad_format");
    if (body.voidReason.includes("\0")) throw fieldError("/voidReason", "bad_format");
    if ([...body.voidReason].length === 0) throw fieldError("/voidReason", "too_short");
    if ([...body.voidReason].length > 200) throw fieldError("/voidReason", "too_long");
  }
  return {
    baseRevision: body.baseRevision,
    result: body.result as Decision,
    ...(body.mismatchAmount === undefined ? {} : { mismatchAmount: body.mismatchAmount as number }),
    ...(body.arrivedAmount === undefined ? {} : { arrivedAmount: body.arrivedAmount as number }),
    ...(body.voidReason === undefined ? {} : { voidReason: body.voidReason as string }),
    ...(body.resolution === undefined ? {} : { resolution: body.resolution }),
  };
}
interface Order {
  id: string;
  status: string;
  lock_version: number;
  pickup_day: string;
}
interface Payment {
  id: string;
  change_request_id: string | null;
  kind: string;
  status: string;
  version: number;
  amount: number;
  arrived_amount: number | null;
  mismatch_amount: number | null;
  claim_rejected_at: Date | null;
  claimed_at: Date | null;
  due_at: Date;
  expired_at: Date | null;
  close_reason: string | null;
}
export type ReconciliationOutcome = {
  orderId: string;
  paymentId: string | null;
  outcome: "done" | "unchanged";
  changeRequestId?: string;
};

async function dropObsoleteNotices(db: ShopDb, orderId: string) {
  // 전해지지 않은 결제 안내 및 이미 답한 입금 확인·금액 불일치의 지연 안내를 닫는다.
  await db.run(
    `UPDATE notifications n SET status='dropped',next_attempt_at=NULL,reply_claim_id=NULL,reply_claim_until=NULL
    WHERE n.shop_id=$1 AND n.order_id=$2 AND n.sent_at IS NULL AND n.status IN ('pending','retrying','deferred')
    AND (n.kind='payment_request' OR (n.kind='payment_mismatch' AND EXISTS (
      SELECT 1 FROM payment_requests obsolete_p WHERE obsolete_p.shop_id=$1 AND obsolete_p.order_id=$2 AND obsolete_p.status<>'mismatch'
      AND (n.event_key='notice:'||obsolete_p.id::text||':payment_mismatch' OR EXISTS (
        SELECT 1 FROM payments old WHERE old.shop_id=$1 AND old.order_id=obsolete_p.order_id AND old.payment_request_id=obsolete_p.id
          AND old.voided_at IS NOT NULL AND n.event_key='notice:'||old.id::text||':payment_mismatch')))) OR (n.kind='delay_notice' AND EXISTS (
      SELECT 1 FROM owner_tasks t JOIN payment_requests p ON p.shop_id=$1 AND p.id=t.payment_request_id
      WHERE t.shop_id=$1 AND p.order_id=$2 AND (t.order_id=$2 OR t.order_id IS NULL) AND t.kind IN ('payment_claim','payment_mismatch')
      AND t.closed_at IS NOT NULL AND n.event_key='notice:'||t.id::text||':delay_notice')))`,
    [orderId],
  );
}

/** 주문 → 그 주문의 모든 결제 안내(ID 순) → 날짜. 실행기·손님·연장과 같은 잠금 순서. */
export async function reconcilePaymentInTransaction(
  db: ShopDb,
  id: string,
  owner: string,
  input: ReconciliationInput,
  now: Date,
  sendEnabled: boolean,
): Promise<ReconciliationOutcome> {
  if (db.scope.via.kind !== "owner" || db.scope.via.ownerId !== owner) throw new ApiError("not_found");
  // 손님 스킬은 수신자→상담→주문을 잠근다. 안내 INSERT의 외래 키 잠금도 그 순서로 미리 얻어
  // 입금 알리기/새 금액 카드가 주문을 기다릴 때의 순환 대기를 피한다.
  const recipient = await db.found<{ customer_id: string; consultation_id: string; kind: string }>(
    `SELECT o.customer_id,o.consultation_id,p.kind
    FROM orders o JOIN shops s ON s.id=$1 AND s.owner_id=$3 JOIN payment_requests p ON p.shop_id=$1 AND p.order_id=o.id
    WHERE o.shop_id=$1 AND p.id=$2 AND o.personal_data_purged_at IS NULL
    AND (o.finished_at IS NULL OR o.finished_at>$4::timestamptz-interval '30 days')`,
    [id, owner, now],
  );
  // 차액은 0082의 공통 잠금 함수와 손님 카드가 손님/상담을 UPDATE로 잠근다.
  // KEY SHARE를 먼저 얻었다가 두 트랜잭션이 동시에 승격하지 않도록 처음부터 같은 세기로 잠근다.
  if (recipient.kind === "difference") {
    await db.found("SELECT id FROM customers WHERE shop_id=$1 AND id=$2 AND purged_at IS NULL FOR UPDATE", [
      recipient.customer_id,
    ]);
    await db.found(
      "SELECT id FROM consultations WHERE shop_id=$1 AND id=$2 AND customer_id=$3 AND status<>'deleted' FOR UPDATE",
      [recipient.consultation_id, recipient.customer_id],
    );
  } else {
    await db.found("SELECT id FROM customers WHERE shop_id=$1 AND id=$2 FOR KEY SHARE", [recipient.customer_id]);
    await db.found("SELECT id FROM consultations WHERE shop_id=$1 AND id=$2 AND customer_id=$3 FOR KEY SHARE", [
      recipient.consultation_id,
      recipient.customer_id,
    ]);
  }
  const order = await db.found<Order>(
    `SELECT o.id,o.status,o.lock_version,o.pickup_day::text
    FROM orders o JOIN shops s ON s.id=$1 AND s.owner_id=$3
    JOIN payment_requests p ON p.shop_id=$1 AND p.order_id=o.id
    WHERE o.shop_id=$1 AND p.id=$2 AND o.personal_data_purged_at IS NULL
      AND (o.finished_at IS NULL OR o.finished_at>$4::timestamptz-interval '30 days') FOR UPDATE OF o`,
    [id, owner, now],
  );
  const all = (
    await db.run<Payment>(
      `SELECT id,change_request_id,kind,status,version,amount,arrived_amount,mismatch_amount,claim_rejected_at,claimed_at,due_at,expired_at,close_reason
    FROM payment_requests WHERE shop_id=$1 AND order_id=$2 ORDER BY id FOR UPDATE`,
      [order.id],
    )
  ).rows;
  const payment = all.find((p) => p.id === id);
  if (!payment) throw new ApiError("not_found");
  if (input.mismatchAmount !== undefined) {
    if (input.mismatchAmount > payment.amount * 10) throw fieldError("/mismatchAmount", "out_of_range");
    if (input.mismatchAmount === payment.amount) throw fieldError("/mismatchAmount", "not_allowed");
  }
  const done = (paymentId: string | null, outcome: "done" | "unchanged" = "done") => ({
    orderId: order.id,
    paymentId,
    outcome,
  });
  if (
    input.result === "arrived" ||
    (input.result === "not_received" &&
      (payment.status === "closed" ||
        (payment.status === "expired" && (order.status === "cancelled" || payment.kind === "difference"))))
  ) {
    if (String(payment.version) !== input.baseRevision) throw new ApiError("version_conflict");
    if (
      input.arrivedAmount !== undefined &&
      input.arrivedAmount + (payment.arrived_amount ?? 0) > Math.min(100_000_000, payment.amount * 10)
    )
      throw fieldError("/arrivedAmount", "out_of_range");

    if (
      input.result === "arrived" &&
      payment.status === "expired" &&
      payment.kind !== "difference" &&
      order.status !== "cancelled"
    )
      throw new ApiError("slot_released");
    if (payment.status !== "closed" && payment.status !== "expired" && payment.status !== "paid")
      throw new ApiError("invalid_state");
    const amount = input.arrivedAmount ?? null;
    const result = await db.found<{ allowed: boolean }>(
      "SELECT public.record_unmatched_payment($1,$2,$3,$4,$5,$6,$7) AS allowed FROM shops WHERE id=$1",
      [order.id, id, payment.version, now, amount, amount === null ? null : await ownerWaitDue(db, now)],
    );
    if (!result.allowed) throw new ApiError("invalid_state");
    return done(null);
  }
  if (input.result === "void") {
    if (payment.kind === "difference") throw new ApiError("invalid_state");
    if (
      ["open", "expired"].includes(payment.status) &&
      ["awaiting_payment", "payment_overdue"].includes(order.status)
    ) {
      const previous = (
        await db.run<{ id: string }>(
          `SELECT v.id FROM payments v JOIN notifications n ON n.shop_id=$1 AND n.order_id=v.order_id
         AND n.event_key='notice:'||v.id::text||':payment_corrected' AND n.kind='payment_corrected'
         WHERE v.shop_id=$1 AND v.order_id=$2 AND v.payment_request_id=$3 AND v.voided_at IS NOT NULL
         AND n.template_key=$4 AND NOT EXISTS (SELECT 1 FROM payments newer JOIN notifications nn ON nn.shop_id=$1 AND nn.order_id=newer.order_id
             AND nn.event_key='notice:'||newer.id::text||':payment_corrected' AND nn.kind='payment_corrected'
           WHERE newer.shop_id=$1 AND newer.order_id=v.order_id AND newer.payment_request_id=v.payment_request_id
             AND newer.voided_at IS NOT NULL AND substring(nn.template_key from '^payment_corrected:v1:([0-9]{1,10})$')::bigint>$5)`,
          [
            order.id,
            id,
            `payment_corrected:v1:${input.baseRevision}`,
            /^\d{1,10}$/.test(input.baseRevision) ? Number(input.baseRevision) : 2147483648,
          ],
        )
      ).rows[0];
      if (previous) return done(previous.id, "unchanged");
    }
    if (String(payment.version) !== input.baseRevision) throw new ApiError("version_conflict");
    const result = await db.found<{ id: string | null }>(
      "SELECT public.void_first_payment($1,$2,$3,$4,$5,$6) AS id FROM shops WHERE id=$1",
      [order.id, id, payment.version, now, input.voidReason],
    );
    if (result.id === null) throw new ApiError("invalid_state");
    if (!(await createPaymentCorrectedNotice(db, order.id, result.id, payment.version, now, { sendEnabled })))
      throw new Error("correction notice unavailable");
    return done(result.id);
  }
  if (payment.kind === "difference")
    return reconcileDifferenceInTransaction(db, order, payment, input, now, sendEnabled);
  if (!["received", "not_received", "mismatch", "resolved"].includes(input.result))
    throw new UnimplementedDecisionError();
  if (payment.status === "closed" || order.status === "cancelled") throw new ApiError("invalid_state");
  if (input.result === "received" || input.result === "mismatch" || input.result === "resolved") {
    const resolution = input.result === "received" ? "exact" : input.resolution;
    if (payment.status === "paid") {
      if (input.result === "mismatch") throw new ApiError("already_decided");
      const row = await db.found<{ id: string; resolution: string }>(
        `SELECT id,resolution FROM payments WHERE shop_id=$1 AND order_id=$2 AND payment_request_id=$3 AND voided_at IS NULL`,
        [order.id, id],
      );
      if (row.resolution !== resolution) throw new ApiError("already_decided");
      return done(row.id, "unchanged");
    }
    if (payment.status === "expired" || order.status === "payment_overdue") throw new ApiError("slot_released");
    if (payment.status === "mismatch" && input.result !== "resolved") {
      if (input.result === "mismatch" && input.mismatchAmount === payment.mismatch_amount)
        return done(null, "unchanged");
      throw new ApiError("already_decided");
    }
    if (
      order.status !== "awaiting_payment" ||
      (input.result === "resolved" ? payment.status !== "mismatch" : !["open", "claimed"].includes(payment.status))
    )
      throw new ApiError("invalid_state");
    if (String(payment.version) !== input.baseRevision) throw new ApiError("version_conflict");
    if (
      input.result === "resolved" &&
      (payment.arrived_amount === null ||
        (resolution === "shortfall_paid"
          ? payment.arrived_amount >= payment.amount
          : payment.arrived_amount <= payment.amount))
    )
      throw fieldError("/resolution", "not_allowed");
    const active = (
      await db.run<{ payment_request_id: string | null; day: string; hold_key: string; status: string }>(
        `SELECT payment_request_id,day::text,hold_key,status FROM slot_holds WHERE shop_id=$1 AND order_id=$2 AND status IN ('held','fixed')`,
        [order.id],
      )
    ).rows;
    if (active.length === 0) throw new ApiError("slot_released");
    const held = active[0];
    if (
      active.length !== 1 ||
      held?.status !== "held" ||
      held.payment_request_id !== id ||
      held.day !== order.pickup_day ||
      held.hold_key !== eventKeys.hold(order.id, id)
    )
      throw new Error("locked order and held slot disagree");
    if (input.result === "mismatch") {
      const result = await db.found<{ allowed: boolean }>(
        "SELECT public.mark_payment_mismatch($1,$2,$3,$4,$5,$6) AS allowed FROM shops WHERE id=$1",
        [order.id, id, payment.version, now, input.mismatchAmount],
      );
      if (!result.allowed) throw new Error("locked payment mismatch rejected");
      const eventTargetId = (await readLatestPaymentVoid(db, order.id, id))?.id ?? id;
      await createPaymentReconciliationTask(db, "payment_mismatch", order.id, id, now, eventTargetId);
      await dropObsoleteNotices(db, order.id);
      if (!(await createPaymentMismatchNotice(db, id, now, { sendEnabled, eventTargetId })))
        throw new Error("mismatch notice unavailable");
      return done(null);
    }
    const result = await db.found<{ id: string | null }>(
      "SELECT public.confirm_first_payment($1,$2,$3,$4,$5,$6) AS id FROM shops WHERE id=$1",
      [order.id, id, payment.version, now, resolution],
    );
    if (result.id === null) throw new Error("locked payment confirmation rejected");
    const slot = await fixPaidOrderSlotInTransaction(db, {
      orderId: order.id,
      paymentRequestId: id,
      now,
      expectedOrderRevision: order.lock_version + 1,
    });
    if (slot.kind !== "unchanged") throw new Error("confirmed slot was not already fixed");
    if (resolution === "excess_returned")
      await createPaymentReconciliationTask(db, "refund_decision", order.id, id, now);
    await dropObsoleteNotices(db, order.id);
    if (!(await createOrderConfirmedNotice(db, order.id, now, { sendEnabled })))
      throw new Error("confirmed notice unavailable");
    return done(result.id);
  }
  if (payment.status === "paid" || payment.status === "mismatch") throw new ApiError("already_decided");
  if (payment.claim_rejected_at !== null && ["open", "expired"].includes(payment.status))
    return done(null, "unchanged");
  if (payment.status !== "claimed" || !["awaiting_payment", "payment_overdue"].includes(order.status))
    throw new ApiError("invalid_state");
  if (String(payment.version) !== input.baseRevision) throw new ApiError("version_conflict");
  if (
    order.status === "payment_overdue" &&
    (payment.expired_at === null ||
      payment.expired_at > now ||
      payment.claimed_at === null ||
      payment.claimed_at < payment.due_at ||
      payment.due_at > now)
  )
    throw new ApiError("invalid_state");
  if (order.status === "payment_overdue") {
    const active = await db.run(
      "SELECT id FROM slot_holds WHERE shop_id=$1 AND order_id=$2 AND status IN ('held','fixed')",
      [order.id],
    );
    if (active.rowCount !== 0) throw new ApiError("invalid_state");
  }
  const result = await db.found<{ allowed: boolean }>(
    "SELECT public.reject_payment_claim($1,$2,$3,$4,$5) AS allowed FROM shops WHERE id=$1",
    [order.id, id, payment.version, now],
  );
  if (!result.allowed) throw new Error("locked payment claim rejection failed");
  if (order.status === "payment_overdue") await ensurePaymentOverdueTask(db, order.id, id, now);
  else if (payment.due_at <= now && !(await expirePaymentInTransaction(db, id, now, order.lock_version)))
    throw new Error("rejected payment expiry failed");
  return done(null);
}

/** API-059/SPEC-043~045: 첫 결제와 달리 차액은 기존 확정 주문의 변경을 반영하거나 변경만 닫는다. */
async function reconcileDifferenceInTransaction(
  db: ShopDb,
  order: Order,
  payment: Payment,
  input: ReconciliationInput,
  now: Date,
  sendEnabled: boolean,
): Promise<ReconciliationOutcome> {
  const changeRequestId = payment.change_request_id;
  if (changeRequestId === null) throw new ApiError("invalid_state");
  const done = (paymentId: string | null, outcome: "done" | "unchanged" = "done"): ReconciliationOutcome => ({
    orderId: order.id,
    paymentId,
    outcome,
    changeRequestId,
  });
  if (order.status === "cancelled" || ["expired", "closed"].includes(payment.status))
    throw new ApiError("invalid_state");
  if (input.result === "not_received" && payment.status === "open" && payment.claim_rejected_at !== null)
    return done(null, "unchanged");
  if (payment.status === "paid") {
    if (input.result !== "received" && input.result !== "resolved") throw new ApiError("already_decided");
    const previous = await db.found<{ id: string; resolution: string }>(
      "SELECT id,resolution FROM payments WHERE shop_id=$1 AND order_id=$2 AND payment_request_id=$3 AND voided_at IS NULL",
      [order.id, payment.id],
    );
    if (previous.resolution !== (input.result === "received" ? "exact" : input.resolution))
      throw new ApiError("already_decided");
    return done(previous.id, "unchanged");
  }
  if (payment.status === "mismatch" && input.result !== "resolved" && input.result !== "close_change") {
    if (input.result === "mismatch" && payment.mismatch_amount === input.mismatchAmount) return done(null, "unchanged");
    throw new ApiError("already_decided");
  }
  if (String(payment.version) !== input.baseRevision) throw new ApiError("version_conflict");
  if (input.result === "resolved" && payment.status !== "mismatch") throw new ApiError("invalid_state");
  if (
    input.result === "resolved" &&
    (payment.arrived_amount === null ||
      (input.resolution === "shortfall_paid"
        ? payment.arrived_amount >= payment.amount
        : payment.arrived_amount <= payment.amount))
  )
    throw fieldError("/resolution", "not_allowed");
  const { result } = await db.found<{ result: { outcome: string; paymentId?: string | null } }>(
    "SELECT public.reconcile_difference_payment($1,$2,$3,$4,$5,$6,$7,$8) AS result FROM shops WHERE id=$1",
    [order.id, payment.id, payment.version, now, input.result, input.mismatchAmount ?? null, input.resolution ?? null],
  );
  if (result.outcome === "invalid_state" || result.outcome === "version_conflict") throw new ApiError(result.outcome);
  if (result.outcome !== "done") throw new Error("invalid difference transition result");
  if (input.result === "mismatch") {
    await createPaymentReconciliationTask(db, "payment_mismatch", order.id, payment.id, now);
    if (!(await createPaymentMismatchNotice(db, payment.id, now, { sendEnabled })))
      throw new Error("difference mismatch notice unavailable");
  }
  if (input.result === "close_change" || input.resolution === "excess_returned")
    await createPaymentReconciliationTask(db, "refund_decision", order.id, payment.id, now);
  return done(result.paymentId ?? null);
}
