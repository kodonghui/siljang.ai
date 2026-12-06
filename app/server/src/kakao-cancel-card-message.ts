import { kakaoChannelIdentifierError } from "./kakao-channel-input";
import { normalizeLineBreaks } from "./line-breaks";
import { toShopLocal } from "./time";

/** 표시 자료는 서버가 계산한 환불만 받는다. null은 받은 금액도 확인 요청도 없는 주문이다. */
export interface KakaoCancelCard {
  readonly orderNo: string;
  readonly pickupAt: string;
  readonly timeZone: string;
  readonly expiresAt: string;
  readonly refund: {
    readonly amount: number;
    readonly clauseTitles: readonly string[];
    readonly ifConfirmed: boolean;
  } | null;
  readonly cardKey: string;
  readonly blockId: string;
}
export type KakaoCancelCardView =
  | ({ readonly state: "normal" | "stale" | "expired" } & KakaoCancelCard)
  | { readonly state: "stale"; readonly currentStatus: string }
  | { readonly state: "done"; readonly outcome: "paid" | "unpaid" | "declined" }
  | { readonly state: "permission"; readonly reason: "card_not_yours" }
  | { readonly state: "permission"; readonly reason: "not_accepting"; readonly contactPhone: string }
  | { readonly state: "error"; readonly reason: "retry_needed" | "server_error" };
type Output =
  | { readonly simpleText: { readonly text: string } }
  | {
      readonly textCard: {
        readonly title: string;
        readonly description: string;
        readonly buttons: readonly {
          readonly label: string;
          readonly action: "block";
          readonly blockId: string;
          readonly extra: { readonly cardKey: string; readonly choice: "confirm" | "decline" };
        }[];
      };
    };
function text(value: string, max: number): string {
  if (typeof value !== "string") throw new RangeError("invalid cancellation text");
  const normalized = normalizeLineBreaks(value);
  if (!normalized.trim() || normalized.includes("\0") || [...normalized].length > max)
    throw new RangeError("invalid cancellation text");
  return normalized;
}
function body(outputs: readonly Output[]) {
  if (outputs.length < 1 || outputs.length > 3) throw new RangeError("invalid cancellation outputs");
  return { version: "2.0" as const, template: { outputs } };
}
function simple(value: string): Output {
  return { simpleText: { text: text(value, 1000) } };
}
export function kakaoCancelCardMessage(view: KakaoCancelCardView) {
  if (!view || typeof view !== "object") throw new RangeError("invalid cancellation view");
  if (view.state === "done") {
    const result = {
      paid: "주문을 취소했어요. 환불은 사장님이 정한 뒤 알려 드려요",
      unpaid: "주문을 취소했어요",
      declined: "알겠어요. 더 궁금한 것이 있으면 말씀해 주세요",
    }[view.outcome];
    if (!result) throw new RangeError("invalid cancellation outcome");
    return body([simple(result)]);
  }
  if (view.state === "permission") {
    if (view.reason === "card_not_yours") return body([simple("이 버튼은 카드를 받은 분만 누를 수 있어요")]);
    if (view.reason === "not_accepting")
      return body([simple(`아직 상담을 받지 않아요. 가게로 연락해 주세요: ${text(view.contactPhone, 40)}`)]);
    throw new RangeError("invalid cancellation permission");
  }
  if (view.state === "error") {
    if (view.reason !== "retry_needed" && view.reason !== "server_error")
      throw new RangeError("invalid cancellation error");
    return body([simple(view.reason === "retry_needed" ? "다시 눌러 주세요" : "잠시 뒤 다시 말씀해 주세요")]);
  }
  if ("currentStatus" in view) {
    if (view.state !== "stale") throw new RangeError("invalid cancellation status");
    return body([simple(`지금은 할 수 없어요: ${text(view.currentStatus, 100)}`)]);
  }
  if (
    !["normal", "stale", "expired"].includes(view.state) ||
    !/^[0-9A-Z]{6,8}$/.test(view.orderNo) ||
    !Number.isFinite(Date.parse(view.pickupAt)) ||
    !Number.isFinite(Date.parse(view.expiresAt)) ||
    !/^[A-Za-z0-9_-]{16,64}$/.test(view.cardKey) ||
    kakaoChannelIdentifierError(view.blockId, 200) !== null
  )
    throw new RangeError("invalid cancellation card");
  const pickup = toShopLocal(new Date(view.pickupAt), view.timeZone),
    until = toShopLocal(new Date(view.expiresAt), view.timeZone).time;
  const heading = `주문번호 ${view.orderNo}\n${pickup.date} ${pickup.time} 픽업`,
    deadline = `${until}까지 눌러 주세요`;
  let refundText = "결제 전이라 환불할 금액이 없어요";
  if (view.refund !== null) {
    if (
      !Number.isSafeInteger(view.refund.amount) ||
      view.refund.amount < 0 ||
      view.refund.amount > 100000000 ||
      !Array.isArray(view.refund.clauseTitles) ||
      view.refund.clauseTitles.length < 1 ||
      view.refund.clauseTitles.length > 10 ||
      typeof view.refund.ifConfirmed !== "boolean"
    )
      throw new RangeError("invalid cancellation refund");
    const titles = view.refund.clauseTitles.map((title) => text(title, 60)).join(", ");
    refundText = `${view.refund.ifConfirmed ? "들어온 것이 확인되면 " : ""}지금 취소하면 환불 ${view.refund.amount.toLocaleString("ko-KR")}원(${titles})`;
  }
  const notice =
    view.state === "stale"
      ? "내용이 바뀌었어요. 새 카드를 확인해 주세요"
      : view.state === "expired"
        ? "시간이 지나 새 카드를 보내 드려요"
        : "";
  const content = [notice, heading, refundText, deadline].filter(Boolean).join("\n"),
    title = "주문 취소";
  const compact = [...title, ...content].length <= 400;
  const action: Output = {
    textCard: {
      title,
      description: compact ? content : `${heading}\n${deadline}`,
      buttons: (["confirm", "decline"] as const).map((choice) => ({
        label: choice === "confirm" ? "주문 취소하기" : "취소 안 함",
        action: "block",
        blockId: view.blockId,
        extra: { cardKey: view.cardKey, choice },
      })),
    },
  };
  return body(compact ? [action] : [simple([notice, refundText].filter(Boolean).join("\n")), action]);
}
