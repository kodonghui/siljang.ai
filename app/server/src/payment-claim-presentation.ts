/** SCR006의 개인 표시는 전송 직전에만 읽는다. 반환값 전체를 저장하거나 AI로 보내지 않는다. */
import { customerNoticeContents } from "./customer-notice-content";
import type { KakaoPaymentClaimCard } from "./kakao-payment-claim-message";
import type { KakaoPaymentAmountView } from "./kakao-payment-message";
import { paymentClaimCycle, readLatestPaymentVoid } from "./payment-claim-cycle";
import type { ShopDb } from "./shop-scope";

export interface PaymentClaimBinding {
  readonly paymentRequestId: string;
  readonly version: number;
  readonly amount: number;
  readonly dueAt: string;
  readonly awaitingDelivery: boolean;
}
export type PaymentClaimSource =
  | {
      readonly available: true;
      readonly binding: PaymentClaimBinding;
      readonly presentation: Omit<KakaoPaymentClaimCard, "cardKey" | "cardBlockId" | "expiresAt">;
    }
  | { readonly available: false; readonly text: string; readonly amountConfirmation?: KakaoPaymentAmountView };

export const CLAIM_NOT_DELIVERED = "지금은 할 수 없어요: 결제 안내가 아직 전해지지 않았어요";
export const CLAIM_CAP_PASSED = "지금은 할 수 없어요: 결제 기한이 지나 사장님이 확인하고 있어요";
export function rejectedClaimText(contactPhone: string) {
  return `지금은 할 수 없어요: 사장님이 아직 들어온 입금을 찾지 못했어요. 가게로 연락해 주세요: ${contactPhone}`;
}

export async function readPaymentClaimSource(
  db: ShopDb,
  input: {
    readonly orderId: string;
    readonly customerId: string;
    readonly consultationId: string;
    readonly now?: Date;
    readonly previewAmount?: boolean;
    readonly reuseAmountCardKeys?: readonly string[];
  },
): Promise<PaymentClaimSource> {
  const row = (
    await db.run<{
      id: string;
      version: number;
      amount: number;
      due_at: Date;
      due_cap_at: Date;
      order_status: string;
      claim_rejected_at: Date | null;
      contact_phone: string;
      delivered_at: Date | null;
      kind: string;
      change_status: string | null;
      payment_due_hours: number;
      status: string;
      claimed_at: Date | null;
      needs_amount_confirm: boolean;
      amount_confirmed_at: Date | null;
      order_no: string;
      customer_name: string | null;
      time_zone: string;
      depositor_block_id: string;
    }>(
      `SELECT p.id,p.version,p.amount,p.due_at,p.due_cap_at,p.delivered_at,p.kind,cr.status AS change_status,r.payment_due_hours,p.status,p.claimed_at,p.claim_rejected_at,p.needs_amount_confirm,p.amount_confirmed_at,
        o.order_no,o.status AS order_status,d.customer_name,s.time_zone,s.contact_phone,k.depositor_block_id
      FROM payment_requests p
      JOIN orders o ON o.shop_id=$1 AND o.id=p.order_id
      JOIN order_details d ON d.shop_id=$1 AND d.order_id=o.id AND d.version=o.version
      JOIN shops s ON s.id=$1
      JOIN operating_rules r ON r.shop_id=$1 AND r.id=o.operating_rules_id
      LEFT JOIN change_requests cr ON cr.shop_id=$1 AND cr.id=p.change_request_id AND cr.order_id=o.id
      JOIN customers c ON c.shop_id=$1 AND c.id=o.customer_id
      JOIN kakao_channels k ON k.shop_id=$1 AND k.id=c.kakao_channel_id AND k.status='linked'
      WHERE p.shop_id=$1 AND o.id=$2 AND o.customer_id=$3 AND o.consultation_id=$4
        AND o.personal_data_purged_at IS NULL
      ORDER BY p.issued_at DESC,p.id DESC LIMIT 1 FOR UPDATE OF p`,
      [input.orderId, input.customerId, input.consultationId],
    )
  ).rows[0];
  if (row === undefined) return { available: false, text: "지금은 할 수 없어요: 열린 결제 안내가 없어요" };
  if (row.kind === "difference" && row.change_status?.startsWith("closed"))
    return { available: false, text: "지금은 할 수 없어요: 변경 요청이 닫혀 차액 결제를 요청할 수 없어요" };
  if (row.status === "paid") return { available: false, text: "지금은 할 수 없어요: 이미 결제가 확인됐어요" };
  const cycle = paymentClaimCycle(row, await readLatestPaymentVoid(db, input.orderId, row.id), input.now);
  if (cycle === "rejected") return { available: false, text: rejectedClaimText(row.contact_phone) };
  if (
    row.status === "closed" ||
    (row.kind === "difference"
      ? row.order_status !== "confirmed"
      : !["awaiting_payment", "payment_overdue"].includes(row.order_status))
  )
    return { available: false, text: "지금은 할 수 없어요: 열린 결제 안내가 없어요" };
  if (input.now !== undefined && row.due_cap_at <= input.now) return { available: false, text: CLAIM_CAP_PASSED };
  if (row.kind === "difference" && row.status === "open" && input.now !== undefined && row.due_at <= input.now)
    return { available: false, text: CLAIM_CAP_PASSED };
  if (cycle === "already")
    return { available: false, text: "지금은 할 수 없어요: 이미 결제 확인을 요청했어요. 이미 사장님께 알렸어요" };
  if (row.kind === "difference" && (row.status !== "open" || row.change_status !== "awaiting_difference"))
    return { available: false, text: "지금은 할 수 없어요: 차액 결제를 기다리는 변경 요청이 없어요" };
  if (!["open", "expired"].includes(row.status))
    return { available: false, text: "지금은 할 수 없어요: 열린 결제 안내가 없어요" };
  if (row.needs_amount_confirm && row.amount_confirmed_at === null) {
    const unavailable = { available: false, text: "지금은 할 수 없어요: 새 금액을 먼저 확인해 주세요" } as const;
    if (input.now === undefined) return unavailable;
    const notice = (
      await db.run<{ id: string; body: string }>(
        `SELECT n.id,n.body FROM notifications n WHERE n.shop_id=$1 AND n.order_id=$2 AND n.customer_id=$3
        AND n.consultation_id=$4 AND n.kind='payment_request' AND n.status<>'dropped'
        AND n.event_key='notice:'||$5::text||':payment_request'`,
        [input.orderId, input.customerId, input.consultationId, row.id],
      )
    ).rows[0];
    if (notice === undefined) return unavailable;
    const contents = await customerNoticeContents(
      db,
      { id: notice.id, customerId: input.customerId, kind: "payment_request", body: notice.body },
      input.now,
      undefined,
      input.previewAmount === true,
      input.reuseAmountCardKeys,
    );
    for (const content of contents ?? [])
      if (typeof content !== "string" && content.kind === "payment_notice" && content.view.state === "amount-confirm")
        return { ...unavailable, amountConfirmation: content.view };
    return unavailable;
  }
  if (row.customer_name === null)
    return { available: false, text: "지금은 할 수 없어요: 주문자 정보를 다시 확인해 주세요" };
  return {
    available: true,
    binding: {
      paymentRequestId: row.id,
      version: row.version,
      amount: row.amount,
      dueAt: row.due_at.toISOString(),
      awaitingDelivery: row.delivered_at === null,
    },
    presentation: {
      orderNo: row.order_no,
      amount: row.amount,
      dueAt: row.due_at.toISOString(),
      depositorName: row.customer_name,
      timeZone: row.time_zone,
      depositorBlockId: row.depositor_block_id,
      ...(row.delivered_at === null ? { deliveryWindow: { hours: row.payment_due_hours } } : {}),
    },
  };
}
