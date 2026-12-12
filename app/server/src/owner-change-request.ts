/** API-062: 가게 소유의 변경 요청만 현재 주문 및 차액 안내와 함께 읽는다. */
import { changeDeadlineFor } from "./change-card-presentation";
import { camel } from "./owner-order-detail";
import { ownerOrderScope } from "./owner-order-list";
import { readOwnerPaymentRequest } from "./owner-payment-requests";
import type { AccessRequest } from "./routes";
import type { ShopDb } from "./shop-scope";
import { toShopIso } from "./time";

type Row = Record<string, unknown> & {
  customer_id: string;
  time_zone: string;
  order_id: string;
  order_no: string;
  difference_id: string | null;
  base_pickup_at: Date;
  change_deadline_hours: number;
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
      c.status,c.amount_delta,c.reject_reason,base.pickup_at AS base_pickup_at,r.change_deadline_hours,
      c.decided_at,c.applied_version,c.applied_at,c.closed_at,c.created_at,c.lock_version::text AS revision,
      (SELECT p.id FROM payment_requests p WHERE p.shop_id=$1 AND p.order_id=o.id AND p.change_request_id=c.id
       AND p.kind='difference' ORDER BY p.issued_at DESC,p.id DESC LIMIT 1) AS difference_id
      FROM change_requests c JOIN orders o ON o.shop_id=$1 AND o.id=c.order_id
      JOIN shops s ON s.id=$1 AND s.owner_id=$3
      JOIN order_details d ON d.shop_id=$1 AND d.order_id=o.id AND d.version=o.version
      JOIN order_details base ON base.shop_id=$1 AND base.order_id=o.id AND base.version=c.base_version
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
    change_deadline_hours,
    ...details
  } = row;
  return {
    body: {
      ...camel(details, time_zone),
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
