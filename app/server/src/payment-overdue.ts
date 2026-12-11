/** TASK-098 / SPEC-037: 실행기와 시연의 공통 업무 트랜잭션. */
import { eventKeys, insertOnce } from "./event-keys";
import type { TransactionHandler } from "./job-runner";
import { ApiError } from "./problem";
import type { ShopDb } from "./shop-scope";
import { expireOrderSlotInTransaction } from "./slot-holds";

/** 실행기가 주문부터 선점한다. 시연도 같은 잠금 순서와 현재 상태 검사를 사용한다. */
export async function expirePaymentInTransaction(db: ShopDb, paymentId: string, now: Date): Promise<boolean> {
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
  const result = await expireOrderSlotInTransaction(db, { orderId: order.id, paymentRequestId: paymentId, now });
  if (result.kind !== "expired") return false;
  if (payment.status === "claimed") {
    const { allowed } = await db.found<{ allowed: boolean }>(
      "SELECT public.close_owner_wait_tasks($1,$2,$3,$4) AS allowed FROM shops WHERE id=$1",
      ["payment_claim", paymentId, now],
    );
    if (!allowed) throw new Error("payment claim closure no longer valid");
  }
  const task = await insertOnce(
    db,
    "owner_tasks",
    `INSERT INTO owner_tasks (shop_id, event_key, order_id, payment_request_id, kind, opened_at)
     VALUES ($1, $2, $3, $4, 'payment_overdue', $5)
     ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
    [eventKeys.task("payment_overdue", paymentId), order.id, paymentId, now],
  );
  await insertOnce(
    db,
    "owner_alerts",
    `INSERT INTO owner_alerts (shop_id, event_key, owner_task_id, kind, next_attempt_at, created_at)
     VALUES ($1, $2, $3, 'new_task', $4, $4)
     ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
    [eventKeys.alert("new_task", task.id), task.id, now],
  );
  return true;
}

export interface OverdueDecision {
  readonly baseRevision: string;
  readonly decision: "wait" | "cancel";
  readonly confirm: readonly ("overbooking" | "closed_day" | "past_cutoff")[];
}

const OWNER_CANCELLATION_TEMPLATE = "cancelled:no_payment:owner:v1";
const AUTOMATIC_CANCELLATION_TEMPLATE = "cancelled:no_payment:v1";

/** 사장님 선택과 픽업 자동 취소는 주문 잠금 뒤 같은 전이와 이벤트 키를 사용한다. */
export async function cancelOverdueOrderInTransaction(
  db: ShopDb,
  orderId: string,
  now: Date,
  choice?: { readonly ownerId: string; readonly input: OverdueDecision },
): Promise<boolean> {
  if (choice && (db.scope.via.kind !== "owner" || db.scope.via.ownerId !== choice.ownerId))
    throw new ApiError("not_found");
  const order = (
    await db.run<{
      status: string;
      lock_version: number;
      pickup_at: Date;
      cancelled_at: Date | null;
      cancel_kind: string | null;
      customer_id: string;
      consultation_id: string;
    }>(
      `SELECT o.status,o.lock_version,o.pickup_at,o.cancelled_at,o.cancel_kind,o.customer_id,o.consultation_id
       FROM orders o JOIN shops s ON s.id=$1
       WHERE o.shop_id=$1 AND o.id=$2 AND ($3::uuid IS NULL OR s.owner_id=$3)
         AND o.personal_data_purged_at IS NULL AND (o.finished_at IS NULL OR o.finished_at>$4::timestamptz-interval '30 days')
       FOR UPDATE OF o`,
      [orderId, choice?.ownerId ?? null, now],
    )
  ).rows[0];
  if (!order) {
    if (choice) throw new ApiError("not_found");
    return false;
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
    // TASK-099에서 연장한다. 유효한 wait 요청도 지금은 요청 키를 소비하거나 상태를 바꾸지 않는다.
    if (choice.input.decision === "wait" || order.status !== "payment_overdue") throw new ApiError("invalid_state");
  } else if (order.status !== "payment_overdue" || order.pickup_at > now) return false;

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

export const paymentOverdueHandler: TransactionHandler = {
  mode: "transaction",
  async run(db, item, { now }) {
    if (item.source === "payment_due") await expirePaymentInTransaction(db, item.id, now);
    else if (item.source === "payment_overdue_pickup") await cancelOverdueOrderInTransaction(db, item.id, now);
    else throw new Error("unexpected payment overdue source");
  },
};
