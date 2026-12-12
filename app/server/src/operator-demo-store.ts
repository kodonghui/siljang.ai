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
  DEMO_SHOP,
  DEMO_SHOP_ID,
  demoResetPrecheckDetail,
} from "./demo-config";
import { demoAiPending } from "./operator-demo-ai";
import { cancelOverdueOrderInTransaction, expirePaymentInTransaction } from "./payment-overdue";
import { reconcilePaymentInTransaction } from "./payment-reconciliation";
import { ApiError } from "./problem";
import type { ShopDb } from "./shop-scope";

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
  if (!seeded) return { seeded, availableShop: DEMO_SHOP, shopId: null, orders: [], deposits: [] };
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
  const deposits = await db.run<{
    id: string;
    order_no: string;
    payment_request_id: string;
    amount: number;
    received_at: Date;
  }>(
    `SELECT d.id, o.order_no, d.payment_request_id, d.amount, d.received_at
       FROM operator_demo_deposits d JOIN payment_requests p ON p.shop_id=$1 AND p.id=d.payment_request_id
       JOIN orders o ON o.shop_id=$1 AND o.id=p.order_id
       WHERE d.shop_id=$1 ORDER BY d.received_at DESC, d.id LIMIT 20`,
  );
  return {
    seeded,
    availableShop: DEMO_SHOP,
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
      paymentRequestId: row.payment_request_id,
      amount: row.amount,
      receivedAt: row.received_at,
    })),
  };
}

async function createDemoDayBeforeNotice(db: ShopDb): Promise<number> {
  const row = (
    await db.run<{ id: string; at: Date }>(
      `SELECT id, ((pickup_day - 1) + time '18:00') AT TIME ZONE 'Asia/Seoul' AS at
       FROM orders WHERE shop_id=$1 AND order_no='DEMO0002'`,
    )
  ).rows[0];
  // 시연 주문의 픽업 일정에 맞춘 인자만 공유 처리기에 넘긴다.
  return row !== undefined && (await createDayBeforeNotice(db, row.id, row.at)) ? 1 : 0;
}

const demoJobs = {
  day_before_notice: createDemoDayBeforeNotice,
  payment_due: expireDemoPayments,
};
export type Job = keyof typeof demoJobs;

export function isDemoJob(job: unknown): job is Job {
  return typeof job === "string" && Object.hasOwn(demoJobs, job);
}

export async function runJob(db: ShopDb, job: Job, now: Date) {
  if (db.scope.shopId !== DEMO_SHOP_ID) throw new ApiError("not_found");
  return { job, changed: await demoJobs[job](db, now) };
}

async function expireDemoPayments(db: ShopDb, now: Date): Promise<number> {
  const due = await db.run<{ id: string }>(
    `SELECT p.id FROM payment_requests p
       JOIN orders o ON o.shop_id=$1 AND o.id=p.order_id
       WHERE p.shop_id=$1 AND p.kind<>'difference' AND o.status IN ('awaiting_payment','payment_overdue')
         AND o.personal_data_purged_at IS NULL
         AND ((p.status='open' AND p.due_at<=$2) OR (p.status='claimed' AND p.due_cap_at<=$2))
       ORDER BY p.due_at,p.id LIMIT 20`,
    [now],
  );
  let changed = 0;
  for (const item of due.rows) if (await expirePaymentInTransaction(db, item.id, now)) changed += 1;
  const pickups = await db.run<{ id: string }>(
    `SELECT id FROM orders WHERE shop_id=$1 AND status='payment_overdue' AND personal_data_purged_at IS NULL
     AND pickup_at<=$2 ORDER BY pickup_at,id LIMIT 20`,
    [now],
  );
  for (const item of pickups.rows) if (await cancelOverdueOrderInTransaction(db, item.id, now)) changed += 1;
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
    const result = await db.found<{ active: boolean }>(
      "SELECT public.clear_demo_with_production_undos($2,$3) AS active FROM shops WHERE id=$1",
      [operatorId, now],
    );
    return result.active;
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

export async function reconcileDemoDeposit(db: ShopDb, depositId: string, now: Date) {
  if (db.scope.shopId !== DEMO_SHOP_ID) throw new ApiError("not_found");
  const deposit = await db.found<{
    payment_request_id: string;
    amount: number;
    expected: number;
    version: number;
    status: string;
    customer_id: string;
    has_ledger: boolean;
  }>(
    `SELECT d.payment_request_id,d.amount,p.amount AS expected,p.version,p.status,o.customer_id,
       EXISTS(SELECT 1 FROM ledger_links l WHERE l.shop_id=$1 AND l.status<>'unlinked') AS has_ledger
     FROM operator_demo_deposits d
     JOIN payment_requests p ON p.shop_id=$1 AND p.id=d.payment_request_id
     JOIN orders o ON o.shop_id=$1 AND o.id=p.order_id
     WHERE d.shop_id=$1 AND d.id=$2 AND p.kind IN ('first','reissue')
       AND d.received_at>=p.issued_at AND NOT EXISTS (
         SELECT 1 FROM payments old
         WHERE old.shop_id=$1 AND old.payment_request_id=p.id AND old.voided_at>=d.received_at
       )`,
    [depositId],
  );
  if (deposit.has_ledger || !["open", "claimed"].includes(deposit.status)) throw new ApiError("invalid_state");
  const baseRevision = String(deposit.version);
  const input =
    deposit.amount === deposit.expected
      ? ({ baseRevision, result: "received" } as const)
      : ({ baseRevision, result: "mismatch", mismatchAmount: deposit.amount } as const);
  await reconcilePaymentInTransaction(db, deposit.payment_request_id, DEMO_OWNER_ID, input, now, false);
  return { reconciliation: input.result, customerId: deposit.customer_id };
}

export async function demoDepositSubjects(db: ShopDb, depositId: string): Promise<string[]> {
  const result = await db.run<{ customer_id: string }>(
    `SELECT o.customer_id FROM operator_demo_deposits d
     JOIN payment_requests p ON p.shop_id=$1 AND p.id=d.payment_request_id
     JOIN orders o ON o.shop_id=$1 AND o.id=p.order_id
     WHERE d.shop_id=$1 AND d.id=$2`,
    [depositId],
  );
  return result.rows.map(({ customer_id }) => customer_id);
}
