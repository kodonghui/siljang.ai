import { type ApiFailure, type ApiResult, request } from "./api";
import { INVALID_API_RESPONSE, isApiObject } from "./api-response";
import { fetchOwnerOrder } from "./owner-order-detail-api";
import schemas from "./owner-order-schemas.json";
import type { Order, Refund, RefundInput, RefundPreview, RefundResult, RefundSentInput } from "./owner-order-types";
import { uuid } from "./owner-orders-api";
import type { RefundTarget } from "./owner-refund-path";
import { fetchOwnerTasks } from "./owner-tasks-api";
import { parseProblem } from "./problems";
import { type Schema, sanitize } from "./schema-response";

const missing = {
  ok: false,
  status: 404,
  problem: parseProblem({ code: "not_found" }, 404),
  retryAfterSeconds: null,
} as const;
const invalidInput = {
  ok: false,
  status: 422,
  problem: parseProblem({ code: "validation_failed" }, 422),
  retryAfterSeconds: null,
} as const;
// 응답 오류의 자유 서술은 계좌·사유와 함께 돌아오지 않도록 표준 코드만 남긴다.
function safeFailure(r: ApiFailure): ApiFailure {
  return r.problem ? { ...r, problem: { ...r.problem, detail: null } } : r;
}
function cleaned<T>(value: unknown, name: keyof typeof schemas): T | null {
  const v = sanitize(value, schemas[name] as Schema, schemas);
  return isApiObject(v) ? (v as T) : null;
}
function matchesOrder(preview: Pick<RefundPreview, "order" | "basis">, o: Order) {
  return (
    preview.order.orderId === (o.remakeOf?.orderId ?? o.orderId) &&
    (o.remakeOf ? preview.basis.remakeOrder?.orderId === o.orderId : preview.basis.remakeOrder === null)
  );
}
export function cancellationTarget(o: Order): RefundTarget | null {
  if (o.remakeOf || o.status !== "cancelled" || !["customer", "shop"].includes(o.cancelKind ?? "")) return null;
  const cause = o.cancelKind === "customer" ? "customer_cancel" : "shop_cancel";
  if (
    o.refunds.some((f) => f.cause === cause) ||
    (!o.paymentRequests.some((p) => (p.arrivedAmount ?? 0) > 0) && !o.payments.some((p) => !p.voidedAt && p.amount > 0))
  )
    return null;
  return { cause };
}
export async function openCancellationTarget(
  o: Order,
  shopId: string,
  signal: AbortSignal,
): Promise<ApiResult<RefundTarget | null>> {
  const target = cancellationTarget(o);
  const success = (data: RefundTarget | null) => ({ ok: true, status: 200, data, replayed: false }) as const;
  if (!target) return success(null);
  let cursor: string | null = null;
  let count = 0;
  const visited = new Set<string>();
  do {
    const r = await fetchOwnerTasks({ status: "open", limit: 100, cursor }, shopId, signal);
    if (!r.ok) return safeFailure(r);
    count += r.data.items.filter(
      (t) =>
        t.kind === "refund_decision" && t.order?.orderId === o.orderId && t.subject?.id === o.orderId && !t.closedAt,
    ).length;
    if (count > 1) return success(null);
    cursor = r.data.nextCursor;
    if (!cursor) return success(count === 1 ? target : null);
    if (visited.has(cursor)) return INVALID_API_RESPONSE;
    visited.add(cursor);
  } while (!signal.aborted);
  return INVALID_API_RESPONSE;
}

export type PreviewView = {
  preview: RefundPreview | null;
  target: RefundTarget | null;
  revision: string;
  stable: boolean;
};
export async function readRefundPreview(
  id: string,
  shopId: string,
  requested: RefundTarget | "infer" | null,
  signal: AbortSignal,
): Promise<ApiResult<PreviewView>> {
  if (!uuid(id)) return missing;
  if (!uuid(shopId) || requested === null) return invalidInput;
  for (let attempt = 0; attempt < 2; attempt++) {
    const first = await fetchOwnerOrder(id, shopId, signal);
    if (!first.ok) return safeFailure(first);
    const o = first.data;
    let target: RefundTarget | null = requested === "infer" ? null : requested;
    if (requested === "infer") {
      const found = await openCancellationTarget(o, shopId, signal);
      if (!found.ok) return safeFailure(found);
      target = found.data;
    }
    if (!target)
      return {
        ...first,
        data: { preview: null, target: null, revision: o.revision, stable: true },
      };
    const p = await request<unknown>(`/owner/orders/${id}/refund-preview?${new URLSearchParams(target)}`, {
      cache: "no-store",
      expectedShopId: shopId,
      signal,
    });
    if (!p.ok) return safeFailure(p);
    const preview = cleaned<RefundPreview>(p.data, "RefundPreview");
    if (
      !preview ||
      preview.cause !== target.cause ||
      !matchesOrder(preview, o) ||
      preview.calculatedAmount !== preview.minAmount ||
      preview.minAmount > preview.maxAmount ||
      preview.maxAmount !== Math.max(0, preview.receivedAmount - preview.refundedAmount) ||
      preview.basis.receivedAmount !== preview.receivedAmount ||
      preview.receivedAmount !== preview.confirmedAmount + preview.unconfirmedAmount
    )
      return INVALID_API_RESPONSE;
    const last = await fetchOwnerOrder(id, shopId, signal);
    if (!last.ok) return safeFailure(last);
    const stable = o.revision === last.data.revision;
    if (stable || attempt === 1) {
      return { ...p, data: { preview, target, stable, revision: last.data.revision } };
    }
  }
  return INVALID_API_RESPONSE;
}

export async function readRefund(id: string, shopId: string, signal: AbortSignal): Promise<ApiResult<Refund>> {
  if (!uuid(id)) return missing;
  if (!uuid(shopId)) return INVALID_API_RESPONSE;
  const r = await request<unknown>(`/owner/refunds/${id}`, { cache: "no-store", expectedShopId: shopId, signal });
  if (!r.ok) return safeFailure(r);
  const refund = cleaned<Refund>(r.data, "Refund");
  return refund && refund.refundId === id && (refund.sentAt === null || refund.method !== null)
    ? { ...r, data: refund }
    : INVALID_API_RESPONSE;
}
// 명령 응답 예시에 계좌가 있더라도 화면에 넘기지 않는다. 계좌 원래 값은 API-060에서만 읽는다.
export async function decideRefund(
  id: string,
  shopId: string,
  input: RefundInput,
  key: string,
  preview: RefundPreview,
): Promise<ApiResult<RefundResult>> {
  if (!uuid(id) || !uuid(shopId)) return INVALID_API_RESPONSE;
  const r = await request<unknown>(`/owner/orders/${id}/refunds`, {
    method: "POST",
    body: input,
    key,
    cache: "no-store",
    expectedShopId: shopId,
  });
  if (!r.ok) return safeFailure(r);
  const d = cleaned<RefundResult>(r.data, "RefundResult");
  if (
    d?.outcome !== "done" ||
    r.status !== 201 ||
    d.refund.order.orderId !== preview.order.orderId ||
    d.refund.cause !== input.cause ||
    d.refund.amount !== input.amount ||
    d.refund.decision !== input.decision ||
    (d.refund.basis.remakeOrder?.orderId ?? d.refund.order.orderId) !== id
  )
    return INVALID_API_RESPONSE;
  return { ...r, data: { ...d, refund: { ...d.refund, refundAccount: null, overrideReason: null } } };
}
export async function markRefundSent(
  id: string,
  shopId: string,
  input: RefundSentInput,
  key: string,
  viewed: Refund,
): Promise<ApiResult<RefundResult>> {
  if (!uuid(id) || !uuid(shopId)) return INVALID_API_RESPONSE;
  const r = await request<unknown>(`/owner/refunds/${id}/sent`, {
    method: "POST",
    body: input,
    key,
    cache: "no-store",
    expectedShopId: shopId,
  });
  if (!r.ok) return safeFailure(r);
  const d = cleaned<RefundResult>(r.data, "RefundResult");
  if (
    !d ||
    d.refund.refundId !== id ||
    d.refund.order.orderId !== viewed.order.orderId ||
    d.refund.amount !== viewed.amount ||
    d.refund.cause !== viewed.cause ||
    !d.refund.sentAt ||
    !d.refund.method ||
    (d.outcome === "done" && d.refund.method !== input.method)
  )
    return INVALID_API_RESPONSE;
  return { ...r, data: { ...d, refund: { ...d.refund, refundAccount: null, overrideReason: null } } };
}
