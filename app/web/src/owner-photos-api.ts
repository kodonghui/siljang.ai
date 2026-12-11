import { type ApiResult, request } from "./api";
import { INVALID_API_RESPONSE, isApiObject } from "./api-response";
import schemas from "./owner-order-schemas.json";
import type { Portfolio, PortfolioInput, PortfolioItem, PortfolioResult, ReviewList } from "./owner-order-types";
import { uuid } from "./owner-orders-api";
import { type Schema, sanitize } from "./schema-response";
import { signedPhoto } from "./signed-photo";

export const PORTFOLIO_PATH = "/owner/portfolio";
export const REVIEWS_PATH = "/owner/reviews";
const ITEMS_PATH = `${PORTFOLIO_PATH}/items`;

export type PortfolioAction = { kind: "publish"; photo: PortfolioInput } | { kind: "remove"; item: PortfolioItem };

function decode<T>(schema: keyof typeof schemas, raw: unknown): T | null {
  const data = sanitize(raw, schemas[schema] as Schema, schemas);
  return isApiObject(data) ? (data as T) : null;
}

export async function fetchPortfolio(shopId: string, signal: AbortSignal): Promise<ApiResult<Portfolio>> {
  const result = await request<unknown>(PORTFOLIO_PATH, { expectedShopId: shopId, cache: "no-store", signal });
  if (!result.ok) return result;
  const data = decode<Portfolio>("Portfolio", result.data);
  return data?.items.every(signedPhoto) && data.candidates.every(signedPhoto)
    ? { ...result, data }
    : INVALID_API_RESPONSE;
}

export async function fetchReviews(
  search: string,
  shopId: string,
  signal: AbortSignal,
): Promise<ApiResult<ReviewList>> {
  const result = await request<unknown>(REVIEWS_PATH + search, { expectedShopId: shopId, cache: "no-store", signal });
  if (!result.ok) return result;
  const data = decode<ReviewList>("ReviewList", result.data);
  return data?.items.every((review) => review.photos.every(signedPhoto)) ? { ...result, data } : INVALID_API_RESPONSE;
}

export async function changePortfolio(action: PortfolioAction, shopId: string, key: string) {
  const options = { expectedShopId: shopId, key, cache: "no-store" } as const;
  if (action.kind === "remove" && !uuid(action.item.portfolioItemId)) return INVALID_API_RESPONSE;
  const result =
    action.kind === "publish"
      ? await request<unknown>(ITEMS_PATH, { ...options, method: "POST", body: action.photo })
      : await request<unknown>(`${ITEMS_PATH}/${action.item.portfolioItemId}`, { ...options, method: "DELETE" });
  if (!result.ok) return result;
  const data = decode<PortfolioResult>("PortfolioResult", result.data);
  const photo = action.kind === "publish" ? action.photo : action.item;
  const expectedStatus = action.kind === "publish" && data?.outcome === "done" ? 201 : 200;
  if (
    !data ||
    result.status !== expectedStatus ||
    data.item.source !== photo.source ||
    data.item.photoId !== photo.photoId ||
    (action.kind === "remove" && data.item.portfolioItemId !== action.item.portfolioItemId) ||
    !signedPhoto(data.item)
  )
    return INVALID_API_RESPONSE;
  return { ...result, data: { kind: action.kind, ...data } };
}
