/** TASK-098·099 / SPEC-037·038: 기한 처리와 사장님 결정의 공통 업무 트랜잭션. */
import { lockCalendarDate, type ReissueConfirmation, reissueConfirmationsAfterLock } from "./calendar";
import { createPaymentRequestNotice } from "./customer-notice-store";
import { eventKeys, insertOnce } from "./event-keys";
import type { TransactionHandler } from "./job-runner";
import { orderCutoffAt, paymentDueCapAt } from "./order-payment-deadline";
import { createPaymentClaimTask, ensurePaymentOverdueTask } from "./payment-owner-tasks";
import { ApiError } from "./problem";
import type { ShopDb } from "./shop-scope";
import { expireOrderSlotInTransaction, holdOrderSlotInTransaction } from "./slot-holds";

/** 실행기가 주문부터 선점한다. 시연도 같은 잠금 순서와 현재 상태 검사를 사용한다. */
export async function expirePaymentInTransaction(
  db: ShopDb,
  paymentId: string,
  now: Date,
  expectedOrderRevision?: number,
): Promise<boolean> {
  const order = (
    await db.run<{ id: string }>(
      `SELECT o.id FROM orders o JOIN payment_requests p ON p.shop_id=$1 AND p.order_id=o.id
       WHERE o.shop_id=$1 AND p.id=$2 AND o.status IN ('awaiting_payment','payment_overdue')
         AND o.personal_data_purged_at IS NULL AND p.kind<>'difference'
         AND ((p.status='open' AND p.due_at<=$3) OR (p.status='claimed' AND p.due_cap_at<=$3))
       FOR UPDATE OF o SKIP LOCKED`,
      [paymentId, now],
    )
  ).rows[0];
  if (!order) return false;
  const payment = (
    await db.run<{ status: string }>(
      `SELECT status FROM payment_requests WHERE shop_id=$1 AND id=$2 AND order_id=$3 AND kind<>'difference'
       AND ((status='open' AND due_at<=$4) OR (status='claimed' AND due_cap_at<=$4)) FOR UPDATE SKIP LOCKED`,
      [paymentId, order.id, now],
    )
  ).rows[0];
  if (!payment) return false;
  const result = await expireOrderSlotInTransaction(db, {
    orderId: order.id,
    paymentRequestId: paymentId,
    now,
    ...(expectedOrderRevision === undefined ? {} : { expectedOrderRevision }),
  });
  if (result.kind !== "expired") return false;
  if (payment.status === "claimed") {
    const { allowed } = await db.found<{ allowed: boolean }>(
      "SELECT public.close_owner_wait_tasks($1,$2,$3,$4) AS allowed FROM shops WHERE id=$1",
      ["payment_claim", paymentId, now],
    );
    if (!allowed) throw new Error("payment claim closure no longer valid");
  }
  await ensurePaymentOverdueTask(db, order.id, paymentId, now);
  return true;
}

export interface OverdueDecision {
  readonly baseRevision: string;
  readonly decision: "wait" | "cancel";
  readonly confirm: readonly ReissueConfirmation[];
}

const OWNER_CANCELLATION_TEMPLATE = "cancelled:no_payment:owner:v1";
const AUTOMATIC_CANCELLATION_TEMPLATE = "cancelled:no_payment:v1";

type OwnerChoice = { readonly ownerId: string; readonly input: OverdueDecision };

/** 연장과 취소·픽업 자동 취소가 같은 주문 잠금과 상태/버전 판정을 사용한다. */
async function lockOverdueOrder(db: ShopDb, orderId: string, now: Date, choice?: OwnerChoice) {
  if (choice && (db.scope.via.kind !== "owner" || db.scope.via.ownerId !== choice.ownerId))
    throw new ApiError("not_found");
  const order = (
    await db.run<{
      status: string;
      lock_version: number;
      pickup_at: Date;
      pickup_day: string;
      time_zone: string;
      confirmed_payment_id: string | null;
      remake_of_order_id: string | null;
      finished_at: Date | null;
      cancelled_at: Date | null;
      cancel_kind: string | null;
      customer_id: string;
      consultation_id: string;
    }>(
      `SELECT o.status,o.lock_version,o.pickup_at,o.pickup_day::text,s.time_zone,o.confirmed_payment_id,
         o.remake_of_order_id,o.finished_at,o.cancelled_at,o.cancel_kind,o.customer_id,o.consultation_id
       FROM orders o JOIN shops s ON s.id=$1
       WHERE o.shop_id=$1 AND o.id=$2 AND ($3::uuid IS NULL OR s.owner_id=$3)
         AND o.personal_data_purged_at IS NULL AND (o.finished_at IS NULL OR o.finished_at>$4::timestamptz-interval '30 days')
       FOR UPDATE OF o`,
      [orderId, choice?.ownerId ?? null, now],
    )
  ).rows[0];
  if (!order) {
    if (choice) throw new ApiError("not_found");
    return null;
  }
  if (choice) {
    if (order.status === "cancelled" && order.cancel_kind === "no_payment") {
      // 픽업 뒤에도 사장님이 취소할 수 있으므로 시각만으로 자동 취소와 구분할 수 없다.
      const ownerCancelled = await db.run(
        "SELECT id FROM notifications WHERE shop_id=$1 AND order_id=$2 AND event_key=$3 AND kind='cancelled' AND template_key=$4",
        [orderId, eventKeys.notice(orderId, "cancelled"), OWNER_CANCELLATION_TEMPLATE],
      );
      throw new ApiError(
        ownerCancelled.rowCount !== 0 || (order.cancelled_at !== null && order.cancelled_at < order.pickup_at)
          ? "already_decided"
          : "invalid_state",
      );
    }
    if (["confirmed", "received", "no_pickup"].includes(order.status)) throw new ApiError("version_conflict");
    if (String(order.lock_version) !== choice.input.baseRevision) throw new ApiError("version_conflict");
    if (order.status !== "payment_overdue") throw new ApiError("invalid_state");
    if (choice.input.decision === "wait" && order.pickup_at <= now) throw new ApiError("invalid_state");
  } else if (order.status !== "payment_overdue" || order.pickup_at > now) return null;
  return order;
}

/** 사장님 선택과 픽업 자동 취소는 주문 잠금 뒤 같은 전이와 이벤트 키를 사용한다. */
export async function cancelOverdueOrderInTransaction(
  db: ShopDb,
  orderId: string,
  now: Date,
  choice?: OwnerChoice,
): Promise<boolean> {
  if (choice && choice.input.decision !== "cancel") throw new ApiError("invalid_state");
  const order = await lockOverdueOrder(db, orderId, now, choice);
  if (!order) return false;
  const { allowed } = await db.found<{ allowed: boolean }>(
    "SELECT public.cancel_unpaid_overdue_order($1,$2,$3) AS allowed FROM shops WHERE id=$1",
    [orderId, now],
  );
  if (!allowed) {
    if (choice) throw new ApiError("version_conflict");
    return false;
  }
  // 무료 MVP: 손님에게는 취소 결과만 다음 대화에서 한 번 전달한다.
  await insertOnce(
    db,
    "notifications",
    `INSERT INTO notifications (shop_id, event_key, customer_id, consultation_id, order_id, kind, template_key, body, status, created_at)
     VALUES ($1, $2, $3, $4, $5, 'cancelled', $6, '결제 기한이 지나 주문이 취소됐어요', 'deferred', $7)
     ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
    [
      eventKeys.notice(orderId, "cancelled"),
      order.customer_id,
      order.consultation_id,
      orderId,
      choice ? OWNER_CANCELLATION_TEMPLATE : AUTOMATIC_CANCELLATION_TEMPLATE,
      now,
    ],
  );
  return true;
}

/** TASK-099/SPEC-038: 미거절 확인 요청은 새 안내·자리와 한 트랜잭션에서 이관한다. */
export async function reissueOverdueOrderInTransaction(
  db: ShopDb,
  orderId: string,
  now: Date,
  choice: OwnerChoice,
  sendEnabled = false,
): Promise<string> {
  if (choice.input.decision !== "wait") throw new ApiError("invalid_state");
  const order = await lockOverdueOrder(db, orderId, now, choice);
  if (!order || order.confirmed_payment_id !== null || order.remake_of_order_id !== null || order.finished_at !== null)
    throw new ApiError("invalid_state");
  // 주문 잠금 아래 최근 일반 결제 안내만 대상. 기한 전 확인 요청과 차액에는 손대지 않는다.
  const old = (
    await db.run<{
      id: string;
      status: string;
      amount: number;
      requested_amount: number | null;
      needs_amount_confirm: boolean;
      amount_confirmed_at: Date | null;
      expired_at: Date | null;
      due_at: Date;
      due_cap_at: Date;
      claimed_at: Date | null;
      claim_rejected_at: Date | null;
      arrived_amount: number | null;
      depositor_name: string | null;
      claim_answered_by_void: boolean;
    }>(
      `SELECT p.id,p.status,p.amount,p.requested_amount,p.needs_amount_confirm,p.amount_confirmed_at,p.expired_at,
         p.due_at,p.due_cap_at,p.claimed_at,p.claim_rejected_at,p.arrived_amount,p.depositor_name,
         EXISTS (SELECT 1 FROM payments v WHERE v.shop_id=$1 AND v.order_id=p.order_id AND v.payment_request_id=p.id AND v.voided_at>=p.claimed_at) AS claim_answered_by_void
       FROM payment_requests p WHERE p.shop_id=$1 AND p.order_id=$2 AND p.kind<>'difference'
       ORDER BY p.issued_at DESC,p.id DESC LIMIT 1 FOR UPDATE`,
      [orderId],
    )
  ).rows[0];
  if (!old || old.expired_at === null || old.expired_at > now || old.arrived_amount !== null)
    throw new ApiError("invalid_state");
  if (old.claimed_at !== null && old.claimed_at > now) throw new ApiError("invalid_state");
  const transfer = old.claimed_at !== null && old.claim_rejected_at === null && !old.claim_answered_by_void;
  if (
    old.status !== "expired" &&
    !(old.status === "claimed" && transfer && old.claimed_at !== null && old.claimed_at >= old.due_at)
  )
    throw new ApiError("invalid_state");
  if (
    transfer &&
    (old.depositor_name === null ||
      (old.needs_amount_confirm && old.amount_confirmed_at === null) ||
      (old.claimed_at !== null && old.claimed_at < old.due_at && old.expired_at < old.due_cap_at))
  )
    throw new ApiError("invalid_state");
  // 모든 기존 결제 안내의 상태를 날짜 잠금 전에 확인한다.
  const otherLive = await db.run(
    "SELECT id FROM payment_requests WHERE shop_id=$1 AND order_id=$2 AND id<>$3 AND status IN ('open','claimed','mismatch','paid') FOR UPDATE",
    [orderId, old.id],
  );
  if (otherLive.rowCount !== 0) throw new ApiError("invalid_state");
  await lockCalendarDate(db, order.pickup_day);
  const cutoff = await orderCutoffAt(db, order.pickup_day, order.time_zone);
  const cap = paymentDueCapAt(cutoff, order.pickup_at, now);
  const missing = (await reissueConfirmationsAfterLock(db, order.pickup_day, now)).filter(
    (kind) => !choice.input.confirm.includes(kind),
  );
  if (missing.length)
    throw new ApiError("confirmation_required", { confirm: missing.map((kind) => ({ kind, day: order.pickup_day })) });

  // API-025와 같은 가게 행을 잠가 계좌 교체 직후에도 현재 계좌를 읽는다.
  await db.found("SELECT id FROM shops WHERE id=$1 FOR SHARE");
  const account = await db.found<{ id: string; card_payment_url: string | null }>(
    "SELECT id,card_payment_url FROM payment_accounts WHERE shop_id=$1 AND retired_at IS NULL FOR SHARE",
  );
  const needsAmountConfirm = old.needs_amount_confirm && old.amount_confirmed_at === null;
  if (transfer) {
    const closed = await db.run(
      `UPDATE payment_requests SET status='closed',closed_at=$3,close_reason='superseded',version=version+1
       WHERE shop_id=$1 AND id=$2 AND status IN ('claimed','expired') AND claim_rejected_at IS NULL AND arrived_amount IS NULL`,
      [old.id, now],
    );
    if (closed.rowCount !== 1) throw new Error("old claim changed after lock");
  }
  const payment = await db.found<{ id: string }>(
    `INSERT INTO payment_requests(shop_id,order_id,kind,event_key,amount,requested_amount,needs_amount_confirm,
    payment_account_id,card_payment_url,issued_at,due_at,due_cap_at)
    VALUES($1,$2,'reissue',$3,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING id`,
    [
      orderId,
      eventKeys.pay(old.id, "reissue"),
      old.amount,
      old.requested_amount,
      needsAmountConfirm,
      account.id,
      account.card_payment_url,
      now,
      cap,
    ],
  );
  if (transfer) {
    const carried = await db.run(
      "UPDATE payment_requests SET status='claimed',claimed_at=$3,depositor_name=$4 WHERE shop_id=$1 AND id=$2 AND status='open'",
      [payment.id, now, old.depositor_name],
    );
    if (carried.rowCount !== 1) throw new Error("new payment claim unavailable");
  }
  const hold = await holdOrderSlotInTransaction(db, {
    orderId,
    paymentRequestId: payment.id,
    now,
    expectedOrderRevision: order.lock_version,
    ownerConfirmed: choice.input.confirm.length > 0,
    ownerConfirmationKinds: choice.input.confirm,
  });
  if (hold.kind === "confirmation_required" && hold.confirmations?.length)
    throw new ApiError("confirmation_required", {
      confirm: hold.confirmations.map((kind) => ({ kind, day: order.pickup_day })),
    });
  if (hold.kind !== "held") throw new Error("reissued payment slot unavailable");
  const updated = await db.run(
    `UPDATE orders SET status='awaiting_payment',updated_at=$3,lock_version=lock_version+1
     WHERE shop_id=$1 AND id=$2 AND status='payment_overdue' AND lock_version=$4`,
    [orderId, now, order.lock_version],
  );
  if (updated.rowCount !== 1) throw new Error("overdue order changed after lock");
  const { allowed } = await db.found<{ allowed: boolean }>(
    "SELECT public.close_reissued_payment_overdue_task($1,$2,$3,$4,$5) AS allowed FROM shops WHERE id=$1",
    [orderId, old.id, payment.id, now],
  );
  if (!allowed) throw new Error("overdue task transition failed");
  if (transfer) await createPaymentClaimTask(db, orderId, payment.id, now);
  if (!(await createPaymentRequestNotice(db, payment.id, now, { sendEnabled })))
    throw new Error("reissued payment notice unavailable");
  return payment.id;
}

export const paymentOverdueHandler: TransactionHandler = {
  mode: "transaction",
  async run(db, item, { now }) {
    if (item.source === "payment_due") await expirePaymentInTransaction(db, item.id, now);
    else if (item.source === "payment_overdue_pickup") await cancelOverdueOrderInTransaction(db, item.id, now);
    else throw new Error("unexpected payment overdue source");
  },
};

/** SPEC-044: 차액 마감은 원래 확정 주문을 취소하거나 그 자리를 풀지 않는다. */
export const differenceDueHandler: TransactionHandler = {
  mode: "transaction",
  async run(db, item, { now }) {
    if (item.source !== "difference_due" && item.source !== "difference_claim_cap")
      throw new Error("unexpected difference due source");
    await db.found<{ allowed: boolean }>(
      "SELECT public.expire_difference_payment($1,$2,$3) AS allowed FROM shops WHERE id=$1",
      [item.id, now],
    );
  },
};
