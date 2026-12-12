import { quoteOrderCancellation } from "./order-refund-quote";
import { ApiError, fieldError } from "./problem";
import { RefundTotalTooLarge, unconfirmedRefundAmount } from "./refund-ledger";
import { paymentRefundCause, readRefundLedger, readRefundPaymentFacts } from "./refund-ledger-store";
import type { AccessRequest } from "./routes";
import { isUuid, type ShopDb } from "./shop-scope";
import { toShopIso } from "./time";

export const refundCauses = [
  "customer_cancel",
  "shop_cancel",
  "change_reduced",
  "paid_after_cancel",
  "over_received",
] as const;
export type DecisionCause = (typeof refundCauses)[number];
function totalTooLarge(): ApiError {
  return new ApiError("validation_failed", {
    detail: "금액이 커서 자동 계산할 수 없어요. 직접 처리해 주세요",
    errors: [{ field: "/", code: "out_of_range" }],
  });
}
export async function getRefundPreview(r: AccessRequest): Promise<Response> {
  const cause = r.req.query("cause");
  if (!cause) throw fieldError("query:cause", "required");
  if (!refundCauses.includes(cause as DecisionCause)) throw fieldError("query:cause", "bad_format");
  const changeId = r.req.query("changeRequestId"),
    paymentId = r.req.query("paymentRequestId");
  if (cause === "change_reduced" && !changeId) throw fieldError("query:changeRequestId", "required");
  if ((cause === "paid_after_cancel" || cause === "over_received") && !paymentId)
    throw fieldError("query:paymentRequestId", "required");
  const orderId = r.pathId("orderId");
  return r.read(async (db) => {
    const orders = await lockRefundOrders(db, orderId);
    const body = await calculateRefundPreview(
      db,
      orders,
      cause as DecisionCause,
      changeId,
      paymentId,
      r.services.now(),
      "query:",
    );
    return {
      subjects: [orders.requested.customer_id],
      body: { ...body, basis: refundBasisView(body.basis, orders.requested.time_zone) },
    };
  });
}

interface RefundOrder {
  id: string;
  order_no: string;
  customer_id: string;
  consultation_id: string;
  remake_of_order_id: string | null;
  cancelled_at: Date | null;
  cancel_kind: string | null;
  status: string;
  lock_version: number;
  finished_at: Date | null;
  time_zone: string;
}

/** 재제작→원래 주문 순서로 잠근다. 입금·삭제도 원래 주문 잠금에서 직렬화된다. */
export async function lockRefundOrders(db: ShopDb, orderId: string) {
  const lock = (id: string) =>
    db.found<RefundOrder>(
      `SELECT o.id,o.order_no,o.customer_id,o.consultation_id,o.remake_of_order_id,o.cancelled_at,o.cancel_kind,o.status,o.lock_version,o.finished_at,s.time_zone
    FROM orders o JOIN shops s ON s.id=$1 WHERE o.shop_id=$1 AND o.id=$2 AND o.personal_data_purged_at IS NULL FOR UPDATE OF o`,
      [id],
    );
  const requested = await lock(orderId);
  const root = requested.remake_of_order_id === null ? requested : await lock(requested.remake_of_order_id);
  return { requested, root };
}

/** API-049와 API-050이 같은 주문 잠금 안에서 같은 계산값과 근거를 얻는다. */
export async function calculateRefundPreview(
  db: ShopDb,
  { requested, root }: Awaited<ReturnType<typeof lockRefundOrders>>,
  cause: DecisionCause,
  changeId: string | undefined,
  paymentId: string | undefined,
  now: Date,
  fieldPrefix: "query:" | "/",
) {
  const orderId = requested.id;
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
    cancelledAt: requested.cancelled_at ?? now,
    funds,
    reason: cause === "shop_cancel" ? "shop" : "customer",
  });
  const isCancel = cause === "customer_cancel" || cause === "shop_cancel";
  // 주문 전체 취소 미리보기에는 결제 안내가 없어도 된다. 특정 안내를 넘겼다면 현재 업무의 사유와 맞아야 한다.
  async function referencedPayment() {
    if (!paymentId || !isUuid(paymentId)) throw fieldError(`${fieldPrefix}paymentRequestId`, "reference_not_found");
    const row = (await readRefundPaymentFacts(db, root.id)).find((payment) => payment.id === paymentId.toLowerCase());
    if (!row) throw fieldError(`${fieldPrefix}paymentRequestId`, "reference_not_found");
    return row;
  }
  if (isCancel && paymentId !== undefined) {
    const row = await referencedPayment();
    if (row.open_causes.some((cause) => cause !== null) && paymentRefundCause(row) !== cause)
      throw fieldError(`${fieldPrefix}paymentRequestId`, "not_allowed");
  }
  const { pending } = await db.found<{ pending: string }>(
    "SELECT public.pending_change_refund_amount($1,$2,$3) AS pending FROM shops WHERE id=$1",
    [root.id, cause === "change_reduced" && isUuid(changeId) ? changeId : null],
  );
  const available = Math.max(0, funds.received - funds.decided - Number(pending));
  let calculated = quote.amount,
    excluded = funds.decided + funds.reserved;
  if (cause === "change_reduced") {
    if (!changeId || !isUuid(changeId)) throw fieldError(`${fieldPrefix}changeRequestId`, "reference_not_found");
    const row = (
      await db.run<{ amount_delta: number | null }>(
        "SELECT amount_delta FROM change_requests WHERE shop_id=$1 AND id=$2 AND order_id=$3 AND status='applied'",
        [changeId, root.id],
      )
    ).rows[0];
    if (!row || row.amount_delta === null || row.amount_delta >= 0)
      throw fieldError(`${fieldPrefix}changeRequestId`, "reference_not_found");
    calculated = Math.min(-row.amount_delta, available);
    excluded = funds.decided + Number(pending);
  } else if (cause === "paid_after_cancel" || cause === "over_received") {
    const row = await referencedPayment();
    if (paymentRefundCause(row) !== cause) throw fieldError(`${fieldPrefix}paymentRequestId`, "not_allowed");
    calculated = Math.min(
      unconfirmedRefundAmount({ arrived: row.arrived, confirmed: row.confirmed, counted: row.counted }),
      available,
    );
    excluded = Math.max(0, row.counted - row.confirmed);
  }
  const basis = quote.basis;
  return {
    order: { orderId: root.id, orderNo: root.order_no },
    revision: String(requested.lock_version),
    cause,
    receivedAmount: funds.received,
    confirmedAmount: funds.confirmed,
    unconfirmedAmount: funds.unconfirmed,
    refundedAmount: funds.decided,
    calculatedAmount: calculated,
    minAmount: calculated,
    maxAmount: available,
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
  };
}

/** 계산 근거의 정확한 UTC 시각은 그대로 저장하고, API 응답에서 가게 시간대(DEC-15)로 표시한다. */
export function refundBasisView(basis: unknown, zone: string) {
  if (basis === null || typeof basis !== "object" || Array.isArray(basis)) throw new ApiError("internal");
  const view = { ...basis } as Record<string, unknown>;
  for (const key of ["cancelledAt", "customMaterialOrderedAt", "productionStartedAt", "pickupBasisAt"]) {
    const value = view[key];
    if (typeof value === "string") view[key] = toShopIso(new Date(value), zone);
  }
  return view;
}
