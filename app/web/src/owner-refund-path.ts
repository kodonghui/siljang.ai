import { UUID_PATTERN } from "./api-response";
import type { RefundInput } from "./owner-order-types";

export type RefundTarget = Pick<RefundInput, "cause" | "paymentRequestId" | "changeRequestId">;
export const refundCauses = [
  "customer_cancel",
  "shop_cancel",
  "change_reduced",
  "paid_after_cancel",
  "over_received",
] as const;
const uuid = (value: string | null): value is string => value !== null && UUID_PATTERN.test(value);
export function parseRefundTarget(search: string): RefundTarget | "infer" | null {
  const p = new URLSearchParams(search);
  if (p.size === 0) return "infer";
  if (
    [...p.keys()].some((k) => !["cause", "paymentRequestId", "changeRequestId"].includes(k) || p.getAll(k).length !== 1)
  )
    return null;
  const cause = p.get("cause") as RefundTarget["cause"];
  const payment = p.get("paymentRequestId"),
    change = p.get("changeRequestId");
  if (!refundCauses.includes(cause) || (payment !== null && !uuid(payment)) || (change !== null && !uuid(change)))
    return null;
  if (cause === "change_reduced") return change && !payment ? { cause, changeRequestId: change } : null;
  if (change) return null;
  if (cause === "paid_after_cancel" || cause === "over_received")
    return payment ? { cause, paymentRequestId: payment } : null;
  return { cause, ...(payment ? { paymentRequestId: payment } : {}) };
}
export function refundDecisionHref(orderId: string, target: RefundTarget) {
  return `/owner/orders/${orderId}/refund-decision?${new URLSearchParams(target)}`;
}
export const refundSendHref = (id: string) => `/owner/refunds/${id}`;
