/** API-052·053 / SPEC-051: 확정된 주문의 제작 표시와 되돌리기. */
import { requireJson } from "./body";
import { ownerOrderScope } from "./owner-order-list";
import { type ProductionRow, productionColumns, productionView } from "./owner-production";
import { ApiError, fieldError } from "./problem";
import type { AccessRequest } from "./routes";
import type { ShopDb } from "./shop-scope";
import { CONTRACT_UPLOAD_ID } from "./uploads";

function parse(raw: unknown, undo: boolean) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw fieldError("/", "bad_format");
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== "baseRevision" && key !== "mark" && (undo || key !== "photoUploadIds")))
    throw fieldError("/", "unknown_field");
  const { baseRevision, mark, photoUploadIds } = input;
  if (baseRevision === undefined) throw fieldError("/baseRevision", "required");
  if (typeof baseRevision !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(baseRevision))
    throw fieldError("/baseRevision", "bad_format");
  if (mark === undefined) throw fieldError("/mark", "required");
  if (mark !== "custom_material_ordered" && mark !== "production_started" && mark !== "completed")
    throw fieldError("/mark", "not_allowed");

  if (photoUploadIds !== undefined) {
    if (!Array.isArray(photoUploadIds)) throw fieldError("/photoUploadIds", "bad_format");
    if (photoUploadIds.length > 5) throw fieldError("/photoUploadIds", "too_many");
    for (const [index, value] of photoUploadIds.entries()) {
      if (typeof value !== "string" || !CONTRACT_UPLOAD_ID.test(value))
        throw fieldError(`/photoUploadIds/${index}`, "bad_format");
    }
    if (new Set(photoUploadIds).size !== photoUploadIds.length) throw fieldError("/photoUploadIds", "duplicate");
    if (photoUploadIds.length > 0) {
      if (mark !== "completed") throw fieldError("/photoUploadIds", "not_allowed");
      // TASK-135에서 완료 사진을 소비하기 전까지 사진 요청은 쓰기 전에 반환한다.
      throw fieldError("/photoUploadIds/0", "upload_not_found");
    }
  }
  return { baseRevision, mark };
}

type ResultRow = ProductionRow & { customer_id: string; time_zone: string };

async function productionCommand(r: AccessRequest, undo: boolean): Promise<Response> {
  const owner = ownerOrderScope(r);
  const id = r.pathId("orderId");
  requireJson(r.req.raw);
  const raw = await r.body();
  const input = parse(raw, undo);
  const origin = new URL(r.req.url).origin;
  async function display(db: ShopDb, outcome: "done" | "unchanged", productionId: string | null = null) {
    const now = r.services.now();
    const production = await db.found<ResultRow>(
      `SELECT o.customer_id,s.time_zone,${productionColumns("$4")}
       FROM productions prod JOIN orders o ON o.shop_id=$1 AND o.id=prod.order_id
       JOIN shops s ON s.id=$1 AND s.owner_id=$3
       WHERE prod.shop_id=$1 AND prod.order_id=$2 AND o.personal_data_purged_at IS NULL
         AND ($5::uuid IS NULL OR prod.id=$5)
         AND (o.finished_at IS NULL OR o.finished_at>$4::timestamptz-interval '30 days')`,
      [id, owner, now, productionId],
    );
    return {
      body: {
        outcome,
        production: await productionView(production, production.time_zone, (key) =>
          r.services.fileUrls().sign(key, origin, now),
        ),
        completionPhotoNotice: null,
      },
      subjects: [production.customer_id],
    };
  }
  return r.command({
    pathIds: [id],
    body: raw,
    async execute(db) {
      const { outcome } = await db.found<{ outcome: string }>(
        "SELECT public.change_production_mark($1,$2,$3,$4,$5,$6) AS outcome FROM shops WHERE id=$1",
        [id, owner, input.baseRevision, input.mark, undo],
      );
      if (
        outcome === "not_found" ||
        outcome === "invalid_state" ||
        outcome === "version_conflict" ||
        outcome === "undo_window_passed"
      )
        throw new ApiError(outcome);
      if (outcome !== "done" && outcome !== "unchanged") throw new ApiError("internal");
      const shown = await display(db, outcome);
      return {
        result: {
          status: 200,
          code: outcome,
          ref: { productionId: shown.body.production.productionId },
          body: shown.body,
        },
        access: { action: outcome === "done" ? "change" : "read", subjects: shown.subjects },
      };
    },
    async render(db, stored) {
      const outcome = stored.code;
      const productionId = stored.ref.productionId;
      if (typeof productionId !== "string" || (outcome !== "done" && outcome !== "unchanged"))
        throw new ApiError("internal");
      const shown = await display(db, outcome, productionId);
      return { body: shown.body, access: { action: "read", subjects: shown.subjects } };
    },
  });
}

export const markProduction = (r: AccessRequest) => productionCommand(r, false);
export const undoProductionMark = (r: AccessRequest) => productionCommand(r, true);
