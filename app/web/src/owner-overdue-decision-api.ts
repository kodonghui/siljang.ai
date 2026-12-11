import { type ApiResult, request } from "./api";
import { INVALID_API_RESPONSE, isApiObject } from "./api-response";
import { verifiedOrder } from "./owner-order-detail-api";
import schemas from "./owner-order-schemas.json";
import type { Order, OrderCommandResult } from "./owner-order-types";
import { uuid } from "./owner-orders-api";
import { type Schema, sanitize } from "./schema-response";

export type OverdueDecisionInput = {
  baseRevision: string;
  decision: "wait" | "cancel";
  confirm?: readonly ("overbooking" | "closed_day" | "past_cutoff")[];
};

export async function decideOverdueOrder(
  id: string,
  shopId: string,
  input: OverdueDecisionInput,
  key: string,
): Promise<ApiResult<OrderCommandResult>> {
  if (!uuid(id) || !uuid(shopId)) return INVALID_API_RESPONSE;
  const result = await request<unknown>(`/owner/orders/${id}/overdue-decision`, {
    method: "POST",
    body: input,
    key,
    cache: "no-store",
    expectedShopId: shopId,
  });
  if (!result.ok) {
    if (
      result.problem?.code === "confirmation_required" &&
      (input.decision !== "wait" ||
        !result.problem.confirm.length ||
        result.problem.confirm.some(
          (c) =>
            !["overbooking", "closed_day", "past_cutoff"].includes(c.kind) ||
            input.confirm?.includes(c.kind as NonNullable<OverdueDecisionInput["confirm"]>[number]),
        ))
    )
      return INVALID_API_RESPONSE;
    return result;
  }
  const value = sanitize(result.data, schemas.OrderCommandResult as Schema, schemas);
  if (!isApiObject(value)) return INVALID_API_RESPONSE;
  const order = verifiedOrder(value.order, id);
  if (!order) return INVALID_API_RESPONSE;
  const data = value as OrderCommandResult;
  const p = data.paymentRequest;
  if (
    input.decision === "cancel"
      ? p !== null
      : p?.kind !== "reissue" ||
        p.order.orderId !== id ||
        !order.paymentRequests.some(
          (item) => item.paymentRequestId === p.paymentRequestId && item.revision === p.revision,
        )
  )
    return INVALID_API_RESPONSE;
  return { ...result, data: { ...data, order } };
}

/** API-045의 현재 기록으로 명백히 불가능한 결정만 제외한다(최종 확인은 API-047). */
export function overdueChoices(order: Order, now: number) {
  // API-045는 발행 시각 및 ID 내림차순으로 반환한다. 서버와 같은 최근 일반 안내.
  const payment = order.paymentRequests.find((p) => p.kind !== "difference");
  const unresolved = Boolean(
    payment?.claimedAt &&
      !payment.claimRejectedAt &&
      !order.payments.some(
        (p) =>
          p.paymentRequestId === payment.paymentRequestId &&
          p.voidedAt &&
          payment.claimedAt &&
          Date.parse(p.voidedAt) >= Date.parse(payment.claimedAt),
      ),
  );
  const lateClaim = Boolean(
    unresolved && payment?.claimedAt && Date.parse(payment.claimedAt) >= Date.parse(payment.dueAt),
  );
  const eligible = Boolean(
    order.status === "payment_overdue" &&
      !order.remakeOf &&
      !order.payments.some((p) => !p.voidedAt) &&
      payment?.expiredAt &&
      Date.parse(payment.expiredAt) <= now &&
      payment.arrivedAmount === null &&
      (!payment.claimedAt || Date.parse(payment.claimedAt) <= now) &&
      (payment.status === "expired" || (payment.status === "claimed" && lateClaim)) &&
      (!unresolved || lateClaim || Date.parse(payment.expiredAt) >= Date.parse(payment.dueCapAt)) &&
      !order.paymentRequests.some((p) => p !== payment && ["open", "claimed", "mismatch", "paid"].includes(p.status)),
  );
  const pickupPassed = Date.parse(order.pickupAt) <= now;
  const amountPending = Boolean(payment?.needsAmountConfirm && !payment.amountConfirmedAt && !payment.amountDeclinedAt);
  return {
    payment,
    unresolved,
    lateClaim,
    amountPending,
    pickupPassed,
    cancel: eligible,
    wait: eligible && !pickupPassed && (!unresolved || Boolean(payment?.depositorName && !amountPending)),
  };
}
