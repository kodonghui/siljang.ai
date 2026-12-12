import { type ApiFailure, type ApiResult, request } from "./api";
import { INVALID_API_RESPONSE, isApiObject } from "./api-response";
import { fetchOwnerOrder } from "./owner-order-detail-api";
import schemas from "./owner-order-schemas.json";
import type { Refund, RefundInput, RefundPreview, RefundResult, RefundSentInput } from "./owner-order-types";
import { uuid } from "./owner-orders-api";
import type { RefundTarget } from "./owner-refund-path";
import { fetchOwnerTasks, type OwnerTask, uniqueTaskTargets } from "./owner-tasks-api";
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
function matchesOrder(preview: Pick<RefundPreview, "order" | "basis">, id: string) {
  return preview.basis.remakeOrder
    ? preview.basis.remakeOrder.orderId === id && preview.order.orderId !== id
    : preview.order.orderId === id;
}
function sameTarget(a: RefundTarget, b: RefundTarget) {
  return a.cause === b.cause && a.paymentRequestId === b.paymentRequestId && a.changeRequestId === b.changeRequestId;
}
export async function listOpenRefundTasks(shopId: string, signal: AbortSignal): Promise<ApiResult<OwnerTask[]>> {
  let cursor: string | null = null;
  const rows: OwnerTask[] = [];
  const visited = new Set<string>();
  do {
    const r = await fetchOwnerTasks({ status: "open", limit: 100, cursor }, shopId, signal);
    if (!r.ok) return safeFailure(r);
    rows.push(...r.data.items.filter((row) => row.kind === "refund_decision" && row.closedAt === null));
    cursor = r.data.nextCursor;
    if (!cursor) return { ...r, data: rows };
    if (visited.has(cursor)) return INVALID_API_RESPONSE;
    visited.add(cursor);
  } while (!signal.aborted);
  return INVALID_API_RESPONSE;
}
export async function openRefundTargets(
  id: string,
  shopId: string,
  signal: AbortSignal,
): Promise<ApiResult<RefundTarget[]>> {
  const result = await listOpenRefundTasks(shopId, signal);
  return result.ok ? { ...result, data: uniqueTaskTargets(result.data, id) } : result;
}
export type PreviewView = {
  preview: RefundPreview | null;
  target: RefundTarget | null;
  revision: string;
  stable: boolean;
};
/** 금액은 049 응답의 주문 revision과 한 쌍. 048의 확인 창에서도 같은 계산을 사용한다. */
export async function readRefundCalculation(
  id: string,
  shopId: string,
  target: RefundTarget,
  signal: AbortSignal,
): Promise<ApiResult<RefundPreview>> {
  if (!uuid(id)) return missing;
  if (!uuid(shopId)) return invalidInput;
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
    !matchesOrder(preview, id) ||
    preview.calculatedAmount !== preview.minAmount ||
    preview.minAmount > preview.maxAmount ||
    preview.maxAmount !== Math.max(0, preview.receivedAmount - preview.refundedAmount) ||
    preview.basis.receivedAmount !== preview.receivedAmount ||
    preview.receivedAmount !== preview.confirmedAmount + preview.unconfirmedAmount
  )
    return INVALID_API_RESPONSE;
  return { ...p, data: preview };
}
export async function readRefundPreview(
  id: string,
  shopId: string,
  requested: RefundTarget | "infer" | null,
  signal: AbortSignal,
): Promise<ApiResult<PreviewView>> {
  if (!uuid(id)) return missing;
  if (!uuid(shopId) || requested === null) return invalidInput;
  // 명시된 경로는 없는 주문의 404도 049 계약 그대로 받는다.
  const explicit = requested === "infer" ? null : await readRefundCalculation(id, shopId, requested, signal);
  if (explicit && !explicit.ok) return explicit;
  const open = await openRefundTargets(id, shopId, signal);
  if (!open.ok) return open;
  const target =
    requested === "infer"
      ? open.data.length === 1
        ? open.data[0]
        : undefined
      : open.data.find((x) => sameTarget(x, requested));
  if (!target) {
    if (requested === "infer") {
      const order = await fetchOwnerOrder(id, shopId, signal);
      if (!order.ok) return safeFailure(order);
    }
    return { ...open, data: { preview: null, target: null, revision: "", stable: true } };
  }
  const p = explicit ?? (await readRefundCalculation(id, shopId, target, signal));
  if (!p.ok) return p;
  // 구 계약의 계산값에 다른 조회의 revision을 끼워 넣지 않는다.
  return { ...p, data: { preview: p.data, target, stable: Boolean(p.data.revision), revision: p.data.revision ?? "" } };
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
