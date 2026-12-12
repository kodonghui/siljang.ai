import { FieldCryptoError } from "./field-crypto";
import { ownerOrderScope, validTime } from "./owner-order-list";
import { fieldError } from "./problem";
import type { AccessRequest } from "./routes";
import { isUuid } from "./shop-scope";
import { toShopIso } from "./time";

interface ReviewRow {
  review_id: string;
  order_id: string;
  order_no: string;
  customer_id: string;
  version: number;
  body: string;
  created_at: Date;
  cursor_at: string;
  time_zone: string;
  photos: {
    id: string;
    storageKey: string;
    consent: "consented" | "not_consented" | "withdrawn";
    inPortfolio: boolean;
  }[];
}

export async function listOwnerReviews(r: AccessRequest): Promise<Response> {
  const owner = ownerOrderScope(r);
  const { limit: rawLimit, cursor } = r.req.query();
  if (rawLimit !== undefined && !/^-?[0-9]+$/.test(rawLimit)) throw fieldError("query:limit", "bad_format");
  const limit = rawLimit === undefined ? 20 : Number(rawLimit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fieldError("query:limit", "out_of_range");
  const context = { purpose: "reviews.list_cursor" as const, shopId: r.scope.shopId };
  let afterAt: string | null = null;
  let afterId: string | null = null;
  if (cursor !== undefined) {
    const match = /^v([1-9][0-9]{0,2})_([A-Za-z0-9_-]+)$/.exec(cursor);
    if (!match || cursor.length > 200) throw fieldError("query:cursor", "bad_format");
    try {
      const value: unknown = JSON.parse(await r.services.fieldCrypto().open(`v${match[1]}:${match[2]}`, context));
      if (!Array.isArray(value) || value.length !== 2 || !validTime(value[0]) || !isUuid(value[1]))
        throw fieldError("query:cursor", "bad_format");
      [afterAt, afterId] = value;
    } catch (error) {
      if (error instanceof FieldCryptoError || error instanceof SyntaxError)
        throw fieldError("query:cursor", "bad_format");
      throw error;
    }
  }
  return r.read(async (db) => {
    const { rows } = await db.run<ReviewRow>(
      "SELECT * FROM read_owner_reviews($1,$2,$3,$4,$5) ORDER BY created_at DESC,review_id",
      [owner, afterAt, afterId, limit + 1],
    );
    const page = rows.slice(0, limit);
    const now = r.services.now();
    const origin = new URL(r.req.url).origin;
    const items = await Promise.all(
      page.map(async (row) => ({
        reviewId: row.review_id,
        order: { orderId: row.order_id, orderNo: row.order_no },
        version: row.version,
        body: row.body,
        createdAt: toShopIso(row.created_at, row.time_zone),
        photos: await Promise.all(
          row.photos.map(async ({ id, storageKey, consent, inPortfolio }) => ({
            photoId: id,
            url: await r.services.fileUrls().sign(storageKey, origin, now),
            consent,
            inPortfolio,
          })),
        ),
      })),
    );
    const last = page.at(-1);
    const nextCursor =
      rows.length > limit && last !== undefined
        ? (await r.services.fieldCrypto().seal(JSON.stringify([last.cursor_at, last.review_id]), context)).replace(
            ":",
            "_",
          )
        : null;
    return { body: { items, nextCursor }, subjects: page.map((row) => row.customer_id) };
  });
}
