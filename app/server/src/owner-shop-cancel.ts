/** API-048 / SPEC-048: 가게 사정 취소. 환불은 결정 업무까지만 남긴다. */
import { requireJson } from "./body";
import { readOwnerOrder } from "./owner-order-detail";
import { ownerOrderScope } from "./owner-order-list";
import { ownerWaitDue } from "./owner-wait";
import { ApiError, fieldError } from "./problem";
import { calculateRefundPreview, lockRefundOrders, refundBasisView } from "./refund-preview";
import type { AccessRequest } from "./routes";
import type { ShopDb } from "./shop-scope";

function parse(raw: unknown) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw fieldError("/", "bad_format");
  const input = raw as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== "baseRevision" && key !== "reason"))
    throw fieldError("/", "unknown_field");
  if (input.baseRevision === undefined) throw fieldError("/baseRevision", "required");
  if (typeof input.baseRevision !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(input.baseRevision))
    throw fieldError("/baseRevision", "bad_format");
  if (input.reason === undefined) throw fieldError("/reason", "required");
  if (typeof input.reason !== "string" || input.reason.includes("\0")) throw fieldError("/reason", "bad_format");
  if (!input.reason.trim()) throw fieldError("/reason", "too_short");
  if ([...input.reason].length > 200) throw fieldError("/reason", "too_long");
  return { revision: input.baseRevision, reason: input.reason };
}

export async function cancelOrderByShop(r: AccessRequest): Promise<Response> {
  const owner = ownerOrderScope(r),
    id = r.pathId("orderId");
  requireJson(r.req.raw);
  const raw = await r.body(),
    input = parse(raw);
  const display = async (db: ShopDb, outcome: "done" | "unchanged", now: Date) => {
    const orders = await lockRefundOrders(db, id);
    const { requested, root } = orders;
    if ([requested, root].some((o) => o.finished_at !== null && +o.finished_at <= +now - 30 * 86400000))
      throw new ApiError("not_found");
    const order = await readOwnerOrder(db, id, owner, r);
    const preview = await calculateRefundPreview(db, orders, "shop_cancel", undefined, undefined, now, "/");
    const refundPreview =
      preview.receivedAmount === 0 ? null : { ...preview, basis: refundBasisView(preview.basis, requested.time_zone) };
    return { body: { outcome, order: order.body, refundPreview }, subjects: order.subjects };
  };
  return r.command({
    pathIds: [id],
    body: raw,
    async execute(db) {
      // 손님 카드의 잠금(손님→상담→주문) 및 환불의 재제작→원래 주문 순서를 함께 지킨다.
      const recipient = await db.found<{ customer_id: string; consultation_id: string }>(
        "SELECT customer_id,consultation_id FROM orders WHERE shop_id=$1 AND id=$2 AND personal_data_purged_at IS NULL",
        [id],
      );
      await db.found("SELECT id FROM customers WHERE shop_id=$1 AND id=$2 FOR KEY SHARE", [recipient.customer_id]);
      await db.found("SELECT id FROM consultations WHERE shop_id=$1 AND id=$2 AND customer_id=$3 FOR KEY SHARE", [
        recipient.consultation_id,
        recipient.customer_id,
      ]);
      const { requested, root } = await lockRefundOrders(db, id);
      const now = r.services.now();
      if ([requested, root].some((o) => o.finished_at !== null && +o.finished_at <= +now - 30 * 86400000))
        throw new ApiError("not_found");
      if (requested.status === "cancelled" && requested.cancel_kind !== "shop") throw new ApiError("already_decided");
      const unchanged = requested.status === "cancelled";
      if (!unchanged && !["requested", "awaiting_payment", "payment_overdue", "confirmed"].includes(requested.status))
        throw new ApiError("invalid_state");
      if (!unchanged && String(requested.lock_version) !== input.revision) throw new ApiError("version_conflict");
      const outcome = unchanged ? "unchanged" : "done";
      if (!unchanged) {
        const saved = await db.found<{ outcome: string }>(
          "SELECT public.cancel_order_by_shop($1,$2,$3,$4,$5,$6) AS outcome FROM shops WHERE id=$1",
          [id, requested.lock_version, now, input.reason, await ownerWaitDue(db, now)],
        );
        if (saved.outcome !== "done") throw new ApiError("invalid_state");
      }
      const shown = await display(db, outcome, now);
      return {
        result: { status: 200, code: outcome, ref: { orderId: id, outcome }, body: shown.body },
        access: { action: unchanged ? "read" : "change", subjects: shown.subjects },
      };
    },
    async render(db, stored) {
      const { orderId, outcome } = stored.ref;
      if (orderId !== id || (outcome !== "done" && outcome !== "unchanged")) throw new ApiError("internal");
      const shown = await display(db, outcome, r.services.now());
      return { body: shown.body, access: { action: "read", subjects: shown.subjects } };
    },
  });
}
