import { quoteOrderCancellation } from "./order-refund-quote";
import { fieldError } from "./problem";
import { unconfirmedRefundAmount } from "./refund-ledger";
import { readRefundLedger } from "./refund-ledger-store";
import type { AccessRequest } from "./routes";
import { isUuid } from "./shop-scope";

const causes = ["customer_cancel", "shop_cancel", "change_reduced", "paid_after_cancel", "over_received"] as const;
type Cause = (typeof causes)[number];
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
    const funds = await readRefundLedger(db, orderId, false);
    const quote = await quoteOrderCancellation(db, {
      orderId,
      cancelledAt: requested.cancelled_at ?? r.services.now(),
      funds,
      reason: cause === "shop_cancel" ? "shop" : "customer",
    });
    const isCancel = cause === "customer_cancel" || cause === "shop_cancel";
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
      if (!paymentId || !isUuid(paymentId)) throw fieldError("query:paymentRequestId", "reference_not_found");
      const row = (
        await db.run<{ arrived: number; confirmed: number; counted: number }>(
          `SELECT coalesce(p.arrived_amount,0)::int AS arrived,
        coalesce((SELECT sum(x.amount) FROM payments x WHERE x.shop_id=$1 AND x.payment_request_id=p.id AND x.voided_at IS NULL),0)::int AS confirmed,
        coalesce((SELECT max(f.counted_arrived_amount) FROM refunds f WHERE f.shop_id=$1 AND f.payment_request_id=p.id),0)::int AS counted
        FROM payment_requests p WHERE p.shop_id=$1 AND p.id=$2 AND p.order_id=$3`,
          [paymentId, root.id],
        )
      ).rows[0];
      if (!row) throw fieldError("query:paymentRequestId", "reference_not_found");
      calculated = Math.min(unconfirmedRefundAmount(row), Math.max(0, funds.received - funds.decided));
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
