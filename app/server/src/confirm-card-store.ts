/** TASK-081: 카드 생성·검증·한 번 실행을 같은 가게 트랜잭션에 묶습니다. 업무 명령은 각 담당 모듈이 연결합니다. */

import {
  type AllergyCardRow,
  prepareAllergyCard,
  pressAllergyCard,
  readAllergyCardDelivery,
} from "./allergy-card-store";
import { type AmountCardRow, lockAmountCardBeforeOrder, pressAmountCardInTransaction } from "./amount-confirm";
import { type CancelCardSource, readPreparedCancelCard } from "./cancel-card-presentation";
import { type ChangeCardSource, type ChangeRequestStatus, readPreparedChangeCard } from "./change-card-presentation";
import { type CompletionPhotoSigner, pressCompletionPhotoCard } from "./completion-photo-card";
import { cardExpiresAt, judgeCardPress, NOT_YOURS, RETRY_NEEDED } from "./confirm-card";
import {
  type ConsentWithdrawalBinding,
  type ConsentWithdrawalSource,
  readPreparedConsentWithdrawalCard,
} from "./consent-withdrawal-card-presentation";
import { submitCustomerCancellation } from "./customer-cancel";
import { submitCustomerChange } from "./customer-change";
import { createIssueTask } from "./customer-issue-store";
import { CustomerNoticeTemporarilyUnavailable } from "./customer-notice-content";
import { type IssueCardBinding, type IssueCardSource, readPreparedIssueCard } from "./issue-card-presentation";
import { type KakaoCancelCard, kakaoCancelCardMessage } from "./kakao-cancel-card-message";
import type { KakaoChangeRequestCard, KakaoChangeRequestView } from "./kakao-change-request-message";
import { changeRequestResultText, kakaoChangeRequestMessage } from "./kakao-change-request-message";
import {
  CONSENT_WITHDRAWN_TEXT,
  type KakaoConsentWithdrawalCard,
  type KakaoConsentWithdrawalView,
  kakaoConsentWithdrawalMessage,
} from "./kakao-consent-withdrawal-message";
import { formatHandoffText, handoffFriend, recordKakaoHandoff, recordOrderLimitHandoff } from "./kakao-handoff";
import {
  ISSUE_REPORTED_TEXT,
  type KakaoIssueReportCard,
  type KakaoIssueReportView,
  kakaoIssueReportMessage,
} from "./kakao-issue-report-message";
import type { KakaoChangeRequestContent } from "./kakao-message-content";
import { type KakaoOrderCardContext, type KakaoOrderCardState, kakaoOrderTerms } from "./kakao-order-request-content";
import type { KakaoPaymentClaimCard } from "./kakao-payment-claim-message";
import type { KakaoPaymentAmountView } from "./kakao-payment-message";
import { kakaoQuoteText } from "./kakao-quote-text";
import type { ClauseInput } from "./operating-rules-input";
import {
  ORDER_SUMMARY_TOO_LONG,
  type OrderCardSummary,
  orderCardDeadline,
  readPreparedOrderSummary,
} from "./order-card-presentation";
import { orderRequestResultText, requestOrderInTransaction } from "./order-request";
import { validateOrdererInput } from "./orderer-input";
import {
  CLAIM_NOT_DELIVERED,
  type PaymentClaimBinding,
  type PaymentClaimSource,
  readPaymentClaimSource,
} from "./payment-claim-presentation";
import { readRejectedClaimReplay, submitPaymentClaimInTransaction } from "./payment-claim-submit";
import { ApiError, fieldError } from "./problem";
import { requireShownQuoteIsCurrentAndAccepted } from "./quote-acceptance";
import { pathId, type ShopDb, type ShopRequestDb, withShopSavepoint } from "./shop-scope";

// 견적 엔진은 상담 응답 모듈을 참조하므로 카드 모듈 초기화가 끝난 뒤 불러옵니다.
async function refreshQuoteInTransaction(...args: Parameters<typeof import("./quotes").quoteDraftInTransaction>) {
  const { quoteDraftInTransaction } = await import("./quotes");
  return quoteDraftInTransaction(...args);
}

export const CUSTOMER_COMMAND_KINDS = [
  "order_request",
  "orderer_info",
  "payment_claim",
  "change_request",
  "cancel",
  "issue_report",
  "consent_withdrawal",
] as const;
export type CustomerCommandKind = (typeof CUSTOMER_COMMAND_KINDS)[number];
interface Identity {
  readonly customerId: string;
  readonly consultationId: string;
}
export interface ShowConfirmCard extends Identity {
  readonly kind: CustomerCommandKind;
  readonly orderId?: string;
  readonly draftId?: string;
  readonly now: Date;
  /** 서버 수신 메시지와 보낼 카드의 연결. AI 출력이나 clientExtra에서는 받지 않습니다. */
  readonly sourceMessageId?: string;
  /** 한도 초과 이전 카드와 새 카드의 전달 대상을 구분한다. */
  readonly retryHandoffId?: string;
  /** 현재 발화와 주문을 서버가 확인할 변경 제안. 카카오 params/clientExtra에서는 받지 않는다. */
  readonly proposedChanges?: Readonly<Record<string, unknown>>;
  readonly changePickupParts?: readonly ("date" | "time")[];
  readonly ordererQuoteId?: string;
  readonly acceptedQuoteId?: string | undefined;
  readonly quoteSourceMessageId?: string | undefined;
}
export interface ConfirmCardView {
  readonly kind?: CustomerCommandKind;
  readonly cancel?: Omit<KakaoCancelCard, "cardKey" | "blockId">;
  readonly cancelState?: "normal" | "stale" | "expired";
  readonly allergyInput?: {
    readonly mode: "consent" | "answer" | "invalid" | "invalid_consent";
    readonly answerBlockId: string;
  };
  /** 서버에서 준비한 변경 표시. 업무 명령의 입력으로 사용하지 않는다. */
  readonly changeRequest?: KakaoChangeRequestCard;
  /** 서버가 준비한 신고 표시. 신고 내용 저장·명령의 입력으로 쓰지 않는다. */
  readonly issueReport?: Omit<KakaoIssueReportCard, "cardKey" | "blockId">;
  readonly consentWithdrawal?: Omit<KakaoConsentWithdrawalCard, "cardKey" | "blockId">;
  readonly orderRequest?: KakaoOrderCardContext;
  /** 전송 직전 자료. 카드 payload/메시지/AI 입력에는 저장하지 않는다. */
  readonly paymentClaim?: KakaoPaymentClaimCard;
  /** 저장된 금액 카드의 전송 직전 표시. 이 값을 payload에 저장하지 않는다. */
  readonly amountConfirmation?: KakaoPaymentAmountView;
  readonly cardKey: string;
  readonly title: string;
  readonly description: string;
  readonly confirmLabel: string;
  readonly blockId: string;
}
export interface UnavailableConfirmCard {
  readonly unavailable: true;
  readonly text: string;
  readonly contents?: readonly KakaoChangeRequestContent[];
  /** 인증된 서버 대상의 참조를 저장했다. 매번 전송할 때 현재 표시 자료를 다시 읽는다. */
  readonly deferredCard?: true;
}
export interface ConfirmCardCommandResult {
  readonly outcome: string;
  readonly text: string;
  readonly suggestedDays?: readonly string[];
}
export interface ConfirmCardAnswer extends ConfirmCardCommandResult {
  /** 전송 시점에 다시 읽는 결제 안내 참조. 카드 payload에는 넣지 않는다. */
  readonly amountPaymentNoticeId?: string;
  readonly amountCustomerId?: string;
  readonly kind?: CustomerCommandKind;
  readonly card?: ConfirmCardView;
  readonly firstResult?: ConfirmCardCommandResult;
  readonly photoNotice?: readonly import("./kakao-message-content").KakaoCustomerNoticeContent[];
  /** 교체 응답 재시도 때 현재 유효한 카드 앞에 보일 안내. 원래 저장한 결과는 바꾸지 않는다. */
  readonly replacementState?: "stale" | "expired";
  readonly changeRequestStatus?: ChangeRequestStatus;
  /** 전용 입력 블록에만 돌려주는 재입력 버튼. 이름 원문을 포함하지 않는다. */
  readonly depositorInput?: Pick<KakaoPaymentClaimCard, "cardKey" | "depositorBlockId">;
}
export interface ConfirmCardCommandInput extends Identity {
  /** 인증된 입금자 전용 블록에서만 검증한 값. payload/메시지에는 저장하지 않는다. */
  readonly depositorName?: string;
  readonly id: string;
  readonly kind: CustomerCommandKind;
  readonly orderId: string | null;
  readonly draftId: string | null;
}
/** 실행기는 지금 주문 상태와 잠금 번호를 다시 확인하고 조건에 맞는 쓰기만 합니다. 실패하면 사용 표시까지 함께 취소합니다. 외부 발신은 하지 않습니다. */
export type ConfirmCardCommand = (db: ShopDb, input: ConfirmCardCommandInput) => Promise<ConfirmCardCommandResult>;
interface Source {
  cancel?: CancelCardSource;
  consentWithdrawal?: ConsentWithdrawalSource;
  issueReport?: IssueCardSource;
  paymentClaimBlocked?: boolean;
  changeRequest?: ChangeCardSource;
  paymentClaim?: PaymentClaimSource;
  orderRequest?: KakaoOrderCardContext;
  orderSummary?: OrderCardSummary;
  orderSummaryTooLong?: true;
  orderId: string | null;
  orderVersion: number | null;
  draftId: string | null;
  draftRevision: number | null;
  description: string;
  blockId: string;
}
interface CardRow {
  card_key: string;
  id: string;
  kind: CustomerCommandKind;
  customer_id: string;
  consultation_id: string;
  order_id: string | null;
  order_version: number | null;
  draft_id: string | null;
  draft_revision: number | null;
  created_at: Date;
  expires_at: Date;
  used_at: Date | null;
  payload: {
    presentation?: ConfirmCardView;
    sourceMessageId?: string;
    retryHandoffId?: string;
    commandSourceMessageId?: string;
    orderBinding?: string;
    retryQuotePrompted?: boolean;
    result?: ConfirmCardCommandResult;
    replacedBy?: { cardKey: string };
    paymentClaimBinding?: PaymentClaimBinding;
    issueReportBinding?: IssueCardBinding;
    consentWithdrawalBinding?: ConsentWithdrawalBinding;
    cancelBinding?: string;
    proposedChanges?: Readonly<Record<string, unknown>>;
    changeBinding?: string;
    nextOrderCardKey?: string;
    ordererQuoteId?: string;
    acceptedQuoteId?: string;
    quoteSourceMessageId?: string;
  };
  outcome: "done" | "stale" | "expired" | null;
}
const LABELS: Record<CustomerCommandKind, string> = {
  order_request: "주문 요청",
  orderer_info: "이름·연락처 넣기",
  payment_claim: "결제 확인 요청",
  change_request: "변경 요청",
  cancel: "주문 취소",
  issue_report: "문제 신고",
  consent_withdrawal: "동의 철회",
};

export { NOT_YOURS, RETRY_NEEDED } from "./confirm-card";

const LIMIT_RETRY_AGAIN = {
  outcome: "order_limit_reached",
  text: "결제를 기다리는 주문이 있어요. 주문을 다시 요청해 주시면 사장님께 여쭤볼게요",
} as const;
const DECLINED = { outcome: "declined", text: "알겠어요. 더 궁금한 것이 있으면 말씀해 주세요" } as const;
function usedAnswer(card: CardRow): ConfirmCardAnswer {
  const result = card.payload.result;
  return {
    outcome: "card_used",
    text: "이미 처리했어요",
    ...(["payment_claim", "change_request", "issue_report", "consent_withdrawal", "cancel"].includes(card.kind)
      ? { kind: card.kind }
      : {}),
    ...(result === undefined
      ? {}
      : {
          firstResult: {
            outcome: result.outcome,
            text: result.text,
            ...(result.suggestedDays === undefined ? {} : { suggestedDays: result.suggestedDays }),
          },
        }),
  };
}
function usedDelivery(card: CardRow) {
  if (card.kind === "order_request" && card.payload.result !== undefined) return { text: card.payload.result.text };
  if (
    card.kind === "cancel" &&
    card.payload.result !== undefined &&
    ["order_cancelled", "declined"].includes(card.payload.result.outcome)
  )
    return { text: card.payload.result.text };
  if (
    card.kind === "consent_withdrawal" &&
    card.payload.result !== undefined &&
    ["consent_withdrawn", "declined"].includes(card.payload.result.outcome)
  )
    return { text: card.payload.result.text };
  if (
    card.kind === "issue_report" &&
    card.payload.result !== undefined &&
    ["issue_reported", "declined"].includes(card.payload.result.outcome)
  )
    return { text: card.payload.result.text };
  if (card.kind === "change_request") {
    const text = changeRequestResultText(card.payload.result?.outcome);
    if (text !== undefined) return { text };
  }
  return {
    text:
      ((card.kind === "payment_claim" && card.payload.result?.outcome === "payment_claimed") ||
        (card.kind === "change_request" && card.payload.result?.outcome === "change_requested")) &&
      card.payload.result !== undefined
        ? card.payload.result.text
        : "이미 처리했어요",
  };
}
const SUCCESS_OUTCOMES: Record<CustomerCommandKind, string> = {
  order_request: "order_requested",
  orderer_info: "orderer_saved",
  payment_claim: "payment_claimed",
  change_request: "change_requested",
  cancel: "order_cancelled",
  issue_report: "issue_reported",
  consent_withdrawal: "consent_withdrawn",
};

function validNow(now: Date) {
  if (!Number.isFinite(now.getTime())) throw new RangeError("invalid card time");
}
export async function identityAvailable(db: ShopDb, identity: Identity): Promise<boolean> {
  const customer = await db.run("SELECT id FROM customers WHERE shop_id=$1 AND id=$2 FOR UPDATE", [
    pathId(identity.customerId),
  ]);
  if (!customer.rowCount) return false;
  const consultation = await db.run(
    "SELECT id FROM consultations WHERE shop_id=$1 AND id=$2 AND customer_id=$3 AND status NOT IN ('ended','deleted','dropped') FOR UPDATE",
    [pathId(identity.consultationId), identity.customerId],
  );
  return consultation.rowCount === 1;
}
async function readSource(
  db: ShopDb,
  input: ShowConfirmCard,
  knownBlockId?: string,
  deferUnreadablePaymentClaim = false,
  skipLockedOrder = false,
  previewAmount = false,
  reuseAmountCardKeys: readonly string[] = [],
): Promise<Source | null> {
  if (!CUSTOMER_COMMAND_KINDS.includes(input.kind)) throw new TypeError("unsupported card kind");
  const blockId =
    knownBlockId ??
    (
      await db.run<{ card_block_id: string }>(
        "SELECT k.card_block_id FROM kakao_channels k JOIN customers c ON c.shop_id=$1 AND c.kakao_channel_id=k.id WHERE k.shop_id=$1 AND c.id=$2 AND k.status='linked'",
        [input.customerId],
      )
    ).rows[0]?.card_block_id;
  if (!blockId) return null;
  if (input.kind === "orderer_info") {
    if (input.draftId === undefined || input.orderId !== undefined) return null;
    const draft = (
      await db.run<{ id: string; revision: number; orderer_block_id: string }>(
        `SELECT d.id,d.revision,k.orderer_block_id FROM order_drafts d
       JOIN customers c ON c.shop_id=$1 AND c.id=$3
       JOIN kakao_channels k ON k.shop_id=$1 AND k.id=c.kakao_channel_id AND k.status='linked'
       WHERE d.shop_id=$1 AND d.id=$2 AND d.consultation_id=$4 AND d.status='active' FOR UPDATE OF d`,
        [pathId(input.draftId), input.customerId, input.consultationId],
      )
    ).rows[0];
    if (!draft?.orderer_block_id) return null;
    return {
      orderId: null,
      orderVersion: null,
      draftId: draft.id,
      draftRevision: draft.revision,
      description: "픽업과 급한 연락에 써요",
      blockId: draft.orderer_block_id,
    };
  }
  if (input.kind === "order_request") {
    if (input.draftId === undefined || input.orderId !== undefined) return null;
    const draft = await db.run<{ id: string; revision: number }>(
      "SELECT id,revision FROM order_drafts WHERE shop_id=$1 AND id=$2 AND consultation_id=$3 AND status='active' FOR UPDATE",
      [pathId(input.draftId), input.consultationId],
    );
    const row = draft.rows[0];
    const orderRequest = row === undefined ? null : await readOrderCardContext(db, input, row.revision);
    return row && orderRequest
      ? {
          orderId: null,
          orderVersion: null,
          draftId: row.id,
          draftRevision: row.revision,
          blockId,
          ...(orderRequest === "too_long"
            ? { description: ORDER_SUMMARY_TOO_LONG, orderSummaryTooLong: true }
            : {
                description: orderRequest.description,
                orderRequest: orderRequest.context,
                orderSummary: orderRequest.summary,
              }),
        }
      : null;
  }
  if (input.orderId === undefined || input.draftId !== undefined) return null;
  if (input.kind === "payment_claim")
    await lockAmountCardBeforeOrder(db, {
      orderId: pathId(input.orderId),
      customerId: input.customerId,
      consultationId: input.consultationId,
    });
  const order = await db.run<{ id: string; version: number; order_no: string; amount: number; pickup_day: string }>(
    skipLockedOrder
      ? "SELECT id,version,order_no,amount,pickup_day::text FROM orders WHERE shop_id=$1 AND id=$2 AND customer_id=$3 AND (consultation_id=$4 OR $5::boolean) AND personal_data_purged_at IS NULL FOR UPDATE SKIP LOCKED"
      : "SELECT id,version,order_no,amount,pickup_day::text FROM orders WHERE shop_id=$1 AND id=$2 AND customer_id=$3 AND (consultation_id=$4 OR $5::boolean) AND personal_data_purged_at IS NULL FOR UPDATE",
    [
      pathId(input.orderId),
      input.customerId,
      input.consultationId,
      ["issue_report", "consent_withdrawal"].includes(input.kind),
    ],
  );
  const row = order.rows[0];
  let paymentClaim: PaymentClaimSource | undefined;
  let paymentClaimBlocked = false;
  if (row !== undefined && input.kind === "payment_claim") {
    try {
      paymentClaim = await readPaymentClaimSource(db, {
        ...input,
        orderId: row.id,
        previewAmount,
        reuseAmountCardKeys,
      });
    } catch (error) {
      if (!deferUnreadablePaymentClaim || !(error instanceof CustomerNoticeTemporarilyUnavailable)) throw error;
      paymentClaimBlocked = true;
    }
  }
  return row
    ? {
        orderId: row.id,
        orderVersion: row.version,
        draftId: null,
        draftRevision: null,
        description: `주문번호 ${row.order_no}\n픽업 날짜 ${row.pickup_day}\n주문 금액 ${row.amount.toLocaleString("ko-KR")}원`,
        blockId,
        ...(paymentClaim === undefined ? {} : { paymentClaim }),
        ...(paymentClaimBlocked ? { paymentClaimBlocked: true } : {}),
        ...(input.kind === "issue_report"
          ? { issueReport: await readPreparedIssueCard(db, { ...input, orderId: row.id }) }
          : {}),
        ...(input.kind === "consent_withdrawal"
          ? { consentWithdrawal: await readPreparedConsentWithdrawalCard(db, { ...input, orderId: row.id }) }
          : {}),
        ...(input.kind === "change_request"
          ? { changeRequest: await readPreparedChangeCard(db, { ...input, orderId: row.id }) }
          : {}),
        ...(input.kind === "cancel" ? { cancel: await readPreparedCancelCard(db, { ...input, orderId: row.id }) } : {}),
      }
    : null;
}
async function readOrderCardContext(
  db: ShopDb,
  input: ShowConfirmCard,
  revision: number,
): Promise<{ context: KakaoOrderCardContext; summary: OrderCardSummary; description: string } | "too_long" | null> {
  const selected = (
    await db.run<{
      quote_id: string;
      operating_rules_id: string;
      version: number;
      channel_friend: boolean;
      price_list_id: string;
      amount: number;
      amount_max: number | null;
      display_kind: "fixed" | "from" | "range";
      order_kind: "standard" | "custom";
    }>(
      `SELECT q.id AS quote_id,r.id AS operating_rules_id,r.version,c.channel_friend,q.price_list_id,q.amount,q.amount_max,q.display_kind,q.order_kind FROM quotes q
      JOIN operating_rules r ON r.shop_id=$1 AND r.id=q.operating_rules_id AND r.superseded_at IS NULL
      JOIN price_lists p ON p.shop_id=$1 AND p.id=q.price_list_id AND p.superseded_at IS NULL
      JOIN customers c ON c.shop_id=$1 AND c.id=$2
      WHERE q.shop_id=$1 AND q.draft_id=$3 AND q.draft_revision=$4 AND q.quoted_at<=$5 AND q.valid_until>$5
      ORDER BY q.quoted_at DESC,q.id DESC LIMIT 1 FOR SHARE OF r,p`,
      [input.customerId, input.draftId ?? null, revision, input.now],
    )
  ).rows[0];
  if (!selected) return null;
  const summary = await readPreparedOrderSummary(db, {
    draftId: input.draftId ?? "",
    consultationId: input.consultationId,
    quote: {
      priceListId: selected.price_list_id,
      amount: selected.amount,
      amountMax: selected.amount_max,
      displayKind: selected.display_kind,
      orderKind: selected.order_kind,
    },
  });
  if (summary === null) return null;
  const description = summary.textFor(cardExpiresAt(input.now));
  if (description === null) return "too_long";
  const clauses = (
    await db.run<{
      clause_key: ClauseInput["key"];
      position: number;
      title: string;
      condition_text: string;
      effect_text: string;
    }>(
      "SELECT clause_key,position,title,condition_text,effect_text FROM rule_clauses WHERE shop_id=$1 AND operating_rules_id=$2 ORDER BY position",
      [selected.operating_rules_id],
    )
  ).rows;
  if (clauses.length === 0) return null;
  return {
    summary,
    description,
    context: {
      quoteId: selected.quote_id,
      isFriend: selected.channel_friend,
      policy: {
        version: selected.version,
        clauses: clauses.map((c) => ({
          key: c.clause_key,
          position: c.position,
          title: c.title,
          condition: c.condition_text,
          effect: c.effect_text,
        })),
      },
    },
  };
}
function policyClauseBinding(policy: KakaoOrderCardContext["policy"] | undefined) {
  return JSON.stringify(policy?.clauses.map((c) => [c.key, c.position, c.title, c.condition, c.effect]) ?? []);
}
async function orderCardChanged(card: CardRow, source: Source): Promise<boolean> {
  return (
    card.kind === "order_request" &&
    (card.payload.presentation?.orderRequest?.quoteId !== source.orderRequest?.quoteId ||
      card.payload.presentation?.orderRequest?.policy.version !== source.orderRequest?.policy.version ||
      policyClauseBinding(card.payload.presentation?.orderRequest?.policy) !==
        policyClauseBinding(source.orderRequest?.policy) ||
      card.payload.orderBinding !== (await source.orderSummary?.fingerprintFor(card.card_key)))
  );
}
function paymentClaimChanged(card: CardRow, source: Source): boolean {
  if (card.kind !== "payment_claim" || source.paymentClaim?.available !== true) return false;
  const previous = card.payload.paymentClaimBinding;
  const current = source.paymentClaim.binding;
  return (
    previous?.paymentRequestId !== current.paymentRequestId ||
    previous.version !== current.version ||
    previous.amount !== current.amount ||
    previous.dueAt !== current.dueAt
  );
}
function issueCardChanged(card: CardRow, source: Source): boolean {
  if (card.kind !== "issue_report" || source.issueReport?.available !== true) return false;
  const previous = card.payload.issueReportBinding,
    current = source.issueReport.binding;
  return previous?.detailsId !== current.detailsId || previous.sourceHash !== current.sourceHash;
}
function storedChangeProposal(card: CardRow): Pick<ShowConfirmCard, "proposedChanges" | "changePickupParts"> {
  if (card.payload.proposedChanges === undefined) return {};
  const proposedChanges = card.payload.proposedChanges;
  if (card.payload.changeBinding === undefined || typeof proposedChanges.pickupAt !== "string")
    return { proposedChanges };
  // 날짜와 시간이 함께 저장되는 ChangeSet에서도 카드에서 실제로 바꾼 부분만 유지한다.
  const binding = JSON.parse(card.payload.changeBinding) as { presentation?: { changes?: { label: string }[] } };
  const parts: ("date" | "time")[] = [];
  if (binding.presentation?.changes?.some((c) => c.label === "픽업 날짜")) parts.push("date");
  if (binding.presentation?.changes?.some((c) => c.label === "픽업 시간")) parts.push("time");
  return { proposedChanges, ...(parts.length ? { changePickupParts: parts } : {}) };
}
function changeCardChanged(card: CardRow, source: Source): boolean {
  return (
    card.kind === "change_request" &&
    source.changeRequest?.available === true &&
    card.payload.changeBinding !== source.changeRequest.binding
  );
}
function cancelCardChanged(card: CardRow, source: Source): boolean {
  return (
    card.kind === "cancel" && source.cancel?.available === true && card.payload.cancelBinding !== source.cancel.binding
  );
}
function consentWithdrawalCardChanged(card: CardRow, source: Source, allowNewPublications = false): boolean {
  if (card.kind !== "consent_withdrawal" || source.consentWithdrawal?.available !== true) return false;
  const before = card.payload.consentWithdrawalBinding;
  const current = source.consentWithdrawal.binding;
  if (
    before?.consentHash === undefined ||
    before.publishedItemIds === undefined ||
    current.publishedItemIds === undefined
  )
    return before?.sourceHash !== current.sourceHash;
  return (
    before.consentHash !== current.consentHash ||
    (!allowNewPublications && before.publishedItemIds.length !== current.publishedItemIds.length) ||
    before.publishedItemIds.some((id) => !current.publishedItemIds?.includes(id))
  );
}
/** 첫 실제 전달로 시작된 시계만 같은 카드에 반영한다. 사장님의 버전 변경은 계속 새 카드로 판정한다. */
async function refreshPaymentClaimClock(db: ShopDb, card: CardRow, source: Source, persist = true) {
  if (
    card.kind !== "payment_claim" ||
    card.used_at !== null ||
    card.order_version !== source.orderVersion ||
    source.paymentClaim?.available !== true
  )
    return;
  const previous = card.payload.paymentClaimBinding;
  const current = source.paymentClaim.binding;
  if (
    previous?.awaitingDelivery !== true ||
    current.awaitingDelivery ||
    previous.paymentRequestId !== current.paymentRequestId ||
    previous.version !== current.version ||
    previous.amount !== current.amount ||
    Date.parse(current.dueAt) > Date.parse(previous.dueAt)
  )
    return;
  if (persist) {
    const saved = await db.run(
      "UPDATE confirm_cards SET payload=jsonb_set(payload,'{paymentClaimBinding}',$4::jsonb) WHERE shop_id=$1 AND id=$2 AND customer_id=$3 AND used_at IS NULL",
      [card.id, card.customer_id, JSON.stringify(current)],
    );
    if (saved.rowCount !== 1) throw new Error("card changed after clock lock");
  }
  card.payload.paymentClaimBinding = current;
}
function withCardPresentation(stored: ConfirmCardView, source: Source, expiresAt: Date): ConfirmCardView {
  const card = { ...stored, blockId: source.blockId };
  if (source.cancel?.available === true)
    return { ...card, cancel: { ...source.cancel.presentation, expiresAt: expiresAt.toISOString() } };
  if (source.orderRequest !== undefined && source.orderSummary !== undefined)
    return {
      ...card,
      orderRequest: source.orderRequest,
      description: orderCardDeadline(source.description, source.orderSummary.timeZone, expiresAt),
    };
  if (source.consentWithdrawal?.available === true)
    return {
      ...card,
      consentWithdrawal: { ...source.consentWithdrawal.presentation, expiresAt: expiresAt.toISOString() },
    };
  if (source.issueReport?.available === true)
    return { ...card, issueReport: { ...source.issueReport.presentation, expiresAt: expiresAt.toISOString() } };
  if (source.changeRequest?.available === true)
    return {
      ...card,
      changeRequest: {
        ...source.changeRequest.presentation,
        expiresAt: new Date(Math.min(expiresAt.getTime(), source.changeRequest.changeDeadline.getTime())).toISOString(),
      },
    };
  if (source.paymentClaim?.available === false && source.paymentClaim.amountConfirmation !== undefined)
    return { ...card, amountConfirmation: source.paymentClaim.amountConfirmation };
  return source.paymentClaim?.available === true
    ? {
        ...card,
        paymentClaim: {
          ...source.paymentClaim.presentation,
          cardKey: card.cardKey,
          cardBlockId: card.blockId,
          expiresAt: expiresAt.toISOString(),
        },
      }
    : card;
}
function fitOrderSource(source: Source, expiresAt: Date, state: KakaoOrderCardState): Source | null {
  if (source.orderSummary === undefined) return source;
  const description = source.orderSummary.textFor(expiresAt, state, source.orderRequest?.afterAllergyDeclined);
  return description === null ? null : { ...source, description };
}
async function insertCard(
  db: ShopDb,
  input: ShowConfirmCard,
  source: Source,
  state: "normal" | "stale" | "expired" = "normal",
): Promise<ConfirmCardView> {
  const card: ConfirmCardView = {
    kind: input.kind,
    ...(source.orderRequest === undefined ? {} : { orderRequest: source.orderRequest }),
    cardKey: `ck_${crypto.randomUUID().replaceAll("-", "")}`,
    title: input.kind === "orderer_info" ? "주문자 정보" : `${LABELS[input.kind]} 확인`,
    description: source.description,
    confirmLabel: input.kind === "order_request" ? "규정에 동의하고 주문 요청" : LABELS[input.kind],
    blockId: source.blockId,
  };
  const presentation = withCardPresentation(card, source, cardExpiresAt(input.now));
  if (presentation.cancel !== undefined)
    kakaoCancelCardMessage({
      ...presentation.cancel,
      state,
      cardKey: presentation.cardKey,
      blockId: presentation.blockId,
    });
  if (presentation.consentWithdrawal !== undefined)
    kakaoConsentWithdrawalMessage({
      ...presentation.consentWithdrawal,
      state,
      cardKey: presentation.cardKey,
      blockId: presentation.blockId,
    });
  if (presentation.issueReport !== undefined)
    kakaoIssueReportMessage({
      ...presentation.issueReport,
      state,
      cardKey: presentation.cardKey,
      blockId: presentation.blockId,
    });
  // API071의 응답 생성은 트랜잭션 뒤다. 표시 실패는 새 행/옛 카드의 사용 표시 전에 확인한다.
  if (presentation.changeRequest !== undefined)
    kakaoChangeRequestMessage({
      ...presentation.changeRequest,
      state,
      cardKey: presentation.cardKey,
      blockId: presentation.blockId,
    });
  await db.run(
    "INSERT INTO confirm_cards (shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,draft_id,draft_revision,payload,created_at,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12)",
    [
      input.consultationId,
      input.customerId,
      card.cardKey,
      input.kind,
      source.orderId,
      source.orderVersion,
      source.draftId,
      source.draftRevision,
      JSON.stringify({
        presentation:
          input.kind === "order_request"
            ? { ...card, description: "주문 요청 확인" }
            : input.kind === "cancel"
              ? presentation
              : card,
        ...(input.sourceMessageId === undefined ? {} : { sourceMessageId: pathId(input.sourceMessageId) }),
        ...(input.retryHandoffId === undefined ? {} : { retryHandoffId: pathId(input.retryHandoffId) }),
        ...(source.orderSummary === undefined
          ? {}
          : { orderBinding: await source.orderSummary.fingerprintFor(card.cardKey) }),
        ...(input.ordererQuoteId === undefined ? {} : { ordererQuoteId: pathId(input.ordererQuoteId) }),
        ...(input.acceptedQuoteId === undefined ? {} : { acceptedQuoteId: pathId(input.acceptedQuoteId) }),
        ...(input.quoteSourceMessageId === undefined
          ? {}
          : { quoteSourceMessageId: pathId(input.quoteSourceMessageId) }),
        ...(source.paymentClaim?.available === true ? { paymentClaimBinding: source.paymentClaim.binding } : {}),
        ...(source.issueReport?.available === true ? { issueReportBinding: source.issueReport.binding } : {}),
        ...(source.cancel?.available === true ? { cancelBinding: source.cancel.binding } : {}),
        ...(source.consentWithdrawal?.available === true
          ? { consentWithdrawalBinding: source.consentWithdrawal.binding }
          : {}),
        ...(source.changeRequest?.available === true
          ? { proposedChanges: source.changeRequest.proposal, changeBinding: source.changeRequest.binding }
          : {}),
      }),
      input.now,
      source.changeRequest?.available === true
        ? new Date(Math.min(cardExpiresAt(input.now).getTime(), source.changeRequest.changeDeadline.getTime()))
        : cardExpiresAt(input.now),
    ],
  );
  return presentation;
}
export async function prepareConfirmCardInTransaction(
  db: ShopDb,
  input: ShowConfirmCard,
  options: { readonly deferUnreadablePaymentClaim?: boolean } = {},
): Promise<ConfirmCardView | UnavailableConfirmCard> {
  validNow(input.now);
  if (!(await identityAvailable(db, input))) throw new Error("card recipient unavailable");
  const source = await readSource(
    db,
    input,
    undefined,
    options.deferUnreadablePaymentClaim,
    false,
    options.deferUnreadablePaymentClaim === true,
  );
  if (source === null) throw new Error("card source unavailable");
  if (source.cancel?.available === false) return { unavailable: true, text: source.cancel.text };
  if (source.orderSummaryTooLong) return { unavailable: true, text: source.description };
  if (source.consentWithdrawal?.available === false) return { unavailable: true, text: source.consentWithdrawal.text };
  if (source.issueReport?.available === false) return { unavailable: true, text: source.issueReport.text };
  if (source.paymentClaimBlocked) {
    await insertCard(db, input, source);
    return { unavailable: true, text: "결제 확인 요청", deferredCard: true };
  }
  if (source.changeRequest?.available === false) {
    const delivery = unavailableChangeDelivery(source.changeRequest);
    for (const content of delivery.contents ?? []) kakaoChangeRequestMessage(content.view);
    if (delivery.contents !== undefined && input.sourceMessageId !== undefined) {
      await insertCard(db, input, source);
      return { unavailable: true, ...delivery, deferredCard: true };
    }
    return { unavailable: true, ...delivery };
  }
  if (source.paymentClaim?.available === false && source.paymentClaim.amountConfirmation === undefined)
    return { unavailable: true, text: source.paymentClaim.text };
  return insertCard(db, input, source);
}
/** 원본이 준비된 내부 호출자용. AI 제안은 prepare의 예상 가능한 상태 결과를 받는다. */
export async function showConfirmCardInTransaction(db: ShopDb, input: ShowConfirmCard): Promise<ConfirmCardView> {
  const prepared = await prepareConfirmCardInTransaction(db, input);
  if ("unavailable" in prepared) throw new Error("card source unavailable");
  return prepared;
}
export function showConfirmCard(db: ShopRequestDb, input: ShowConfirmCard): Promise<ConfirmCardView> {
  return db.transaction((tx) => showConfirmCardInTransaction(tx, input));
}
export interface PressConfirmCard extends Identity {
  readonly cardKey: string;
  readonly choice: "confirm" | "decline";
  readonly now: Date;
  /** 인증된 API-071 수신의 HMAC. 외부 입력의 ID가 아니다. */
  readonly receiptKey?: string;
  readonly friend?: { readonly value: boolean; readonly at: Date };
}
export function pressConfirmCard(
  db: ShopRequestDb,
  input: PressConfirmCard,
  execute?: ConfirmCardCommand,
): Promise<ConfirmCardAnswer> {
  return db.transaction((tx) => pressConfirmCardInTransaction(tx, input, execute));
}
function validatePress(input: Pick<PressConfirmCard, "now" | "cardKey" | "choice">): void {
  validNow(input.now);
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(input.cardKey)) throw fieldError("/action/clientExtra/cardKey", "bad_format");
  if (!["confirm", "decline"].includes(input.choice)) throw fieldError("/action/clientExtra/choice", "bad_format");
}
export async function pressConfirmCardInTransaction(
  tx: ShopDb,
  input: PressConfirmCard,
  execute?: ConfirmCardCommand,
): Promise<ConfirmCardAnswer> {
  validatePress(input);
  if (!(await identityAvailable(tx, input))) return NOT_YOURS;
  return processVerifiedCard(tx, input, execute);
}
const ORDER_NOT_READY = {
  outcome: "not_allowed_now",
  text: "지금은 할 수 없어요: 주문 내용과 견적을 다시 확인해야 해요. 채널 대화에서 주문 내용을 다시 말씀해 주세요",
} as const;
const ORDER_SUMMARY_UNAVAILABLE = { outcome: "not_allowed_now", text: ORDER_SUMMARY_TOO_LONG } as const;
function unavailablePressAnswer(card: CardRow, source: Source | null): ConfirmCardAnswer | undefined {
  if (source === null) return card.kind === "order_request" ? ORDER_NOT_READY : RETRY_NEEDED;
  if (source.cancel?.available === false)
    return { kind: "cancel", outcome: "not_allowed_now", text: source.cancel.text };
  if (source.orderSummaryTooLong) return ORDER_SUMMARY_UNAVAILABLE;
  if (source.consentWithdrawal?.available === false)
    return source.consentWithdrawal.reason === "no_consented_photos"
      ? { kind: "consent_withdrawal", outcome: "not_allowed_now", text: source.consentWithdrawal.text }
      : RETRY_NEEDED;
  if (source.issueReport?.available === false)
    return source.issueReport.reason === "not_received"
      ? { kind: "issue_report", outcome: "not_allowed_now", text: source.issueReport.text }
      : RETRY_NEEDED;
  if (source.changeRequest?.available === false)
    return {
      outcome: "not_allowed_now",
      text: source.changeRequest.text,
      kind: "change_request",
      changeRequestStatus: source.changeRequest.status,
    };
  if (source.paymentClaim?.available === false)
    return {
      outcome: "not_allowed_now",
      text: source.paymentClaim.text,
      ...(card.payload.presentation === undefined || source.paymentClaim.amountConfirmation === undefined
        ? {}
        : { card: withCardPresentation(card.payload.presentation, source, card.expires_at) }),
    };
  return undefined;
}
async function allergyOrderCard(
  tx: ShopDb,
  target: Identity & { readonly draftId: string; readonly now: Date },
  binding: Pick<AllergyCardRow["payload"], "sourceMessageId" | "quoteId" | "acceptedQuoteId">,
  declined: boolean,
  ordererReady: boolean,
  blockId?: string,
  previousKey?: string,
) {
  const previous =
    previousKey === undefined
      ? undefined
      : (
          await tx.run<CardRow>(
            `SELECT * FROM confirm_cards WHERE shop_id=$1 AND card_key=$2 AND customer_id=$3
        AND consultation_id=$4 AND draft_id=$5 AND kind IN ('order_request','orderer_info')`,
            [previousKey, target.customerId, target.consultationId, target.draftId],
          )
        ).rows[0];
  if (previousKey !== undefined && previous === undefined) return undefined;
  const forOrderer = previous?.kind === "orderer_info" || (previousKey === undefined && !ordererReady);
  const order: ShowConfirmCard = {
    ...target,
    kind: forOrderer ? "orderer_info" : "order_request",
    ...(forOrderer && binding.quoteId !== undefined ? { ordererQuoteId: binding.quoteId } : {}),
    acceptedQuoteId: binding.acceptedQuoteId ?? binding.quoteId,
    quoteSourceMessageId: binding.sourceMessageId,
  };
  const source = await readSource(tx, order, forOrderer ? undefined : blockId);
  if (source?.orderSummaryTooLong) return { text: source.description };
  const currentId = forOrderer
    ? await currentOrdererQuoteId(tx, target.draftId, target.now)
    : source?.orderRequest?.quoteId;
  if (source === null || currentId === undefined || (binding.quoteId !== undefined && currentId !== binding.quoteId)) {
    if (previousKey !== undefined || binding.quoteId === undefined) return undefined;
    // 견적 엔진은 에스컬레이션 응답도 참조한다. 카드 표시 번들이 읽힐 때 함께 초기화하지 않는다.
    const { customerQuote, quoteDraftInTransaction } = await import("./quotes");
    const refreshed = await withShopSavepoint(tx, (part) =>
      quoteDraftInTransaction(part, {
        ...target,
        sourceMessageId: binding.sourceMessageId,
        recordHandoffOnFailure: false,
      }),
    ).catch((error: unknown) => {
      if (!(error instanceof ApiError) || error.code !== "not_found") throw error;
      return undefined;
    });
    if (refreshed?.kind !== "quoted" || refreshed.quote.id === binding.quoteId) return undefined;
    const { time_zone } = await tx.found<{ time_zone: string }>("SELECT time_zone FROM shops WHERE id=$1");
    const quoteText = [
      kakaoQuoteText(customerQuote(refreshed.quote), time_zone, {
        renewed: true,
        custom: refreshed.quote.orderKind === "custom",
      }),
      "진행하시려면 “이 금액으로 주문할게요”라고 말씀해 주세요.",
    ].join("\n");
    await tx.run(
      `INSERT INTO messages (shop_id,consultation_id,direction,author,kind,body_masked,trace_id,delivery,created_at,sent_at)
       VALUES ($1,$2,'outbound','system','text',$3,$4,'skill_response',$5,$5)`,
      [target.consultationId, quoteText, `quote:${binding.sourceMessageId}:${refreshed.quote.id}`, target.now],
    );
    return { text: quoteText };
  }
  if (previousKey !== undefined) {
    const quote = await requireShownQuoteIsCurrentAndAccepted(tx, {
      draftId: target.draftId,
      shownId: order.acceptedQuoteId,
      currentId,
      accepted: order.acceptedQuoteId !== undefined,
      now: target.now,
    });
    if (!quote.accepted) return undefined;
  } else {
    const changed = await ordererChangedQuote(tx, order.acceptedQuoteId, currentId, target.draftId, target);
    if (changed !== null) return { text: changed.text };
  }
  if (forOrderer) {
    if (previousKey === undefined) return { card: await insertCard(tx, order, source) };
    if (!previous?.payload.presentation || previous.kind !== "orderer_info" || ordererReady) return undefined;
    // 같은 손님·초안과 여전히 수락한 견적이면 잃어버린 주문자 카드도 교체/재전송한다.
    if (previous.used_at !== null) {
      if (previous.payload.replacedBy === undefined) return undefined;
      const replay = await replayCardReplacement(tx, previous, {
        ...target,
        cardKey: previous.card_key,
        choice: "confirm",
      });
      return replay.card === undefined ? undefined : { card: replay.card };
    }
    const expired = previous.expires_at <= target.now;
    if (expired || previous.draft_revision !== source.draftRevision) {
      const replacement = await replaceCard(tx, previous, order, source, expired ? "expired" : "stale");
      return replacement.card === undefined ? undefined : { card: replacement.card };
    }
    return { card: withCardPresentation(previous.payload.presentation, source, previous.expires_at) };
  }
  if (source.orderRequest === undefined) return undefined;
  try {
    kakaoOrderTerms(source.orderRequest.policy);
  } catch (error) {
    if (!(error instanceof RangeError) && !(error instanceof ApiError && error.code === "validation_failed"))
      throw error;
    return undefined;
  }
  if (declined) source.orderRequest = { ...source.orderRequest, afterAllergyDeclined: true };
  const fitted = declined ? fitOrderSource(source, cardExpiresAt(target.now), "normal") : source;
  if (fitted === null) return { text: ORDER_SUMMARY_TOO_LONG };
  if (previousKey === undefined) return { card: await insertCard(tx, order, fitted) };
  const saved = previous;
  if (
    saved?.payload.presentation === undefined ||
    saved.used_at !== null ||
    saved.expires_at <= target.now ||
    saved.draft_revision !== source.draftRevision ||
    (await orderCardChanged(saved, source))
  )
    return undefined;
  return { card: withCardPresentation(saved.payload.presentation, fitted, saved.expires_at) };
}

async function orderPressSource(tx: ShopDb, input: PressConfirmCard, card: CardRow): Promise<string | undefined> {
  if (input.receiptKey === undefined) return card.payload.sourceMessageId ?? card.payload.quoteSourceMessageId;
  const row = (
    await tx.run<{ id: string }>(
      `INSERT INTO messages(shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked,created_at)
      VALUES($1,$2,'inbound','customer','card',$3,'규정에 동의하고 주문 요청',$4)
      ON CONFLICT(shop_id,kakao_message_id) DO NOTHING RETURNING id`,
      [input.consultationId, input.receiptKey, input.now],
    )
  ).rows[0];
  if (row) {
    await tx.run(
      "UPDATE consultations SET last_customer_message_at=greatest(last_customer_message_at,$3::timestamptz) WHERE shop_id=$1 AND id=$2",
      [input.consultationId, input.now],
    );
    return row.id;
  }
  return (
    await tx.found<{ id: string }>(
      "SELECT id FROM messages WHERE shop_id=$1 AND consultation_id=$2 AND kakao_message_id=$3 AND direction='inbound' AND kind='card'",
      [input.consultationId, input.receiptKey],
    )
  ).id;
}

async function storeOrderPressResult(
  tx: ShopDb,
  card: CardRow,
  input: PressConfirmCard,
  answer: ConfirmCardCommandResult,
  sourceMessageId?: string,
) {
  const changed = await tx.run(
    "UPDATE confirm_cards SET used_at=$3,outcome='done',payload=payload||$4::jsonb WHERE shop_id=$1 AND id=$2 AND used_at IS NULL",
    [
      card.id,
      input.now,
      JSON.stringify({
        result: answer,
        ...(sourceMessageId === undefined ? {} : { commandSourceMessageId: sourceMessageId }),
      }),
    ],
  );
  if (changed.rowCount !== 1) throw new Error("order card changed after lock");
}

/** 요약이 더 이상 준비되지 않은 경우 전용 단계 또는 0원 인계로 돌아간다. */
async function recoverOrderPrerequisites(
  tx: ShopDb,
  input: PressConfirmCard,
  card: CardRow,
  consentRequired: boolean,
): Promise<ConfirmCardAnswer | undefined> {
  if (card.draft_id === null || card.expires_at <= input.now) return undefined;
  const missing = (
    await tx.run<{ orderer_ready: boolean; allergy_ready: boolean; quote_id: string; amount: number }>(
      `SELECT coalesce(nullif(btrim(d.customer_name),'') IS NOT NULL AND d.customer_phone ~ '^[0-9-]{8,14}$',false) AS orderer_ready,
      coalesce(d.allergy_consent_at IS NOT NULL AND (d.allergy_consent='declined' OR
        (d.allergy_consent IN ('agreed','not_required') AND nullif(btrim(d.allergy_answer),'') IS NOT NULL)),false) AS allergy_ready,
      q.id AS quote_id,q.amount
      FROM order_drafts d JOIN quotes q ON q.shop_id=$1 AND q.draft_id=d.id AND q.draft_revision=d.revision
      JOIN price_lists p ON p.shop_id=$1 AND p.id=q.price_list_id AND p.superseded_at IS NULL
      JOIN operating_rules r ON r.shop_id=$1 AND r.id=q.operating_rules_id AND r.superseded_at IS NULL
      WHERE d.shop_id=$1 AND d.id=$2 AND d.consultation_id=$3 AND d.status='active'
      AND q.quoted_at<=$4 AND q.valid_until>$4 ORDER BY q.quoted_at DESC,q.id DESC LIMIT 1 FOR UPDATE OF d FOR SHARE OF p,r`,
      [card.draft_id, input.consultationId, input.now],
    )
  ).rows[0];
  if (!missing || (missing.orderer_ready && missing.allergy_ready && missing.amount !== 0)) return undefined;
  // 손님·상담·초안 잠금 뒤 카드 잠금을 다시 잡는다.
  await tx.found("SELECT id FROM confirm_cards WHERE shop_id=$1 AND id=$2 AND used_at IS NULL FOR UPDATE", [card.id]);
  const messageId = await orderPressSource(tx, input, card);
  if (!messageId) return RETRY_NEEDED;
  if (missing.amount === 0) {
    await recordKakaoHandoff(tx, input.consultationId, messageId, "cannot_answer", input.now);
    const result = {
      outcome: "not_allowed_now",
      text: formatHandoffText("사장님이 확인한 뒤 알려 드릴게요", await handoffFriend(tx, input.consultationId)),
    };
    await storeOrderPressResult(tx, card, input, result, messageId);
    return result;
  }
  const shownId = card.payload.presentation?.orderRequest?.quoteId;
  const accepted = await requireShownQuoteIsCurrentAndAccepted(tx, {
    draftId: card.draft_id,
    shownId,
    currentId: missing.quote_id,
    accepted: shownId !== undefined,
    now: input.now,
  });
  if (!accepted.accepted) return undefined;
  const target = {
    ...input,
    draftId: card.draft_id,
    sourceMessageId: messageId,
    ...(shownId === undefined ? {} : { acceptedQuoteId: shownId }),
  };
  const replacement = !missing.allergy_ready
    ? await prepareAllergyCard(
        tx,
        { ...target, quoteId: missing.quote_id, ...(shownId === undefined ? {} : { acceptedQuoteId: shownId }) },
        consentRequired,
      )
    : await prepareConfirmCardInTransaction(tx, {
        ...target,
        kind: "orderer_info",
        ordererQuoteId: missing.quote_id,
        quoteSourceMessageId: messageId,
      });
  if (!replacement || "unavailable" in replacement) return RETRY_NEEDED;
  return { outcome: "not_allowed_now", text: "내용이 바뀌었어요. 필요한 정보를 다시 확인해 주세요", card: replacement };
}

async function processVerifiedCard(
  tx: ShopDb,
  input: PressConfirmCard,
  execute?: ConfirmCardCommand,
  knownBlockId?: string,
  depositor?: { readonly value: unknown; readonly blockId: string },
  allergy?: {
    readonly blockId: string;
    readonly answer: unknown;
    readonly consentRequired: boolean;
    readonly answerBlock: boolean;
  },
  orderer?: { readonly name: unknown; readonly phone: unknown; readonly blockId: string },
): Promise<ConfirmCardAnswer> {
  let initial = (
    await tx.run<CardRow | AllergyCardRow | AmountCardRow>(
      "SELECT * FROM confirm_cards WHERE shop_id=$1 AND card_key=$2 AND customer_id=$3 AND consultation_id=$4",
      [input.cardKey, input.customerId, input.consultationId],
    )
  ).rows[0];
  if (!initial || initial.created_at > input.now) return NOT_YOURS;
  if (input.friend !== undefined)
    await tx.run(
      "UPDATE customers SET channel_friend=$3,friend_checked_at=$4 WHERE shop_id=$1 AND id=$2 AND (friend_checked_at IS NULL OR friend_checked_at<=$4)",
      [input.customerId, input.friend.value, input.friend.at],
    );
  if (initial.kind === "allergy_info")
    return allergy === undefined
      ? NOT_YOURS
      : pressAllergyCard(tx, input, initial, allergy, (target, declined, ordererReady, binding, previousKey) =>
          allergyOrderCard(tx, target, binding, declined, ordererReady, knownBlockId, previousKey),
        );
  if (allergy?.answerBlock) return NOT_YOURS;
  if (initial.kind === "amount_confirm") {
    if (depositor !== undefined || orderer !== undefined) return NOT_YOURS;
    return pressAmountCardInTransaction(tx, initial, input);
  }
  if (!CUSTOMER_COMMAND_KINDS.includes(initial.kind)) return RETRY_NEEDED;
  if (initial.kind === "orderer_info") {
    if (orderer === undefined || input.choice !== "confirm") return NOT_YOURS;
    return processOrdererCard(tx, initial, input, orderer);
  }
  if (orderer !== undefined && depositor === undefined) return NOT_YOURS;
  if (depositor !== undefined && initial.kind !== "payment_claim") return NOT_YOURS;
  if (initial.kind === "payment_claim") {
    // 카드를 먼저 잡는다. 주문 정리·기한 실행기가 주문을 잡고 카드를 기다리는 동안 역순 대기하지 않는다.
    initial = await tx.found<CardRow>("SELECT * FROM confirm_cards WHERE shop_id=$1 AND id=$2 FOR UPDATE", [
      initial.id,
    ]);
    if (initial.used_at !== null && initial.order_id !== null && initial.payload.paymentClaimBinding !== undefined) {
      const rejected = await readRejectedClaimReplay(tx, {
        orderId: initial.order_id,
        paymentRequestId: initial.payload.paymentClaimBinding.paymentRequestId,
        customerId: input.customerId,
        consultationId: input.consultationId,
        cardId: initial.id,
        now: input.now,
      });
      if (rejected) return rejected;
    }
  }
  const depositorName =
    depositor !== undefined &&
    typeof depositor.value === "string" &&
    depositor.value.trim() &&
    [...depositor.value].length <= 30 &&
    !depositor.value.includes("\0")
      ? depositor.value
      : undefined;
  const invalidDepositor = depositor !== undefined && depositorName === undefined;
  if (input.choice === "decline" && (initial.used_at === null || initial.payload.replacedBy !== undefined))
    return ["payment_claim", "change_request", "issue_report", "consent_withdrawal", "cancel"].includes(initial.kind)
      ? { ...DECLINED, kind: initial.kind }
      : DECLINED;
  if (initial.used_at !== null)
    return initial.payload.replacedBy !== undefined
      ? replayCardReplacement(tx, initial, input, knownBlockId, !invalidDepositor)
      : usedAnswer(initial);
  const target: ShowConfirmCard = {
    ...input,
    kind: initial.kind,
    ...(initial.order_id === null ? {} : { orderId: initial.order_id }),
    ...(initial.draft_id === null ? {} : { draftId: initial.draft_id }),
    ...(initial.payload.sourceMessageId === undefined ? {} : { sourceMessageId: initial.payload.sourceMessageId }),
    ...(initial.payload.retryHandoffId === undefined ? {} : { retryHandoffId: initial.payload.retryHandoffId }),
    ...storedChangeProposal(initial),
    ...(initial.payload.acceptedQuoteId === undefined ? {} : { acceptedQuoteId: initial.payload.acceptedQuoteId }),
    ...(initial.payload.quoteSourceMessageId === undefined
      ? {}
      : { quoteSourceMessageId: initial.payload.quoteSourceMessageId }),
  };
  let source = await readSource(tx, target, knownBlockId, false, initial.kind === "payment_claim");
  const quoteMessageId = initial.payload.quoteSourceMessageId ?? initial.payload.sourceMessageId;
  if (execute === undefined && source === null && initial.kind === "order_request" && initial.draft_id !== null) {
    const recovery = await recoverOrderPrerequisites(tx, input, initial, allergy?.consentRequired ?? true);
    if (recovery) return recovery;
  }
  if (
    source === null &&
    initial.kind === "order_request" &&
    initial.draft_id !== null &&
    quoteMessageId !== undefined
  ) {
    const refreshed = await refreshQuoteInTransaction(tx, {
      draftId: initial.draft_id,
      sourceMessageId: quoteMessageId,
      now: input.now,
    });
    if (refreshed.kind === "quoted") {
      const changed = await ordererChangedQuote(
        tx,
        initial.payload.acceptedQuoteId ?? initial.payload.presentation?.orderRequest?.quoteId,
        refreshed.quote.id,
        initial.draft_id,
        input,
      );
      if (changed !== null) return changed;
      source = await readSource(tx, target, knownBlockId);
    }
  }
  const unavailable = unavailablePressAnswer(initial, source);
  if (unavailable !== undefined) return unavailable;
  if (source === null) return RETRY_NEEDED;
  const card = await tx.found<CardRow>("SELECT * FROM confirm_cards WHERE shop_id=$1 AND id=$2 FOR UPDATE", [
    initial.id,
  ]);
  await refreshPaymentClaimClock(tx, card, source, !invalidDepositor);
  const verdict = judgeCardPress(
    {
      customerId: card.customer_id,
      consultationId: card.consultation_id,
      orderId: card.order_id,
      orderVersion: card.order_version,
      draftId: card.draft_id,
      draftRevision: card.draft_revision,
      expiresAt: card.expires_at,
      usedAt: card.used_at,
    },
    { ...input, currentOrderVersion: source.orderVersion, currentDraftRevision: source.draftRevision },
  );
  if (verdict === "not_recipient") return NOT_YOURS;
  if (verdict === "used")
    return card.payload.replacedBy !== undefined
      ? replayCardReplacement(tx, card, input, knownBlockId, !invalidDepositor)
      : usedAnswer(card);
  if (card.kind === "order_request" && card.draft_id !== null) {
    const quote = await ordererChangedQuote(
      tx,
      card.payload.acceptedQuoteId ?? card.payload.presentation?.orderRequest?.quoteId,
      source.orderRequest?.quoteId,
      card.draft_id,
      input,
    );
    if (quote !== null) return quote;
  }
  if (
    verdict === "stale" ||
    verdict === "expired" ||
    (await orderCardChanged(card, source)) ||
    paymentClaimChanged(card, source) ||
    cancelCardChanged(card, source) ||
    changeCardChanged(card, source) ||
    consentWithdrawalCardChanged(card, source, true) ||
    issueCardChanged(card, source)
  ) {
    return replaceCard(tx, card, target, source, verdict === "expired" ? "expired" : "stale");
  }

  // 교체/만료 응답은 기존 카드 규칙을 유지하지만 실제 요청은 전해진 안내만 받는다.
  if (source.paymentClaim?.available === true && source.paymentClaim.binding.awaitingDelivery)
    return { outcome: "not_allowed_now", text: CLAIM_NOT_DELIVERED };
  if (invalidDepositor && depositor !== undefined)
    return {
      outcome: "input_invalid",
      text: "입금자 이름은 1~30자로 넣어 주세요",
      kind: "payment_claim",
      depositorInput: { cardKey: input.cardKey, depositorBlockId: depositor.blockId },
    };
  // 실제 주문 명령은 공용 확인 카드 검증 뒤 한 업무 함수에서 실행한다.
  if (
    execute === undefined &&
    card.kind === "order_request" &&
    card.draft_id !== null &&
    card.draft_revision !== null &&
    source.orderRequest !== undefined
  ) {
    const sourceMessageId = await orderPressSource(tx, input, card);
    const result = await requestOrderInTransaction(tx, {
      cardId: card.id,
      customerId: input.customerId,
      consultationId: input.consultationId,
      draftId: card.draft_id,
      draftRevision: card.draft_revision,
      quoteId: source.orderRequest.quoteId,
      policyVersion: source.orderRequest.policy.version,
      now: input.now,
      ...(sourceMessageId === undefined ? {} : { sourceMessageId }),
    });
    const answer = {
      outcome:
        result.kind === "day_closed" ? "day_full" : result.kind === "zero_amount" ? "not_allowed_now" : result.kind,
      text: orderRequestResultText(result),
      ...("alternatives" in result ? { suggestedDays: result.alternatives } : {}),
    };
    if (["retry_needed", "content_changed", "need_allergy", "need_orderer"].includes(result.kind))
      return { ...RETRY_NEEDED, text: answer.text };
    await storeOrderPressResult(tx, card, input, answer, sourceMessageId);
    return answer;
  }
  if (
    execute === undefined &&
    card.kind === "payment_claim" &&
    card.order_id !== null &&
    source.paymentClaim?.available === true
  ) {
    const result = await submitPaymentClaimInTransaction(tx, {
      cardId: card.id,
      orderId: card.order_id,
      customerId: input.customerId,
      consultationId: input.consultationId,
      binding: source.paymentClaim.binding,
      depositorName: depositorName ?? source.paymentClaim.presentation.depositorName,
      now: input.now,
    });
    if (result.outcome === "payment_claimed") await storeOrderPressResult(tx, card, input, result);
    return { ...result, kind: "payment_claim" };
  }
  if (execute === undefined && card.kind === "change_request" && source.changeRequest?.available === true) {
    const result = await submitCustomerChange(tx, {
      cardId: card.id,
      customerId: input.customerId,
      consultationId: input.consultationId,
      source: source.changeRequest,
      now: input.now,
    });
    if (result.outcome === "change_requested") await storeOrderPressResult(tx, card, input, result);
    return { ...result, kind: "change_request" };
  }
  if (execute === undefined && card.kind === "cancel" && source.cancel?.available === true) {
    const result = await submitCustomerCancellation(tx, {
      cardId: card.id,
      customerId: input.customerId,
      consultationId: input.consultationId,
      source: source.cancel,
      now: input.now,
    });
    if (result.outcome === "order_cancelled") await storeOrderPressResult(tx, card, input, result);
    return { ...result, kind: "cancel" };
  }
  if (
    execute === undefined &&
    card.kind === "issue_report" &&
    card.order_id !== null &&
    source.issueReport?.available
  ) {
    const report = (
      await tx.run<{ report_id: string; late: boolean }>("SELECT * FROM submit_customer_issue($1,$2,$3,$4,$5,$6,$7)", [
        input.customerId,
        input.consultationId,
        card.order_id,
        source.issueReport.binding.detailsId,
        card.id,
        input.now,
      ])
    ).rows[0];
    if (report === undefined) return RETRY_NEEDED;
    await createIssueTask(tx, report.report_id, report.late, input.now, true);
    const result = { kind: "issue_report" as const, outcome: "issue_reported", text: ISSUE_REPORTED_TEXT };
    await storeOrderPressResult(tx, card, input, result);
    return result;
  }
  if (
    execute === undefined &&
    card.kind === "consent_withdrawal" &&
    card.order_id !== null &&
    source.consentWithdrawal?.available
  ) {
    const { withdrawn } = await tx.found<{ withdrawn: boolean }>(
      "SELECT public.withdraw_customer_portfolio_consent($1,$2,$3,$4,$5,$6) AS withdrawn",
      [input.customerId, input.consultationId, card.order_id, card.id, input.now],
    );
    if (!withdrawn) return RETRY_NEEDED;
    const result = { kind: "consent_withdrawal" as const, outcome: "consent_withdrawn", text: CONSENT_WITHDRAWN_TEXT };
    await storeOrderPressResult(tx, card, input, result);
    return result;
  }
  if (execute === undefined) return RETRY_NEEDED;
  const result = await execute(tx, {
    customerId: input.customerId,
    consultationId: input.consultationId,
    id: card.id,
    kind: card.kind,
    orderId: card.order_id,
    draftId: card.draft_id,
    ...(depositorName === undefined ? {} : { depositorName }),
  });
  if (
    (result.outcome !== SUCCESS_OUTCOMES[card.kind] &&
      !(card.kind === "order_request" && ["day_full", "order_limit_reached"].includes(result.outcome))) ||
    !result.text ||
    result.text.includes("\0") ||
    [...result.text].length > 1000
  )
    throw new Error("invalid card command result");
  let answer: { readonly outcome: string; readonly text: string } = result;
  if (card.kind === "order_request" && result.outcome === "order_limit_reached") {
    // 전용 알레르기·주문자 입력 뒤 만든 카드는 견적 수락 메시지를 별도로 보존한다.
    // 전달용 sourceMessageId는 여러 카드가 같은 응답으로 조회되지 않게 복제하지 않는다.
    const sourceMessageId = card.payload.sourceMessageId ?? card.payload.quoteSourceMessageId;
    if (card.payload.retryHandoffId === undefined && sourceMessageId !== undefined) {
      await recordOrderLimitHandoff(tx, input.consultationId, sourceMessageId, input.now);
      answer = { ...result, text: formatHandoffText(result.text, await handoffFriend(tx, input.consultationId)) };
      // 한도 수락 뒤 새 카드는 원본 메시지가 없다. 새 한도 건은 손님의 새 수신 메시지로 연다(handoffs_source_uq).
    } else if (card.payload.retryHandoffId !== undefined) answer = LIMIT_RETRY_AGAIN;
    else throw new Error("order limit source missing");
  }
  await tx.run(
    "UPDATE confirm_cards SET used_at=$3,outcome='done',payload=jsonb_set(payload,'{result}',$4::jsonb) WHERE shop_id=$1 AND id=$2",
    [card.id, input.now, JSON.stringify({ outcome: answer.outcome, text: answer.text })],
  );
  return {
    outcome: answer.outcome,
    text: answer.text,
    ...(["payment_claim", "change_request", "issue_report", "consent_withdrawal", "cancel"].includes(card.kind)
      ? { kind: card.kind }
      : {}),
  };
}

/** 입력은 초안과 카드 잠금 아래 한 번만 저장하고 카드 payload에는 다음 카드 키만 남긴다. */
async function processOrdererCard(
  tx: ShopDb,
  initial: CardRow,
  input: PressConfirmCard,
  orderer: { readonly name: unknown; readonly phone: unknown; readonly blockId: string },
): Promise<ConfirmCardAnswer> {
  if (initial.draft_id === null) return NOT_YOURS;
  const quoteMessageId = initial.payload.quoteSourceMessageId ?? initial.payload.sourceMessageId;
  const target: ShowConfirmCard = {
    ...input,
    kind: "orderer_info",
    draftId: initial.draft_id,
    ...(initial.payload.sourceMessageId === undefined ? {} : { sourceMessageId: initial.payload.sourceMessageId }),
    ...(initial.payload.ordererQuoteId === undefined ? {} : { ordererQuoteId: initial.payload.ordererQuoteId }),
    ...(initial.payload.acceptedQuoteId === undefined ? {} : { acceptedQuoteId: initial.payload.acceptedQuoteId }),
    quoteSourceMessageId: quoteMessageId,
  };
  const source = await readSource(tx, target);
  if (source === null) {
    if (initial.used_at !== null) {
      const submitted = await tx.run(
        `SELECT d.id FROM order_drafts d JOIN customers c ON c.shop_id=$1 AND c.id=$3
        JOIN kakao_channels k ON k.shop_id=$1 AND k.id=c.kakao_channel_id AND k.orderer_block_id=$5 AND k.status='linked'
        WHERE d.shop_id=$1 AND d.id=$2 AND d.consultation_id=$4 AND d.status='submitted'`,
        [initial.draft_id, input.customerId, input.consultationId, orderer.blockId],
      );
      if (submitted.rowCount === 1) return { outcome: "card_used", text: "이미 처리했어요" };
    }
    return NOT_YOURS;
  }
  if (source.blockId !== orderer.blockId) return NOT_YOURS;
  const card = await tx.found<CardRow>("SELECT * FROM confirm_cards WHERE shop_id=$1 AND id=$2 FOR UPDATE", [
    initial.id,
  ]);
  if (card.used_at !== null) {
    if (card.payload.replacedBy !== undefined) return replayCardReplacement(tx, card, input, undefined, true, orderer);
    const nextKey = card.payload.nextOrderCardKey;
    if (!nextKey) {
      const nextTarget: ShowConfirmCard = {
        ...input,
        kind: "order_request",
        draftId: initial.draft_id,
        acceptedQuoteId: card.payload.acceptedQuoteId ?? card.payload.ordererQuoteId,
        quoteSourceMessageId: quoteMessageId,
      };
      let current = await readSource(tx, nextTarget);
      if (!current && quoteMessageId !== undefined) {
        const refreshed = await refreshQuoteInTransaction(tx, {
          draftId: initial.draft_id,
          sourceMessageId: quoteMessageId,
          now: input.now,
        });
        if (refreshed.kind === "quoted") {
          const changed = await ordererChangedQuote(
            tx,
            card.payload.acceptedQuoteId ?? card.payload.ordererQuoteId,
            refreshed.quote.id,
            initial.draft_id,
            input,
          );
          if (changed !== null) return changed;
          current = await readSource(tx, nextTarget);
        }
      }
      const changed = await ordererChangedQuote(
        tx,
        card.payload.acceptedQuoteId ?? card.payload.ordererQuoteId,
        current?.orderRequest?.quoteId,
        initial.draft_id,
        input,
      );
      if (changed !== null) return changed;
      if (!current) return RETRY_NEEDED;
      const prepared = await prepareConfirmCardInTransaction(tx, {
        ...nextTarget,
        acceptedQuoteId: card.payload.acceptedQuoteId ?? card.payload.ordererQuoteId,
        quoteSourceMessageId: quoteMessageId,
      });
      if ("unavailable" in prepared) return RETRY_NEEDED;
      await tx.run(
        "UPDATE confirm_cards SET payload=jsonb_set(payload - 'result','{nextOrderCardKey}',to_jsonb($3::text)) WHERE shop_id=$1 AND id=$2",
        [card.id, prepared.cardKey],
      );
      return { outcome: "orderer_saved", text: "주문자 정보를 받았어요", card: prepared };
    }
    const next = (
      await tx.run<CardRow>(
        "SELECT * FROM confirm_cards WHERE shop_id=$1 AND card_key=$2 AND customer_id=$3 AND consultation_id=$4 AND kind='order_request'",
        [nextKey, input.customerId, input.consultationId],
      )
    ).rows[0];
    if (!next?.payload.presentation) return RETRY_NEEDED;
    if (next.used_at !== null && next.payload.replacedBy === undefined) return usedAnswer(next);
    const nextTarget: ShowConfirmCard = {
      ...input,
      kind: "order_request",
      draftId: initial.draft_id,
      acceptedQuoteId: card.payload.acceptedQuoteId ?? card.payload.ordererQuoteId,
      quoteSourceMessageId: quoteMessageId,
    };
    let current = await readSource(tx, nextTarget);
    let currentQuoteId = current?.orderRequest?.quoteId;
    if (currentQuoteId === undefined && quoteMessageId !== undefined) {
      const refreshed = await refreshQuoteInTransaction(tx, {
        draftId: initial.draft_id,
        sourceMessageId: quoteMessageId,
        now: input.now,
      });
      if (refreshed.kind === "quoted") {
        currentQuoteId = refreshed.quote.id;
        current = await readSource(tx, nextTarget);
      }
    }
    const changedQuote = await ordererChangedQuote(
      tx,
      card.payload.acceptedQuoteId ?? card.payload.ordererQuoteId,
      currentQuoteId,
      initial.draft_id,
      input,
    );
    if (changedQuote?.outcome === "retry_needed") return changedQuote;
    if (changedQuote !== null) {
      await tx.run(
        "UPDATE confirm_cards SET payload=jsonb_set(payload - 'nextOrderCardKey','{result}',$3::jsonb) WHERE shop_id=$1 AND id=$2",
        [card.id, JSON.stringify(changedQuote)],
      );
      return changedQuote;
    }
    if (!current) return RETRY_NEEDED;
    if (next.used_at !== null) return replayCardReplacement(tx, next, input);
    const expired = input.now.getTime() >= next.expires_at.getTime();
    if (expired || next.draft_revision !== current.draftRevision || (await orderCardChanged(next, current))) {
      const replacement = await replaceCard(tx, next, nextTarget, current, expired ? "expired" : "stale");
      if (replacement.card === undefined) return replacement;
      await tx.run(
        "UPDATE confirm_cards SET payload=jsonb_set(payload,'{nextOrderCardKey}',to_jsonb($3::text)) WHERE shop_id=$1 AND id=$2",
        [card.id, replacement.card.cardKey],
      );
      return replacement;
    }
    return {
      outcome: "card_used",
      text: "이미 처리했어요",
      card: withCardPresentation(next.payload.presentation, current, next.expires_at),
    };
  }
  if (input.now.getTime() >= card.expires_at.getTime()) {
    const changed = await checkOrdererReplacementQuote(tx, card, input);
    if (changed !== null) return changed;
    return replaceCard(tx, card, target, source, "expired");
  }
  const values = validateOrdererInput(orderer.name, orderer.phone);
  if (!card.payload.presentation) return RETRY_NEEDED;
  if (!values)
    return {
      outcome: "input_invalid",
      text: "이름은 30자까지, 연락처는 전화번호로 넣어 주세요",
      card: {
        ...withCardPresentation(card.payload.presentation, source, card.expires_at),
        description: "이름은 30자까지, 연락처는 전화번호로 넣어 주세요",
      },
    };
  const existing = await tx.found<{ customer_name: string | null; customer_phone: string | null }>(
    "SELECT customer_name,customer_phone FROM order_drafts WHERE shop_id=$1 AND id=$2 AND consultation_id=$3 FOR UPDATE",
    [initial.draft_id, input.consultationId],
  );
  if (!existing.customer_name || !existing.customer_phone)
    await tx.run(
      "UPDATE order_drafts SET customer_name=$3,customer_phone=$4,updated_at=$5 WHERE shop_id=$1 AND id=$2 AND status='active'",
      [initial.draft_id, values.name, values.phone, input.now],
    );
  const nextTarget: ShowConfirmCard = {
    ...input,
    kind: "order_request",
    draftId: initial.draft_id,
    acceptedQuoteId: card.payload.acceptedQuoteId ?? card.payload.ordererQuoteId,
    quoteSourceMessageId: quoteMessageId,
  };
  let nextSource = await readSource(tx, nextTarget);
  if (nextSource === null && quoteMessageId !== undefined) {
    const quote = await refreshQuoteInTransaction(tx, {
      draftId: initial.draft_id,
      sourceMessageId: quoteMessageId,
      now: input.now,
    });
    if (quote.kind === "quoted") {
      const changedQuote = await ordererChangedQuote(
        tx,
        card.payload.acceptedQuoteId ?? card.payload.ordererQuoteId,
        quote.quote.id,
        initial.draft_id,
        input,
      );
      if (changedQuote?.outcome === "retry_needed") return changedQuote;
      if (changedQuote !== null) {
        await tx.run(
          "UPDATE confirm_cards SET used_at=$3,outcome='done',payload=jsonb_set(payload,'{result}',$4::jsonb) WHERE shop_id=$1 AND id=$2 AND used_at IS NULL",
          [card.id, input.now, JSON.stringify(changedQuote)],
        );
        return changedQuote;
      }
      await tx.run(
        "UPDATE order_drafts SET order_kind=$3 WHERE shop_id=$1 AND id=$2 AND order_kind IS DISTINCT FROM $3",
        [initial.draft_id, quote.quote.orderKind],
      );
      nextSource = await readSource(tx, nextTarget);
    }
  }
  if (nextSource === null) {
    const result = { outcome: "orderer_saved", text: "주문자 정보를 받았어요. 주문 내용과 견적을 다시 확인해 주세요" };
    await tx.run(
      "UPDATE confirm_cards SET used_at=$3,outcome='done',payload=jsonb_set(payload,'{result}',$4::jsonb) WHERE shop_id=$1 AND id=$2 AND used_at IS NULL",
      [card.id, input.now, JSON.stringify(result)],
    );
    return result;
  }
  const changedQuote = await ordererChangedQuote(
    tx,
    card.payload.acceptedQuoteId ?? card.payload.ordererQuoteId,
    nextSource.orderRequest?.quoteId ?? (await currentOrdererQuoteId(tx, initial.draft_id, input.now)),
    initial.draft_id,
    input,
  );
  if (changedQuote?.outcome === "retry_needed") return changedQuote;
  if (changedQuote !== null) {
    await tx.run(
      "UPDATE confirm_cards SET used_at=$3,outcome='done',payload=jsonb_set(payload,'{result}',$4::jsonb) WHERE shop_id=$1 AND id=$2 AND used_at IS NULL",
      [card.id, input.now, JSON.stringify(changedQuote)],
    );
    return changedQuote;
  }
  const next = await prepareConfirmCardInTransaction(tx, nextTarget);
  if ("unavailable" in next) {
    const result = { outcome: "orderer_saved", text: next.text };
    await tx.run(
      "UPDATE confirm_cards SET used_at=$3,outcome='done',payload=jsonb_set(payload,'{result}',$4::jsonb) WHERE shop_id=$1 AND id=$2 AND used_at IS NULL",
      [card.id, input.now, JSON.stringify(result)],
    );
    return result;
  }
  await tx.run(
    "UPDATE confirm_cards SET used_at=$3,outcome='done',payload=jsonb_set(payload,'{nextOrderCardKey}',to_jsonb($4::text)) WHERE shop_id=$1 AND id=$2 AND used_at IS NULL",
    [card.id, input.now, next.cardKey],
  );
  return { outcome: "orderer_saved", text: "주문자 정보를 받았어요", card: next };
}

/** 확인한 견적과 달라진 금액·방식·주문 종류는 다시 보여 주고 손님의 확인을 기다린다. */
async function ordererChangedQuote(
  tx: ShopDb,
  acceptedId: string | undefined,
  currentId: string | undefined,
  draftId: string,
  input: Identity & { readonly now: Date },
): Promise<ConfirmCardCommandResult | null> {
  const result = await requireShownQuoteIsCurrentAndAccepted(tx, {
    draftId,
    shownId: acceptedId,
    currentId,
    accepted: acceptedId !== undefined,
    now: input.now,
  });
  if (result.accepted) return null;
  const current = result.current;
  if (!current?.current_versions || current.valid_until <= input.now) return RETRY_NEEDED;
  const text = `${kakaoQuoteText({ amount: current.amount, amountMax: current.amount_max, displayKind: current.display_kind, validUntil: current.valid_until.toISOString() }, current.time_zone, { renewed: true, custom: current.order_kind === "custom" })}\n진행하시려면 “이 금액으로 주문할게요”라고 말씀해 주세요.`;
  const last = (
    await tx.run<{ trace_id: string }>(
      `SELECT trace_id FROM messages WHERE shop_id=$1 AND consultation_id=$2 AND direction='outbound' AND author='system' AND kind='text' AND trace_id LIKE 'quote:%' AND delivery IN ('callback','delivered_later','skill_response') ORDER BY sent_at DESC,created_at DESC,id DESC LIMIT 1`,
      [input.consultationId],
    )
  ).rows[0];
  if (!last?.trace_id.endsWith(`:${current.id}`))
    await tx.run(
      `INSERT INTO messages(shop_id,consultation_id,direction,author,kind,body_masked,trace_id,delivery,created_at,sent_at)
      VALUES($1,$2,'outbound','system','text',$3,$4,'skill_response',$5,$5)`,
      [input.consultationId, text, `quote:orderer:${current.id}`, input.now],
    );
  return { outcome: "orderer_saved", text };
}

async function currentOrdererQuoteId(tx: ShopDb, draftId: string, now: Date) {
  return (
    await tx.run<{ id: string }>(
      `SELECT q.id FROM quotes q JOIN order_drafts d ON d.shop_id=$1 AND d.id=q.draft_id
       JOIN price_lists p ON p.shop_id=$1 AND p.id=q.price_list_id AND p.superseded_at IS NULL
       JOIN operating_rules r ON r.shop_id=$1 AND r.id=q.operating_rules_id AND r.superseded_at IS NULL
       WHERE q.shop_id=$1 AND q.draft_id=$2 AND q.draft_revision=d.revision AND q.quoted_at<=$3 AND q.valid_until>$3
       ORDER BY q.quoted_at DESC,q.id DESC LIMIT 1`,
      [draftId, now],
    )
  ).rows[0]?.id;
}
async function checkOrdererReplacementQuote(tx: ShopDb, card: CardRow, input: PressConfirmCard) {
  if (card.draft_id === null) return RETRY_NEEDED;
  let currentId = await currentOrdererQuoteId(tx, card.draft_id, input.now);
  const quoteMessageId = card.payload.quoteSourceMessageId ?? card.payload.sourceMessageId;
  if (!currentId && quoteMessageId !== undefined) {
    const quote = await refreshQuoteInTransaction(tx, {
      draftId: card.draft_id,
      sourceMessageId: quoteMessageId,
      now: input.now,
    });
    if (quote.kind === "quoted") currentId = quote.quote.id;
  }
  return ordererChangedQuote(
    tx,
    card.payload.acceptedQuoteId ?? card.payload.ordererQuoteId,
    currentId,
    card.draft_id,
    input,
  );
}

/** 예전 버튼은 새 카드의 확인으로 쓰지 않는다. 같은 대상의 현재 카드만 다시 보인다. */
async function replayCardReplacement(
  tx: ShopDb,
  initial: CardRow,
  input: PressConfirmCard,
  knownBlockId?: string,
  persistPaymentClock = true,
  orderer?: { readonly name: unknown; readonly phone: unknown; readonly blockId: string },
): Promise<ConfirmCardAnswer> {
  // 개인정보 정리도 주문·초안을 먼저 잠근다. 카드 잠금 뒤 원본을 기다리지 않는다.
  if (initial.order_id !== null) {
    const order = await tx.run(
      "SELECT id FROM orders WHERE shop_id=$1 AND id=$2 AND customer_id=$3 AND personal_data_purged_at IS NULL FOR UPDATE",
      [initial.order_id, input.customerId],
    );
    if (order.rowCount !== 1) return RETRY_NEEDED;
  }
  if (initial.draft_id !== null) {
    const draft = await tx.run(
      "SELECT id FROM order_drafts WHERE shop_id=$1 AND id=$2 AND consultation_id=$3 FOR UPDATE",
      [initial.draft_id, input.consultationId],
    );
    if (draft.rowCount !== 1) return RETRY_NEEDED;
  }
  if (initial.order_id === null && initial.draft_id === null) return RETRY_NEEDED;
  // 원본을 기다리는 동안 정리가 payload를 비울 수 있으므로 처음 참조부터 다시 읽는다.
  const original = (
    await tx.run<CardRow>(
      "SELECT * FROM confirm_cards WHERE shop_id=$1 AND id=$2 AND card_key=$3 AND customer_id=$4 AND consultation_id=$5 AND kind=$6 AND order_id IS NOT DISTINCT FROM $7::uuid AND draft_id IS NOT DISTINCT FROM $8::uuid FOR UPDATE",
      [
        initial.id,
        initial.card_key,
        input.customerId,
        input.consultationId,
        initial.kind,
        initial.order_id,
        initial.draft_id,
      ],
    )
  ).rows[0];
  if (original === undefined || original.used_at === null || original.payload.replacedBy === undefined)
    return RETRY_NEEDED;
  const visited = new Set([original.card_key]);
  let parent = original;
  let current: CardRow;
  while (true) {
    const key = parent.payload.replacedBy?.cardKey;
    if (
      typeof key !== "string" ||
      !/^[A-Za-z0-9_-]{16,64}$/.test(key) ||
      visited.has(key) ||
      (parent.outcome !== "stale" && parent.outcome !== "expired")
    )
      return RETRY_NEEDED;
    visited.add(key);
    const row = (
      await tx.run<CardRow>(
        `SELECT c.* FROM confirm_cards c WHERE c.shop_id=$1 AND c.card_key=$2 AND c.customer_id=$3 AND c.consultation_id=$4
         AND c.draft_id IS NOT DISTINCT FROM $6::uuid AND c.kind=$7 AND (
           c.order_id IS NOT DISTINCT FROM $5::uuid OR
           ($7='order_request' AND $5::uuid IS NULL AND c.used_at IS NOT NULL AND c.outcome='done'
           AND c.payload->'result'->>'outcome'='order_requested' AND c.order_version=1
           AND EXISTS(SELECT o.id FROM orders o WHERE o.shop_id=$1 AND o.id=c.order_id AND o.draft_id=$6
             AND o.customer_id=$3 AND o.consultation_id=$4 AND o.personal_data_purged_at IS NULL))
         ) FOR UPDATE OF c`,
        [key, input.customerId, input.consultationId, original.order_id, original.draft_id, original.kind],
      )
    ).rows[0];
    if (row === undefined || row.created_at < parent.created_at) return RETRY_NEEDED;
    if (row.created_at > input.now) return NOT_YOURS;
    if (row.used_at === null) {
      if (row.payload.replacedBy !== undefined) return RETRY_NEEDED;
      current = row;
      break;
    }
    if (row.payload.replacedBy === undefined) {
      if (row.kind === "orderer_info" && row.outcome === "done" && orderer !== undefined)
        return processOrdererCard(tx, row, input, orderer);
      return row.outcome === "done" &&
        row.payload.result !== undefined &&
        [
          SUCCESS_OUTCOMES[row.kind],
          "declined",
          ...(row.kind === "order_request" ? ["day_full", "order_limit_reached", "not_allowed_now"] : []),
        ].includes(row.payload.result.outcome)
        ? usedAnswer(row)
        : RETRY_NEEDED;
    }
    parent = row;
  }
  const target: ShowConfirmCard = {
    ...input,
    kind: original.kind,
    ...(original.order_id === null ? {} : { orderId: original.order_id }),
    ...(original.draft_id === null ? {} : { draftId: original.draft_id }),
    ...(current.payload.sourceMessageId === undefined ? {} : { sourceMessageId: current.payload.sourceMessageId }),
    ...(current.payload.retryHandoffId === undefined ? {} : { retryHandoffId: current.payload.retryHandoffId }),
    ...storedChangeProposal(current),
    ...(current.payload.ordererQuoteId === undefined ? {} : { ordererQuoteId: current.payload.ordererQuoteId }),
    ...(current.payload.acceptedQuoteId === undefined ? {} : { acceptedQuoteId: current.payload.acceptedQuoteId }),
    ...(current.payload.quoteSourceMessageId === undefined
      ? {}
      : { quoteSourceMessageId: current.payload.quoteSourceMessageId }),
  };
  let source = await readSource(tx, target, knownBlockId, false, initial.kind === "payment_claim");
  const quoteMessageId = current.payload.quoteSourceMessageId ?? current.payload.sourceMessageId;
  if (
    source === null &&
    current.kind === "order_request" &&
    current.draft_id !== null &&
    quoteMessageId !== undefined
  ) {
    const refreshed = await refreshQuoteInTransaction(tx, {
      draftId: current.draft_id,
      sourceMessageId: quoteMessageId,
      now: input.now,
    });
    if (refreshed.kind === "quoted") {
      const changed = await ordererChangedQuote(
        tx,
        original.payload.acceptedQuoteId ?? original.payload.presentation?.orderRequest?.quoteId,
        refreshed.quote.id,
        current.draft_id,
        input,
      );
      if (changed !== null) return changed;
      source = await readSource(tx, target, knownBlockId);
    }
  }
  const unavailable = unavailablePressAnswer(current, source);
  if (unavailable !== undefined) return unavailable;
  if (source === null) return RETRY_NEEDED;
  if (current.kind === "orderer_info") {
    const quote = await checkOrdererReplacementQuote(tx, current, input);
    if (quote !== null) return quote;
  }
  if (current.kind === "order_request" && current.draft_id !== null) {
    const quote = await ordererChangedQuote(
      tx,
      original.payload.acceptedQuoteId ?? original.payload.presentation?.orderRequest?.quoteId,
      source.orderRequest?.quoteId,
      current.draft_id,
      input,
    );
    if (quote !== null) return quote;
  }
  await refreshPaymentClaimClock(tx, current, source, persistPaymentClock);
  const expired = input.now.getTime() >= current.expires_at.getTime();
  const stale =
    current.order_version !== source.orderVersion ||
    current.draft_revision !== source.draftRevision ||
    (await orderCardChanged(current, source)) ||
    paymentClaimChanged(current, source) ||
    cancelCardChanged(current, source) ||
    changeCardChanged(current, source) ||
    issueCardChanged(current, source) ||
    consentWithdrawalCardChanged(current, source);
  const replacementState = expired ? "expired" : stale ? "stale" : parent.outcome === "expired" ? "expired" : "stale";
  let card: ConfirmCardView;
  if (expired || stale) {
    const replacement = await replaceCard(tx, current, target, source, replacementState);
    if (replacement.card === undefined) return replacement;
    card = replacement.card;
  } else {
    if (current.payload.presentation === undefined) return RETRY_NEEDED;
    const fitted = fitOrderSource(source, current.expires_at, replacementState);
    if (fitted === null) return ORDER_SUMMARY_UNAVAILABLE;
    card = withCardPresentation(current.payload.presentation, fitted, current.expires_at);
  }
  if (card.cancel !== undefined)
    kakaoCancelCardMessage({ ...card.cancel, state: replacementState, cardKey: card.cardKey, blockId: card.blockId });
  if (card.consentWithdrawal !== undefined)
    kakaoConsentWithdrawalMessage({
      ...card.consentWithdrawal,
      state: replacementState,
      cardKey: card.cardKey,
      blockId: card.blockId,
    });
  if (card.issueReport !== undefined)
    kakaoIssueReportMessage({
      ...card.issueReport,
      state: replacementState,
      cardKey: card.cardKey,
      blockId: card.blockId,
    });
  if (card.changeRequest !== undefined)
    kakaoChangeRequestMessage({
      ...card.changeRequest,
      state: replacementState,
      cardKey: card.cardKey,
      blockId: card.blockId,
    });
  return { ...usedAnswer(original), card, replacementState };
}

async function replaceCard(
  tx: ShopDb,
  card: CardRow,
  target: ShowConfirmCard,
  source: Source,
  verdict: "stale" | "expired",
): Promise<ConfirmCardAnswer> {
  const fitted = fitOrderSource(source, cardExpiresAt(target.now), verdict);
  if (fitted === null) return ORDER_SUMMARY_UNAVAILABLE;
  const replacement = await insertCard(tx, target, fitted, verdict);
  const result = {
    outcome: `card_${verdict}`,
    text:
      card.kind === "change_request"
        ? (changeRequestResultText(`card_${verdict}`) ?? "내용을 다시 확인해 주세요")
        : verdict === "stale"
          ? "내용이 바뀌었어요. 새 카드에서 눌러 주세요"
          : "시간이 지났어요. 새 카드에서 눌러 주세요",
  };
  await tx.run(
    "UPDATE confirm_cards SET used_at=$3,outcome=$4,payload=jsonb_set(jsonb_set(payload,'{result}',$5::jsonb),'{replacedBy}',$6::jsonb) WHERE shop_id=$1 AND id=$2",
    [card.id, target.now, verdict, JSON.stringify(result), JSON.stringify({ cardKey: replacement.cardKey })],
  );
  return { ...result, card: replacement };
}

function unavailableChangeDelivery(source: Extract<ChangeCardSource, { readonly available: false }>): {
  readonly text: string;
  readonly contents?: readonly KakaoChangeRequestContent[];
} {
  return {
    text: source.text,
    ...(source.status.clause === undefined
      ? {}
      : { contents: [{ kind: "change_card", view: { state: "stale", ...source.status } }] as const }),
  };
}
function checkChangeDelivery(view: KakaoChangeRequestView): void {
  try {
    kakaoChangeRequestMessage(view);
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    throw new CustomerNoticeTemporarilyUnavailable();
  }
}
/** 저장한 수신의 카드를 재전달합니다. 읽기·갱신뿐이며 업무 명령을 실행하지 않습니다. */
function checkConsentWithdrawalDelivery(view: KakaoConsentWithdrawalView): void {
  try {
    kakaoConsentWithdrawalMessage(view);
  } catch (error) {
    if (error instanceof RangeError) throw new CustomerNoticeTemporarilyUnavailable();
    throw error;
  }
}
function checkIssueDelivery(view: KakaoIssueReportView): void {
  try {
    kakaoIssueReportMessage(view);
  } catch (error) {
    if (error instanceof RangeError) throw new CustomerNoticeTemporarilyUnavailable();
    throw error;
  }
}

/** 한도 건을 연 카드의 주문서로만 새 카드의 내용을 준비한다. */
export async function prepareLimitRetryCard(
  db: ShopDb,
  input: Identity & { readonly handoffId: string; readonly sourceMessageId: string; readonly now: Date },
): Promise<boolean> {
  const original = (
    await db.run<{ draft_id: string }>(
      `SELECT draft_id FROM confirm_cards WHERE shop_id=$1 AND consultation_id=$2 AND customer_id=$3
        AND kind='order_request' AND outcome='done' AND used_at IS NOT NULL AND draft_id IS NOT NULL
        AND coalesce(payload->>'commandSourceMessageId',payload->>'sourceMessageId',payload->>'quoteSourceMessageId')=$4
        AND payload->'result'->>'outcome'='order_limit_reached'
        ORDER BY used_at DESC,id LIMIT 1`,
      [input.consultationId, input.customerId, input.sourceMessageId],
    )
  ).rows[0];
  if (!original || !(await identityAvailable(db, input))) return false;
  // 원래 한도 건의 원본 메시지는 새 카드에 넘기지 않는다. 그 메시지로는 한도 건을 다시 열 수 없다.
  const { sourceMessageId: _limitSource, handoffId, ...identity } = input;
  const target: ShowConfirmCard = {
    ...identity,
    kind: "order_request",
    draftId: original.draft_id,
    retryHandoffId: handoffId,
  };
  const source = await readSource(db, target);
  if (source === null || source.orderSummaryTooLong) return false;
  await insertCard(db, target, source);
  return true;
}

export async function readConfirmCardDelivery(
  db: ShopDb,
  input: Identity &
    ({ readonly sourceMessageId: string } | { readonly retryHandoffId: string }) & {
      readonly now: Date;
      readonly allergyConsentRequired?: boolean | undefined;
      readonly previewAmount?: boolean;
      readonly reuseAmountCardKeys?: readonly string[];
    },
): Promise<{
  readonly text: string;
  readonly card?: ConfirmCardView;
  readonly contents?: readonly KakaoChangeRequestContent[];
  readonly retryQuote?: { readonly cardId: string; readonly prompted: boolean };
}> {
  const unavailable = { text: "내용을 다시 확인해 주세요" };
  if (!(await identityAvailable(db, input))) return unavailable;
  const rows =
    "retryHandoffId" in input
      ? await db.run<CardRow | AllergyCardRow>(
          `SELECT * FROM confirm_cards WHERE shop_id=$1 AND consultation_id=$2 AND customer_id=$3
          AND kind='order_request' AND payload->>'retryHandoffId'=$4 AND NOT (payload ? 'replacedBy') LIMIT 2`,
          [input.consultationId, input.customerId, pathId(input.retryHandoffId)],
        )
      : await db.run<CardRow | AllergyCardRow>(
          `SELECT * FROM confirm_cards WHERE shop_id=$1 AND consultation_id=$2 AND customer_id=$3
          AND payload->>'sourceMessageId'=$4 AND NOT (payload ? 'retryHandoffId') AND NOT (payload ? 'replacedBy') LIMIT 2`,
          [input.consultationId, input.customerId, pathId(input.sourceMessageId)],
        );
  const initial = rows.rows[0];
  if (rows.rows.length !== 1 || initial === undefined || initial.created_at > input.now) return unavailable;
  if (initial.kind === "allergy_info")
    return readAllergyCardDelivery(db, input, initial, input.allergyConsentRequired ?? true);
  if (initial.used_at !== null) return usedDelivery(initial);
  const target: ShowConfirmCard = {
    ...input,
    kind: initial.kind,
    ...(initial.payload.sourceMessageId === undefined ? {} : { sourceMessageId: initial.payload.sourceMessageId }),
    ...(initial.payload.retryHandoffId === undefined ? {} : { retryHandoffId: initial.payload.retryHandoffId }),
    ...(initial.order_id === null ? {} : { orderId: initial.order_id }),
    ...(initial.draft_id === null ? {} : { draftId: initial.draft_id }),
    ...storedChangeProposal(initial),
    ...(initial.payload.ordererQuoteId === undefined ? {} : { ordererQuoteId: initial.payload.ordererQuoteId }),
    acceptedQuoteId: initial.payload.acceptedQuoteId,
    quoteSourceMessageId: initial.payload.quoteSourceMessageId,
  };
  const retryUnavailable = (text: string) => ({
    text,
    ...("retryHandoffId" in input
      ? { retryQuote: { cardId: initial.id, prompted: initial.payload.retryQuotePrompted === true } }
      : {}),
  });
  const source = await readSource(
    db,
    target,
    undefined,
    false,
    false,
    input.previewAmount === true,
    input.reuseAmountCardKeys,
  );
  if (source === null) {
    if (initial.kind !== "order_request") return unavailable;
    // 수락 시 준비한 카드는 유효한 견적과 표시할 수 있는 요약이 생길 때까지 같은 안내에 남긴다.
    return retryUnavailable(ORDER_NOT_READY.text);
  }
  if (source.cancel?.available === false) return { text: source.cancel.text };
  if (source.orderSummaryTooLong) return retryUnavailable(source.description);
  if (source.consentWithdrawal?.available === false) {
    if (source.consentWithdrawal.reason === "not_ready") throw new CustomerNoticeTemporarilyUnavailable();
    return { text: source.consentWithdrawal.text };
  }
  if (source.issueReport?.available === false) {
    if (source.issueReport.reason === "not_ready") throw new CustomerNoticeTemporarilyUnavailable();
    return { text: source.issueReport.text };
  }
  if (source.changeRequest?.available === false) {
    const delivery = unavailableChangeDelivery(source.changeRequest);
    for (const content of delivery.contents ?? []) checkChangeDelivery(content.view);
    return delivery;
  }
  if (source.paymentClaim?.available === false)
    return {
      text: source.paymentClaim.text,
      ...(initial.payload.presentation === undefined || source.paymentClaim.amountConfirmation === undefined
        ? {}
        : { card: withCardPresentation(initial.payload.presentation, source, initial.expires_at) }),
    };
  const card = await db.found<CardRow>("SELECT * FROM confirm_cards WHERE shop_id=$1 AND id=$2 FOR UPDATE", [
    initial.id,
  ]);
  if (card.used_at !== null) return usedDelivery(card);
  // 한도 수락으로 준비한 별도 카드는 유효한 새 견적이 생기면 다시 확인하는 카드다.
  // 저장된 카드의 견적 ID가 달라지면 아래에서 새 키로 교체하며, 실제 버튼 누름에서는 여전히 견적을 대조한다.
  if (card.kind === "order_request" && card.draft_id !== null && !("retryHandoffId" in input)) {
    const quote = await requireShownQuoteIsCurrentAndAccepted(db, {
      draftId: card.draft_id,
      shownId: card.payload.acceptedQuoteId ?? card.payload.presentation?.orderRequest?.quoteId,
      currentId: source.orderRequest?.quoteId,
      accepted: true,
      now: input.now,
    });
    // 지연 전송 준비만으로 손님이 새 견적을 봤다고 기록하지 않는다.
    if (!quote.accepted) return { text: ORDER_NOT_READY.text };
  }
  await refreshPaymentClaimClock(db, card, source);
  const expired = input.now.getTime() >= card.expires_at.getTime();
  const stale =
    card.order_version !== source.orderVersion ||
    card.draft_revision !== source.draftRevision ||
    (await orderCardChanged(card, source)) ||
    paymentClaimChanged(card, source) ||
    cancelCardChanged(card, source) ||
    changeCardChanged(card, source) ||
    consentWithdrawalCardChanged(card, source) ||
    issueCardChanged(card, source);
  if (source.consentWithdrawal?.available === true)
    checkConsentWithdrawalDelivery({
      ...source.consentWithdrawal.presentation,
      state: expired ? "expired" : stale ? "stale" : "normal",
      cardKey: card.card_key,
      blockId: source.blockId,
      expiresAt: (expired || stale ? cardExpiresAt(input.now) : card.expires_at).toISOString(),
    });
  if (source.cancel?.available === true) {
    try {
      kakaoCancelCardMessage({
        ...source.cancel.presentation,
        state: expired ? "expired" : stale ? "stale" : "normal",
        cardKey: card.card_key,
        blockId: source.blockId,
        expiresAt: (expired || stale ? cardExpiresAt(input.now) : card.expires_at).toISOString(),
      });
    } catch (error) {
      if (error instanceof RangeError) throw new CustomerNoticeTemporarilyUnavailable();
      throw error;
    }
  }
  if (source.issueReport?.available === true)
    checkIssueDelivery({
      ...source.issueReport.presentation,
      state: expired ? "expired" : stale ? "stale" : "normal",
      cardKey: card.card_key,
      blockId: source.blockId,
      expiresAt: (expired || stale ? cardExpiresAt(input.now) : card.expires_at).toISOString(),
    });
  if (source.changeRequest?.available === true)
    // 변경 카드의 쓰기 전에 검사한다. 표시 불가 한 건만 보류하고 다른 대기 안내는 계속 보낸다.
    checkChangeDelivery({
      ...source.changeRequest.presentation,
      state: expired ? "expired" : stale ? "stale" : "normal",
      cardKey: card.card_key,
      blockId: source.blockId,
      expiresAt: new Date(
        Math.min(
          (expired || stale ? cardExpiresAt(input.now) : card.expires_at).getTime(),
          source.changeRequest.changeDeadline.getTime(),
        ),
      ).toISOString(),
    });
  if (expired || stale) {
    const state = expired ? "expired" : "stale";
    const result = await replaceCard(db, card, target, source, state);
    if (result.card === undefined) return retryUnavailable(result.text);
    const next = result.card;
    return {
      text: next.title,
      card:
        next.cancel !== undefined
          ? { ...next, cancelState: state }
          : next.orderRequest === undefined
            ? next
            : { ...next, orderRequest: { ...next.orderRequest, state } },
    };
  }
  const presentation = card.payload.presentation;
  return presentation === undefined
    ? unavailable
    : {
        text: presentation.title,
        card: withCardPresentation(
          {
            ...presentation,
            kind: initial.kind,
            ...(initial.kind === "cancel" ? { cancelState: "normal" as const } : {}),
          },
          source,
          card.expires_at,
        ),
      };
}

export interface KakaoCardIdentityInput
  extends Pick<PressConfirmCard, "cardKey" | "choice" | "now" | "receiptKey" | "friend"> {
  readonly channelId: string;
  readonly userId: string;
  readonly blockId: string;
  readonly depositorName?: unknown;
  readonly allergyAnswer?: unknown;
  readonly allergyConsentRequired?: boolean;
  readonly customerName?: unknown;
  readonly customerPhone?: unknown;
}
/** 인증된 채널 사용자와 현재 상담을 같은 트랜잭션에서 한 번만 잠급니다. */
export async function pressKakaoConfirmCardInTransaction(
  db: ShopDb,
  input: KakaoCardIdentityInput,
  execute?: ConfirmCardCommand,
  signPhoto?: CompletionPhotoSigner,
): Promise<ConfirmCardAnswer | null> {
  validatePress(input);
  const channel = (
    await db.run<{
      card_block_id: string;
      depositor_block_id: string | null;
      allergy_block_id: string | null;
      orderer_block_id: string | null;
    }>(
      "SELECT card_block_id,depositor_block_id,allergy_block_id,orderer_block_id FROM kakao_channels WHERE shop_id=$1 AND id=$2 AND status='linked' FOR SHARE",
      [input.channelId],
    )
  ).rows[0];
  if (channel === undefined) return null;
  const isDepositor = channel.card_block_id !== input.blockId && channel.depositor_block_id === input.blockId;
  const isAllergy = channel.card_block_id !== input.blockId && channel.allergy_block_id === input.blockId;
  const isOrderer = channel.card_block_id !== input.blockId && channel.orderer_block_id === input.blockId;
  if (channel.card_block_id !== input.blockId && !isDepositor && !isAllergy && !isOrderer) return NOT_YOURS;
  const customer = (
    await db.run<{ id: string }>(
      "SELECT id FROM customers WHERE shop_id=$1 AND kakao_channel_id=$2 AND kakao_user_key=$3 FOR UPDATE",
      [input.channelId, input.userId],
    )
  ).rows[0];
  if (customer === undefined) return NOT_YOURS;
  if (channel.card_block_id === input.blockId) {
    const result = await pressCompletionPhotoCard(db, {
      customerId: customer.id,
      cardKey: input.cardKey,
      choice: input.choice,
      now: input.now,
      ...(signPhoto === undefined ? {} : { sign: signPhoto }),
    });
    if (result !== undefined) return result;
  }
  const consultation = (
    await db.run<{ id: string }>(
      "SELECT id FROM consultations WHERE shop_id=$1 AND customer_id=$2 AND status NOT IN ('ended','deleted','dropped') ORDER BY opened_at DESC,id DESC LIMIT 1 FOR UPDATE",
      [customer.id],
    )
  ).rows[0];
  if (consultation === undefined) return NOT_YOURS;
  return processVerifiedCard(
    db,
    {
      cardKey: input.cardKey,
      choice: input.choice,
      now: input.now,
      ...(input.receiptKey === undefined ? {} : { receiptKey: input.receiptKey }),
      ...(input.friend === undefined ? {} : { friend: input.friend }),
      customerId: customer.id,
      consultationId: consultation.id,
    },
    execute,
    channel.card_block_id,
    isDepositor ? { value: input.depositorName, blockId: input.blockId } : undefined,
    {
      blockId: input.blockId,
      answer: input.allergyAnswer,
      consentRequired: input.allergyConsentRequired ?? true,
      answerBlock: isAllergy && !isDepositor && !isOrderer,
    },
    isOrderer ? { name: input.customerName, phone: input.customerPhone, blockId: input.blockId } : undefined,
  );
}
