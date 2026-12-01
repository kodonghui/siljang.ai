import { quoteOrderCancellation } from "./order-refund-quote";
import { ApiError, fieldError } from "./problem";
import { RefundTotalTooLarge, unconfirmedRefundAmount } from "./refund-ledger";
import { readRefundLedger } from "./refund-ledger-store";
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
        await db.run<{
          arrived: number;
          confirmed: number;
          counted: number;
          status: string;
          kind: string;
          close_reason: string | null;
          claimed_at: Date | null;
          claim_rejected_at: Date | null;
          mismatch_at_close: boolean;
          previous_over_received: boolean;
        }>(
          `SELECT p.status,p.kind,p.close_reason,p.claimed_at,p.claim_rejected_at,coalesce(p.mismatch_at <= p.closed_at,false) AS mismatch_at_close,coalesce(p.arrived_amount,0)::int AS arrived,
        coalesce((SELECT sum(x.amount) FROM payments x WHERE x.shop_id=$1 AND x.payment_request_id=p.id AND x.voided_at IS NULL),0)::int AS confirmed,
        coalesce((SELECT max(f.counted_arrived_amount) FROM refunds f WHERE f.shop_id=$1 AND f.payment_request_id=p.id),0)::int AS counted,
        (coalesce(p.arrived_at <= requested_order.cancelled_at,false) OR EXISTS (
          SELECT 1 FROM owner_tasks prior_task WHERE prior_task.shop_id=$1 AND prior_task.payment_request_id=p.id
            AND prior_task.kind='refund_decision' AND prior_task.opened_at <= requested_order.cancelled_at AND prior_task.closed_at IS NULL
        )) AS previous_over_received
        FROM payment_requests p JOIN orders requested_order ON requested_order.shop_id=$1 AND requested_order.id=$4
        WHERE p.shop_id=$1 AND p.id=$2 AND p.order_id=$3`,
          [paymentId, root.id, requested.id],
        )
      ).rows[0];
      if (!row) throw fieldError("query:paymentRequestId", "reference_not_found");
      if (
        cause === "over_received" &&
        !(
          row.status === "paid" ||
          (row.kind === "difference" &&
            ["closed", "expired"].includes(row.status) &&
            (requested.cancelled_at === null ||
              row.counted > 0 ||
              (row.close_reason !== "order_cancelled" && row.previous_over_received))) ||
          (row.status === "closed" &&
            row.close_reason === "superseded" &&
            (requested.cancelled_at === null || row.counted > 0 || row.previous_over_received)) ||
          (row.counted > 0 &&
            (row.status === "expired" ||
              (row.status === "closed" && row.close_reason === "order_cancelled" && requested.cancelled_at !== null)))
        )
      )
        throw fieldError("query:paymentRequestId", "not_allowed");
      if (
        cause === "paid_after_cancel" &&
        !(
          requested.cancelled_at !== null &&
          row.counted === 0 &&
          ((row.status === "expired" && !(row.kind === "difference" && row.previous_over_received)) ||
            (row.status === "closed" &&
              (((row.close_reason === "superseded" || row.close_reason === "change_closed") &&
                !row.previous_over_received) ||
                (row.close_reason === "order_cancelled" &&
                  !row.mismatch_at_close &&
                  (row.claimed_at === null || row.claim_rejected_at !== null)))))
        )
      )
        throw fieldError("query:paymentRequestId", "not_allowed");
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
