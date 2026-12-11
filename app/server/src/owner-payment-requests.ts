/** API-057·058: 사장님에게만 입금 대조 자료를 보인다. */
import { FieldCryptoError } from "./field-crypto";
import { camel } from "./owner-order-detail";
import { ownerOrderScope, validTime } from "./owner-order-list";
import { fieldError } from "./problem";
import type { AccessRequest } from "./routes";
import { isUuid, type ShopDb } from "./shop-scope";

const statuses = ["open", "claimed", "mismatch", "paid", "expired", "closed"];
type Row = Record<string, unknown> & {
  customer_id: string;
  time_zone: string;
  order_id: string;
  order_no: string;
  requested_amount: number | null;
  quote_display: string | null;
  quote_amount: number | null;
  quote_max: number | null;
  cursor_group: number;
  cursor_time: string;
  payment_request_id: string;
};
function view(row: Row) {
  const {
    customer_id: _,
    time_zone: zone,
    order_id,
    order_no,
    requested_amount,
    quote_display,
    quote_amount,
    quote_max,
    cursor_group: _group,
    cursor_time: _time,
    ...other
  } = row;
  return {
    ...camel(other, zone),
    order: { orderId: order_id, orderNo: order_no },
    requestedQuote:
      requested_amount !== null && quote_display !== null
        ? { displayKind: quote_display, amount: quote_amount, amountMax: quote_max }
        : null,
  };
}
// 미확인 새 금액은 실제 결제 기한이 시작되지 않았으므로 나머지 결제 안내 뒤에 둔다.
const groupSql =
  "CASE WHEN p.status='open' AND p.needs_amount_confirm AND p.amount_confirmed_at IS NULL THEN 1 ELSE 0 END";
const timeSql =
  "CASE WHEN p.status='open' AND p.needs_amount_confirm AND p.amount_confirmed_at IS NULL THEN p.issued_at ELSE p.due_at END";
const columns = `p.id AS payment_request_id,p.kind,p.status,p.amount,p.requested_amount,p.needs_amount_confirm,
  p.amount_confirmed_at,p.amount_declined_at,p.issued_at,p.delivered_at,p.due_at,p.due_cap_at,p.claimed_at,p.claim_rejected_at,
  CASE WHEN p.needs_amount_confirm AND p.amount_confirmed_at IS NULL THEN NULL ELSE coalesce(p.depositor_name,d.customer_name) END AS depositor_name,
  p.mismatch_amount,p.arrived_amount,p.arrived_at,p.paid_at,p.expired_at,p.closed_at,p.close_reason,p.version::text AS revision,
  o.id AS order_id,o.order_no,o.customer_id,s.time_zone,q.display_kind AS quote_display,q.amount AS quote_amount,q.amount_max AS quote_max,
  (${groupSql}) AS cursor_group,to_char((${timeSql}) AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_time`;

export async function readOwnerPaymentRequest(db: ShopDb, id: string, owner: string, now: Date) {
  // 주문 공유 잠금으로 개인정보 삭제 및 결제 전이와 직렬화한다.
  await db.found(
    `SELECT o.id FROM payment_requests p JOIN orders o ON o.shop_id=$1 AND o.id=p.order_id
    JOIN shops s ON s.id=$1 AND s.owner_id=$3
    WHERE p.shop_id=$1 AND p.id=$2 AND o.personal_data_purged_at IS NULL
    AND (o.finished_at IS NULL OR o.finished_at>$4::timestamptz-interval '30 days') FOR SHARE OF o`,
    [id, owner, now],
  );
  const row = await db.found<Row>(
    `SELECT ${columns}
    FROM payment_requests p JOIN orders o ON o.shop_id=$1 AND o.id=p.order_id
    JOIN shops s ON s.id=$1 AND s.owner_id=$3
    JOIN order_details d ON d.shop_id=$1 AND d.order_id=o.id AND d.version=o.version
    LEFT JOIN order_details original ON original.shop_id=$1 AND original.order_id=o.id AND original.version=1
    LEFT JOIN quotes q ON q.shop_id=$1 AND q.id=original.quote_id
    WHERE p.shop_id=$1 AND p.id=$2 AND o.personal_data_purged_at IS NULL
      AND (o.finished_at IS NULL OR o.finished_at>$4::timestamptz-interval '30 days')`,
    [id, owner, now],
  );
  return { body: view(row), subjects: [row.customer_id], orderId: row.order_id };
}
export async function getOwnerPaymentRequest(r: AccessRequest) {
  const owner = ownerOrderScope(r),
    id = r.pathId("paymentRequestId");
  return r.read((db) => readOwnerPaymentRequest(db, id, owner, r.services.now()));
}

export async function listOwnerPaymentRequests(r: AccessRequest) {
  const owner = ownerOrderScope(r),
    q = r.req.query(),
    status = q.status ?? null;
  if (status !== null && !statuses.includes(status)) throw fieldError("query:status", "not_allowed");
  if (q.limit !== undefined && !/^[0-9]+$/.test(q.limit)) throw fieldError("query:limit", "bad_format");
  const limit = q.limit === undefined ? 20 : Number(q.limit);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw fieldError("query:limit", "out_of_range");
  const hex = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([status])))).slice(
      0,
      16,
    ),
    (b) => b.toString(16).padStart(2, "0"),
  ).join("");
  const recordId = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
  const context = { purpose: "payments.list_cursor" as const, shopId: r.scope.shopId, recordId };
  let after: [number, string, string] | null = null;
  if (q.cursor !== undefined) {
    const match = /^v([1-9][0-9]{0,2})_([A-Za-z0-9_-]+)$/.exec(q.cursor);
    if (!match || q.cursor.length > 200) throw fieldError("query:cursor", "bad_format");
    try {
      const v: unknown = JSON.parse(await r.services.fieldCrypto().open(`v${match[1]}:${match[2]}`, context));
      if (!Array.isArray(v) || v.length !== 3 || (v[0] !== 0 && v[0] !== 1) || !validTime(v[1]) || !isUuid(v[2]))
        throw fieldError("query:cursor", "bad_format");
      after = [v[0], v[1], v[2]];
    } catch (e) {
      if (e instanceof FieldCryptoError || e instanceof SyntaxError) throw fieldError("query:cursor", "bad_format");
      throw e;
    }
  }
  return r.read(async (db) => {
    const rows = (
      await db.run<Row>(
        `SELECT ${columns}
      FROM payment_requests p JOIN orders o ON o.shop_id=$1 AND o.id=p.order_id
      JOIN shops s ON s.id=$1 AND s.owner_id=$2
      JOIN order_details d ON d.shop_id=$1 AND d.order_id=o.id AND d.version=o.version
      LEFT JOIN order_details original ON original.shop_id=$1 AND original.order_id=o.id AND original.version=1
      LEFT JOIN quotes q ON q.shop_id=$1 AND q.id=original.quote_id
      WHERE p.shop_id=$1 AND o.personal_data_purged_at IS NULL
      AND (o.finished_at IS NULL OR o.finished_at>$3::timestamptz-interval '30 days')
      AND ($4::text IS NULL OR p.status=$4)
      AND ($5::integer IS NULL OR ((${groupSql}),(${timeSql}),p.id)>($5::integer,$6::timestamptz,$7::uuid))
      ORDER BY (${groupSql}),(${timeSql}),p.id LIMIT $8`,
        [owner, r.services.now(), status, after?.[0] ?? null, after?.[1] ?? null, after?.[2] ?? null, limit + 1],
      )
    ).rows;
    const window = rows.slice(0, limit),
      last = window.at(-1);
    return {
      body: {
        items: window.map(view),
        nextCursor:
          last && rows.length > limit
            ? (
                await r.services
                  .fieldCrypto()
                  .seal(JSON.stringify([last.cursor_group, last.cursor_time, last.payment_request_id]), context)
              ).replace(":", "_")
            : null,
      },
      subjects: window.map((row) => row.customer_id),
    };
  });
}
