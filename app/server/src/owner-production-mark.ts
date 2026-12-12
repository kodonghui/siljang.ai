/** API-052·053 / SPEC-051: 확정된 주문의 제작 표시와 되돌리기. */
import { requireJson } from "./body";
import { completionPhotoNoticeResult, createCompletionPhotoNotice } from "./completion-photo-notice";
import { ownerOrderScope } from "./owner-order-list";
import { type ProductionRow, productionColumns, productionView } from "./owner-production";
import { ownerOfShopScope } from "./owner-scope";
import { ApiError, fieldError } from "./problem";
import type { AccessRequest } from "./routes";
import type { ShopDb } from "./shop-scope";
import { deleteObjects } from "./storage";
import { CONTRACT_UPLOAD_ID, checkUploads, discardUploads, permanentKey, promoteUploads, tempKey } from "./uploads";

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
    if (photoUploadIds.length > 0 && mark !== "completed") throw fieldError("/photoUploadIds", "not_allowed");
  }
  return { baseRevision, mark, photoUploadIds: (photoUploadIds ?? []) as string[] };
}

type ResultRow = ProductionRow & { customer_id: string; time_zone: string };

async function productionCommand(r: AccessRequest, undo: boolean): Promise<Response> {
  const owner = ownerOrderScope(r);
  const id = r.pathId("orderId");
  requireJson(r.req.raw);
  const raw = await r.body();
  const input = parse(raw, undo);
  const origin = new URL(r.req.url).origin;
  const ownerScope = ownerOfShopScope(r.scope);
  const copied: string[] = [];
  let consumed = false;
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
        completionPhotoNotice:
          input.mark === "completed" && !undo ? await completionPhotoNoticeResult(db, id, now) : null,
      },
      subjects: [production.customer_id],
    };
  }
  const response = await r.command({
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
      if (outcome === "done" && input.photoUploadIds.length) {
        const store = r.services.storage();
        const photos = await checkUploads(
          store,
          ownerScope,
          input.photoUploadIds.map((id, index) => ({
            id,
            field: `/photoUploadIds/${index}`,
            purpose: "completion_photo",
          })),
          r.services.now(),
        );
        const copyBatch = crypto.randomUUID();
        const ids: string[] = [];
        // 같은 업로드를 다른 주문에서 동시에 제출하면 소비 키를 같은 순서로 잡는다.
        const byUpload = [...photos.entries()].sort(([, a], [, b]) => a.uploadId.localeCompare(b.uploadId));
        for (const [index, photo] of byUpload) {
          const key = permanentKey(r.scope.shopId, photo.purpose, photo.uploadId, copyBatch);
          const saved = await db.run<{ id: string }>(
            `INSERT INTO completion_photos(shop_id,production_id,position,storage_key,content_type,byte_size,upload_digest)
               SELECT $1,p.id,$3,$4,$5,$6,encode(sha256(convert_to($7,'UTF8')),'hex')
                 FROM productions p WHERE p.shop_id=$1 AND p.order_id=$2
               ON CONFLICT (upload_digest) DO NOTHING RETURNING id`,
            [id, index + 1, key, photo.contentType, photo.byteSize, photo.uploadId],
          );
          const stored = saved.rows[0];
          if (stored === undefined) throw fieldError(photo.field, "upload_not_found");
          ids[index] = stored.id;
          copied.push(key);
        }
        await promoteUploads(store, photos, r.scope.shopId, copyBatch);
        await createCompletionPhotoNotice(db, id, ids, r.services.now(), r.services.customerNoticeSendEnabled);
        consumed = true;
      }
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
      consumed = outcome === "done" && input.photoUploadIds.length > 0;
      return { body: shown.body, access: { action: "read", subjects: shown.subjects } };
    },
    async cleanup(connection, reconnect) {
      if (!copied.length) return;
      try {
        // 응답이 유실된 연결은 다시 쓰지 않는다. 다음 트랜잭션이 새 연결을 연다.
        await reconnect();
        await connection.transaction(async (db) => {
          // 응답을 잃은 쓰기가 같은 주문에서 끝날 때까지 기다린 뒤 다시 조회한다.
          await db.run("SELECT id FROM orders WHERE shop_id=$1 AND id=$2 FOR UPDATE", [id]);
          const used = await db.run<{ storage_key: string }>(
            "SELECT storage_key FROM completion_photos WHERE shop_id=$1 AND storage_key=ANY($2::text[])",
            [copied],
          );
          const committed = new Set(used.rows.map((row) => row.storage_key));
          await deleteObjects(
            r.services.storage(),
            copied.filter((key) => !committed.has(key)),
          );
        });
      } catch {
        r.log("warn", { event: "completion_photo_copy_cleanup_failed", traceId: r.traceId });
      }
    },
  });
  if (consumed && response.status === 200)
    await discardUploads(
      r.services.storage(),
      input.photoUploadIds.map((id) => ({ tempKey: tempKey(ownerScope, id) })),
    );
  return response;
}

export const markProduction = (r: AccessRequest) => productionCommand(r, false);
export const undoProductionMark = (r: AccessRequest) => productionCommand(r, true);
