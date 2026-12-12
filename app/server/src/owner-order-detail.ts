/** API-045: 주문·첫 견적·현재 가예약과 관련 기록의 사장님용 읽기. */
import { ownerOrderScope } from "./owner-order-list";
import type { AccessRequest } from "./routes";
import type { ShopDb } from "./shop-scope";
import { toShopIso } from "./time";

interface OrderRow {
  id: string;
  order_no: string;
  kind: string;
  status: string;
  version: number;
  pickup_at: Date;
  pickup_day: string;
  amount: number;
  requested_at: Date;
  accepted_at: Date | null;
  confirmed_at: Date | null;
  rejected_at: Date | null;
  reject_reason: string | null;
  cancelled_at: Date | null;
  cancel_kind: string | null;
  cancel_reason: string | null;
  remake_of_order_id: string | null;
  remake_no: string | null;
  consultation_id: string;
  customer_id: string;
  draft_id: string | null;
  lock_version: number;
  time_zone: string;
}
interface QuoteRow {
  price_version: number;
  rules_version: number;
  order_kind: string;
  display_kind: string;
  amount: number;
  amount_max: number | null;
  basis: unknown;
  valid_until: Date;
  quoted_at: Date;
}
type RecordView = Record<string, unknown>;
type Context = Pick<AccessRequest, "services" | "req">;
function iso(value: Date | null, zone: string) {
  return value === null ? null : toShopIso(value, zone);
}
function timestamps(row: RecordView, zone: string) {
  return Object.fromEntries(
    Object.entries(row).map(([key, value]) => [key, value instanceof Date ? toShopIso(value, zone) : value]),
  );
}
// SQL 별칭은 따옴표 없이 snake_case로 두고 명시적으로 API의 camelCase로 옮긴다.
export function camel(row: RecordView, zone: string) {
  return Object.fromEntries(
    Object.entries(timestamps(row, zone)).map(([key, value]) => [
      key.replace(/_([a-z])/g, (_, ch: string) => ch.toUpperCase()),
      value,
    ]),
  );
}
function quoteBasis(raw: unknown) {
  const basis = raw as {
    options?: { id: string; option_group: string; name: string; amount: number }[];
    rules?: { option_a_id: string; option_b_id: string; amount: number; rule_kind: string }[];
    lines?: { group: string; name: string; amount: number }[];
    surcharges?: { optionA: string; optionB: string; amount: number }[];
  };
  const options = basis.options ?? [];
  if (basis.options)
    return {
      lines: options.map((o) => ({ group: o.option_group, name: o.name, amount: o.amount })),
      surcharges: (basis.rules ?? [])
        .filter((rule) => rule.rule_kind === "surcharge")
        .map((rule) => ({
          optionA: options.find((o) => o.id === rule.option_a_id)?.name,
          optionB: options.find((o) => o.id === rule.option_b_id)?.name,
          amount: rule.amount,
        })),
    };
  return {
    lines: (basis.lines ?? [])
      .filter((line) => typeof line === "object" && line !== null)
      .map(({ group, name, amount }) => ({ group, name, amount })),
    surcharges: (basis.surcharges ?? []).map(({ optionA, optionB, amount }) => ({ optionA, optionB, amount })),
  };
}
export async function getOwnerOrder(r: AccessRequest): Promise<Response> {
  const owner = ownerOrderScope(r),
    id = r.pathId("orderId");
  return r.read((db) => readOwnerOrder(db, id, owner, r));
}

export async function readOwnerOrder(db: ShopDb, id: string, owner: string, r: Context) {
  const now = r.services.now();
  // 주문 잠금은 개인정보 삭제·답하기와 직렬화한다. 하위 행은 읽기만 한다.
  const o = await db.found<OrderRow>(
    `SELECT o.id,o.order_no,o.kind,o.status,o.version,o.pickup_at,o.pickup_day::text,
    o.amount,o.requested_at,o.accepted_at,o.confirmed_at,o.rejected_at,o.reject_reason,o.cancelled_at,o.cancel_kind,o.cancel_reason,
    o.remake_of_order_id,root.order_no AS remake_no,o.consultation_id,o.customer_id,o.draft_id,o.lock_version,s.time_zone
    FROM orders o JOIN shops s ON s.id=$1 AND s.owner_id=$3
    LEFT JOIN orders root ON root.shop_id=$1 AND root.id=o.remake_of_order_id
    WHERE o.shop_id=$1 AND o.id=$2 AND o.personal_data_purged_at IS NULL
    AND (o.finished_at IS NULL OR o.finished_at>$4::timestamptz-interval '30 days') FOR SHARE OF o`,
    [id, owner, now],
  );
  const zone = o.time_zone;
  const details = (
    await db.run<RecordView>(
      `SELECT d.version,d.source,d.created_at,d.pickup_at,d.courier_pickup,
    CASE WHEN sz.id IS NOT NULL THEN jsonb_build_object('optionId',sz.id,'name',sz.name) ELSE NULL END AS size,
    CASE WHEN fl.id IS NOT NULL THEN jsonb_build_object('optionId',fl.id,'name',fl.name) ELSE NULL END AS flavor,
    CASE WHEN de.id IS NOT NULL THEN jsonb_build_object('optionId',de.id,'name',de.name) ELSE NULL END AS design_option,
    CASE WHEN cat.id IS NOT NULL THEN jsonb_build_object('designId',cat.id,'name',cat.name) ELSE NULL END AS design,
    coalesce((SELECT jsonb_agg(jsonb_build_object('optionId',po.id,'name',po.name) ORDER BY po.position,po.id)
      FROM order_detail_extras ex JOIN price_options po ON po.shop_id=$1 AND po.id=ex.option_id AND po.price_list_id=ex.price_list_id
      WHERE ex.shop_id=$1 AND ex.order_detail_id=d.id),'[]'::jsonb) AS extras,
    d.design_notes,d.lettering,d.colors,CASE WHEN d.allergy_consent='declined' THEN NULL ELSE d.allergy_answer END AS allergy_answer,
    d.allergy_consent,d.excluded_ingredients,d.customer_name,d.customer_phone,d.amount,d.amount_change_reason
    FROM order_details d
    LEFT JOIN price_options sz ON sz.shop_id=$1 AND sz.id=d.size_option_id AND sz.price_list_id=d.price_list_id
    LEFT JOIN price_options fl ON fl.shop_id=$1 AND fl.id=d.flavor_option_id AND fl.price_list_id=d.price_list_id
    LEFT JOIN price_options de ON de.shop_id=$1 AND de.id=d.design_option_id AND de.price_list_id=d.price_list_id
    LEFT JOIN designs cat ON cat.shop_id=$1 AND cat.id=d.design_id AND cat.price_list_id=d.price_list_id
    WHERE d.shop_id=$1 AND d.order_id=$2 ORDER BY d.version DESC LIMIT 100`,
      [id],
    )
  ).rows.map((row) => camel(row, zone));
  const quote = (
    await db.run<QuoteRow>(
      `SELECT pl.version AS price_version,ru.version AS rules_version,q.order_kind,q.display_kind,q.amount,q.amount_max,
    q.basis,q.valid_until,q.quoted_at FROM order_details d JOIN quotes q ON q.shop_id=$1 AND q.id=d.quote_id
    JOIN price_lists pl ON pl.shop_id=$1 AND pl.id=q.price_list_id JOIN operating_rules ru ON ru.shop_id=$1 AND ru.id=q.operating_rules_id
    WHERE d.shop_id=$1 AND d.order_id=$2 AND d.version=1`,
      [id],
    )
  ).rows[0];
  const refPhotos = (
    await db.run<{ storage_key: string }>(
      `SELECT storage_key FROM reference_photos WHERE shop_id=$1 AND draft_id=$2 ORDER BY created_at,position,id LIMIT 10`,
      [o.draft_id],
    )
  ).rows;
  const sign = (key: string) => r.services.fileUrls().sign(key, new URL(r.req.url).origin, now);
  const referencePhotos = await Promise.all(refPhotos.map(async (p) => ({ url: await sign(p.storage_key) })));
  const capacity = await db.found<{ capacity: number; held: number }>(
    `SELECT coalesce(d.capacity,c.daily_capacity) AS capacity,
    (SELECT count(*)::int FROM slot_holds h WHERE h.shop_id=$1 AND h.day=$2::date AND h.status IN ('held','fixed','done')) AS held
    FROM business_calendars c LEFT JOIN calendar_days d ON d.shop_id=$1 AND d.day=$2::date WHERE c.shop_id=$1`,
    [o.pickup_day],
  );
  const day = {
    ...capacity,
    remaining: Math.max(0, capacity.capacity - capacity.held),
    full: capacity.held >= capacity.capacity,
  };
  const payments = (
    await db.run<RecordView>(
      `SELECT id AS payment_id,payment_request_id,amount,resolution,confirmed_at,voided_at,void_reason
    FROM payments WHERE shop_id=$1 AND order_id=$2 ORDER BY confirmed_at,id LIMIT 50`,
      [id],
    )
  ).rows.map((x) => camel(x, zone));
  const paymentRequests = (
    await db.run<RecordView>(
      `SELECT id AS payment_request_id,kind,status,amount,requested_amount,needs_amount_confirm,
    amount_confirmed_at,amount_declined_at,issued_at,delivered_at,due_at,due_cap_at,claimed_at,claim_rejected_at,
    CASE WHEN needs_amount_confirm AND amount_confirmed_at IS NULL THEN NULL ELSE coalesce(depositor_name,
      (SELECT d.customer_name FROM order_details d WHERE d.shop_id=$1 AND d.order_id=p.order_id AND d.version=$3)) END AS depositor_name,
    mismatch_amount,arrived_amount,arrived_at,paid_at,expired_at,closed_at,close_reason,version::text AS revision
    FROM payment_requests p WHERE p.shop_id=$1 AND p.order_id=$2 ORDER BY issued_at DESC,id DESC LIMIT 50`,
      [id, o.version],
    )
  ).rows.map((row) => {
    const { requested_amount, ...other } = row;
    return {
      ...camel(other, zone),
      order: { orderId: id, orderNo: o.order_no },
      requestedQuote:
        requested_amount === null || !quote
          ? null
          : { displayKind: quote.display_kind, amount: quote.amount, amountMax: quote.amount_max },
    };
  });
  const refunds = (
    await db.run<RecordView>(
      `SELECT id AS refund_id,cause,decision,amount,decided_at,sent_at,payment_request_id,change_request_id,cancelled_order_id FROM refunds WHERE shop_id=$1 AND order_id=$2 ORDER BY decided_at DESC,id DESC LIMIT 50`,
      [id],
    )
  ).rows.map((x) => camel(x, zone));
  const changeRequests = (
    await db.run<RecordView>(
      `SELECT id AS change_request_id,status,base_version,created_at FROM change_requests WHERE shop_id=$1 AND order_id=$2 ORDER BY created_at DESC,id DESC LIMIT 50`,
      [id],
    )
  ).rows.map((x) => camel(x, zone));
  const p = (
    await db.run<RecordView & { production_id: string }>(
      `SELECT prod.id AS production_id,needs_custom_material,custom_material_ordered_at,production_started_at,completed_at,changed_after_start,
    handed_over_at,handover_kind,no_pickup_at,discarded_at,prod.xmin::text AS revision,
    CASE WHEN status_order.status='confirmed' AND greatest(custom_material_ordered_at,production_started_at,completed_at)+interval '5 minutes'>$3
      THEN greatest(custom_material_ordered_at,production_started_at,completed_at)+interval '5 minutes' ELSE NULL END AS undoable_until
    FROM productions prod JOIN orders status_order ON status_order.shop_id=$1 AND status_order.id=prod.order_id
    WHERE prod.shop_id=$1 AND prod.order_id=$2`,
      [id, now],
    )
  ).rows[0];
  const photos = p
    ? (
        await db.run<{ storage_key: string; consent: string }>(
          `SELECT cp.storage_key,CASE WHEN pc.withdrawn_at IS NOT NULL THEN 'withdrawn' WHEN pc.consented THEN 'consented' ELSE 'not_consented' END AS consent
    FROM completion_photos cp LEFT JOIN photo_consents pc ON pc.shop_id=$1 AND pc.completion_photo_id=cp.id
    WHERE cp.shop_id=$1 AND cp.production_id=$2 ORDER BY cp.position,cp.id LIMIT 5`,
          [p.production_id],
        )
      ).rows
    : [];
  const production = p
    ? {
        ...camel(p, zone),
        completionPhotos: await Promise.all(
          photos.map(async (x) => ({ url: await sign(x.storage_key), consent: x.consent })),
        ),
      }
    : null;
  const issueReports = (
    await db.run<RecordView>(
      `SELECT id AS issue_report_id,status,late,reported_at FROM issue_reports WHERE shop_id=$1 AND order_id=$2 ORDER BY reported_at DESC,id DESC LIMIT 20`,
      [id],
    )
  ).rows.map((x) => camel(x, zone));
  return {
    subjects: [o.customer_id],
    body: {
      orderId: id,
      orderNo: o.order_no,
      kind: o.kind,
      status: o.status,
      version: o.version,
      pickupAt: iso(o.pickup_at, zone),
      pickupDay: o.pickup_day,
      amount: o.amount,
      requestedAt: iso(o.requested_at, zone),
      acceptedAt: iso(o.accepted_at, zone),
      confirmedAt: iso(o.confirmed_at, zone),
      rejectedAt: iso(o.rejected_at, zone),
      rejectReason: o.reject_reason,
      cancelledAt: iso(o.cancelled_at, zone),
      cancelKind: o.cancel_kind,
      cancelReason: o.cancel_reason,
      remakeOf: o.remake_of_order_id && o.remake_no ? { orderId: o.remake_of_order_id, orderNo: o.remake_no } : null,
      consultationId: o.consultation_id,
      details,
      referencePhotos,
      quote: quote
        ? {
            priceListVersion: quote.price_version,
            operatingRulesVersion: quote.rules_version,
            orderKind: quote.order_kind,
            displayKind: quote.display_kind,
            amount: quote.amount,
            amountMax: quote.amount_max,
            basis: quoteBasis(quote.basis),
            validUntil: iso(quote.valid_until, zone),
            quotedAt: iso(quote.quoted_at, zone),
          }
        : null,
      day,
      paymentRequests,
      payments,
      refunds,
      changeRequests,
      production,
      issueReports,
      revision: String(o.lock_version),
    },
  };
}
