import { type ApiResult, request } from "./api";
import { INVALID_API_RESPONSE, isApiObject } from "./api-response";
import schemas from "./owner-order-schemas.json";
import type { Order, PaymentRequest, QuoteView } from "./owner-order-types";
import { money, uuid } from "./owner-orders-api";
import { parseProblem } from "./problems";
import { type Schema, sanitize } from "./schema-response";

export function photoUrl(value: string) {
  try {
    const url = new URL(value);
    return (
      !url.username &&
      !url.password &&
      !/\s/u.test(value) &&
      (url.protocol === "https:" || (url.protocol === "http:" && url.origin === window.location.origin))
    );
  } catch {
    return false;
  }
}
export function verifiedOrder(value: unknown, id: string): Order | null {
  const data = sanitize(value, schemas.Order as Schema, schemas);
  if (!isApiObject(data) || data.orderId !== id) return null;
  const o = data as Order;
  if (
    !o.details.some((d) => d.version === o.version) ||
    new Set(o.details.map((d) => d.version)).size !== o.details.length ||
    ![...o.referencePhotos, ...(o.production?.completionPhotos ?? [])].every((p) => photoUrl(p.url)) ||
    o.paymentRequests.some((p) => p.order.orderId !== id) ||
    (o.quote?.displayKind === "range" && (o.quote.amountMax === null || o.quote.amountMax < o.quote.amount))
  )
    return null;
  return {
    ...o,
    details: o.details.map((d) => ({ ...d, allergyAnswer: d.allergyConsent === "declined" ? null : d.allergyAnswer })),
  };
}
export async function fetchOwnerOrder(id: string, shopId: string, signal: AbortSignal): Promise<ApiResult<Order>> {
  if (!uuid(id))
    return { ok: false, status: 404, problem: parseProblem({ code: "not_found" }, 404), retryAfterSeconds: null };
  if (!uuid(shopId)) return INVALID_API_RESPONSE;
  const r = await request<unknown>(`/owner/orders/${id}`, { cache: "no-store", expectedShopId: shopId, signal });
  if (!r.ok) return r;
  const data = verifiedOrder(r.data, id);
  return data ? { ...r, data } : INVALID_API_RESPONSE;
}
export function quoteText(q: Pick<QuoteView, "displayKind" | "amount" | "amountMax">) {
  return q.displayKind === "from"
    ? `${money(q.amount)}부터`
    : q.displayKind === "range" && q.amountMax !== null
      ? `${q.amount.toLocaleString("ko-KR")}~${money(q.amountMax)}`
      : money(q.amount);
}
export function awaitingAmount(p: PaymentRequest) {
  return p.needsAmountConfirm && !p.amountConfirmedAt && !p.amountDeclinedAt && p.status === "open";
}
