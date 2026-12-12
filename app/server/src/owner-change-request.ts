/** API-062: 가게 소유의 변경 요청만 현재 주문 및 차액 안내와 함께 읽는다. */

import { requireJson } from "./body";
import { changeDeadlineFor } from "./change-card-presentation";
import { camel, readOwnerOrder } from "./owner-order-detail";
import { ownerOrderScope } from "./owner-order-list";
import { readOwnerPaymentRequest } from "./owner-payment-requests";
import { ownerWaitDue } from "./owner-wait";
import { ApiError, CHANGE_DECISION_DETAILS, CUSTOM_ORDER_NO_ANSWER_DETAIL, fieldError } from "./problem";
import type { AccessRequest } from "./routes";
import type { ShopDb } from "./shop-scope";
import { toShopIso, toShopLocal } from "./time";

type Row = Record<string, unknown> & {
  customer_id: string;
  time_zone: string;
  order_id: string;
  order_no: string;
  difference_id: string | null;
  base_pickup_at: Date;
  change_deadline_hours: number;
  base_details: Record<string, unknown>;
};
export async function readOwnerChangeRequest(db: ShopDb, id: string, owner: string, now: Date) {
  await db.found(
    `SELECT o.id FROM change_requests c JOIN orders o ON o.shop_id=$1 AND o.id=c.order_id
      JOIN shops s ON s.id=$1 AND s.owner_id=$3
      WHERE c.shop_id=$1 AND c.id=$2 AND o.personal_data_purged_at IS NULL
      AND (o.finished_at IS NULL OR o.finished_at>$4::timestamptz-interval '30 days') FOR SHARE OF o`,
    [id, owner, now],
  );
  const row = await db.found<Row>(
    `SELECT c.id AS change_request_id,o.id AS order_id,o.order_no,o.customer_id,s.time_zone,
      c.base_version,o.version AS order_version,d.amount AS order_amount,c.changes,c.new_pickup_at,c.needs_owner_day,
      (o.remake_of_order_id IS NOT NULL) AS is_remake,
      jsonb_build_object('size',sz.name,'flavor',fl.name,'design',coalesce(cat.name,de.name),
        'extras',coalesce((SELECT jsonb_agg(po.name ORDER BY po.position,po.id)
          FROM order_detail_extras ex JOIN price_options po ON po.shop_id=$1 AND po.id=ex.option_id AND po.price_list_id=ex.price_list_id
          WHERE ex.shop_id=$1 AND ex.order_detail_id=base.id),'[]'::jsonb),
        'designNotes',base.design_notes,'lettering',base.lettering,'colors',base.colors,
        'courierPickup',base.courier_pickup) AS base_details,
      c.status,c.amount_delta,c.reject_reason,base.pickup_at AS base_pickup_at,r.change_deadline_hours,
      c.decided_at,c.applied_version,c.applied_at,c.closed_at,c.created_at,c.lock_version::text AS revision,
      (SELECT p.id FROM payment_requests p WHERE p.shop_id=$1 AND p.order_id=o.id AND p.change_request_id=c.id
       AND p.kind='difference' ORDER BY p.issued_at DESC,p.id DESC LIMIT 1) AS difference_id
      FROM change_requests c JOIN orders o ON o.shop_id=$1 AND o.id=c.order_id
      JOIN shops s ON s.id=$1 AND s.owner_id=$3
      JOIN order_details d ON d.shop_id=$1 AND d.order_id=o.id AND d.version=o.version
      JOIN order_details base ON base.shop_id=$1 AND base.order_id=o.id AND base.version=c.base_version
      LEFT JOIN price_options sz ON sz.shop_id=$1 AND sz.id=base.size_option_id AND sz.price_list_id=base.price_list_id
      LEFT JOIN price_options fl ON fl.shop_id=$1 AND fl.id=base.flavor_option_id AND fl.price_list_id=base.price_list_id
      LEFT JOIN price_options de ON de.shop_id=$1 AND de.id=base.design_option_id AND de.price_list_id=base.price_list_id
      LEFT JOIN designs cat ON cat.shop_id=$1 AND cat.id=base.design_id AND cat.price_list_id=base.price_list_id
      JOIN orders root ON root.shop_id=$1 AND root.id=coalesce(o.remake_of_order_id,o.id)
      JOIN operating_rules r ON r.shop_id=$1 AND r.id=root.operating_rules_id
      WHERE c.shop_id=$1 AND c.id=$2 AND o.personal_data_purged_at IS NULL
      AND (o.finished_at IS NULL OR o.finished_at>$4::timestamptz-interval '30 days')`,
    [id, owner, now],
  );
  const {
    customer_id,
    time_zone,
    order_id,
    order_no,
    difference_id,
    base_pickup_at,
    base_details,
    change_deadline_hours,
    ...details
  } = row;
  return {
    body: {
      ...camel(details, time_zone),
      baseDetails: { ...base_details, pickupAt: toShopIso(base_pickup_at, time_zone) },
      changeDeadlineAt: toShopIso(changeDeadlineFor(base_pickup_at, change_deadline_hours), time_zone),
      order: { orderId: order_id, orderNo: order_no },
      differencePayment:
        difference_id === null ? null : (await readOwnerPaymentRequest(db, difference_id, owner, now)).body,
    },
    subjects: [customer_id],
  };
}
export async function getOwnerChangeRequest(r: AccessRequest) {
  const owner = ownerOrderScope(r),
    id = r.pathId("changeRequestId");
  return r.read((db) => readOwnerChangeRequest(db, id, owner, r.services.now()));
}

type Confirm = "closed_day" | "overbooking";
export function parseChangeDecision(raw: unknown) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw fieldError("/", "bad_format");
  const input = raw as Record<string, unknown>;
  if (
    Object.keys(input).some(
      (k) =>
        !["baseRevision", "decision", "amountDirection", "amountDifference", "rejectReason", "confirm"].includes(k),
    )
  )
    throw fieldError("/", "unknown_field");
  if (input.baseRevision === undefined) throw fieldError("/baseRevision", "required");
  if (typeof input.baseRevision !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(input.baseRevision))
    throw fieldError("/baseRevision", "bad_format");
  if (input.decision === undefined) throw fieldError("/decision", "required");
  if (input.decision !== "accept" && input.decision !== "reject") throw fieldError("/decision", "not_allowed");
  const confirm = input.confirm === undefined ? [] : input.confirm;
  if (!Array.isArray(confirm) || confirm.some((x) => x !== "closed_day" && x !== "overbooking"))
    throw fieldError("/confirm", "not_allowed");
  if (confirm.length > 2) throw fieldError("/confirm", "too_many");
  if (new Set(confirm).size !== confirm.length) throw fieldError("/confirm", "duplicate");
  let delta: number | null = null;
  if (input.decision === "reject") {
    if (input.amountDifference !== undefined) throw fieldError("/amountDifference", "not_allowed");
    if (input.amountDirection !== undefined) throw fieldError("/amountDirection", "not_allowed");
  } else {
    if (input.rejectReason !== undefined) throw fieldError("/rejectReason", "not_allowed");
    if (input.amountDirection === undefined) throw fieldError("/amountDirection", "required");
    if (!["same", "up", "down"].includes(input.amountDirection as string))
      throw fieldError("/amountDirection", "not_allowed");
    if (input.amountDirection === "same") {
      if (input.amountDifference !== undefined) throw fieldError("/amountDifference", "not_allowed");
      delta = 0;
    } else {
      if (input.amountDifference === undefined) throw fieldError("/amountDifference", "required");
      if (typeof input.amountDifference !== "number" || !Number.isInteger(input.amountDifference))
        throw fieldError("/amountDifference", "bad_format");
      if (input.amountDifference < 1 || input.amountDifference > 10000000)
        throw fieldError("/amountDifference", "out_of_range");
      delta = input.amountDirection === "up" ? input.amountDifference : -input.amountDifference;
    }
  }
  const reason = input.rejectReason;
  if (reason !== undefined && (typeof reason !== "string" || reason.includes("\0") || /[\uD800-\uDFFF]/u.test(reason)))
    throw fieldError("/rejectReason", "bad_format");
  if (typeof reason === "string" && [...reason].length > 200) throw fieldError("/rejectReason", "too_long");
  return {
    revision: input.baseRevision,
    decision: input.decision,
    delta,
    reason: reason ?? null,
    confirm: confirm as Confirm[],
  };
}

export async function decideOwnerChangeRequest(r: AccessRequest): Promise<Response> {
  const owner = ownerOrderScope(r),
    id = r.pathId("changeRequestId");
  requireJson(r.req.raw);
  const raw = await r.body(),
    input = parseChangeDecision(raw);
  const display = async (db: ShopDb, now: Date) => {
    const change = await readOwnerChangeRequest(db, id, owner, now);
    const order = await readOwnerOrder(db, change.body.order.orderId, owner, r, now);
    return {
      body: {
        outcome: "done",
        changeRequest: change.body,
        order: order.body,
        paymentRequest: change.body.differencePayment,
      },
      subjects: change.subjects,
    };
  };
  return r.command({
    pathIds: [id],
    body: raw,
    async execute(db) {
      const now = r.services.now();
      // 권한 없는 ID에는 설정을 조회하지 않는다. 함수의 잠금 아래 동일한 소유·상태 조건을 다시 검사한다.
      await db.found(
        "SELECT c.id FROM change_requests c JOIN shops s ON s.id=$1 AND s.owner_id=$3 WHERE c.shop_id=$1 AND c.id=$2",
        [id, owner],
      );
      const waitDue = input.delta !== null && input.delta < 0 ? await ownerWaitDue(db, now) : now;
      const { outcome } = await db.found<{ outcome: string }>(
        "SELECT public.decide_owner_change($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS outcome FROM shops WHERE id=$1",
        [id, owner, input.revision, now, input.decision, input.delta, input.reason, input.confirm, waitDue],
      );
      if (outcome === "closed_now") {
        const change = await readOwnerChangeRequest(db, id, owner, now);
        return {
          result: {
            kind: "committed_problem",
            status: 409,
            code: "invalid_state",
            ref: { changeNoAnswer: 1 },
            body: undefined,
          },
          access: { action: "change", subjects: change.subjects },
        };
      }
      if (outcome === "closed_no_answer")
        throw new ApiError("invalid_state", { detail: CUSTOM_ORDER_NO_ANSWER_DETAIL });
      if (outcome === "pickup_unavailable")
        throw new ApiError("invalid_state", { detail: CHANGE_DECISION_DETAILS.pickup });
      if (outcome === "option_unavailable")
        throw new ApiError("invalid_state", { detail: CHANGE_DECISION_DETAILS.option });
      if (outcome === "remake_amount") throw fieldError("/amountDirection", "not_allowed");
      if (outcome === "amount_range") throw fieldError("/amountDifference", "out_of_range");
      if (outcome === "confirm_both" || outcome === "confirm_closed" || outcome === "confirm_over") {
        const change = await readOwnerChangeRequest(db, id, owner, now);
        const pickup = change.body as Record<string, unknown>;
        const { time_zone } = await db.found<{ time_zone: string }>("SELECT time_zone FROM shops WHERE id=$1");
        const day = toShopLocal(new Date(String(pickup.newPickupAt)), time_zone).date;
        const confirm: { kind: Confirm; day: string }[] = [];
        if (outcome !== "confirm_over") confirm.push({ kind: "closed_day", day });
        if (outcome !== "confirm_closed") confirm.push({ kind: "overbooking", day });
        throw new ApiError("confirmation_required", { confirm });
      }
      if (
        outcome === "not_found" ||
        outcome === "order_cancelled" ||
        outcome === "already_decided" ||
        outcome === "version_conflict" ||
        outcome === "invalid_state"
      )
        throw new ApiError(outcome);
      if (outcome !== "done") throw new ApiError("internal");
      const shown = await display(db, now);
      return {
        result: { status: 200, code: "done", ref: { changeRequestId: id }, body: shown.body },
        access: { action: "change", subjects: shown.subjects },
      };
    },
    async render(db, stored) {
      if (stored.ref.changeRequestId !== id) throw new ApiError("internal");
      const shown = await display(db, r.services.now());
      return { body: shown.body, access: { action: "read", subjects: shown.subjects } };
    },
  });
}
