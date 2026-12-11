import { eventKeys, insertOnce } from "./event-keys";
import { ownerWaitDue } from "./owner-wait";
import type { ShopDb } from "./shop-scope";

export interface CollectingIssue {
  readonly details_id: string;
  readonly order_id: string | null;
  readonly photo_count: number;
  readonly health_concern: boolean;
}

export async function readCollectingIssue(db: ShopDb, customerId: string, consultationId: string) {
  return (await db.run<CollectingIssue>("SELECT * FROM read_collecting_issue($1,$2,$3)", [customerId, consultationId]))
    .rows[0];
}

export async function createIssueTask(db: ShopDb, reportId: string, late: boolean, now: Date, notify: boolean) {
  const task = await insertOnce(
    db,
    "owner_tasks",
    `INSERT INTO owner_tasks (shop_id, event_key,issue_report_id,kind,wait_status,wait_due_at,opened_at,detail)
     VALUES ($1, $2,$3,'issue_report','waiting',$4,$5,$6::jsonb)
     ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
    [
      eventKeys.task("issue_report", reportId),
      reportId,
      notify ? await ownerWaitDue(db, now) : now,
      now,
      JSON.stringify({ late }),
    ],
  );
  if (notify)
    await insertOnce(
      db,
      "owner_alerts",
      `INSERT INTO owner_alerts (shop_id, event_key,owner_task_id,kind,next_attempt_at,created_at)
       VALUES ($1, $2,$3,'new_task',$4,$4) ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
      [eventKeys.alert("new_task", task.id), task.id, now],
    );
}
