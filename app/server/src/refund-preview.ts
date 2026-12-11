import { quoteOrderCancellation } from "./order-refund-quote";
import { ApiError, fieldError } from "./problem";
import { RefundTotalTooLarge, unconfirmedRefundAmount } from "./refund-ledger";
import { paymentRefundCause, readRefundLedger, readRefundPaymentFacts } from "./refund-ledger-store";
import type { AccessRequest } from "./routes";
import { isUuid } from "./shop-scope";

const causes = ["customer_cancel", "shop_cancel", "change_reduced", "paid_after_cancel", "over_received"] as const;
type Cause = (typeof causes)[number];
function totalTooLarge(): ApiError {
  return new ApiError("validation_failed", {
    detail: "금액이 커서 자동 계산할 수 없어요. 직접 처리해 주세요",
    errors: [{ field: "/", code: "out_of_range" }],
  });
}
export async function getRefundPreview(r: AccessRequest): Promise<Response> {
  const cause = r.req.query("cause");
  if (!cause) throw fieldError("query:cause", "required");
  if (!causes.includes(cause as Cause)) throw fieldError("query:cause", "bad_format");
  const changeId = r.req.query("changeRequestId"),
    paymentId = r.req.query("paymentRequestId");
  if (cause === "change_reduced" && !changeId) throw fieldError("query:changeRequestId", "required");
  if ((cause === "paid_after_cancel" || cause === "over_received") && !paymentId)
    throw fieldError("query:paymentRequestId", "required");
  const orderId = r.pathId("orderId");
  return r.read(async (db) => {
    const requested = await db.found<{
      id: string;
      order_no: string;
      customer_id: string;
      remake_of_order_id: string | null;
      cancelled_at: Date | null;
    }>(
      "SELECT id,order_no,customer_id,remake_of_order_id,cancelled_at FROM orders WHERE shop_id=$1 AND id=$2 AND personal_data_purged_at IS NULL FOR UPDATE",
      [orderId],
    );
    const root =
      requested.remake_of_order_id === null
        ? requested
        : await db.found<{
            id: string;
            order_no: string;
            customer_id: string;
            remake_of_order_id: string | null;
            cancelled_at: Date | null;
          }>(
            "SELECT id,order_no,customer_id,remake_of_order_id,cancelled_at FROM orders WHERE shop_id=$1 AND id=$2 AND personal_data_purged_at IS NULL FOR UPDATE",
            [requested.remake_of_order_id],
          );
    let funds: Awaited<ReturnType<typeof readRefundLedger>>;
    try {
      funds = await readRefundLedger(db, orderId, false);
    } catch (error) {
      if (error instanceof RefundTotalTooLarge) throw totalTooLarge();
      throw error;
    }
    if ((cause === "customer_cancel" || cause === "shop_cancel") && funds.decided + funds.reserved > 100_000_000)
      throw totalTooLarge();
    const quote = await quoteOrderCancellation(db, {
      orderId,
      cancelledAt: requested.cancelled_at ?? r.services.now(),
      funds,
      reason: cause === "shop_cancel" ? "shop" : "customer",
    });
    const isCancel = cause === "customer_cancel" || cause === "shop_cancel";
    // 주문 전체 취소 미리보기에는 결제 안내가 없어도 된다. 특정 안내를 넘겼다면 현재 업무의 사유와 맞아야 한다.
    async function referencedPayment() {
      if (!paymentId || !isUuid(paymentId)) throw fieldError("query:paymentRequestId", "reference_not_found");
      const row = (await readRefundPaymentFacts(db, root.id)).find((payment) => payment.id === paymentId.toLowerCase());
      if (!row) throw fieldError("query:paymentRequestId", "reference_not_found");
      return row;
    }
    if (isCancel && paymentId !== undefined) {
      const row = await referencedPayment();
      if (row.open_causes.some((cause) => cause !== null) && paymentRefundCause(row) !== cause)
        throw fieldError("query:paymentRequestId", "not_allowed");
    }
    let calculated = quote.amount,
      excluded = funds.decided + funds.reserved;
    if (cause === "change_reduced") {
      if (!changeId || !isUuid(changeId)) throw fieldError("query:changeRequestId", "reference_not_found");
      const row = (
        await db.run<{ amount_delta: number | null }>(
          "SELECT amount_delta FROM change_requests WHERE shop_id=$1 AND id=$2 AND order_id=$3 AND status='applied'",
          [changeId, root.id],
        )
      ).rows[0];
      if (!row || row.amount_delta === null || row.amount_delta >= 0)
        throw fieldError("query:changeRequestId", "reference_not_found");
      calculated = Math.min(-row.amount_delta, Math.max(0, funds.received - funds.decided));
      excluded = funds.decided;
    } else if (cause === "paid_after_cancel" || cause === "over_received") {
      const row = await referencedPayment();
      if (paymentRefundCause(row) !== cause) throw fieldError("query:paymentRequestId", "not_allowed");
      calculated = Math.min(
        unconfirmedRefundAmount({ arrived: row.arrived, confirmed: row.confirmed, counted: row.counted }),
        Math.max(0, funds.received - funds.decided),
      );
      excluded = Math.max(0, row.counted - row.confirmed);
    }
    const basis = quote.basis;
    return {
      subjects: [requested.customer_id],
      body: {
        order: { orderId: root.id, orderNo: root.order_no },
        cause,
        receivedAmount: funds.received,
        confirmedAmount: funds.confirmed,
        unconfirmedAmount: funds.unconfirmed,
        refundedAmount: funds.decided,
        calculatedAmount: calculated,
        minAmount: calculated,
        maxAmount: Math.max(0, funds.received - funds.decided),
        basis: {
          operatingRulesVersion: quote.operatingRulesVersion,
          clauseTitles: isCancel ? [quote.clauseTitle] : [],
          cancelledAt: isCancel ? basis.cancelledAt : null,
          customMaterialOrderedAt: isCancel ? basis.customMaterialOrderedAt : null,
          productionStartedAt: isCancel ? basis.productionStartedAt : null,
          tierRefundPct: cause === "customer_cancel" && basis.tierUsed ? basis.refundPct : null,
          preProductionRefundPct: cause === "customer_cancel" && !basis.tierUsed ? basis.refundPct : null,
          pickupBasisAt: cause === "customer_cancel" && basis.tierUsed ? basis.pickupAt : null,
          cancellationFeeKrw: isCancel ? basis.configuredFee : 0,
          receivedAmount: funds.received,
          excludedAmount: excluded,
          remakeOrder:
            requested.remake_of_order_id === null ? null : { orderId: requested.id, orderNo: requested.order_no },
        },
      },
    };
  });
}
