import { eventKeys, insertOnce } from "./event-keys";
import type { TransactionHandler } from "./job-runner";
import { DELAY_NOTICE_TEXT, NO_ANSWER_TEXT } from "./kakao-customer-notice-message";
import {
  CHANGE_WAIT_END_SQL,
  OWNER_WAIT_ACTIVE_SQL,
  OWNER_WAIT_DELAY_TEMPLATE,
  OWNER_WAIT_END_SQL,
  OWNER_WAIT_SUBJECT_SQL,
  type OwnerWaitClosureKind,
} from "./owner-wait-subject";
import type { ShopDb } from "./shop-scope";
import { expireOrderSlotInTransaction } from "./slot-holds";

interface Recipient {
  customer_id: string;
  consultation_id: string;
  order_id: string | null;
}
interface WaitingSubject extends Recipient {
  kind: string;
  active: boolean | null;
  ends_at: Date | null;
  handoff_id: string | null;
  answered_at: Date | null;
}

async function notice(
  db: ShopDb,
  recipient: Recipient,
  subjectId: string,
  now: Date,
  target?: keyof typeof NO_ANSWER_TEXT,
) {
  const kind = target === undefined ? "delay_notice" : "no_answer_closed";
  // 무료 MVP의 발신 설정에 맞춰 다음 대화에서 전달한다.
  await insertOnce(
    db,
    "notifications",
    `INSERT INTO notifications (shop_id, event_key, customer_id, consultation_id, order_id, kind, template_key, body, status, created_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'deferred', $9)
      ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
    [
      eventKeys.notice(subjectId, kind),
      recipient.customer_id,
      recipient.consultation_id,
      recipient.order_id,
      kind,
      target === undefined ? OWNER_WAIT_DELAY_TEMPLATE : `no_answer_closed:${target}:v1`,
      target === undefined ? DELAY_NOTICE_TEXT : NO_ANSWER_TEXT[target],
      now,
    ],
  );
}

async function markLate(db: ShopDb, taskId: string, now: Date, closureKinds: readonly OwnerWaitClosureKind[]) {
  const subject = (
    await db.run<WaitingSubject>(
      `SELECT wait_consultation.customer_id,wait_consultation.id AS consultation_id,CASE WHEN wait_order.customer_id=wait_consultation.customer_id THEN wait_order.id END AS order_id,
       wait_task.kind, (${OWNER_WAIT_ACTIVE_SQL}) AS active, (${OWNER_WAIT_END_SQL}) AS ends_at,
       wait_handoff.id AS handoff_id,wait_handoff.answered_at
       ${OWNER_WAIT_SUBJECT_SQL} AND wait_task.id=$2`,
      [taskId],
    )
  ).rows[0];
  if (!subject?.active) {
    if (subject?.handoff_id && subject.answered_at) await closeWaitTasks(db, "handoff", subject.handoff_id, now);
    return;
  }
  // 어떤 소스가 먼저 실행되어도 닫는 시각에는 지연 안내를 만들지 않는다.
  if (closureKinds.some((kind) => kind === subject.kind) && subject.ends_at !== null && subject.ends_at <= now) return;
  // 답변·새 질문·개인정보 삭제가 손님/상담/인계를 먼저 잠갔다면 할 일을 잡은 채 기다리지 않는다.
  if (subject.handoff_id !== null && !(await lockHandoffRecipient(db, subject.handoff_id))) return;
  // 닫힘 처리가 주문을 잡고 할 일을 기다릴 수 있으므로 안내의 외래 키 잠금은 기다리지 않는다.
  if (subject.order_id !== null) {
    const locked = await db.run("SELECT id FROM orders WHERE shop_id=$1 AND id=$2 FOR KEY SHARE SKIP LOCKED", [
      subject.order_id,
    ]);
    if (locked.rowCount === 0) return;
  }
  if (subject.kind === "payment_claim") {
    const recipient = await db.run(
      `SELECT c.id FROM consultations c JOIN customers u ON u.shop_id=$1 AND u.id=c.customer_id
       WHERE c.shop_id=$1 AND c.id=$2 AND u.id=$3 FOR KEY SHARE OF c,u SKIP LOCKED`,
      [subject.consultation_id, subject.customer_id],
    );
    if (recipient.rowCount !== 1) return;
    // 주문·수신자 잠금을 얻기 전 처리된 건은 이전 상태로 지연 안내를 만들지 않는다.
    const current = await db.run(
      `SELECT wait_task.id ${OWNER_WAIT_SUBJECT_SQL}
       AND wait_task.id=$2 AND (${OWNER_WAIT_ACTIVE_SQL}) AND coalesce((${OWNER_WAIT_END_SQL})>$3,true)`,
      [taskId, now],
    );
    if (current.rowCount !== 1) return;
  }
  await notice(db, subject, taskId, now);
  await insertOnce(
    db,
    "owner_alerts",
    `INSERT INTO owner_alerts (shop_id, event_key, owner_task_id, kind, next_attempt_at, created_at)
      VALUES ($1, $2, $3, 'task_realert', $4, $4)
      ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
    [eventKeys.alert("task_realert", taskId), taskId, now],
  );
  await db.run(
    `UPDATE owner_tasks SET wait_status='late',late_notice_at=coalesce(late_notice_at,$3),realerted_at=coalesce(realerted_at,$3)
     WHERE shop_id=$1 AND id=$2 AND wait_status='waiting'`,
    [taskId, now],
  );
}

async function closeWaitTasks(
  db: ShopDb,
  kind: "handoff" | "custom_order" | "change_request" | "payment_claim",
  id: string,
  at: Date,
) {
  const outcome = await db.found<{ allowed: boolean }>(
    "SELECT public.close_owner_wait_tasks($1,$2,$3,$4) AS allowed FROM shops WHERE id=$1",
    [kind, id, at],
  );
  if (!outcome.allowed) throw new Error("owner wait transition no longer valid");
}

/** API-042는 손님 → 상담 → 인계 순으로 잠근다. 실행기는 인계 또는 할 일을 먼저
 * 선점하므로 역순 잠금을 기다리지 않는다. 실제 업무 트랜잭션과의 교착을 방지한다. */
async function lockHandoffRecipient(db: ShopDb, id: string) {
  return (
    await db.run<Recipient & { status: string }>(
      `SELECT c.customer_id,c.id AS consultation_id,NULL::uuid AS order_id,c.status
       FROM handoffs h
       JOIN consultations c ON c.shop_id=$1 AND c.id=h.consultation_id
       JOIN customers u ON u.shop_id=$1 AND u.id=c.customer_id
       WHERE h.shop_id=$1 AND h.id=$2 AND h.status='open'
       FOR KEY SHARE OF h,c,u SKIP LOCKED`,
      [id],
    )
  ).rows[0];
}

async function closeHandoff(db: ShopDb, id: string, now: Date) {
  const recipient = await lockHandoffRecipient(db, id);
  if (!recipient) return;
  await closeWaitTasks(db, "handoff", id, now);
  if (recipient.status !== "deleted") await notice(db, recipient, id, now, "handoff");
}

async function orderRecipient(db: ShopDb, orderId: string) {
  return (
    await db.run<Recipient>(
      `SELECT o.customer_id,o.consultation_id,o.id AS order_id FROM orders o
       JOIN consultations c ON c.shop_id=$1 AND c.id=o.consultation_id AND c.customer_id=o.customer_id
       WHERE o.shop_id=$1 AND o.id=$2 AND c.status<>'deleted' AND o.personal_data_purged_at IS NULL`,
      [orderId],
    )
  ).rows[0];
}

async function closeCustomOrder(db: ShopDb, id: string, now: Date) {
  await closeWaitTasks(db, "custom_order", id, now);
  const recipient = await orderRecipient(db, id);
  if (recipient) await notice(db, recipient, id, now, "custom");
}

async function closeChange(db: ShopDb, id: string, now: Date) {
  // 변경 응답 경로가 주문을 먼저 잡았으면 그 트랜잭션의 결과를 다음 실행에서 확인한다.
  const order = (
    await db.run<{ id: string }>(
      `SELECT wait_order.id FROM orders wait_order JOIN change_requests wait_change ON wait_change.shop_id=$1 AND wait_change.order_id=wait_order.id
       JOIN operating_rules wait_rules ON wait_rules.shop_id=$1 AND wait_rules.id=wait_order.operating_rules_id
       WHERE wait_order.shop_id=$1 AND wait_change.id=$2 AND wait_order.status='confirmed' AND (${CHANGE_WAIT_END_SQL})<=$3
       FOR UPDATE OF wait_order SKIP LOCKED`,
      [id, now],
    )
  ).rows[0];
  if (!order) return;
  const changed = await db.run(
    `UPDATE change_requests SET status='closed_no_answer',closed_at=$3,lock_version=lock_version+1
     WHERE shop_id=$1 AND id=$2 AND status='requested' AND decided_at IS NULL`,
    [id, now],
  );
  if (changed.rowCount === 0) return;
  await closeWaitTasks(db, "change_request", id, now);
  const recipient = await orderRecipient(db, order.id);
  if (recipient) await notice(db, recipient, id, now, "change");
}

async function closePaymentClaim(db: ShopDb, id: string, now: Date) {
  // 결제 확인 경로는 주문부터 잠근다. 실행기가 이미 결제 안내를 잡았으므로 주문 잠금을 기다리지 않는다.
  const order = (
    await db.run<{ id: string }>(
      `SELECT o.id FROM orders o JOIN payment_requests p ON p.shop_id=$1 AND p.order_id=o.id
       WHERE o.shop_id=$1 AND p.id=$2 AND o.status IN ('awaiting_payment','payment_overdue') AND o.personal_data_purged_at IS NULL
       FOR UPDATE OF o SKIP LOCKED`,
      [id],
    )
  ).rows[0];
  if (!order) return;
  const result = await expireOrderSlotInTransaction(db, { orderId: order.id, paymentRequestId: id, now });
  if (result.kind !== "expired") return;
  await closeWaitTasks(db, "payment_claim", id, now);
  const task = await insertOnce(
    db,
    "owner_tasks",
    `INSERT INTO owner_tasks (shop_id, event_key, order_id, payment_request_id, kind, opened_at)
     VALUES ($1, $2, $3, $4, 'payment_overdue', $5)
     ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
    [eventKeys.task("payment_overdue", id), order.id, id, now],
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

export function createOwnerWaitHandler(closureKinds: readonly OwnerWaitClosureKind[]): TransactionHandler {
  return {
    mode: "transaction",
    async run(db, item, { now }) {
      if (item.source === "owner_task_wait") return markLate(db, item.id, now, closureKinds);
      switch (item.source) {
        case "handoff_open":
          if (closureKinds.includes("handoff")) return closeHandoff(db, item.id, now);
          return;
        case "custom_order_wait_end":
          if (closureKinds.includes("custom_order")) return closeCustomOrder(db, item.id, now);
          return;
        case "change_wait_end":
          if (closureKinds.includes("change_request")) return closeChange(db, item.id, now);
          return;
        case "payment_claim_cap":
          if (closureKinds.includes("payment_claim")) return closePaymentClaim(db, item.id, now);
          return;
        default:
          throw new Error("unexpected owner wait source");
      }
    },
  };
}
