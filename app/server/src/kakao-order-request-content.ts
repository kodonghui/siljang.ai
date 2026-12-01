/** 실제 전달과 순수 표시가 함께 쓰는 규정/요약 묶음. DB·발신·AI를 호출하지 않는다. */
import type { ConfirmCardView } from "./confirm-card-store";
import { operatingRulesCardTexts } from "./operating-rules-card";
import type { ClauseInput } from "./operating-rules-input";

export interface KakaoOrderPolicy {
  readonly version: number;
  readonly clauses: readonly {
    readonly key?: ClauseInput["key"];
    readonly position?: number;
    readonly title: string;
    readonly condition: string;
    readonly effect: string;
  }[];
}
export interface KakaoOrderCardContext {
  readonly policy: KakaoOrderPolicy;
  readonly quoteId: string;
  readonly isFriend: boolean;
  readonly afterAllergyDeclined?: boolean;
  readonly state?: KakaoOrderCardState;
}
export type KakaoOrderCardState = "normal" | "stale" | "expired";
export const ORDER_REQUEST_TITLE = "주문 요청 확인";
export const ORDER_REQUEST_CARD_LIMIT = 400;
export const ALLERGY_DECLINED = "알겠어요. 알레르기는 묻지 않고 빼야 할 재료만으로 주문을 이어갈게요";
export const ORDERER_INFO_CONTINUE =
  "금액을 확인했어요. 주문을 이어가려면 주문자 정보 단계가 필요해요. 채널에서 사장님께 문의해 주세요.";
const RECOMMEND = "채널을 추가하면 결제 안내와 사장님 답을 바로 받아요";
export function kakaoOrderTerms(policy: KakaoOrderPolicy): readonly string[] {
  if (
    !Number.isSafeInteger(policy.version) ||
    policy.version < 1 ||
    !Array.isArray(policy.clauses) ||
    policy.clauses.length < 1
  )
    throw new RangeError("invalid order policy");
  const clauses = policy.clauses.map((c, i) => {
    for (const value of [c.title, c.condition, c.effect])
      if (typeof value !== "string" || [...value].length < 1 || [...value].length > 1000 || value.includes("\0"))
        throw new RangeError("invalid order policy text");
    return {
      key: c.key ?? "custom",
      position: c.position ?? i,
      title: c.title,
      conditionText: c.condition,
      effectText: c.effect,
    };
  });
  return operatingRulesCardTexts(clauses, policy.version);
}
export function kakaoOrderDescription(
  summary: string,
  state?: KakaoOrderCardState,
  afterAllergyDeclined?: boolean,
): string {
  const notice =
    state === "stale"
      ? "내용이 바뀌었어요. 새 카드를 확인해 주세요"
      : state === "expired"
        ? "시간이 지나 새 카드를 보내 드려요"
        : "";
  return `${afterAllergyDeclined ? `${ALLERGY_DECLINED}\n` : ""}${notice ? `${notice}\n` : ""}${summary}`;
}
export function kakaoOrderRequestContents(input: {
  readonly card: ConfirmCardView;
  readonly policy: KakaoOrderPolicy;
  readonly isFriend: boolean;
  readonly state?: KakaoOrderCardState;
  readonly afterAllergyDeclined?: boolean;
}): readonly (string | ConfirmCardView)[] {
  let description = kakaoOrderDescription(input.card.description, input.state, input.afterAllergyDeclined);
  const title = ORDER_REQUEST_TITLE;
  if (!input.isFriend && [...title, ...description, ...RECOMMEND].length + 1 <= ORDER_REQUEST_CARD_LIMIT)
    description += `\n${RECOMMEND}`;
  // 내부 kind/견적 ID/규정 문맥은 다시 펼치거나 SDK에 노출하지 않는다.
  const card: ConfirmCardView = {
    title,
    description,
    confirmLabel: "규정에 동의하고 주문 요청",
    blockId: input.card.blockId,
    cardKey: input.card.cardKey,
  };
  return [...kakaoOrderTerms(input.policy), card];
}
