import { type ApiResult, request } from "./api";
import { INVALID_API_RESPONSE, isApiObject } from "./api-response";
import { fetchOwnerOrder } from "./owner-order-detail-api";
import schemas from "./owner-order-schemas.json";
import type {
  Order,
  PaymentRequest,
  PaymentRequestList,
  ReconciliationInput,
  ReconciliationResult,
} from "./owner-order-types";
import { uuid } from "./owner-orders-api";
import { type RefundTarget, refundDecisionHref } from "./owner-refund-path";
import { openRefundTargets } from "./owner-refunds-api";
import { fetchOwnerTasks } from "./owner-tasks-api";
import { parseProblem } from "./problems";
import { type Schema, sanitize } from "./schema-response";

export const PAYMENT_LIST = "/owner/payment-requests";
export const PAYMENT_KINDS = { first: "첫 결제", reissue: "다시 낸 결제", difference: "차액 결제" } as const;
export const PAYMENT_STATES = {
  claimed: "확인 요청됨",
  open: "열림",
  mismatch: "맞추는 중",
  expired: "기한 지남",
  paid: "확인됨",
  closed: "닫힘",
} as const;
export type PaymentFilter = keyof typeof PAYMENT_STATES | "all";
export type PaymentQuery = { status: PaymentFilter; cursor: string | null; limit: number };
export const DEFAULT_PAYMENT_QUERY: PaymentQuery = { status: "claimed", cursor: null, limit: 20 };
export const paymentHref = (p: PaymentRequest) => `${PAYMENT_LIST}/${p.paymentRequestId}`;
export const overdueHref = (p: PaymentRequest) => `/owner/orders/${p.order.orderId}/overdue-decision`;
export const refundHref = (p: PaymentRequest, target: RefundTarget) => refundDecisionHref(p.order.orderId, target);
export function parsePaymentSearch(search: string): PaymentQuery | null {
  const p = new URLSearchParams(search);
  if (["status", "cursor", "limit"].some((k) => p.getAll(k).length > 1)) return null;
  const status = p.get("status") ?? "claimed";
  const cursor = p.get("cursor");
  const raw = p.get("limit");
  const limit = raw === null ? 20 : /^\d+$/.test(raw) ? Number(raw) : NaN;
  return (status === "all" || Object.hasOwn(PAYMENT_STATES, status)) &&
    Number.isInteger(limit) &&
    limit >= 1 &&
    limit <= 100 &&
    (cursor === null || /^[A-Za-z0-9_-]{1,200}$/.test(cursor))
    ? { status: status as PaymentFilter, cursor, limit }
    : null;
}
export function paymentListHref(q: PaymentQuery, api = false) {
  const p = new URLSearchParams();
  if (api ? q.status !== "all" : q.status !== "claimed") p.set("status", q.status);
  if (q.limit !== 20) p.set("limit", String(q.limit));
  if (q.cursor) p.set("cursor", q.cursor);
  return PAYMENT_LIST + (p.size ? `?${p}` : "");
}
function verifiedPayment(value: unknown, id?: string): PaymentRequest | null {
  const data = sanitize(value, schemas.PaymentRequest as Schema, schemas);
  if (!isApiObject(data) || (id && data.paymentRequestId !== id)) return null;
  const p = data as PaymentRequest;
  if (
    p.requestedQuote?.displayKind === "range" &&
    (p.requestedQuote.amountMax === null || p.requestedQuote.amountMax < p.requestedQuote.amount)
  )
    return null;
  return p;
}
export async function fetchPaymentList(
  q: PaymentQuery,
  shopId: string,
  signal: AbortSignal,
): Promise<ApiResult<PaymentRequestList>> {
  if (!uuid(shopId) || !parsePaymentSearch(paymentListHref(q).slice(PAYMENT_LIST.length))) return INVALID_API_RESPONSE;
  const result = await request<unknown>(paymentListHref(q, true), {
    cache: "no-store",
    expectedShopId: shopId,
    signal,
  });
  if (!result.ok) return result;
  const v = sanitize(result.data, schemas.PaymentRequestList as Schema, schemas);
  if (!isApiObject(v)) return INVALID_API_RESPONSE;
  const data = v as PaymentRequestList;
  if (
    data.items.length > q.limit ||
    data.items.some((p) => !verifiedPayment(p)) ||
    new Set(data.items.map((p) => p.paymentRequestId)).size !== data.items.length ||
    (data.nextCursor !== null && data.nextCursor === q.cursor)
  )
    return INVALID_API_RESPONSE;
  return { ...result, data };
}
export async function fetchPayment(
  id: string,
  shopId: string,
  signal: AbortSignal,
): Promise<ApiResult<PaymentRequest>> {
  if (!uuid(id))
    return { ok: false, status: 404, problem: parseProblem({ code: "not_found" }, 404), retryAfterSeconds: null };
  if (!uuid(shopId)) return INVALID_API_RESPONSE;
  const result = await request<unknown>(`${PAYMENT_LIST}/${id}`, { cache: "no-store", expectedShopId: shopId, signal });
  if (!result.ok) return result;
  const data = verifiedPayment(result.data, id);
  return data ? { ...result, data } : INVALID_API_RESPONSE;
}
export type ReconciliationView = Pick<ReconciliationResult, "outcome" | "paymentRequest" | "payment"> & {
  refundTarget: RefundTarget | null;
  appliedChangeId?: string;
};
export async function reconcilePayment(
  id: string,
  shopId: string,
  input: ReconciliationInput,
  key: string,
): Promise<ApiResult<ReconciliationView>> {
  if (!uuid(id) || !uuid(shopId)) return INVALID_API_RESPONSE;
  const result = await request<unknown>(`${PAYMENT_LIST}/${id}/reconciliation`, {
    method: "POST",
    body: input,
    key,
    cache: "no-store",
    expectedShopId: shopId,
  });
  if (!result.ok) return result;
  const v = sanitize(result.data, schemas.ReconciliationResult as Schema, schemas);
  if (!isApiObject(v)) return INVALID_API_RESPONSE;
  const d = v as ReconciliationResult;
  const p = verifiedPayment(d.paymentRequest, id);
  if (
    !p ||
    p.order.orderId !== d.order.orderId ||
    (d.payment && d.payment.paymentRequestId !== id) ||
    (d.changeRequest && d.changeRequest.order.orderId !== p.order.orderId)
  )
    return INVALID_API_RESPONSE;
  // 명령은 이미 반영됐으므로 할 일을 읽지 못해도 성공을 실패로 바꾸지 않는다.
  const target = await paymentRefundTarget(p, shopId, new AbortController().signal);
  // 주문의 연락처·사진 등 이 화면에 필요 없는 응답은 보관하지 않는다.
  return {
    ...result,
    data: {
      outcome: d.outcome,
      paymentRequest: p,
      payment: d.payment,
      refundTarget: target.ok ? target.data : null,
      ...(d.changeRequest?.status === "applied" ? { appliedChangeId: d.changeRequest.changeRequestId } : {}),
    },
  };
}
export function voidBlock(p: PaymentRequest, o: Order): string | null {
  if (p.kind === "difference") return "차액 결제는 결제 확인을 취소할 수 없어요";
  if ((p.arrivedAmount ?? 0) > p.amount) return "더 들어온 금액의 환불을 먼저 정해 주세요";
  const same = o.paymentRequests.find((item) => item.paymentRequestId === p.paymentRequestId);
  if (!same || same.revision !== p.revision || same.status !== "paid") return "그 사이 바뀌었어요. 다시 불러와 주세요";
  if (
    o.status !== "confirmed" ||
    !o.production ||
    !o.payments.some((payment) => payment.paymentRequestId === p.paymentRequestId && payment.voidedAt === null)
  )
    return "결제 확인을 취소할 수 있는 상태인지 확인해 주세요";
  if (
    o.production.productionStartedAt ||
    o.production.customMaterialOrderedAt ||
    o.production.completedAt ||
    o.production.handedOverAt ||
    o.production.noPickupAt ||
    o.production.discardedAt ||
    o.production.changedAfterStart
  )
    return "제작을 시작한 주문은 결제 확인을 취소할 수 없어요";
  if (
    o.changeRequests.some((c) => ["requested", "awaiting_difference", "applied"].includes(c.status)) ||
    o.refunds.length
  )
    return "변경 또는 환불이 있는 주문은 결제 확인을 취소할 수 없어요";
  return null;
}
export async function paymentVoidBlock(p: PaymentRequest, shopId: string, signal: AbortSignal) {
  const result = await fetchOwnerOrder(p.order.orderId, shopId, signal);
  return result.ok ? { ...result, data: voidBlock(p, result.data) } : result;
}
/** 미결정 환불의 원인과 결제 안내는 할 일의 실제 대상 ID에서 읽는다. */
export async function paymentRefundTarget(
  p: PaymentRequest,
  shopId: string,
  signal: AbortSignal,
): Promise<ApiResult<RefundTarget | null>> {
  const open = await openRefundTargets(p.order.orderId, shopId, signal);
  if (!open.ok) return open;
  const matching = open.data.filter((target) => target.paymentRequestId === p.paymentRequestId);
  return { ...open, data: matching.length === 1 ? (matching[0] ?? null) : null };
}
export async function hasArrivalTask(p: PaymentRequest, shopId: string, signal: AbortSignal) {
  let cursor: string | null = null;
  const seen = new Set<string>();
  do {
    const result = await fetchOwnerTasks({ status: "open", limit: 100, cursor }, shopId, signal);
    if (!result.ok) return result;
    if (
      result.data.items.some(
        (t) =>
          t.kind === "arrival_check" &&
          t.subject?.id === p.paymentRequestId &&
          t.order?.orderId === p.order.orderId &&
          t.closedAt === null,
      )
    )
      return { ...result, data: true };
    cursor = result.data.nextCursor;
    if (cursor === null) return { ...result, data: false };
    if (seen.has(cursor)) return INVALID_API_RESPONSE;
    seen.add(cursor);
  } while (!signal.aborted);
  return INVALID_API_RESPONSE;
}
export function reconciliationText(input: ReconciliationInput["result"], view: ReconciliationView) {
  const p = view.paymentRequest;
  if (view.outcome === "paid_after_cancel") return "취소된 주문에 들어온 입금이에요. 환불을 정해 주세요";
  if (
    ((input === "received" || input === "resolved") && p.status !== "paid") ||
    (input === "mismatch" && p.status !== "mismatch") ||
    (input === "void" && p.status !== "open" && p.status !== "expired")
  )
    return "그 사이 바뀌었어요. 지금 상태를 확인해 주세요";
  if (input === "arrived") return "들어온 입금을 남겼어요. 환불을 정해 주세요";
  if (input === "void") return "결제 확인을 취소했어요. 주문을 결제 기다림으로 되돌리고 손님에게 정정 안내를 보냈어요";
  if (input === "close_change") return "변경을 닫았어요. 들어온 금액은 환불을 정해 주세요";
  if (input === "not_received") return "미입금으로 남겼어요";
  if (p.status === "mismatch") return "금액 불일치를 남겼어요. 결제 기한을 멈추고 자리를 지켜요";
  if (view.outcome === "unchanged") return "이미 입금됨으로 남긴 안내예요";
  return p.kind === "difference" ? "차액을 확인해 변경을 반영했어요" : "입금됨을 남겼어요. 주문이 확정됐어요";
}
