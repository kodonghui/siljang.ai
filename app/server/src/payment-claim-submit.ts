/** SPEC-033: 입금 알림은 입금 대조나 결제 확정이 아니다. */

import { paymentClaimCycle, readLatestPaymentVoid } from "./payment-claim-cycle";
import {
  CLAIM_CAP_PASSED,
  CLAIM_NOT_DELIVERED,
  type PaymentClaimBinding,
  rejectedClaimText,
} from "./payment-claim-presentation";
import { expirePaymentInTransaction } from "./payment-overdue";
import { createPaymentClaimTask, ensurePaymentOverdueTask } from "./payment-owner-tasks";
import type { ShopDb } from "./shop-scope";

const unavailable = (text: string) => ({ outcome: "not_allowed_now", text }) as const;

/** 검증된 확인 카드 → 주문 → 결제 안내 순의 잠금 아래 한 번만 수행한다. */
export async function submitPaymentClaimInTransaction(
  db: ShopDb,
  input: {
    readonly cardId: string;
    readonly orderId: string;
    readonly customerId: string;
    readonly consultationId: string;
    readonly binding: PaymentClaimBinding;
    readonly depositorName: string;
    readonly now: Date;
  },
) {
  if (!input.depositorName.trim() || [...input.depositorName].length > 30 || input.depositorName.includes("\0"))
    throw new Error("invalid depositor");
  const order = (
    await db.run<{ status: string }>(
      `SELECT status FROM orders WHERE shop_id=$1 AND id=$2 AND customer_id=$3
       AND consultation_id=$4 AND personal_data_purged_at IS NULL FOR UPDATE`,
      [input.orderId, input.customerId, input.consultationId],
    )
  ).rows[0];
  if (!order) return unavailable("지금은 할 수 없어요: 열린 결제 안내가 없어요");
  const p = (
    await db.run<{
      id: string;
      kind: string;
      status: string;
      version: number;
      amount: number;
      due_at: Date;
      due_cap_at: Date;
      issued_at: Date;
      delivered_at: Date | null;
      claimed_at: Date | null;
      claim_rejected_at: Date | null;
      needs_amount_confirm: boolean;
      amount_confirmed_at: Date | null;
      arrived_amount: number | null;
      change_status: string | null;
      contact_phone: string;
    }>(
      `SELECT p.id,p.kind,p.status,p.version,p.amount,p.due_at,p.due_cap_at,p.issued_at,p.delivered_at,
       p.claimed_at,p.claim_rejected_at,p.needs_amount_confirm,p.amount_confirmed_at,p.arrived_amount,
       cr.status AS change_status,s.contact_phone FROM payment_requests p JOIN shops s ON s.id=$1
       LEFT JOIN change_requests cr ON cr.shop_id=$1 AND cr.id=p.change_request_id AND cr.order_id=p.order_id
       WHERE p.shop_id=$1 AND p.id=$2 AND p.order_id=$3 FOR UPDATE OF p`,
      [input.binding.paymentRequestId, input.orderId],
    )
  ).rows[0];
  if (!p) return unavailable("지금은 할 수 없어요: 열린 결제 안내가 없어요");
  const previousVoid = await readLatestPaymentVoid(db, input.orderId, p.id);
  const cycle = paymentClaimCycle(p, previousVoid, input.now);
  if (cycle === "rejected") return unavailable(rejectedClaimText(p.contact_phone));
  if (cycle === "already") return unavailable("지금은 할 수 없어요: 이미 사장님께 알렸어요");
  if (p.due_cap_at <= input.now) return unavailable(CLAIM_CAP_PASSED);
  if (p.needs_amount_confirm && p.amount_confirmed_at === null)
    return unavailable("지금은 할 수 없어요: 새 금액을 먼저 확인해 주세요");
  if (p.delivered_at === null || p.delivered_at > input.now || p.issued_at > input.now)
    return unavailable(CLAIM_NOT_DELIVERED);
  if (
    !["open", "expired"].includes(p.status) ||
    p.arrived_amount !== null ||
    (p.kind === "difference"
      ? order.status !== "confirmed" || p.status !== "open" || p.change_status !== "awaiting_difference"
      : !["awaiting_payment", "payment_overdue"].includes(order.status)) ||
    p.version !== input.binding.version ||
    p.amount !== input.binding.amount ||
    p.due_at.toISOString() !== input.binding.dueAt
  )
    return unavailable("지금은 할 수 없어요: 열린 결제 안내가 없어요");
  // 만료 실행기보다 늦게 눌렀으면 아직 남은 가예약부터 해제한다. 새 자리를 잡지 않는다.
  let version = p.version;
  if (p.status === "open" && p.due_at <= input.now) {
    if (p.kind === "difference") return unavailable(CLAIM_CAP_PASSED);
    const expired = await expirePaymentInTransaction(db, p.id, input.now);
    if (!expired) throw new Error("payment expiry changed after lock");
    version++;
  }
  if (cycle === "reclaim") {
    if (!previousVoid) throw new Error("missing confirmation reversal");
    const result = await db.found<{ allowed: boolean }>(
      "SELECT public.reclaim_payment_claim($1,$2,$3,$4,$5,$6,$7,$8,$9) AS allowed FROM shops WHERE id=$1",
      [
        input.orderId,
        p.id,
        version,
        previousVoid.id,
        input.cardId,
        input.now,
        input.depositorName,
        version !== p.version,
      ],
    );
    if (!result.allowed) throw new Error("payment changed after claim lock");
  } else {
    const updated = await db.run(
      `UPDATE payment_requests SET status='claimed',claimed_at=$3,claim_card_id=$4,depositor_name=$5,version=version+1
        WHERE shop_id=$1 AND id=$2 AND version=$6 AND status IN ('open','expired') AND claimed_at IS NULL
        AND claim_rejected_at IS NULL AND delivered_at IS NOT NULL AND due_cap_at>$3`,
      [p.id, input.now, input.cardId, input.depositorName, version],
    );
    if (updated.rowCount !== 1) throw new Error("payment changed after claim lock");
  }
  if (p.status === "expired") await ensurePaymentOverdueTask(db, input.orderId, p.id, input.now);
  await createPaymentClaimTask(db, input.orderId, p.id, input.now, previousVoid?.id ?? p.id);
  return { outcome: "payment_claimed", text: "사장님께 알렸어요. 확인되면 알려 드릴게요" } as const;
}

/** 최초 응답 재전송은 그대로 하되, 같은 결제의 '미입금' 뒤에는 연락처를 안내한다. */
export async function readRejectedClaimReplay(
  db: ShopDb,
  input: {
    orderId: string;
    paymentRequestId: string;
    customerId: string;
    consultationId: string;
    cardId: string;
    now: Date;
  },
) {
  const order = await db.run(
    "SELECT id FROM orders WHERE shop_id=$1 AND id=$2 AND customer_id=$3 AND consultation_id=$4 AND personal_data_purged_at IS NULL FOR UPDATE SKIP LOCKED",
    [input.orderId, input.customerId, input.consultationId],
  );
  if (order.rowCount !== 1) return undefined;
  const row = (
    await db.run<{ contact_phone: string; status: string; claimed_at: Date | null; claim_rejected_at: Date | null }>(
      `SELECT s.contact_phone,p.status,p.claimed_at,p.claim_rejected_at FROM payment_requests p JOIN shops s ON s.id=$1
      WHERE p.shop_id=$1 AND p.id=$2 AND p.order_id=$3 AND p.claim_rejected_at IS NOT NULL AND p.claim_card_id=$4 FOR UPDATE OF p`,
      [input.paymentRequestId, input.orderId, input.cardId],
    )
  ).rows[0];
  if (!row) return undefined;
  const cycle = paymentClaimCycle(
    row,
    await readLatestPaymentVoid(db, input.orderId, input.paymentRequestId),
    input.now,
  );
  return cycle === "rejected" ? unavailable(rejectedClaimText(row.contact_phone)) : undefined;
}
