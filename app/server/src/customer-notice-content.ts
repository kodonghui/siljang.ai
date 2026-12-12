/** 안내 키의 업무 자료는 같은 손님·가게에서만 읽고, 계좌는 표시 직전에만 풉니다. */
import { openAccountNumber } from "./account-number";
import { prepareAmountCardForNotice } from "./amount-confirm";
import { readConfirmCardDelivery } from "./confirm-card-store";
import { confirmedNoticeContents, reviewNoticeContents } from "./customer-notice-presentation";
import { TEXT_CUSTOMER_NOTICE_KINDS } from "./customer-notice-store";
import type { FieldCrypto } from "./field-crypto";
import { kakaoCustomerNoticeMessage } from "./kakao-customer-notice-message";
import type { KakaoMessageContent } from "./kakao-message-content";
import type { KakaoPaymentNormalView } from "./kakao-payment-message";
import { paymentChangeSummary } from "./payment-change-presentation";
import { isUuid, type ShopDb } from "./shop-scope";

export const READABLE_CUSTOMER_NOTICE_KINDS = [...TEXT_CUSTOMER_NOTICE_KINDS, "payment_request"] as const;
/** JavaScript trim과 같은 공백 문자. SQL 정리와 표시 가능 여부가 서로 어긋나지 않게 한다. */
export const CUSTOMER_NOTICE_WHITESPACE =
  "\u0009\u000a\u000b\u000c\u000d\u0020\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
export interface CustomerNoticeView {
  readonly id: string;
  readonly customerId: string;
  readonly kind: string;
  readonly body: string;
  readonly templateKey?: string;
}
interface Payment {
  kind: string;
  status: string;
  inherited_claim: boolean;
  amount: number;
  requested_amount: number | null;
  quote_amount: number | null;
  quote_amount_max: number | null;
  quote_display: string | null;
  amount_change_reason: string | null;
  needs_amount_confirm: boolean;
  amount_confirmed_at: Date | null;
  amount_card_id: string | null;
  delivered_at: Date | null;
  issued_at: Date;
  due_at: Date;
  due_cap_at: Date;
  card_payment_url: string | null;
  order_id: string;
  order_no: string;
  order_version: number;
  order_status: string;
  change_status: string | null;
  order_amount: number;
  bank_name: string;
  holder_name: string;
  account_number_enc: string;
  time_zone: string;
  payment_due_hours: number;
}
/** 자료·권한·표시를 준비할 수 없으면 이 안내만 보류하고 뒤의 정상 안내는 계속 전한다. */
export class CustomerNoticeTemporarilyUnavailable extends Error {
  override readonly name: string = "CustomerNoticeTemporarilyUnavailable";
  constructor() {
    super("customer notice temporarily unavailable");
  }
}
/** 카드 자체가 아닌 재견적 안내를 전했을 때는 승인 카드의 전달을 확정하지 않는다. */
export class LimitRetryCardNeedsQuote extends CustomerNoticeTemporarilyUnavailable {
  override readonly name = "LimitRetryCardNeedsQuote";
  constructor(
    readonly text: string,
    readonly cardId: string,
    readonly prompted: boolean,
  ) {
    super();
  }
}
export const DIFFERENCE_NOTICE_SELECT_SQL = `(has_column_privilege(current_user,'public.change_requests','changes','SELECT')
      AND has_column_privilege(current_user,'public.change_requests','base_version','SELECT')
      AND has_column_privilege(current_user,'public.change_requests','amount_delta','SELECT'))`;
async function differenceDetails(db: ShopDb, notice: CustomerNoticeView) {
  const permission = (
    await db.run<{ can_read: boolean }>(`SELECT ${DIFFERENCE_NOTICE_SELECT_SQL} AS can_read FROM shops s WHERE s.id=$1`)
  ).rows[0];
  if (!permission?.can_read) throw new CustomerNoticeTemporarilyUnavailable();
  return (
    await db.run<{ change_set: unknown; change_base_version: number; change_delta: number }>(
      `SELECT cr.changes AS change_set,cr.base_version AS change_base_version,cr.amount_delta AS change_delta
      FROM notifications n JOIN payment_requests p ON p.shop_id=$1 AND p.order_id=n.order_id
        AND n.event_key='notice:'||p.id::text||':payment_request'
      JOIN change_requests cr ON cr.shop_id=$1 AND cr.id=p.change_request_id AND cr.order_id=p.order_id
      WHERE n.shop_id=$1 AND n.id=$2 AND n.customer_id=$3 AND n.kind='payment_request'
        AND n.status<>'dropped' AND p.kind='difference' AND cr.status='awaiting_difference'`,
      [notice.id, notice.customerId],
    )
  ).rows[0];
}
/** 0080에서 함께 기록한 계좌 요청. 계좌가 먼저 들어오거나 보냄이면 보낼 때 이 문단만 제외한다. */
export const REFUND_ACCOUNT_NOTICE_SUFFIX =
  " 계좌로 환불받으시려면 은행, 계좌번호, 예금주를 한 번에 적어 주세요. 카드로 결제하셨다면 계좌는 적지 않으셔도 돼요.";

export async function refundNoticeText(db: ShopDb, notice: Pick<CustomerNoticeView, "id" | "customerId" | "body">) {
  if (!notice.body.endsWith(REFUND_ACCOUNT_NOTICE_SUFFIX)) return notice.body;
  const row = (
    await db.run<{ needs_account: boolean }>(
      `SELECT (f.sent_at IS NULL AND EXISTS (
          SELECT 1 FROM public.read_order_refund_account($1,f.id) a WHERE a.shop_id=$1 AND a.account_enc IS NULL
        )) AS needs_account
       FROM notifications n JOIN refunds f ON f.shop_id=$1 AND f.order_id=n.order_id
         AND n.event_key='notice:'||f.id::text||':refund'
       JOIN orders o ON o.shop_id=$1 AND o.id=f.order_id AND o.customer_id=n.customer_id
       WHERE n.shop_id=$1 AND n.id=$2 AND n.customer_id=$3 AND n.kind='refund'
         AND n.status<>'dropped' AND o.personal_data_purged_at IS NULL`,
      [notice.id, notice.customerId],
    )
  ).rows[0];
  // 조회에는 계좌 사용 여부만 나오고, 암호문·끝 네 자리도 응답 데이터에 옮기지 않는다.
  return row === undefined
    ? null
    : row.needs_account
      ? notice.body
      : notice.body.slice(0, -REFUND_ACCOUNT_NOTICE_SUFFIX.length);
}

export async function customerNoticeContents(
  db: ShopDb,
  notice: CustomerNoticeView,
  now: Date,
  fields?: () => FieldCrypto,
  previewAmount = false,
  reuseAmountCardKeys: readonly string[] = [],
): Promise<readonly KakaoMessageContent[] | null> {
  if (notice.kind === "owner_reply") {
    if (notice.templateKey === "handoff_answer:v1") return [notice.body];
    if (notice.templateKey === "handoff_answer:v1:decision_and_text") {
      const line = notice.body.indexOf("\n");
      return [notice.body.slice(0, line), notice.body.slice(line + 1)];
    }
    const handoffId = notice.templateKey?.startsWith("handoff_limit_card:v1:")
      ? notice.templateKey.slice("handoff_limit_card:v1:".length)
      : undefined;
    if (isUuid(handoffId)) {
      // 안내를 연 손님·상담에 묶인 미사용 예외만 카드로 표시한다.
      const handoff = (
        await db.run<{ consultation_id: string }>(
          `SELECT h.consultation_id FROM notifications n
            JOIN handoffs h ON h.shop_id=$1 AND h.id=$4 AND h.consultation_id=n.consultation_id
            WHERE n.shop_id=$1 AND n.id=$2 AND n.customer_id=$3 AND n.status<>'dropped'
              AND h.reason='order_limit' AND h.status='answered' AND h.limit_decision='accepted'
              AND h.limit_used_order_id IS NULL AND h.limit_accept_expires_at>$5`,
          [notice.id, notice.customerId, handoffId, now],
        )
      ).rows[0];
      if (!handoff) return ["주문 요청 확인 시간이 지났어요. 다시 한번 주문을 요청해 주세요"];
      const output = await readConfirmCardDelivery(db, {
        retryHandoffId: handoffId,
        customerId: notice.customerId,
        consultationId: handoff.consultation_id,
        now,
      });
      if (output.retryQuote !== undefined)
        throw new LimitRetryCardNeedsQuote(output.text, output.retryQuote.cardId, output.retryQuote.prompted);
      return output.card === undefined ? [output.text] : [output.card];
    }
  }
  if (notice.kind === "order_confirmed") {
    try {
      const contents = await confirmedNoticeContents(db, notice);
      for (const content of contents ?? [])
        if (typeof content !== "string" && "kind" in content && content.kind === "customer_notice")
          kakaoCustomerNoticeMessage(content.view);
      return contents;
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      // 표시 불가 안내 한 건만 보류한다. SQL/가게 범위 오류는 이 오류로 바꾸지 않는다.
      throw new CustomerNoticeTemporarilyUnavailable();
    }
  }
  if (notice.kind === "review_request") return reviewNoticeContents(db, notice, now);
  if (notice.kind === "refund" && notice.body.endsWith(REFUND_ACCOUNT_NOTICE_SUFFIX)) {
    const text = await refundNoticeText(db, notice);
    return text === null ? null : [text];
  }
  if (notice.kind !== "payment_request") {
    if (!notice.body.trim()) return null;
    return [
      {
        kind: "customer_notice",
        view: {
          state: "normal",
          notice:
            notice.kind === "payment_mismatch"
              ? { kind: "payment_mismatch" }
              : { kind: "server_text", text: notice.body },
        },
      },
    ];
  }
  const payment = (
    await db.run<Payment>(
      `SELECT p.kind,p.status,(p.kind='reissue' AND p.status='claimed' AND p.claimed_at=p.issued_at) AS inherited_claim,p.amount,p.requested_amount,p.needs_amount_confirm,p.amount_confirmed_at,p.amount_card_id,
      p.delivered_at,p.issued_at,p.due_at,p.due_cap_at,p.card_payment_url,o.id AS order_id,o.order_no,o.version AS order_version,
      q.amount AS quote_amount,q.amount_max AS quote_amount_max,q.display_kind AS quote_display,accepted.amount_change_reason,
      o.status AS order_status,o.amount AS order_amount,cr.status AS change_status,
      a.bank_name,a.holder_name,a.account_number_enc,s.time_zone,r.payment_due_hours
      FROM notifications n JOIN orders o ON o.shop_id=$1 AND o.id=n.order_id AND o.customer_id=n.customer_id
      JOIN payment_requests p ON p.shop_id=$1 AND p.order_id=o.id AND n.event_key='notice:'||p.id::text||':payment_request'
      JOIN payment_accounts a ON a.shop_id=$1 AND a.id=p.payment_account_id JOIN shops s ON s.id=$1
      JOIN operating_rules r ON r.shop_id=$1 AND r.id=o.operating_rules_id
      LEFT JOIN order_details original ON original.shop_id=$1 AND original.order_id=o.id AND original.version=1
      LEFT JOIN quotes q ON q.shop_id=$1 AND q.id=original.quote_id
      LEFT JOIN order_details accepted ON accepted.shop_id=$1 AND accepted.order_id=o.id AND accepted.version=o.accepted_version
      LEFT JOIN change_requests cr ON cr.shop_id=$1 AND cr.id=p.change_request_id AND cr.order_id=o.id
      WHERE n.shop_id=$1 AND n.id=$2 AND n.customer_id=$3 AND n.kind='payment_request' AND n.status<>'dropped'
        AND o.personal_data_purged_at IS NULL`,
      [notice.id, notice.customerId],
    )
  ).rows[0];
  if (!payment || payment.issued_at > now || payment.status === "paid") return null;
  if (payment.due_cap_at <= now || (payment.kind === "difference" && payment.due_at <= now))
    return ["결제 기한이 지나 사장님이 확인하고 있어요"];
  if (
    (payment.status !== "open" && !payment.inherited_claim) ||
    (payment.kind === "difference"
      ? payment.order_status !== "confirmed" || payment.change_status !== "awaiting_difference"
      : payment.order_status !== "awaiting_payment")
  )
    return ["지금은 이 결제 안내를 사용할 수 없어요"];
  let adjustment: KakaoPaymentNormalView["adjustment"];
  if (payment.requested_amount !== null) {
    if (payment.quote_amount !== payment.requested_amount || !payment.quote_display || !payment.amount_change_reason)
      return ["지금은 이 결제 안내를 사용할 수 없어요"];
    const amount = payment.requested_amount.toLocaleString("ko-KR");
    const display =
      payment.quote_display === "from"
        ? `${amount}원부터`
        : payment.quote_display === "range" && payment.quote_amount_max !== null
          ? `${amount}~${payment.quote_amount_max.toLocaleString("ko-KR")}원`
          : payment.quote_display === "fixed"
            ? `${amount}원`
            : null;
    if (display === null) return ["지금은 이 결제 안내를 사용할 수 없어요"];
    const displayKind = payment.quote_display;
    if (displayKind !== "fixed" && displayKind !== "from" && displayKind !== "range")
      return ["지금은 이 결제 안내를 사용할 수 없어요"];
    adjustment = {
      requestedQuote: { amount: payment.requested_amount, amountMax: payment.quote_amount_max, displayKind },
      reason: payment.amount_change_reason,
    };
  }
  if (payment.needs_amount_confirm && payment.amount_confirmed_at === null) {
    if (payment.kind !== "difference" && !adjustment) return ["지금은 새 금액 확인 카드를 사용할 수 없어요"];
    const difference = payment.kind === "difference" ? await differenceDetails(db, notice) : undefined;
    const changes =
      payment.kind === "difference" ? paymentChangeSummary(difference?.change_set, payment.time_zone) : null;
    if (
      payment.kind === "difference" &&
      (changes === null ||
        difference?.change_base_version !== payment.order_version ||
        difference?.change_delta !== payment.amount ||
        payment.order_amount + payment.amount > 10000000)
    )
      return ["지금은 새 금액 확인 카드를 사용할 수 없어요"];
    const card = await prepareAmountCardForNotice(
      db,
      notice.id,
      notice.customerId,
      now,
      previewAmount,
      {
        orderVersion: payment.order_version,
        amount: payment.amount,
      },
      reuseAmountCardKeys,
    );
    if (!card?.card_block_id) {
      if (payment.kind !== "difference") throw new CustomerNoticeTemporarilyUnavailable();
      return ["지금은 새 금액 확인 카드를 사용할 수 없어요"];
    }
    const expiresAt = new Date(Math.min(card.expires_at.getTime(), payment.due_cap_at.getTime())).toISOString();
    if (payment.kind !== "difference") {
      if (!adjustment) return ["지금은 새 금액 확인 카드를 사용할 수 없어요"];
      return [
        {
          kind: "payment_notice",
          view: {
            state: "amount-confirm",
            kind: "custom",
            requestedQuote: adjustment.requestedQuote,
            amount: payment.amount,
            reason: adjustment.reason,
            cardKey: card.card_key,
            blockId: card.card_block_id,
            expiresAt,
            timeZone: payment.time_zone,
          },
        },
      ];
    }
    if (changes === null) return ["지금은 새 금액 확인 카드를 사용할 수 없어요"];
    return [
      {
        kind: "payment_notice",
        view: {
          state: "amount-confirm",
          kind: "difference",
          changes,
          currentAmount: payment.order_amount,
          newAmount: payment.order_amount + payment.amount,
          difference: payment.amount,
          changeDeadline: payment.due_cap_at.toISOString(),
          cardKey: card.card_key,
          blockId: card.card_block_id,
          expiresAt,
          timeZone: payment.time_zone,
        },
      },
    ];
  }
  if (!payment.inherited_claim && payment.delivered_at !== null && payment.due_at <= now)
    return ["결제 기한이 지나 사장님이 확인하고 있어요"];
  if (fields === undefined) return null;
  const account = await openAccountNumber(
    fields(),
    payment.account_number_enc,
    "payment_accounts.account_number",
    db.scope.shopId,
  );
  const kind = payment.kind;
  if (kind !== "first" && kind !== "reissue" && kind !== "difference")
    return ["지금은 이 결제 안내를 사용할 수 없어요"];
  return [
    {
      kind: "payment_notice",
      view: {
        state: "normal",
        kind,
        orderNo: payment.order_no,
        amount: payment.amount,
        account: { bankName: payment.bank_name, number: account, holderName: payment.holder_name },
        dueAt: (payment.inherited_claim || payment.delivered_at === null
          ? payment.due_cap_at
          : payment.due_at
        ).toISOString(),
        timeZone: payment.time_zone,
        ...(payment.inherited_claim ? { inheritedClaim: true } : {}),
        ...(payment.card_payment_url === null || payment.inherited_claim
          ? {}
          : { cardPaymentUrl: payment.card_payment_url }),
        ...(!payment.inherited_claim && payment.delivered_at === null
          ? { deliveryWindow: { hours: payment.payment_due_hours } }
          : {}),
        ...(adjustment === undefined ? {} : { adjustment }),
        ...(payment.needs_amount_confirm && payment.amount_confirmed_at !== null ? { amountConfirmed: true } : {}),
      },
    },
  ];
}
