import { createDayBeforeNotice } from "./day-before-notice";
import { sqlStateOf } from "./db";
import {
  DEMO_AI_PENDING_DETAIL,
  DEMO_AI_RESET_DETAIL,
  DEMO_BOT_ID,
  DEMO_CHANNEL_ID,
  DEMO_CONTACT_EMAIL,
  DEMO_KAKAO_ACCOUNT_ID,
  DEMO_OWNER_ID,
  DEMO_SHOP_ID,
  demoResetPrecheckDetail,
} from "./demo-config";
import { DUE_SOURCES } from "./due-sources";
import { eventKeys } from "./event-keys";
import { demoAiPending } from "./operator-demo-ai";
import { ApiError } from "./problem";
import type { ShopDb } from "./shop-scope";

export type Job = "day_before_notice" | "payment_due";

export async function active(db: ShopDb, operatorId: string) {
  // The routine checks the fixed fixture identity even before the shop has been seeded.
  const result = await db.run<{ active: boolean }>(
    "SELECT public.operator_demo_lock($2) AS active FROM (SELECT $1::uuid AS id) demo WHERE demo.id=$1",
    [operatorId],
  );
  return result.rows[0]?.active === true;
}

export async function readActive(db: ShopDb, operatorId: string): Promise<boolean> {
  const state = await db.found<{ operator_enabled: boolean; valid_anchor: boolean; active: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM operators WHERE id=$2 AND disabled_at IS NULL AND mfa_enrolled_at IS NOT NULL)
         AS operator_enabled,
       NOT EXISTS (SELECT 1 FROM shops WHERE id=$1)
       OR EXISTS (
         SELECT 1 FROM shops s JOIN owners o ON o.id=s.owner_id
         WHERE s.id=$1 AND o.id=$5 AND o.kakao_account_id=$6 AND s.contact_email=$7
       ) AS valid_anchor,
       EXISTS (SELECT 1 FROM kakao_channels WHERE shop_id=$1 AND id=$3 AND bot_id=$4 AND status='linked') AS active`,
    [operatorId, DEMO_CHANNEL_ID, DEMO_BOT_ID, DEMO_OWNER_ID, DEMO_KAKAO_ACCOUNT_ID, DEMO_CONTACT_EMAIL],
  );
  if (!state.operator_enabled) throw new ApiError("unauthenticated");
  if (!state.valid_anchor) throw new ApiError("internal");
  return state.active;
}

export async function snapshot(db: ShopDb, seeded: boolean) {
  if (!seeded) return { seeded, shopId: null, orders: [], deposits: [] };
  const orders = await db.run<{
    order_no: string;
    status: string;
    pickup_day: string;
    payment_request_id: string;
    payment_status: string;
    amount: number;
    has_pickup_notice: boolean;
  }>(
    `SELECT o.order_no, o.status, o.pickup_day, p.id AS payment_request_id, p.status AS payment_status, p.amount,
       EXISTS(SELECT 1 FROM notifications n WHERE n.shop_id=$1 AND n.order_id=o.id AND n.kind='day_before')
         AS has_pickup_notice
     FROM orders o JOIN payment_requests p ON p.shop_id=$1 AND p.order_id=o.id AND p.kind='first'
     WHERE o.shop_id=$1 ORDER BY o.order_no LIMIT 50`,
  );
  const deposits = await db.run<{ id: string; order_no: string; amount: number; received_at: Date }>(
    `SELECT d.id, o.order_no, d.amount, d.received_at
       FROM operator_demo_deposits d JOIN payment_requests p ON p.shop_id=$1 AND p.id=d.payment_request_id
       JOIN orders o ON o.shop_id=$1 AND o.id=p.order_id
       WHERE d.shop_id=$1 ORDER BY d.received_at DESC, d.id LIMIT 20`,
  );
  return {
    seeded,
    shopId: DEMO_SHOP_ID,
    orders: orders.rows.map((row) => ({
      orderNo: row.order_no,
      status: row.status,
      pickupDay: row.pickup_day,
      paymentRequestId: row.payment_request_id,
      paymentStatus: row.payment_status,
      amount: row.amount,
      hasPickupNotice: row.has_pickup_notice,
    })),
    deposits: deposits.rows.map((row) => ({
      id: row.id,
      orderNo: row.order_no,
      amount: row.amount,
      receivedAt: row.received_at,
    })),
  };
}

export async function runJob(db: ShopDb, job: Job, now: Date) {
  if (job === "day_before_notice") {
    const row = (
      await db.run<{ id: string; at: Date }>(
        `SELECT id, ((pickup_day - 1) + time '18:00') AT TIME ZONE 'Asia/Seoul' AS at
       FROM orders WHERE shop_id=$1 AND order_no='DEMO0002'`,
      )
    ).rows[0];
    return { job, changed: row !== undefined && (await createDayBeforeNotice(db, row.id, row.at)) ? 1 : 0 };
  }

  return { job, changed: await expireDemoPayments(db, now) };
}

async function expireDemoPayments(db: ShopDb, now: Date): Promise<number> {
  if (db.scope.shopId !== DEMO_SHOP_ID) throw new ApiError("not_found");
  const due = await db.run<{ id: string; order_id: string }>(
    `SELECT p.id, p.order_id FROM payment_requests p
       JOIN orders o ON o.shop_id=$1 AND o.id=p.order_id
       WHERE p.shop_id=$1 AND p.status='open' AND p.kind<>'difference' AND p.due_at<=$2
         AND o.status='awaiting_payment'
       ORDER BY p.due_at,p.id LIMIT 20`,
    [now],
  );
  let changed = 0;
  for (const item of due.rows) {
    const order = await db.run(
      "SELECT id FROM orders WHERE shop_id=$1 AND id=$2 AND status='awaiting_payment' FOR UPDATE SKIP LOCKED",
      [item.order_id],
    );
    if (order.rowCount !== 1 || (await db.run(DUE_SOURCES.payment_due.claim, [item.id, now])).rowCount !== 1) continue;
    await db.run(
      `UPDATE payment_requests SET status='expired',expired_at=$3,version=version+1
       WHERE shop_id=$1 AND id=$2`,
      [item.id, now],
    );
    await db.run(`UPDATE orders SET status='payment_overdue',lock_version=lock_version+1 WHERE shop_id=$1 AND id=$2`, [
      item.order_id,
    ]);
    await db.run(
      `UPDATE slot_holds SET status='released',released_at=$4,release_reason='payment_overdue'
       WHERE shop_id=$1 AND order_id=$2 AND payment_request_id=$3 AND status='held'`,
      [item.order_id, item.id, now],
    );
    await db.run(
      `INSERT INTO owner_tasks(shop_id,kind,event_key,order_id,payment_request_id,opened_at)
       VALUES($1,'payment_overdue',$2,$3,$4,$5) ON CONFLICT(shop_id,event_key) DO NOTHING`,
      [eventKeys.task("payment_overdue", item.id), item.order_id, item.id, now],
    );
    changed += 1;
  }
  return changed;
}

export async function hasDemoAnchor(db: ShopDb): Promise<boolean> {
  return (await db.run("SELECT id FROM shops WHERE id=$1")).rowCount === 1;
}

export async function changeFixtures(
  db: ShopDb,
  operatorId: string,
  account: string | null,
  now: Date,
  clear: boolean,
) {
  const result = await db.run<{ active: boolean }>(
    `SELECT public.operator_demo_fixtures($2,$3,$4,$5) AS active
      FROM (SELECT $1::uuid AS id) demo WHERE demo.id=$1`,
    [operatorId, account, now, clear],
  );
  return result.rows[0]?.active === true;
}

export async function clearFixtures(db: ShopDb, operatorId: string, now: Date) {
  if (await demoAiPending(db)) throw new ApiError("demo_reset_blocked", { detail: DEMO_AI_PENDING_DETAIL });
  // 0059을 바꾸거나 앱 역할에 다른 가게의 보관 자료 조회 권한을 주지 않는다.
  const blocked = await db.found<{ has_refund: boolean; has_ledger_write: boolean; has_ai_calls: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM refunds WHERE shop_id=$1) AS has_refund,
       EXISTS (SELECT 1 FROM ledger_writes WHERE shop_id=$1) AS has_ledger_write,
       EXISTS (SELECT 1 FROM ai_calls WHERE shop_id=$1) AS has_ai_calls`,
  );
  if (blocked.has_ai_calls) throw new ApiError("demo_reset_blocked", { detail: DEMO_AI_RESET_DETAIL });
  if (blocked.has_refund || blocked.has_ledger_write) {
    throw new ApiError("demo_reset_blocked", {
      detail: demoResetPrecheckDetail(blocked.has_refund, blocked.has_ledger_write),
    });
  }
  try {
    return await changeFixtures(db, operatorId, null, now, true);
  } catch (error) {
    // 이 호출의 외래 키 위반은 0059의 삭제 범위 밖에 참조 행이 남았다는 뜻이다.
    // 명령 트랜잭션이 롤백되므로 0059에서 먼저 지운 행도 복구된다.
    if (sqlStateOf(error) === "23503") throw new ApiError("demo_reset_blocked");
    throw error;
  }
}

export async function demoSubjects(db: ShopDb, userId: string) {
  const customers = await db.run<{ id: string }>(
    "SELECT id FROM customers WHERE shop_id=$1 AND kakao_channel_id=$2 AND kakao_user_key=$3",
    [DEMO_CHANNEL_ID, userId],
  );
  return customers.rows.map(({ id }) => id);
}

export async function recordDeposit(db: ShopDb, paymentRequestId: string, amount: number, now: Date) {
  const inserted = await db.run(
    `INSERT INTO operator_demo_deposits(shop_id,payment_request_id,amount,received_at)
       SELECT $1,id,$3,$4 FROM payment_requests WHERE shop_id=$1 AND id=$2 AND status IN ('open','claimed','mismatch')`,
    [paymentRequestId, amount, now],
  );
  if (inserted.rowCount !== 1) throw new ApiError("not_found");
}
