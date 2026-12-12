import { type ApiResult, request } from "./api";
import { INVALID_API_RESPONSE, isApiObject } from "./api-response";
import { photoUrl, verifiedOrder } from "./owner-order-detail-api";
import schemas from "./owner-order-schemas.json";
import type {
  HandoverInput,
  OrderCommandResult,
  Production,
  ProductionDay,
  ProductionMarkInput,
  ProductionResult,
} from "./owner-order-types";
import { type Schema, sanitize } from "./schema-response";

export type WorkOrder = ProductionDay["items"][number];
export type Mark = ProductionMarkInput["mark"];
export type WorkChoice =
  | { action: "mark" | "undo"; mark: Mark; photoUploadIds?: string[] }
  | { action: "handover"; kind: HandoverInput["kind"] }
  | { action: "no-pickup" | "discard" };
export type WorkInput = WorkChoice & {
  orderId: string;
  baseRevision: string;
  confirm?: HandoverInput["confirm"];
};
export type WorkResult = ProductionResult | OrderCommandResult;

export async function fetchWorkTimeZone(shopId: string, signal: AbortSignal): Promise<ApiResult<string>> {
  const result = await request<unknown>("/owner/shop", { cache: "no-store", signal });
  if (!result.ok) return result;
  const data = result.data;
  if (!isApiObject(data) || data.shopId !== shopId || typeof data.timeZone !== "string") return INVALID_API_RESPONSE;
  try {
    new Intl.DateTimeFormat("en", { timeZone: data.timeZone });
    return { ...result, data: data.timeZone };
  } catch {
    return INVALID_API_RESPONSE;
  }
}

function verifiedProduction(value: Production) {
  return value.completionPhotos.every((photo) => photoUrl(photo.url));
}

export async function fetchWorkDay(
  day: string,
  shopId: string,
  signal: AbortSignal,
): Promise<ApiResult<ProductionDay>> {
  const result = await request<unknown>(`/owner/production-days/${day}`, {
    cache: "no-store",
    expectedShopId: shopId,
    signal,
  });
  if (!result.ok) return result;
  const sanitized = sanitize(result.data, schemas.ProductionDay as Schema, schemas);
  if (!isApiObject(sanitized)) return INVALID_API_RESPONSE;
  const data = sanitized as ProductionDay;
  const ids = data.items.map((row) => row.order.orderId);
  if (
    data.day !== day ||
    new Set(ids).size !== ids.length ||
    !data.items.every((row) => row.pickupAt.slice(0, 10) === day && verifiedProduction(row.production))
  )
    return INVALID_API_RESPONSE;
  return { ...result, data };
}

export async function sendWorkChoice(input: WorkInput, shopId: string, key: string): Promise<ApiResult<WorkResult>> {
  const { action, orderId, baseRevision } = input;
  const path = {
    mark: "production-marks",
    undo: "production-marks/undo",
    handover: "handover",
    "no-pickup": "no-pickup",
    discard: "discard",
  }[action];
  const body =
    "mark" in input
      ? { baseRevision, mark: input.mark, ...(input.photoUploadIds ? { photoUploadIds: input.photoUploadIds } : {}) }
      : "kind" in input
        ? { baseRevision, kind: input.kind, ...(input.confirm ? { confirm: input.confirm } : {}) }
        : { baseRevision };
  const result = await request<unknown>(`/owner/orders/${orderId}/${path}`, {
    method: "POST",
    expectedShopId: shopId,
    body,
    key,
  });
  if (!result.ok) {
    if (
      result.problem?.code === "confirmation_required" &&
      (action !== "handover" ||
        result.problem.confirm?.length !== 1 ||
        result.problem.confirm[0]?.kind !== "not_pickup_day")
    )
      return INVALID_API_RESPONSE;
    return result;
  }
  if ("mark" in input) {
    const sanitized = sanitize(result.data, schemas.ProductionResult as Schema, schemas);
    if (!isApiObject(sanitized)) return INVALID_API_RESPONSE;
    const data = sanitized as ProductionResult;
    return verifiedProduction(data.production) ? { ...result, data } : INVALID_API_RESPONSE;
  }
  const sanitized = sanitize(result.data, schemas.OrderCommandResult as Schema, schemas);
  if (!isApiObject(sanitized)) return INVALID_API_RESPONSE;
  const data = sanitized as OrderCommandResult;
  const order = verifiedOrder(data.order, orderId);
  return order?.production ? { ...result, data: { ...data, order } } : INVALID_API_RESPONSE;
}
