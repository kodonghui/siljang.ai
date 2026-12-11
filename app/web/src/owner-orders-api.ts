import { type ApiResult, request } from "./api";
import {
  INVALID_API_RESPONSE,
  isApiInteger,
  isApiObject,
  isApiTimestamp,
  isApiVersion,
  UUID_PATTERN,
} from "./api-response";

export const ORDER_STATUS = {
  requested: "주문 요청",
  awaiting_payment: "결제 기다림",
  payment_overdue: "결제 기한 지남",
  confirmed: "주문 확정",
  received: "받음",
  no_pickup: "미수령",
  rejected: "거절",
  cancelled: "취소",
} as const;
export const ORDER_KIND = { standard: "기본 디자인 주문", custom: "맞춤 주문" } as const;
export const PAYMENT_STATUS = {
  open: "결제 대기",
  claimed: "결제 확인 요청",
  mismatch: "맞추는 중",
  paid: "결제 확인",
  expired: "기한 지남",
  closed: "닫힘",
} as const;
export type OrderStatus = keyof typeof ORDER_STATUS;
export type OrderKind = keyof typeof ORDER_KIND;
export interface OrderSummary {
  orderId: string;
  orderNo: string;
  kind: OrderKind;
  status: OrderStatus;
  version: number;
  pickupAt: string;
  pickupDay: string;
  amount: number;
  courierPickup: boolean;
  customerName: string | null;
  requestedAt: string;
  isRemake: boolean;
  paymentNotice: {
    status: keyof typeof PAYMENT_STATUS;
    deliveredAt: string | null;
    dueAt: string;
    awaitingAmountConfirm: boolean;
  } | null;
  revision: string;
}
export interface OrdersQuery {
  status: string;
  kind: string;
  pickupFrom: string;
  pickupTo: string;
  limit: number;
  cursor: string | null;
}
export interface OrdersPage {
  items: readonly OrderSummary[];
  nextCursor: string | null;
}
export const uuid = (v: unknown): v is string => typeof v === "string" && UUID_PATTERN.test(v);
export const revision = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(v);
export const dateOrNull = (v: unknown): v is string | null => v === null || isApiTimestamp(v);
export const has = (map: object, v: unknown): v is string => typeof v === "string" && Object.hasOwn(map, v);
export const money = (v: number) => `${v.toLocaleString("ko-KR")}원`;
const date = (v: unknown): v is string =>
  typeof v === "string" &&
  /^\d{4}-\d{2}-\d{2}$/.test(v) &&
  Number.isFinite(Date.parse(v)) &&
  new Date(v).toISOString().slice(0, 10) === v;
const cursorValid = (v: unknown) => v === null || (typeof v === "string" && /^[A-Za-z0-9_-]{1,200}$/.test(v));
export const DEFAULT_ORDERS_QUERY: OrdersQuery = {
  status: "",
  kind: "",
  pickupFrom: "",
  pickupTo: "",
  limit: 20,
  cursor: null,
};
export function parseOrdersSearch(search: string): OrdersQuery | null {
  const p = new URLSearchParams(search);
  if (["status", "kind", "pickupFrom", "pickupTo", "limit", "cursor"].some((k) => p.getAll(k).length > 1)) return null;
  const q = {
    status: p.get("status") ?? "",
    kind: p.get("kind") ?? "",
    pickupFrom: p.get("pickupFrom") ?? "",
    pickupTo: p.get("pickupTo") ?? "",
    limit: p.has("limit") ? (/^\d+$/.test(p.get("limit") ?? "") ? Number(p.get("limit")) : NaN) : 20,
    cursor: p.get("cursor"),
  };
  return (!q.status || has(ORDER_STATUS, q.status)) &&
    (!q.kind || has(ORDER_KIND, q.kind)) &&
    (!q.pickupFrom || date(q.pickupFrom)) &&
    (!q.pickupTo || date(q.pickupTo)) &&
    Number.isInteger(q.limit) &&
    q.limit >= 1 &&
    q.limit <= 100 &&
    cursorValid(q.cursor)
    ? q
    : null;
}
export function ordersHref(q: OrdersQuery) {
  const p = new URLSearchParams();
  for (const k of ["status", "kind", "pickupFrom", "pickupTo"] as const) if (q[k]) p.set(k, q[k]);
  if (q.limit !== 20) p.set("limit", String(q.limit));
  if (q.cursor) p.set("cursor", q.cursor);
  return `/owner/orders${p.size ? `?${p}` : ""}`;
}
export const orderHref = (o: { orderId: string }) => `/owner/orders/${o.orderId}`;
function summary(v: unknown): v is OrderSummary {
  if (
    !isApiObject(v) ||
    !uuid(v.orderId) ||
    typeof v.orderNo !== "string" ||
    !/^[0-9A-Z]{6,8}$/.test(v.orderNo) ||
    !has(ORDER_STATUS, v.status) ||
    !has(ORDER_KIND, v.kind) ||
    !isApiVersion(v.version) ||
    !isApiTimestamp(v.pickupAt) ||
    !date(v.pickupDay) ||
    !isApiInteger(v.amount, 10000000) ||
    typeof v.courierPickup !== "boolean" ||
    !(
      v.customerName === null ||
      (typeof v.customerName === "string" && [...v.customerName].length >= 1 && [...v.customerName].length <= 30)
    ) ||
    !isApiTimestamp(v.requestedAt) ||
    typeof v.isRemake !== "boolean" ||
    !revision(v.revision)
  )
    return false;
  const p = v.paymentNotice;
  return (
    p === null ||
    (isApiObject(p) &&
      has(PAYMENT_STATUS, p.status) &&
      dateOrNull(p.deliveredAt) &&
      isApiTimestamp(p.dueAt) &&
      typeof p.awaitingAmountConfirm === "boolean")
  );
}
export async function fetchOrders(q: OrdersQuery, shopId: string, signal: AbortSignal): Promise<ApiResult<OrdersPage>> {
  if (!uuid(shopId) || !parseOrdersSearch(ordersHref(q).slice("/owner/orders".length))) return INVALID_API_RESPONSE;
  const r = await request<unknown>(ordersHref(q), { cache: "no-store", expectedShopId: shopId, signal });
  if (!r.ok) return r;
  const v = r.data;
  if (
    !isApiObject(v) ||
    !Array.isArray(v.items) ||
    v.items.length > q.limit ||
    !v.items.every(summary) ||
    !cursorValid(v.nextCursor) ||
    (v.nextCursor !== null && v.nextCursor === q.cursor) ||
    new Set(v.items.map((o) => o.orderId)).size !== v.items.length
  )
    return INVALID_API_RESPONSE;
  return {
    ...r,
    data: {
      items: v.items.map((o) => ({
        orderId: o.orderId,
        orderNo: o.orderNo,
        kind: o.kind,
        status: o.status,
        version: o.version,
        pickupAt: o.pickupAt,
        pickupDay: o.pickupDay,
        amount: o.amount,
        courierPickup: o.courierPickup,
        customerName: o.customerName,
        requestedAt: o.requestedAt,
        isRemake: o.isRemake,
        paymentNotice: o.paymentNotice
          ? {
              status: o.paymentNotice.status,
              deliveredAt: o.paymentNotice.deliveredAt,
              dueAt: o.paymentNotice.dueAt,
              awaitingAmountConfirm: o.paymentNotice.awaitingAmountConfirm,
            }
          : null,
        revision: o.revision,
      })),
      nextCursor: v.nextCursor as string | null,
    },
  };
}
