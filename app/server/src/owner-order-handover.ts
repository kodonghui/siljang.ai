/** API-054~056 / SPEC-054·055: 인도, 미수령 및 폐기. */
import { requireJson } from "./body";
import { readOwnerOrder } from "./owner-order-detail";
import { ownerOrderScope } from "./owner-order-list";
import { ApiError, fieldError } from "./problem";
import type { AccessRequest } from "./routes";
import type { ShopDb } from "./shop-scope";

type Action = "handover" | "no_pickup" | "discard";

function parse(raw: unknown, action: Action) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw fieldError("/", "bad_format");
  const input = raw as Record<string, unknown>;
  const allowed = action === "handover" ? ["baseRevision", "kind", "confirm"] : ["baseRevision"];
  if (Object.keys(input).some((key) => !allowed.includes(key))) throw fieldError("/", "unknown_field");
  const { baseRevision, kind, confirm = [] } = input;
  if (baseRevision === undefined) throw fieldError("/baseRevision", "required");
  if (typeof baseRevision !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(baseRevision))
    throw fieldError("/baseRevision", "bad_format");
  if (action !== "handover") return { baseRevision, kind: null, confirmed: false };
  if (kind === undefined) throw fieldError("/kind", "required");
  if (kind !== "pickup" && kind !== "courier") throw fieldError("/kind", "not_allowed");
  if (!Array.isArray(confirm) || confirm.some((reason) => reason !== "not_pickup_day"))
    throw fieldError("/confirm", "not_allowed");
  if (confirm.length > 1) throw fieldError("/confirm", "duplicate");
  return { baseRevision, kind, confirmed: confirm.length === 1 };
}

async function disposition(r: AccessRequest, action: Action): Promise<Response> {
  const owner = ownerOrderScope(r);
  const id = r.pathId("orderId");
  requireJson(r.req.raw);
  const raw = await r.body();
  const input = parse(raw, action);
  async function display(db: ShopDb, outcome: "done" | "unchanged") {
    const shown = await readOwnerOrder(db, id, owner, r);
    return { body: { outcome, order: shown.body, paymentRequest: null }, subjects: shown.subjects };
  }
  return r.command({
    pathIds: [id],
    body: raw,
    async execute(db) {
      const { outcome } = await db.found<{ outcome: string }>(
        "SELECT public.record_order_disposition($1,$2,$3,$4,$5,$6,$7) AS outcome FROM shops WHERE id=$1",
        [id, owner, input.baseRevision, action, input.kind, input.confirmed],
      );
      if (outcome === "confirmation_required") {
        const { day } = await db.found<{ day: string }>(
          `SELECT (o.pickup_at AT TIME ZONE s.time_zone)::date::text AS day
           FROM orders o JOIN shops s ON s.id=$1 WHERE o.shop_id=$1 AND o.id=$2`,
          [id],
        );
        throw new ApiError(outcome, {
          detail: "오늘이 픽업 날이 아니에요. 그래도 인도를 기록할까요?",
          confirm: [{ kind: "not_pickup_day", day }],
        });
      }
      if (
        outcome === "not_found" ||
        outcome === "invalid_state" ||
        outcome === "already_decided" ||
        outcome === "version_conflict"
      )
        throw new ApiError(outcome);
      if (outcome !== "done" && outcome !== "unchanged") throw new ApiError("internal");
      const shown = await display(db, outcome);
      return {
        result: { status: 200, code: outcome, ref: { orderId: id }, body: shown.body },
        access: { action: outcome === "done" ? "change" : "read", subjects: shown.subjects },
      };
    },
    async render(db, stored) {
      if (stored.ref.orderId !== id || (stored.code !== "done" && stored.code !== "unchanged"))
        throw new ApiError("internal");
      const shown = await display(db, stored.code);
      return { body: shown.body, access: { action: "read", subjects: shown.subjects } };
    },
  });
}

export const handOverOrder = (r: AccessRequest) => disposition(r, "handover");
export const markNoPickup = (r: AccessRequest) => disposition(r, "no_pickup");
export const discardOrder = (r: AccessRequest) => disposition(r, "discard");
