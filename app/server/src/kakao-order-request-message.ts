/** SCR004 표시 전용. 동의·주문자 정보 저장과 주문/자리 확보는 서버 업무 처리기가 담당한다. */
import { NOT_YOURS, RETRY_NEEDED } from "./confirm-card";
import type { ConfirmCardAnswer, ConfirmCardView } from "./confirm-card-store";
import { kakaoCancelCardMessage } from "./kakao-cancel-card-message";
import { changeRequestResultText, kakaoChangeRequestMessage } from "./kakao-change-request-message";
import { kakaoChannelIdentifierError } from "./kakao-channel-input";
import { kakaoConsentWithdrawalMessage } from "./kakao-consent-withdrawal-message";
import { kakaoIssueReportMessage } from "./kakao-issue-report-message";
import {
  type KakaoMessageContent,
  type KakaoMessageOutput,
  kakaoMessageOutputs,
  kakaoMessageTemplate,
} from "./kakao-message-content";

import { ALLERGY_DECLINED, type KakaoOrderPolicy, kakaoOrderRequestContents } from "./kakao-order-request-content";
import { kakaoPaymentClaimMessage } from "./kakao-payment-claim-message";

export type { KakaoOrderPolicy } from "./kakao-order-request-content";
export { kakaoOrderTerms } from "./kakao-order-request-content";

interface Summary {
  readonly policy: KakaoOrderPolicy;
  readonly card: ConfirmCardView;
  readonly isFriend: boolean;
  readonly afterAllergyDeclined?: boolean;
}
interface InputCard {
  readonly cardKey: string;
  readonly answerBlockId: string;
  readonly cardBlockId: string;
}
export type KakaoOrderRequestView =
  | ({ readonly state: "normal" | "stale" | "expired" } & Summary)
  | { readonly state: "stale"; readonly currentStatus: string }
  | ({ readonly state: "allergy"; readonly mode: "consent" | "answer" | "invalid" | "invalid_consent" } & InputCard)
  | {
      readonly state: "orderer";
      readonly invalid?: boolean;
      readonly afterAllergyDeclined?: boolean;
      readonly cardKey: string;
      readonly blockId: string;
    }
  | { readonly state: "day-full"; readonly suggestedDays: readonly string[] }
  | { readonly state: "permission"; readonly reason: "card_not_yours" }
  | { readonly state: "permission"; readonly reason: "not_accepting"; readonly contactPhone: string }
  | { readonly state: "error"; readonly reason: "retry_needed" | "server_error" }
  | { readonly state: "done"; readonly kind: "declined" }
  | { readonly state: "done"; readonly kind: "order-limit" }
  | { readonly state: "done"; readonly kind: "custom"; readonly orderNo: string; readonly isFriend: boolean }
  | {
      readonly state: "done";
      readonly kind: "standard";
      readonly orderNo: string;
      readonly isFriend: boolean;
      readonly payment: readonly KakaoMessageContent[];
    }
  | { readonly state: "done"; readonly kind: "used"; readonly firstResult: ConfirmCardAnswer };

const ALLERGY_ANSWER = "알레르기가 있는 재료를 200자까지 알려 주세요(없으면 없음)";
const ALLERGY_CONSENT =
  "쓰는 목적: 이 주문의 케이크 만들기\n받는 항목: 알레르기가 있는 재료\n보는 사람: 이 가게 사장님\n지우는 때: 주문이 끝나고 30일 뒤\n동의하지 않아도 돼요. 그러면 알레르기는 묻지 않고 빼야 할 재료만으로 주문해요";
const length = (value: string) => [...value].length;
interface OrderMessage {
  readonly version: "2.0";
  readonly template: {
    readonly outputs: readonly KakaoMessageOutput[];
    readonly quickReplies?: readonly {
      readonly label: string;
      readonly action: "message";
      readonly messageText: string;
    }[];
  };
}
function validText(value: string, max = 1000) {
  if (typeof value !== "string" || length(value) < 1 || length(value) > max || value.includes("\0"))
    throw new RangeError("invalid order presentation text");
  return value;
}
function template(contents: readonly KakaoMessageContent[]) {
  return { version: "2.0" as const, template: kakaoMessageTemplate(contents) };
}
function inputButton(label: string, blockId: string, cardKey: string, choice: "confirm" | "decline") {
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(cardKey) || kakaoChannelIdentifierError(blockId, 100) !== null)
    throw new RangeError("invalid order input action");
  return { label: validText(label, 14), action: "block" as const, blockId, extra: { cardKey, choice } };
}
function inputCardOutput(
  title: string,
  description: string,
  buttons: Extract<KakaoMessageOutput, { textCard: unknown }>["textCard"]["buttons"],
) {
  validText(title, 50);
  validText(description, 400);
  if (length(title) + length(description) > 400 || buttons.length > 3) throw new RangeError("invalid order input card");
  return { textCard: { title, description, buttons } };
}
export function kakaoAllergyCardOutput(
  view: InputCard & { readonly mode: "consent" | "answer" | "invalid" | "invalid_consent" },
) {
  const askConsent = view.mode === "consent" || view.mode === "invalid_consent";
  const description =
    view.mode === "invalid_consent"
      ? `${ALLERGY_ANSWER}\n\n${ALLERGY_CONSENT}`
      : askConsent
        ? ALLERGY_CONSENT
        : ALLERGY_ANSWER;
  return inputCardOutput(
    "알레르기 정보",
    description,
    askConsent
      ? [
          inputButton("동의하고 알려 주기", view.answerBlockId, view.cardKey, "confirm"),
          inputButton("동의 안 함", view.cardBlockId, view.cardKey, "decline"),
        ]
      : [inputButton("알레르기 알려 주기", view.answerBlockId, view.cardKey, "confirm")],
  );
}
export function kakaoConfirmAnswerMessage(answer: ConfirmCardAnswer) {
  const first = answer.outcome === "card_used" ? answer.firstResult : answer;
  if (first?.outcome === "day_full" && first.suggestedDays !== undefined) {
    const view = kakaoOrderRequestMessage({ state: "day-full", suggestedDays: first.suggestedDays });
    // 휴무/기간 밖과 마감의 안내는 구분하되 가까운 날짜 버튼은 공통이다.
    return { ...view, template: { ...view.template, outputs: kakaoMessageOutputs([first.text]) } };
  }
  if (
    answer.outcome === "card_used" &&
    first !== undefined &&
    ["order_requested", "order_limit_reached"].includes(first.outcome)
  )
    return template([first.text]);
  if (answer.card?.kind === "cancel" && answer.card.cancel !== undefined)
    return kakaoCancelCardMessage({
      ...answer.card.cancel,
      state:
        answer.replacementState ??
        (answer.outcome === "card_expired" ? "expired" : answer.outcome === "card_stale" ? "stale" : "normal"),
      cardKey: answer.card.cardKey,
      blockId: answer.card.blockId,
    });
  if (
    answer.kind === "cancel" &&
    answer.outcome === "card_used" &&
    answer.firstResult !== undefined &&
    ["order_cancelled", "declined"].includes(answer.firstResult.outcome)
  )
    return template([answer.firstResult.text]);
  if (answer.card?.allergyInput !== undefined)
    return template(answer.outcome === "input_invalid" ? [answer.card] : [answer.text, answer.card]);
  if (answer.firstResult?.outcome === "allergy_saved" || answer.firstResult?.outcome === "allergy_declined")
    return template(
      answer.card === undefined
        ? [answer.text]
        : answer.card.kind === "orderer_info"
          ? [answer.firstResult.text, answer.card]
          : [answer.card],
    );
  if (answer.kind === "consent_withdrawal") {
    const result = answer.outcome === "card_used" ? answer.firstResult : answer;
    if (result?.outcome === "consent_withdrawn" || result?.outcome === "declined")
      return kakaoConsentWithdrawalMessage({ state: "done", outcome: result.outcome, firstResultText: result.text });
  }
  if (answer.card?.kind === "consent_withdrawal" && answer.card.consentWithdrawal !== undefined)
    return kakaoConsentWithdrawalMessage({
      ...answer.card.consentWithdrawal,
      state:
        answer.replacementState ??
        (answer.outcome === "card_expired" ? "expired" : answer.outcome === "card_stale" ? "stale" : "normal"),
      cardKey: answer.card.cardKey,
      blockId: answer.card.blockId,
    });
  if (
    answer.kind === "issue_report" &&
    answer.outcome === "card_used" &&
    answer.firstResult !== undefined &&
    ["issue_reported", "declined"].includes(answer.firstResult.outcome)
  )
    return template([answer.firstResult.text]);
  if (answer.changeRequestStatus !== undefined)
    return kakaoChangeRequestMessage({ state: "stale", ...answer.changeRequestStatus });
  if (answer.kind === "change_request") {
    const outcome = answer.outcome === "card_used" ? answer.firstResult?.outcome : answer.outcome;
    if (outcome === "change_requested" || outcome === "declined")
      return kakaoChangeRequestMessage({ state: "done", outcome });
    if (answer.outcome === "card_used" && answer.card === undefined) {
      const firstText = changeRequestResultText(outcome);
      if (firstText !== undefined) return template([firstText]);
    }
  }
  if (answer.card?.kind === "change_request" && answer.card.changeRequest !== undefined)
    return kakaoChangeRequestMessage({
      ...answer.card.changeRequest,
      state:
        answer.replacementState ??
        (answer.outcome === "card_expired" ? "expired" : answer.outcome === "card_stale" ? "stale" : "normal"),
      cardKey: answer.card.cardKey,
      blockId: answer.card.blockId,
    });
  if (answer.card?.kind === "issue_report" && answer.card.issueReport !== undefined)
    return kakaoIssueReportMessage({
      ...answer.card.issueReport,
      state:
        answer.replacementState ??
        (answer.outcome === "card_expired" ? "expired" : answer.outcome === "card_stale" ? "stale" : "normal"),
      cardKey: answer.card.cardKey,
      blockId: answer.card.blockId,
    });
  if (answer.card?.amountConfirmation !== undefined) return template([answer.card]);
  if (answer.kind === "payment_claim") {
    if (answer.outcome === "input_invalid" && answer.depositorInput !== undefined)
      return kakaoPaymentClaimMessage({ state: "depositor", invalid: true, ...answer.depositorInput });
    if (answer.outcome === "payment_claimed") return kakaoPaymentClaimMessage({ state: "done", kind: "claimed" });
    if (answer.outcome === "declined") return kakaoPaymentClaimMessage({ state: "done", kind: "declined" });
    if (answer.outcome === "card_used" && answer.firstResult?.outcome === "payment_claimed")
      return kakaoPaymentClaimMessage({ state: "done", kind: "used", firstOutcome: "payment_claimed" });
  }
  if (answer.card?.kind === "payment_claim" && answer.card.paymentClaim !== undefined) {
    return kakaoPaymentClaimMessage({
      state:
        answer.replacementState ??
        (answer.outcome === "card_expired" ? "expired" : answer.outcome === "card_stale" ? "stale" : "normal"),
      ...answer.card.paymentClaim,
    });
  }
  if (answer.card?.kind === "orderer_info")
    return template([
      ...(["card_expired", "card_stale", "allergy_saved", "allergy_declined"].includes(answer.outcome)
        ? [answer.text]
        : []),
      answer.card,
    ]);
  if (answer.card?.kind === "order_request") {
    if (
      !answer.card.orderRequest ||
      (answer.firstResult !== undefined &&
        (answer.outcome !== "card_used" ||
          answer.replacementState === undefined ||
          !["card_expired", "card_stale"].includes(answer.firstResult.outcome)))
    )
      throw new RangeError("order card policy missing");
    return kakaoOrderRequestMessage({
      state:
        answer.replacementState ??
        (answer.outcome === "card_expired" ? "expired" : answer.outcome === "card_stale" ? "stale" : "normal"),
      card: answer.card,
      ...answer.card.orderRequest,
    });
  }
  if (answer.replacementState !== undefined && answer.card !== undefined && answer.firstResult !== undefined)
    return template([
      answer.replacementState === "expired"
        ? "시간이 지났어요. 새 카드에서 눌러 주세요"
        : "내용이 바뀌었어요. 새 카드에서 눌러 주세요",
      answer.card,
    ]);
  if (answer.firstResult?.outcome === "photo_consent_saved") return template([answer.firstResult.text]);
  return template([
    answer.text,
    ...(answer.firstResult === undefined ? [] : [answer.firstResult.text]),
    ...(answer.card === undefined ? [] : [answer.card]),
  ]);
}
export function kakaoOrderRequestMessage(view: KakaoOrderRequestView): OrderMessage {
  switch (view.state) {
    case "normal":
    case "stale":
    case "expired": {
      if ("currentStatus" in view) return template([`지금은 할 수 없어요: ${validText(view.currentStatus, 100)}`]);
      return template(kakaoOrderRequestContents(view));
    }
    case "allergy":
      return { version: "2.0", template: { outputs: [kakaoAllergyCardOutput(view)] } };
    case "orderer": {
      const output = inputCardOutput(
        "주문자 정보",
        view.invalid ? "이름은 1~30자, 연락처는 숫자와 '-'로 8~14자로 넣어 주세요" : "픽업과 급한 연락에 써요",
        [inputButton("이름·연락처 넣기", view.blockId, view.cardKey, "confirm")],
      );
      return {
        version: "2.0",
        template: { outputs: [...(view.afterAllergyDeclined ? kakaoMessageOutputs([ALLERGY_DECLINED]) : []), output] },
      };
    }
    case "day-full": {
      const days = view.suggestedDays;
      if (days.length > 3 || new Set(days).size !== days.length) throw new RangeError("invalid nearby days");
      const quickReplies = days.map((day) => {
        if (
          !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
          !Number.isFinite(Date.parse(`${day}T00:00:00Z`)) ||
          new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day
        )
          throw new RangeError("invalid nearby day");
        return {
          label: `${Number(day.slice(5, 7))}월 ${Number(day.slice(8))}일`,
          action: "message" as const,
          messageText: day,
        };
      });
      const body = template([
        days.length
          ? "그 사이 그날이 다 찼어요. 이날은 어떠세요?"
          : "가까운 날에 자리가 없어요. 사장님께 확인을 요청할 수 있어요",
      ]);
      return { ...body, template: { ...body.template, quickReplies } };
    }
    case "permission":
      return template([
        view.reason === "card_not_yours"
          ? NOT_YOURS.text
          : `아직 상담을 받지 않아요. 가게로 연락해 주세요: ${validText(view.contactPhone, 40)}`,
      ]);
    case "error":
      return template([view.reason === "retry_needed" ? RETRY_NEEDED.text : "잠시 뒤 다시 말씀해 주세요"]);
    case "done": {
      if (view.kind === "declined") return template(["알겠어요. 더 궁금한 것이 있으면 말씀해 주세요"]);
      if (view.kind === "order-limit") return template(["사장님이 확인한 뒤 알려 드릴게요"]);
      if (view.kind === "used") return kakaoConfirmAnswerMessage(view.firstResult);
      if (!/^[0-9A-Z]{6,8}$/.test(view.orderNo)) throw new RangeError("invalid display order number");
      const result = `주문을 요청했어요(주문번호 ${view.orderNo}). ${view.kind === "standard" ? "결제가 확인되면 확정돼요" : "사장님이 보고 알려 드릴게요"}${view.isFriend ? "" : ". 채널을 추가하시면 답을 바로 받아 보실 수 있어요"}`;
      if (view.kind === "standard" && view.payment.length === 0) throw new RangeError("payment presentation missing");
      return template([result, ...(view.kind === "standard" ? view.payment : [])]);
    }
  }
}
