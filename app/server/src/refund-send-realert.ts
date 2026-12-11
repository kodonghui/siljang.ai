import { eventKeys, insertOnce } from "./event-keys";
import type { TransactionHandler } from "./job-runner";

export const REFUND_SEND_WAIT_MS = 24 * 60 * 60 * 1000;

/** TASK-123: 할 일을 선점한 뒤 주문을 기다리지 않는다. 보냄/삭제가 주문을 먼저 잠글 수 있다. */
export const refundSendRealertHandler: TransactionHandler = {
  mode: "transaction",
  async run(db, item, { now }) {
    const locked = await db.run(
      `SELECT o.id FROM owner_tasks t JOIN refunds f ON f.shop_id=$1 AND f.id=t.refund_id
       JOIN orders o ON o.shop_id=$1 AND o.id=f.order_id
       WHERE t.shop_id=$1 AND t.id=$2 AND t.kind='refund_send' AND t.order_id=o.id AND t.closed_at IS NULL
         AND t.realerted_at IS NULL AND f.amount>0 AND f.sent_at IS NULL
         AND o.personal_data_purged_at IS NULL AND f.decided_at<=$3
       FOR UPDATE OF o SKIP LOCKED`,
      [item.id, new Date(+now - REFUND_SEND_WAIT_MS)],
    );
    if (!locked.rowCount) return;
    await insertOnce(
      db,
      "owner_alerts",
      `INSERT INTO owner_alerts (shop_id, event_key, owner_task_id, kind, next_attempt_at, created_at)
       VALUES ($1, $2, $3, 'task_realert', $4, $4) ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
      [eventKeys.alert("task_realert", item.id), item.id, now],
    );
    await db.run(
      "UPDATE owner_tasks SET realerted_at=$3 WHERE shop_id=$1 AND id=$2 AND closed_at IS NULL AND realerted_at IS NULL",
      [item.id, now],
    );
  },
};
