/** 결제 안내 또는 마지막 확인 취소마다 업무와 초기 알림의 이벤트 키를 사용한다. */
import { eventKeys, insertOnce } from "./event-keys";
import { ownerWaitDue } from "./owner-wait";
import type { ShopDb } from "./shop-scope";

export async function ensurePaymentOverdueTask(db: ShopDb, orderId: string, paymentId: string, now: Date) {
  const task = await insertOnce(
    db,
    "owner_tasks",
    `INSERT INTO owner_tasks (shop_id, event_key, order_id, payment_request_id, kind, opened_at)
     VALUES ($1, $2, $3, $4, 'payment_overdue', $5)
     ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
    [eventKeys.task("payment_overdue", paymentId), orderId, paymentId, now],
  );
  await insertOnce(
    db,
    "owner_alerts",
    `INSERT INTO owner_alerts (shop_id, event_key, owner_task_id, kind, next_attempt_at, created_at)
     VALUES ($1, $2, $3, 'new_task', $4, $4)
     ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
    [eventKeys.alert("new_task", task.id), task.id, now],
  );
}

export async function createPaymentClaimTask(
  db: ShopDb,
  orderId: string,
  paymentId: string,
  now: Date,
  eventTargetId = paymentId,
) {
  const task = await insertOnce(
    db,
    "owner_tasks",
    `INSERT INTO owner_tasks (shop_id, event_key, order_id, payment_request_id, kind, wait_status, wait_due_at, opened_at)
     VALUES ($1, $2, $3, $4, 'payment_claim', 'waiting', $5, $6)
     ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
    [eventKeys.task("payment_claim", eventTargetId), orderId, paymentId, await ownerWaitDue(db, now), now],
  );
  await insertOnce(
    db,
    "owner_alerts",
    `INSERT INTO owner_alerts (shop_id, event_key, owner_task_id, kind, next_attempt_at, created_at)
     VALUES ($1, $2, $3, 'new_task', $4, $4)
     ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
    [eventKeys.alert("new_task", task.id), task.id, now],
  );
}

/** SPEC-035·047: 정할 일만 남기고 결제 안내의 금액은 A29로 다시 읽는다. */
export async function createPaymentReconciliationTask(
  db: ShopDb,
  kind: "payment_mismatch" | "refund_decision",
  orderId: string,
  paymentId: string,
  now: Date,
  eventTargetId = paymentId,
) {
  const task = await insertOnce(
    db,
    "owner_tasks",
    `INSERT INTO owner_tasks (shop_id, event_key, order_id,payment_request_id,kind,wait_status,wait_due_at,opened_at,detail)
     VALUES ($1, $2, $3,$4,$5,'waiting',$6,$7,$8)
     ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
    [
      eventKeys.task(kind, eventTargetId),
      orderId,
      paymentId,
      kind,
      await ownerWaitDue(db, now),
      now,
      kind === "refund_decision" ? { cause: "over_received" } : null,
    ],
  );
  await insertOnce(
    db,
    "owner_alerts",
    `INSERT INTO owner_alerts (shop_id, event_key, owner_task_id,kind,next_attempt_at,created_at)
     VALUES ($1, $2, $3,'new_task',$4,$4)
     ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
    [eventKeys.alert("new_task", task.id), task.id, now],
  );
}
