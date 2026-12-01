import { refundLedgerAmounts } from "./refund-ledger";
import { pathId, type ShopDb } from "./shop-scope";

/** 호출자는 주문을 잠근 트랜잭션에서 이 함수를 사용한다. */
export async function readRefundLedger(db: ShopDb, orderId: string, includeClaimed: boolean) {
  const order = await db.found<{ id: string; remake_of_order_id: string | null }>(
    "SELECT id,remake_of_order_id FROM orders WHERE shop_id=$1 AND id=$2 AND personal_data_purged_at IS NULL FOR UPDATE",
    [pathId(orderId)],
  );
  const moneyOrderId = order.remake_of_order_id ?? order.id;
  if (moneyOrderId !== order.id)
    await db.found("SELECT id FROM orders WHERE shop_id=$1 AND id=$2 AND personal_data_purged_at IS NULL FOR UPDATE", [
      moneyOrderId,
    ]);
  const payments = (
    await db.run<{
      id: string;
      status: string;
      arrived: number;
      confirmed: number;
      counted: number;
      amount: number;
      retained: number;
    }>(
      `SELECT p.id,p.status,coalesce(p.arrived_amount,0)::int AS arrived,
    coalesce((SELECT sum(x.amount) FROM payments x WHERE x.shop_id=$1 AND x.payment_request_id=p.id AND x.voided_at IS NULL),0)::int AS confirmed,
    coalesce((SELECT max(f.counted_arrived_amount) FROM refunds f WHERE f.shop_id=$1 AND f.payment_request_id=p.id),0)::int AS counted,p.amount,
    CASE WHEN p.status='closed' AND p.close_reason='order_cancelled' THEN
      CASE WHEN p.mismatch_at <= p.closed_at THEN coalesce(p.mismatch_amount,0)
           WHEN p.claimed_at IS NOT NULL AND p.claim_rejected_at IS NULL AND NOT EXISTS (
             SELECT 1 FROM refunds retained_refund WHERE retained_refund.shop_id=$1 AND retained_refund.payment_request_id=p.id AND retained_refund.counted_arrived_amount IS NOT NULL
           ) THEN coalesce(p.arrived_amount,0)
           ELSE 0 END
    ELSE 0 END AS retained
    FROM payment_requests p WHERE p.shop_id=$1 AND p.order_id=$2 ORDER BY p.id`,
      [moneyOrderId],
    )
  ).rows;
  const refunds = (
    await db.run<{ amount: number }>("SELECT amount FROM refunds WHERE shop_id=$1 AND order_id=$2", [moneyOrderId])
  ).rows;
  const changes = (
    await db.run<{ amount: number }>(
      `SELECT -c.amount_delta AS amount FROM change_requests c
    WHERE c.shop_id=$1 AND c.order_id=$2 AND c.status='applied' AND c.amount_delta<0
      AND NOT EXISTS (SELECT 1 FROM refunds f WHERE f.shop_id=$1 AND f.change_request_id=c.id)`,
      [moneyOrderId],
    )
  ).rows;
  return refundLedgerAmounts({
    payments: payments.map((p) => ({
      id: p.id,
      arrived: p.arrived,
      confirmed: p.confirmed,
      counted: p.counted,
      claimed: p.status === "claimed" ? p.amount : 0,
      retained: p.retained,
      separate: ["paid", "expired", "closed"].includes(p.status),
    })),
    refunds,
    changes: changes.map((change) => ({ ...change, refunded: false })),
    includeClaimed,
  });
}
