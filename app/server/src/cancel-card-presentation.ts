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
    }
  | { readonly available: false; readonly text: string };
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
    }>(
      `SELECT o.order_no,o.status,o.pickup_at,s.time_zone,o.remake_of_order_id FROM orders o JOIN shops s ON s.id=$1
     WHERE o.shop_id=$1 AND o.id=$2 AND o.customer_id=$3 AND o.consultation_id=$4 AND o.personal_data_purged_at IS NULL`,
      [pathId(input.orderId), input.customerId, input.consultationId],
    )
  ).rows[0];
  if (!order) return { available: false, text: "지금은 할 수 없어요: 주문 내용을 다시 확인해 주세요" };
  if (!["requested", "awaiting_payment", "payment_overdue", "confirmed"].includes(order.status))
    return {
      available: false,
      text: `지금은 할 수 없어요: ${order.status === "received" ? "이미 받은 주문이에요" : order.status === "cancelled" ? "이미 취소된 주문이에요" : "지금 취소할 수 없는 주문이에요"}`,
    };
  const moneyOrder = order.remake_of_order_id ?? input.orderId;
  const claimed =
    (
      await db.run<{ claimed: boolean }>(
        "SELECT EXISTS(SELECT 1 FROM payment_requests WHERE shop_id=$1 AND order_id=$2 AND status='claimed') AS claimed",
        [moneyOrder],
      )
    ).rows[0]?.claimed === true;
  let funds: Awaited<ReturnType<typeof readRefundLedger>>;
  try {
    funds = await readRefundLedger(db, input.orderId, true);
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
  return { available: true, presentation, binding: JSON.stringify(presentation) };
}
