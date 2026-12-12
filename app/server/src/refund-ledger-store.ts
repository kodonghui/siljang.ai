import { refundLedgerAmounts } from "./refund-ledger";
import { pathId, type ShopDb } from "./shop-scope";

/** A29에 필요한 결제 안내의 금액과 현재 환불 업무. 원인은 0074에서 결정해 둔다. */
export interface RefundPaymentFacts {
  id: string;
  status: string;
  kind: string;
  close_reason: string | null;
  claimed_at: Date | null;
  claim_rejected_at: Date | null;
  claim_answered_by_void: boolean;
  mismatch_at_close: boolean;
  previous_over_received: boolean;
  cancelled: boolean;
  arrived: number;
  confirmed: number;
  counted: number;
  amount: number;
  open_causes: (string | null)[];
}

/** API-049 및 후속 API-050이 같은 주문 잠금 안에서 사용할 결제 안내의 사실. */
export async function readRefundPaymentFacts(db: ShopDb, orderId: string): Promise<RefundPaymentFacts[]> {
  return (
    await db.run<RefundPaymentFacts>(
      `SELECT p.id,p.status,p.kind,p.close_reason,p.claimed_at,p.claim_rejected_at,
      EXISTS (SELECT 1 FROM payments v WHERE v.shop_id=$1 AND v.order_id=p.order_id AND v.payment_request_id=p.id AND v.voided_at>=p.claimed_at) AS claim_answered_by_void,
      coalesce(p.mismatch_at <= p.closed_at,false) AS mismatch_at_close,
      coalesce(p.arrived_amount,0)::int AS arrived,
      coalesce((SELECT sum(x.amount) FROM payments x WHERE x.shop_id=$1 AND x.order_id=p.order_id AND x.payment_request_id=p.id AND x.voided_at IS NULL),0)::int AS confirmed,
      coalesce((SELECT max(f.counted_arrived_amount) FROM refunds f WHERE f.shop_id=$1 AND f.order_id=p.order_id AND f.payment_request_id=p.id),0)::int AS counted,p.amount,
      payment_order.cancelled_at IS NOT NULL AS cancelled,
      (coalesce(p.arrived_at <= payment_order.cancelled_at,false) OR EXISTS (
        SELECT 1 FROM owner_tasks prior_task WHERE prior_task.shop_id=$1 AND prior_task.order_id=p.order_id
          AND prior_task.payment_request_id=p.id AND prior_task.kind='refund_decision'
          AND prior_task.opened_at <= payment_order.cancelled_at AND prior_task.closed_at IS NULL
      )) AS previous_over_received,
      ARRAY(SELECT t.detail->>'cause' FROM owner_tasks t WHERE t.shop_id=$1 AND t.order_id=p.order_id
        AND t.payment_request_id=p.id AND t.kind='refund_decision' AND t.closed_at IS NULL ORDER BY t.id) AS open_causes
      FROM payment_requests p JOIN orders payment_order ON payment_order.shop_id=$1 AND payment_order.id=p.order_id
      WHERE p.shop_id=$1 AND p.order_id=$2 ORDER BY p.id`,
      [pathId(orderId)],
    )
  ).rows;
}

type PaymentRefundCause = "customer_cancel" | "shop_cancel" | "paid_after_cancel" | "over_received" | "legacy_cancel";

/** API-049의 원인 확인과 취소 바탕의 배분에 공통으로 사용한다.
 * 업무가 있으면 0074가 남긴 원인을 바꾸지 않는다. 원인 없는 이전 기록은 기존 상태 기반 판정을 유지한다.
 * 여러 업무가 서로 다른 원인을 가리키거나 올바른 원인이 없으면 별도 환불을 허용하지 않는다.
 */
export function paymentRefundCause(row: RefundPaymentFacts): PaymentRefundCause | null {
  if (!["paid", "expired", "closed"].includes(row.status)) return null;
  if (row.open_causes.length > 1) return null;
  const cause = row.open_causes[0];
  if (cause !== undefined && cause !== null) {
    return cause === "customer_cancel" ||
      cause === "shop_cancel" ||
      cause === "paid_after_cancel" ||
      cause === "over_received"
      ? cause
      : null;
  }
  const wasClaimed = row.claimed_at !== null && row.claim_rejected_at === null && !row.claim_answered_by_void;
  if (
    row.status === "closed" &&
    row.close_reason === "order_cancelled" &&
    row.counted === 0 &&
    (row.mismatch_at_close || wasClaimed)
  )
    return "legacy_cancel";
  if (
    row.status === "paid" ||
    (row.kind === "difference" &&
      ["closed", "expired"].includes(row.status) &&
      (!row.cancelled || row.counted > 0 || (row.close_reason !== "order_cancelled" && row.previous_over_received))) ||
    (row.status === "closed" &&
      row.close_reason === "superseded" &&
      (!row.cancelled || row.counted > 0 || row.previous_over_received)) ||
    (row.counted > 0 &&
      (row.status === "expired" ||
        (row.status === "closed" && row.close_reason === "order_cancelled" && row.cancelled)))
  )
    return "over_received";
  if (
    row.cancelled &&
    row.counted === 0 &&
    ((row.status === "expired" && !(row.kind === "difference" && row.previous_over_received)) ||
      (row.status === "closed" &&
        (((row.close_reason === "superseded" || row.close_reason === "change_closed") && !row.previous_over_received) ||
          (row.close_reason === "order_cancelled" && !row.mismatch_at_close && !wasClaimed))))
  )
    return "paid_after_cancel";
  return null;
}

function retainedCancellationAmount(row: RefundPaymentFacts): number {
  const cause = paymentRefundCause(row);
  return row.counted === 0 && (cause === "customer_cancel" || cause === "shop_cancel" || cause === "legacy_cancel")
    ? row.arrived
    : 0;
}

/** 호출자는 주문을 잠근 트랜잭션에서 이 함수를 사용한다. */
export async function readRefundLedger(
  db: ShopDb,
  orderId: string,
  includeClaimed: boolean,
  conditionalClaimId?: string | null,
) {
  const order = await db.found<{ id: string; remake_of_order_id: string | null }>(
    "SELECT id,remake_of_order_id FROM orders WHERE shop_id=$1 AND id=$2 AND personal_data_purged_at IS NULL FOR UPDATE",
    [pathId(orderId)],
  );
  const moneyOrderId = order.remake_of_order_id ?? order.id;
  if (moneyOrderId !== order.id)
    await db.found("SELECT id FROM orders WHERE shop_id=$1 AND id=$2 AND personal_data_purged_at IS NULL FOR UPDATE", [
      moneyOrderId,
    ]);
  const payments = await readRefundPaymentFacts(db, moneyOrderId);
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
      // 취소 카드는 닫을 현 안내의 미거절 확인 요청만 가정한다.
      // 기존 미리보기 호출에는 기존 동작을 유지한다.
      claimed: (conditionalClaimId === undefined ? p.status === "claimed" : p.id === conditionalClaimId) ? p.amount : 0,
      retained: retainedCancellationAmount(p),
      separate: ["paid", "expired", "closed"].includes(p.status),
    })),
    refunds,
    changes: changes.map((change) => ({ ...change, refunded: false })),
    includeClaimed,
  });
}
