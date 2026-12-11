import { type ApiResult, request } from "./api";
import { INVALID_API_RESPONSE, isApiObject } from "./api-response";
import schemas from "./owner-order-schemas.json";
import type { ChangeDecisionInput, ChangeRequest } from "./owner-order-types";
import { uuid } from "./owner-orders-api";
import { parseProblem } from "./problems";
import { type Schema, sanitize } from "./schema-response";

export const changeRequestHref = (id: string) => `/owner/change-requests/${id}`;

function verifiedChange(raw: unknown, id: string): ChangeRequest | null {
  const data = sanitize(raw, schemas.ChangeRequest as Schema, schemas);
  if (!isApiObject(data) || data.changeRequestId !== id) return null;
  const change = data as ChangeRequest;
  if (
    (change.differencePayment &&
      (change.differencePayment.order.orderId !== change.order.orderId ||
        change.differencePayment.kind !== "difference")) ||
    (change.status === "awaiting_difference" &&
      (!change.differencePayment || change.amountDelta === null || change.amountDelta <= 0)) ||
    Object.keys(change.changes).length === 0
  )
    return null;
  return {
    ...change,
    // 입금자 이름도 이 화면의 비교·결정에는 사용하지 않는다.
    differencePayment: change.differencePayment ? { ...change.differencePayment, depositorName: null } : null,
  };
}

export async function fetchChangeRequest(
  id: string,
  shopId: string,
  signal: AbortSignal,
): Promise<ApiResult<ChangeRequest>> {
  if (!uuid(id))
    return { ok: false, status: 404, problem: parseProblem({ code: "not_found" }, 404), retryAfterSeconds: null };
  if (!uuid(shopId)) return INVALID_API_RESPONSE;
  const result = await request<unknown>(changeRequestHref(id), { cache: "no-store", expectedShopId: shopId, signal });
  if (!result.ok) return result;
  const data = verifiedChange(result.data, id);
  return data ? { ...result, data } : INVALID_API_RESPONSE;
}

export async function decideChangeRequest(
  id: string,
  shopId: string,
  orderId: string,
  input: ChangeDecisionInput,
  key: string,
): Promise<ApiResult<ChangeRequest>> {
  if (!uuid(id) || !uuid(shopId)) return INVALID_API_RESPONSE;
  const result = await request<unknown>(`${changeRequestHref(id)}/decision`, {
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
  // 명령 결과의 전체 주문에는 연락처 등이 있다. 필요한 변경 요청만 검증하고 보관한다.
  if (!isApiObject(result.data) || !["done", "unchanged"].includes(String(result.data.outcome)))
    return INVALID_API_RESPONSE;
  const data = verifiedChange(result.data.changeRequest, id);
  // 서버는 같은 요청 키를 재생할 때 현재 기록을 다시 읽는다. 그 사이 차액이 결제되거나 닫힐 수 있다.
  const acceptedStatuses =
    input.amountDirection === "up"
      ? result.replayed
        ? ["awaiting_difference", "applied", "closed_no_difference", "closed_by_cancel"]
        : ["awaiting_difference"]
      : ["applied"];
  if (
    !data ||
    data.order.orderId !== orderId ||
    (input.decision === "reject" ? data.status !== "rejected" : !acceptedStatuses.includes(data.status))
  )
    return INVALID_API_RESPONSE;
  return { ...result, data };
}
