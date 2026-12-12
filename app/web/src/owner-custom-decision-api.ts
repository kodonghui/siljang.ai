import { type ApiResult, request } from "./api";
import { INVALID_API_RESPONSE, isApiObject } from "./api-response";
import { verifiedOrder } from "./owner-order-detail-api";
import schemas from "./owner-order-schemas.json";
import type { OrderCommandResult } from "./owner-order-types";
import { uuid } from "./owner-orders-api";
import { type Schema, sanitize } from "./schema-response";

export type CustomDecisionInput = {
  baseRevision: string;
  decision: "accept" | "accept_with_amount" | "reject";
  amount?: number;
  amountChangeReason?: string;
  rejectReason?: string;
  confirm?: readonly ("overbooking" | "closed_day")[];
};
export async function decideCustomOrder(
  id: string,
  shopId: string,
  input: CustomDecisionInput,
  key: string,
): Promise<ApiResult<OrderCommandResult>> {
  if (!uuid(id) || !uuid(shopId)) return INVALID_API_RESPONSE;
  const result = await request<unknown>(`/owner/orders/${id}/custom-decision`, {
    method: "POST",
    body: input,
    key,
    cache: "no-store",
    expectedShopId: shopId,
  });
  if (!result.ok) {
    if (
      result.problem?.code === "confirmation_required" &&
      (!result.problem.confirm.length ||
        result.problem.confirm.some((c) => c.kind !== "overbooking" && c.kind !== "closed_day"))
    )
      return INVALID_API_RESPONSE;
    return result;
  }
  const v = sanitize(result.data, schemas.OrderCommandResult as Schema, schemas);
  if (!isApiObject(v)) return INVALID_API_RESPONSE;
  const order = verifiedOrder(v.order, id);
  if (!order) return INVALID_API_RESPONSE;
  const data = v as OrderCommandResult;
  if (
    input.decision === "reject"
      ? data.paymentRequest !== null
      : !data.paymentRequest || data.paymentRequest.order.orderId !== id
  )
    return INVALID_API_RESPONSE;
  return { ...result, data: { ...data, order } };
}
