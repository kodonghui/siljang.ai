/** 상담에서 다루는 주문과 연결된 진행 중 업무의 공통 판정(SPEC-023·025). */
import type { ShopDb } from "./shop-scope";

export async function consultationOrderIds(db: ShopDb, consultationId: string): Promise<string[]> {
  const orders = await db.run<{ id: string }>(
    `SELECT o.id FROM orders o WHERE o.shop_id=$1 AND (o.consultation_id=$2
      OR o.id IN (SELECT c.order_id FROM confirm_cards c WHERE c.shop_id=$1 AND c.consultation_id=$2)
      OR o.id IN (SELECT i.order_id FROM issue_details i WHERE i.shop_id=$1 AND i.consultation_id=$2)
      OR o.id IN (SELECT hr.order_id FROM handoffs hr WHERE hr.shop_id=$1 AND hr.consultation_id=$2)
      OR o.id IN (SELECT hd.day_used_order_id FROM handoffs hd WHERE hd.shop_id=$1 AND hd.consultation_id=$2)
      OR o.id IN (SELECT hl.limit_used_order_id FROM handoffs hl WHERE hl.shop_id=$1 AND hl.consultation_id=$2)
      OR o.id IN (SELECT q.order_id FROM handoff_questions q JOIN handoffs hj ON hj.shop_id=q.shop_id AND hj.id=q.handoff_id WHERE q.shop_id=$1 AND hj.consultation_id=$2)
      OR o.id IN (SELECT n.order_id FROM notifications n WHERE n.shop_id=$1 AND n.consultation_id=$2))`,
    [consultationId],
  );
  return orders.rows.map((row) => row.id);
}
export async function consultationOrderFamily(db: ShopDb, originals: string[]): Promise<string[]> {
  const remakes = (
    await db.run<{ id: string }>("SELECT id FROM orders WHERE shop_id=$1 AND remake_of_order_id=ANY($2::uuid[])", [
      originals,
    ])
  ).rows;
  return [...new Set([...originals, ...remakes.map((row) => row.id)])];
}
export async function hasPendingConsultationOrders(db: ShopDb, ids: string[]): Promise<boolean> {
  if (ids.length === 0) return false;
  const pending = await db.run(
    `SELECT o.id FROM orders o WHERE o.shop_id=$1 AND o.id=ANY($2::uuid[]) AND (
        o.status NOT IN ('received','no_pickup','rejected','cancelled')
        OR EXISTS(SELECT 1 FROM payment_requests p WHERE p.shop_id=$1 AND p.order_id=o.id AND p.status IN ('open','claimed','mismatch'))
        OR EXISTS(SELECT 1 FROM change_requests c WHERE c.shop_id=$1 AND c.order_id=o.id AND c.status IN ('requested','awaiting_difference'))
        OR EXISTS(SELECT 1 FROM issue_reports i WHERE i.shop_id=$1 AND i.order_id=o.id AND i.status<>'closed')
        OR EXISTS(SELECT 1 FROM refunds r WHERE r.shop_id=$1 AND r.order_id=o.id AND r.amount>0 AND r.sent_at IS NULL)
        OR EXISTS(SELECT 1 FROM owner_tasks t WHERE t.shop_id=$1 AND t.closed_at IS NULL AND (
          t.order_id=o.id
          OR EXISTS(SELECT 1 FROM payment_requests tp WHERE tp.shop_id=$1 AND tp.id=t.payment_request_id AND tp.order_id=o.id)
          OR EXISTS(SELECT 1 FROM change_requests tc WHERE tc.shop_id=$1 AND tc.id=t.change_request_id AND tc.order_id=o.id)
          OR EXISTS(SELECT 1 FROM issue_reports ti WHERE ti.shop_id=$1 AND ti.id=t.issue_report_id AND ti.order_id=o.id)
          OR EXISTS(SELECT 1 FROM refunds tr WHERE tr.shop_id=$1 AND tr.id=t.refund_id AND tr.order_id=o.id)
          OR EXISTS(SELECT 1 FROM handoffs th WHERE th.shop_id=$1 AND th.id=t.handoff_id AND (th.order_id=o.id OR th.day_used_order_id=o.id OR th.limit_used_order_id=o.id))
        ))
        OR EXISTS(SELECT 1 FROM handoffs h WHERE h.shop_id=$1 AND h.status='open' AND (h.order_id=o.id OR h.day_used_order_id=o.id OR h.limit_used_order_id=o.id))
      ) LIMIT 1`,
    [ids],
  );
  return pending.rowCount !== 0;
}
