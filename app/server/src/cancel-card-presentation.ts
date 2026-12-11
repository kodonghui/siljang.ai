import type { KakaoCancelCard } from "./kakao-cancel-card-message";
import { quoteOrderCancellation } from "./order-refund-quote";
import { RefundTotalTooLarge } from "./refund-ledger";
import { readRefundLedger } from "./refund-ledger-store";
import { pathId, type ShopDb } from "./shop-scope";

export type CancelCardSource =
  | {
      readonly available: true;
      readonly presentation: Omit<KakaoCancelCard, "cardKey" | "blockId" | "expiresAt">;
      readonly binding: string;
      readonly revision: number;
      readonly needsRefundDecision: boolean;
    }
  | { readonly available: false; readonly text: string };
interface LockedCancelSource {
  readonly revision: number;
  readonly payment: {
    readonly id: string;
    readonly status: string;
    readonly version: number;
    readonly amount: number;
    readonly dueAt: string;
    readonly dueCapAt: string;
    readonly claim: boolean;
    readonly arrivedAmount: number | null;
  } | null;
}

export async function readPreparedCancelCard(
  db: ShopDb,
  input: { readonly orderId: string; readonly customerId: string; readonly consultationId: string; readonly now: Date },
): Promise<CancelCardSource> {
  const order = (
    await db.run<{
      order_no: string;
      status: string;
      pickup_at: Date;
      time_zone: string;
      remake_of_order_id: string | null;
      finished_at: Date | null;
    }>(
      `SELECT o.order_no,o.status,o.pickup_at,s.time_zone,o.remake_of_order_id,o.finished_at FROM orders o JOIN shops s ON s.id=$1
     WHERE o.shop_id=$1 AND o.id=$2 AND o.customer_id=$3 AND o.consultation_id=$4 AND o.personal_data_purged_at IS NULL`,
      [pathId(input.orderId), input.customerId, input.consultationId],
    )
  ).rows[0];
  if (!order) return { available: false, text: "지금은 할 수 없어요: 주문 내용을 다시 확인해 주세요" };
  if (
    order.finished_at !== null ||
    !["requested", "awaiting_payment", "payment_overdue", "confirmed"].includes(order.status)
  )
    return {
      available: false,
      text: `지금은 할 수 없어요: ${order.status === "received" ? "이미 받은 주문이에요" : order.status === "cancelled" ? "이미 취소된 주문이에요" : "지금 취소할 수 없는 주문이에요"}`,
    };
  // 주문·원래 주문·결제 안내·제작·규정 잠금을 유지한 채로 계산한다.
  const locked = await db.found<{ source: LockedCancelSource | null }>(
    "SELECT public.lock_customer_cancel_source($1,$2,$3,$4) AS source FROM shops WHERE id=$1",
    [pathId(input.orderId), input.customerId, input.consultationId],
  );
  if (locked.source === null) return { available: false, text: "지금은 할 수 없어요: 지금 취소할 수 없는 주문이에요" };
  const { revision, payment } = locked.source;
  const claimed = payment?.claim === true && payment.arrivedAmount === null;
  const claimId = claimed ? payment.id : null;
  let funds: Awaited<ReturnType<typeof readRefundLedger>>;
  try {
    funds = await readRefundLedger(db, input.orderId, true, claimId);
  } catch (error) {
    if (error instanceof RefundTotalTooLarge)
      return { available: false, text: "지금은 할 수 없어요: 금액이 커서 자동 계산할 수 없어요. 가게에 문의해 주세요" };
    throw error;
  }
  const quote = await quoteOrderCancellation(db, {
    orderId: input.orderId,
    cancelledAt: input.now,
    funds,
    reason: "customer",
  });
  const refund =
    funds.received === 0 && !order.remake_of_order_id
      ? null
      : { amount: quote.amount, clauseTitles: [quote.clauseTitle], ifConfirmed: claimed };
  const presentation = {
    orderNo: order.order_no,
    pickupAt: order.pickup_at.toISOString(),
    timeZone: order.time_zone,
    refund,
  };
  // 시계의 값 자체는 비교하지 않는다. 규정의 적용 근거/결제 상태가 바뀌어야 교체한다.
  const { basis } = quote;
  const binding = JSON.stringify({
    presentation,
    basis: {
      operatingRulesId: basis.operatingRulesId,
      operatingRulesVersion: quote.operatingRulesVersion,
      pickupAt: basis.pickupAt,
      customMaterialOrderedAt: basis.customMaterialOrderedAt,
      productionStartedAt: basis.productionStartedAt,
      received: basis.received,
      decided: basis.decided,
      reserved: basis.reserved,
      confirmed: funds.confirmed,
      tierUsed: basis.tierUsed,
      refundPct: basis.refundPct,
      configuredFee: basis.configuredFee,
    },
    payment:
      payment === null
        ? null
        : {
            status: payment.status,
            version: payment.version,
            amount: payment.amount,
            claim: payment.claim,
            arrivedAmount: payment.arrivedAmount,
            dueAt: payment.dueAt,
            dueCapAt: payment.dueCapAt,
            dueElapsed: input.now >= new Date(payment.dueAt),
            capElapsed: input.now >= new Date(payment.dueCapAt),
          },
  });
  // 실제 수신액만 환불 정할 일/결과 안내에 사용한다. 확인 요청을 받은 돈으로 저장하지 않는다.
  return {
    available: true,
    presentation,
    binding,
    revision,
    needsRefundDecision: funds.received - (claimed ? payment.amount : 0) > funds.decided,
  };
}
