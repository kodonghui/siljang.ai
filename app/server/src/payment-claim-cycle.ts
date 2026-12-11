/** SPEC-033, 항목 539: 동일 안내의 확인 취소가 새 확인 요청을 허용하는 경계를 한 곳에서 읽는다. */
import type { ShopDb } from "./shop-scope";

export interface PaymentVoid {
  readonly id: string;
  readonly voided_at: Date;
}
export interface ClaimCycleState {
  readonly status: string;
  readonly claimed_at: Date | null;
  readonly claim_rejected_at: Date | null;
}

/** 주문/안내 잠금 아래 마지막 확인 취소를 읽는다. 같은 시각은 정정 안내에 남은 취소 직전 revision 순. */
export async function readLatestPaymentVoid(
  db: ShopDb,
  orderId: string,
  paymentRequestId: string,
): Promise<PaymentVoid | null> {
  return (
    (
      await db.run<PaymentVoid>(
        `SELECT v.id,v.voided_at FROM payments v
    LEFT JOIN notifications n ON n.shop_id=$1 AND n.order_id=v.order_id AND n.kind='payment_corrected'
      AND n.event_key='notice:'||v.id::text||':payment_corrected'
    WHERE v.shop_id=$1 AND v.order_id=$2 AND v.payment_request_id=$3 AND v.voided_at IS NOT NULL
    ORDER BY v.voided_at DESC,substring(n.template_key from '^payment_corrected:v1:([0-9]{1,10})$')::bigint DESC NULLS LAST,v.confirmed_at DESC,v.id DESC LIMIT 1`,
        [orderId, paymentRequestId],
      )
    ).rows[0] ?? null
  );
}

/** 미입금 답도 뒤의 확인 취소가 있어야 다시 요청할 수 있다. 같은 시각은 뒤로 보지 않는다(0075의 >=와 일치). */
export function isClaimReopened(row: ClaimCycleState, previousVoid: PaymentVoid | null, now?: Date) {
  return (
    previousVoid !== null &&
    ["open", "expired"].includes(row.status) &&
    (row.claimed_at === null || previousVoid.voided_at > row.claimed_at) &&
    (row.claim_rejected_at === null || previousVoid.voided_at >= row.claim_rejected_at) &&
    (now === undefined || now > previousVoid.voided_at)
  );
}

export function paymentClaimCycle(row: ClaimCycleState, previousVoid: PaymentVoid | null, now?: Date) {
  const reopened = isClaimReopened(row, previousVoid, now);
  if (row.claim_rejected_at !== null && !reopened) return "rejected";
  if ((row.claimed_at !== null || row.status === "claimed") && !reopened) return "already";
  if (previousVoid !== null && now !== undefined && now <= previousVoid.voided_at) return "already";
  return row.claimed_at !== null && reopened ? "reclaim" : "first";
}
