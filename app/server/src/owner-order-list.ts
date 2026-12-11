/** API-044: 로그인한 가게의 주문만, 계약의 3개 정렬 키로 읽는다. */
import { calendarDate } from "./calendar-input";
import { FieldCryptoError } from "./field-crypto";
import { ApiError, fieldError } from "./problem";
import type { AccessRequest } from "./routes";
import { isUuid } from "./shop-scope";
import { toShopIso } from "./time";

export function ownerOrderScope(r: AccessRequest): string {
  if (r.scope.via.kind !== "owner") throw new ApiError("not_found");
  const expected = r.req.header("X-Expected-Shop-Id");
  if (expected !== undefined && (!isUuid(expected) || expected.toLowerCase() !== r.scope.shopId))
    throw new ApiError("unauthenticated");
  return r.scope.via.ownerId;
}

const statuses = [
  "requested",
  "awaiting_payment",
  "payment_overdue",
  "confirmed",
  "received",
  "no_pickup",
  "rejected",
  "cancelled",
];
interface Position {
  pickup: string;
  requested: string;
  id: string;
}
interface Summary {
  id: string;
  order_no: string;
  customer_id: string;
  kind: string;
  status: string;
  version: number;
  pickup_at: Date;
  pickup_day: string;
  amount: number;
  courier_pickup: boolean;
  customer_name: string | null;
  requested_at: Date;
  remake_of_order_id: string | null;
  lock_version: number;
  time_zone: string;
  pay_status: string | null;
  delivered_at: Date | null;
  due_at: Date | null;
  awaiting_amount_confirm: boolean;
  cursor_pickup: string;
  cursor_requested: string;
}
export function validTime(s: unknown): s is string {
  if (typeof s !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(s)) return false;
  const ms = `${s.slice(0, 23)}Z`;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) && date.toISOString() === ms;
}
export async function listOwnerOrders(r: AccessRequest): Promise<Response> {
  const owner = ownerOrderScope(r);
  const q = r.req.query();
  const status = q.status ?? null,
    kind = q.kind ?? null;
  if (status !== null && !statuses.includes(status)) throw fieldError("query:status", "not_allowed");
  if (kind !== null && !["standard", "custom"].includes(kind)) throw fieldError("query:kind", "not_allowed");
  const from = q.pickupFrom === undefined ? null : calendarDate(q.pickupFrom, "query:pickupFrom");
  const to = q.pickupTo === undefined ? null : calendarDate(q.pickupTo, "query:pickupTo");
  if (from && to && from > to) throw fieldError("query:pickupTo", "not_after_start");
  if (q.limit !== undefined && !/^[0-9]+$/.test(q.limit)) throw fieldError("query:limit", "bad_format");
  const limit = q.limit === undefined ? 20 : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fieldError("query:limit", "out_of_range");
  // 필터를 AAD의 레코드 ID에 묶어 다른 검색·가게의 커서를 받지 않는다.
  const bytes = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([status, kind, from, to]))),
  );
  const hex = Array.from(bytes.slice(0, 16), (b) => b.toString(16).padStart(2, "0")).join("");
  const recordId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
  const context = { purpose: "orders.list_cursor" as const, shopId: r.scope.shopId, recordId };
  let after: Position | null = null;
  if (q.cursor !== undefined) {
    const match = /^v([1-9][0-9]{0,2})_([A-Za-z0-9_-]+)$/.exec(q.cursor);
    if (!match || q.cursor.length > 200) throw fieldError("query:cursor", "bad_format");
    try {
      const value: unknown = JSON.parse(await r.services.fieldCrypto().open(`v${match[1]}:${match[2]}`, context));
      if (
        !Array.isArray(value) ||
        value.length !== 3 ||
        !validTime(value[0]) ||
        !validTime(value[1]) ||
        !isUuid(value[2])
      )
        throw fieldError("query:cursor", "bad_format");
      after = { pickup: value[0], requested: value[1], id: value[2] };
    } catch (e) {
      if (e instanceof FieldCryptoError || e instanceof SyntaxError) throw fieldError("query:cursor", "bad_format");
      throw e;
    }
  }
  return r.read(async (db) => {
    const rows = (
      await db.run<Summary>(
        `SELECT o.id,o.order_no,o.customer_id,o.kind,o.status,o.version,o.pickup_at,o.pickup_day::text,o.amount,
       d.courier_pickup,d.customer_name,o.requested_at,o.remake_of_order_id,o.lock_version,s.time_zone,
       p.status AS pay_status,p.delivered_at,p.due_at,
       coalesce(p.status='open' AND p.needs_amount_confirm AND p.amount_confirmed_at IS NULL AND p.amount_declined_at IS NULL,false) AS awaiting_amount_confirm,
       to_char(o.pickup_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_pickup,
       to_char(o.requested_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_requested
       FROM orders o JOIN shops s ON s.id=$1 AND s.owner_id=$2
       JOIN order_details d ON d.shop_id=$1 AND d.order_id=o.id AND d.version=o.version
       LEFT JOIN LATERAL (SELECT pr.status,pr.delivered_at,pr.due_at,pr.needs_amount_confirm,pr.amount_confirmed_at,pr.amount_declined_at
         FROM payment_requests pr WHERE pr.shop_id=$1 AND pr.order_id=o.id ORDER BY pr.issued_at DESC,pr.id DESC LIMIT 1) p ON true
       WHERE o.shop_id=$1 AND o.personal_data_purged_at IS NULL AND (o.finished_at IS NULL OR o.finished_at>$3::timestamptz-interval '30 days')
       AND ($4::text IS NULL OR o.status=$4) AND ($5::text IS NULL OR o.kind=$5)
       AND ($6::date IS NULL OR o.pickup_day >= $6) AND ($7::date IS NULL OR o.pickup_day <= $7)
       AND ($8::timestamptz IS NULL OR (o.pickup_at,o.requested_at,o.id)>($8::timestamptz,$9::timestamptz,$10::uuid))
       ORDER BY o.pickup_at,o.requested_at,o.id LIMIT $11`,
        [
          owner,
          r.services.now(),
          status,
          kind,
          from,
          to,
          after?.pickup ?? null,
          after?.requested ?? null,
          after?.id ?? null,
          limit + 1,
        ],
      )
    ).rows;
    const window = rows.slice(0, limit),
      last = window.at(-1);
    const items = window.map((row) => ({
      orderId: row.id,
      orderNo: row.order_no,
      kind: row.kind,
      status: row.status,
      version: row.version,
      pickupAt: toShopIso(row.pickup_at, row.time_zone),
      pickupDay: row.pickup_day,
      amount: row.amount,
      courierPickup: row.courier_pickup,
      customerName: row.customer_name,
      requestedAt: toShopIso(row.requested_at, row.time_zone),
      isRemake: row.remake_of_order_id !== null,
      paymentNotice:
        row.pay_status === null || row.due_at === null
          ? null
          : {
              status: row.pay_status,
              deliveredAt: row.delivered_at === null ? null : toShopIso(row.delivered_at, row.time_zone),
              dueAt: toShopIso(row.due_at, row.time_zone),
              awaitingAmountConfirm: row.awaiting_amount_confirm,
            },
      revision: String(row.lock_version),
    }));
    return {
      body: {
        items,
        nextCursor:
          last && rows.length > limit
            ? (
                await r.services
                  .fieldCrypto()
                  .seal(JSON.stringify([last.cursor_pickup, last.cursor_requested, last.id]), context)
              ).replace(":", "_")
            : null,
      },
      subjects: window.map((row) => row.customer_id),
    };
  });
}
