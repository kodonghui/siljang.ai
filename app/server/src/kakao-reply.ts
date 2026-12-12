import type { AiFailure } from "./ai-model";
import { KAKAO_CONSULTATION_UNAVAILABLE_TEXT } from "./kakao-callback";
import { KAKAO_CONSULTATION_TEXT, kakaoConsultationMessage } from "./kakao-consultation-message";
import type { KakaoMessageContent } from "./kakao-message-content";
import { KAKAO_PHOTO_TEXT, type KakaoPhotoOutcome } from "./kakao-photo-context";
import { KAKAO_REVIEW_TEXT, kakaoReviewMessage } from "./kakao-review-message";
import type { ShopRequest } from "./routes";

/** TASK-028의 API-070 고정 결과. AI 처리와 에스컬레이션은 각 처리기가 끝낸 뒤 이 응답을 사용한다. */
export const KAKAO_COMMON_OUTCOMES = [
  "callback_pending",
  "ai_unavailable",
  "ai_timeout",
  "ai_key_missing",
  "ai_limit_reached",
  "ai_cost_limit_reached",
  "unsupported_message",
  "rate_limited",
  "duplicate",
  "not_accepting",
  "server_error",
] as const;
type Outcome =
  | (typeof KAKAO_COMMON_OUTCOMES)[number]
  | KakaoPhotoOutcome
  | "notice_gone"
  | "handed_over"
  | "masking_failed"
  | "review_saved"
  | "review_not_allowed"
  | "review_invalid";
type TextOutcome = Exclude<Outcome, "callback_pending" | "duplicate">;
export const KAKAO_HANDOFF_TEXT = KAKAO_CONSULTATION_TEXT.handoff;
const TEXT: Readonly<Record<TextOutcome, string>> = {
  ...KAKAO_PHOTO_TEXT,
  ...KAKAO_REVIEW_TEXT,
  handed_over: KAKAO_HANDOFF_TEXT,
  masking_failed: KAKAO_HANDOFF_TEXT,
  ai_unavailable: KAKAO_HANDOFF_TEXT,
  ai_timeout: KAKAO_HANDOFF_TEXT,
  ai_key_missing: KAKAO_HANDOFF_TEXT,
  ai_limit_reached: KAKAO_HANDOFF_TEXT,
  ai_cost_limit_reached: KAKAO_HANDOFF_TEXT,
  not_accepting: KAKAO_CONSULTATION_UNAVAILABLE_TEXT,
  unsupported_message: "글이나 사진으로 말씀해 주세요",
  rate_limited: "잠시 뒤 다시 말씀해 주세요",
  server_error: "잠시 뒤 다시 말씀해 주세요",
  notice_gone: "지금은 전할 안내가 없어요",
};
const AI_FAILURE_OUTCOMES = {
  timeout: "ai_timeout",
  unavailable: "ai_unavailable",
  key_missing: "ai_key_missing",
  limit_reached: "ai_limit_reached",
} as const satisfies Record<Exclude<AiFailure, "schema_invalid">, Outcome>;

/** 출력 검증 실패는 TASK-069의 ai_output_rejected이며 호출 실패와 구분한다. */
export function kakaoAiFailureOutcome(failure: Exclude<AiFailure, "schema_invalid">) {
  if (!Object.hasOwn(AI_FAILURE_OUTCOMES, failure)) throw new Error("unsupported model failure");
  return AI_FAILURE_OUTCOMES[failure];
}

export function kakaoReply(
  r: Pick<ShopRequest, "json">,
  outcome: Outcome,
  options: {
    readonly silent?: boolean;
    readonly contactPhone?: string | undefined;
    readonly previous?: readonly KakaoMessageContent[];
    readonly handoffText?: string;
    /** API-072는 반복 요청에도 처음의 감사 답을 보낸다. API-070의 빈 출력과 구분한다. */
    readonly repeatReview?: boolean;
    /** 사진 후기의 반복은 저장한 첫 실패도 그대로 전하며, 진행 중에는 저장됐다고 말하지 않는다. */
    readonly repeatReviewText?: string;
  } = {},
): Response {
  const skillOutcome =
    outcome === "issue_photo_full" || outcome === "issue_photo_order_needed"
      ? "photo_rejected"
      : outcome === "issue_photo_retry"
        ? "photo_download_failed"
        : outcome;
  const headers = { "Siljang-Outcome": skillOutcome, "Cache-Control": "no-store" };
  if (outcome === "callback_pending") {
    return r.json(kakaoConsultationMessage({ state: "loading" }), 200, headers);
  }
  if ((options.previous?.length ?? 0) === 0) {
    if (outcome === "review_saved") return r.json(kakaoReviewMessage({ state: "done" }), 200, headers);
    if (outcome === "review_not_allowed")
      return r.json(kakaoReviewMessage({ state: "permission", reason: outcome }), 200, headers);
    if (outcome === "review_invalid")
      return r.json(kakaoReviewMessage({ state: "error", reason: outcome }), 200, headers);
    if (outcome === "duplicate" && options.repeatReview)
      return r.json(
        kakaoReviewMessage({
          state: "done",
          ...(options.repeatReviewText === undefined ? {} : { firstResultText: options.repeatReviewText }),
        }),
        200,
        headers,
      );
  }
  const contents: KakaoMessageContent[] = [];
  if (outcome === "duplicate" && options.repeatReview) contents.push(options.repeatReviewText ?? TEXT.review_saved);
  if (outcome !== "duplicate" && !(outcome === "rate_limited" && options.silent)) {
    const previous = options.previous ?? [];
    if (previous.length > 2) throw new RangeError("invalid deferred Kakao replies");
    contents.push(...previous);
    const text =
      outcome === "not_accepting" && options.contactPhone !== undefined
        ? `${TEXT.not_accepting}. 가게로 연락해 주세요: ${options.contactPhone}`
        : (options.handoffText ?? TEXT[outcome]);
    contents.push(text);
  }
  return r.json(kakaoConsultationMessage({ state: "normal", contents, silent: contents.length === 0 }), 200, headers);
}
