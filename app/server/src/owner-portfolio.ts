/** API-067~069. 사장님 가게에서만 사진을 보고 게시 상태를 바꾼다. */
import { requireJson } from "./body";
import { ownerOrderScope } from "./owner-order-list";
import { ApiError, fieldError } from "./problem";
import type { AccessRequest } from "./routes";
import { isUuid, type ShopDb } from "./shop-scope";
import { toShopIso } from "./time";

type Source = "completion_photo" | "review_photo";

interface PortfolioRow {
  item_id: string | null;
  source: Source;
  photo_id: string;
  storage_key: string;
  order_id: string | null;
  order_no: string | null;
  customer_id: string;
  time_zone: string;
  consent: "consented" | "not_consented" | "withdrawn";
  published_at: Date | null;
}

async function portfolioRows(db: ShopDb, owner: string, now: Date, id: string | null) {
  return (await db.run<PortfolioRow>("SELECT * FROM public.read_owner_portfolio($1,$2,$3,$4)", [owner, now, id])).rows;
}

function photoViewer(r: AccessRequest, now: Date) {
  const origin = new URL(r.req.url).origin;
  return async (row: PortfolioRow) => ({
    source: row.source,
    photoId: row.photo_id,
    url: await r.services.fileUrls().sign(row.storage_key, origin, now),
  });
}

function asItem(row: PortfolioRow, photo: Awaited<ReturnType<ReturnType<typeof photoViewer>>>) {
  if (row.item_id === null || row.published_at === null) throw new ApiError("internal");
  return { ...photo, portfolioItemId: row.item_id, publishedAt: toShopIso(row.published_at, row.time_zone) };
}

export function getOwnerPortfolio(r: AccessRequest): Promise<Response> {
  const owner = ownerOrderScope(r);
  return r.read(async (db) => {
    const now = r.services.now();
    const rows = await portfolioRows(db, owner, now, null);
    const photo = photoViewer(r, now);
    const entries = await Promise.all(rows.map(async (row) => ({ row, photo: await photo(row) })));
    return {
      body: {
        items: entries.filter(({ row }) => row.item_id !== null).map(({ row, photo }) => asItem(row, photo)),
        candidates: entries
          .filter(({ row }) => row.item_id === null)
          .map(({ row, photo }) => ({
            ...photo,
            order:
              row.order_no === null || row.order_id === null ? null : { orderId: row.order_id, orderNo: row.order_no },
            consent: row.consent,
          })),
      },
      subjects: rows.map((row) => row.customer_id),
    };
  });
}

async function photoResult(
  db: ShopDb,
  r: AccessRequest,
  owner: string,
  id: string,
  outcome: "done" | "unchanged",
  now: Date,
) {
  const [row] = await portfolioRows(db, owner, now, id);
  if (row === undefined) throw new ApiError("not_found");
  return { body: { outcome, item: asItem(row, await photoViewer(r, now)(row)) }, subjects: [row.customer_id] };
}

function parsePublish(raw: unknown) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw fieldError("/", "bad_format");
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== "source" && key !== "photoId")) throw fieldError("/", "unknown_field");
  if (input.source === undefined) throw fieldError("/source", "required");
  if (input.source !== "completion_photo" && input.source !== "review_photo")
    throw fieldError("/source", "not_allowed");
  if (input.photoId === undefined) throw fieldError("/photoId", "required");
  if (!isUuid(input.photoId)) throw fieldError("/photoId", "bad_format");
  return { source: input.source, photoId: input.photoId };
}

function portfolioCommand(
  r: AccessRequest,
  owner: string,
  body: unknown,
  removeId: string | null,
  change: (db: ShopDb, now: Date) => Promise<{ outcome: string; item_id: string | null }>,
) {
  return r.command({
    pathIds: removeId === null ? [] : [removeId],
    body,
    async execute(db) {
      const now = r.services.now();
      const { outcome, item_id } = await change(db, now);
      if (outcome === "reference_not_found") throw fieldError("/photoId", "reference_not_found");
      if (outcome === "photo_consent_missing" || outcome === "not_found") throw new ApiError(outcome);
      if (item_id === null || (outcome !== "done" && outcome !== "unchanged")) throw new ApiError("internal");
      const shown = await photoResult(db, r, owner, item_id, outcome, now);
      return {
        result: {
          status: outcome === "done" && removeId === null ? 201 : 200,
          code: outcome,
          ref: { itemId: item_id },
          body: shown.body,
        },
        access: { action: outcome === "done" ? "change" : "read", subjects: shown.subjects },
      };
    },
    async render(db, stored) {
      const id = stored.ref.itemId;
      if (
        !isUuid(id) ||
        (removeId !== null && id !== removeId) ||
        (stored.code !== "done" && stored.code !== "unchanged")
      )
        throw new ApiError("internal");
      const shown = await photoResult(db, r, owner, id, stored.code, r.services.now());
      return { body: shown.body, access: { action: "read", subjects: shown.subjects } };
    },
  });
}

export async function publishOwnerPortfolio(r: AccessRequest): Promise<Response> {
  const owner = ownerOrderScope(r);
  requireJson(r.req.raw);
  const body = await r.body();
  const { source, photoId } = parsePublish(body);
  return portfolioCommand(r, owner, body, null, (db, now) =>
    db.found("SELECT * FROM public.publish_owner_portfolio_photo($1,$2,$3,$4,$5)", [owner, source, photoId, now]),
  );
}

export function removeOwnerPortfolio(r: AccessRequest): Promise<Response> {
  const owner = ownerOrderScope(r);
  const id = r.pathId("portfolioItemId");
  if (r.req.raw.body !== null) throw fieldError("/", "not_allowed");
  return portfolioCommand(r, owner, null, id, async (db, now) => ({
    ...(await db.found<{ outcome: string }>("SELECT public.unpublish_owner_portfolio_item($1,$2,$3,$4) AS outcome", [
      owner,
      id,
      now,
    ])),
    item_id: id,
  }));
}
