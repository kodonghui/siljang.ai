import type { AiTurnOutput } from "./ai-turn-output";
import { closedDayNoticeTrace, type PickupAvailability, readPickupAvailability } from "./booking-capacity";
import { calendarDate, isoWeekday, shiftDate } from "./calendar-input";
import {
  missingOrderFields,
  ORDER_FIELD_LABELS,
  type OrderField,
  readConsultationDraft,
  screenConsultationPatch,
  updateConsultationDraft,
} from "./kakao-consultation-draft";
import {
  calendarQuestionOnly,
  consultationIntent,
  consultationQuestion,
  inferredHandoff,
  ordinaryQuestion,
  parkingQuestion,
} from "./kakao-consultation-guard";
import { KAKAO_CONSULTATION_TEXT, kakaoQuoteText } from "./kakao-consultation-message";
import { type KakaoHandoffReason, recordKakaoHandoff } from "./kakao-handoff";
import { requireShownQuoteIsCurrentAndAccepted } from "./quote-acceptance";
import { customerQuote, quoteDraftInTransaction } from "./quotes";
import { type ShopDb, withShopSavepoint } from "./shop-scope";
import { toShopLocal } from "./time";

export interface ConsultationTurnInput {
  readonly messageId: string;
  readonly consultationId: string;
  readonly sourceText: string;
  readonly sourceAt: Date;
  readonly now: Date;
}
interface TurnText {
  readonly text: string;
  readonly trace?: string;
  readonly author?: "ai";
  readonly askWithoutDraft?: true;
  readonly askedFields?: readonly OrderField[];
  readonly overlongRuleFallback?: string;
  readonly outcome?: "handed_over" | "answered";
}
export type ConsultationDecision =
  | TurnText
  | { readonly next: "model_reply" }
  | {
      readonly next: "allergy" | "orderer" | "order_card";
      readonly draftId: string;
      readonly quoteId: string;
      readonly acceptedQuoteId: string;
    };

const HANDOFF_REASONS = new Set<KakaoHandoffReason>([
  "edibility",
  "cannot_answer",
  "legal_medical",
  "customer_request",
  "pre_receipt_issue",
]);
const MAX_RULE_REPLY_LENGTH = 900;
const QUOTE_ACCEPTANCE = /^(?:네[, ]*)?(?:이 금액으로 (?:주문할게요|진행해\s?주세요)|(?:견적|금액) 확인했어요)[.! ]*$/u;
export function explicitQuoteAcceptance(source: string): boolean {
  return QUOTE_ACCEPTANCE.test(source.trim());
}

function requestedDay(output: AiTurnOutput): string | undefined {
  const value = output.handoff?.requested_day ?? output.draft_patch?.pickup_day ?? output.quote_request?.pickup_day;
  return typeof value === "string" ? value : undefined;
}
function quoteSelection(output: AiTurnOutput) {
  const request = output.quote_request;
  if (request === undefined) return undefined;
  const { size, flavor, design, design_option, extras } = request;
  return {
    ...(typeof size === "string" ? { size } : {}),
    ...(typeof flavor === "string" ? { flavor } : {}),
    ...(typeof design === "string" ? { catalogDesign: design } : {}),
    ...(typeof design_option === "string" ? { design: design_option } : {}),
    ...(Array.isArray(extras) ? { extras: extras as string[] } : {}),
  };
}
/** 모델 견적 제안의 필드 이름만 남긴다. 입력 값이나 손님 글은 로그에 넣지 않는다. */
function quoteFieldNames(output: AiTurnOutput): readonly string[] {
  const request = output.quote_request ?? {};
  return ["size", "flavor", "design", "design_option", "extras", "pickup_day"].filter((name) =>
    Object.hasOwn(request, name),
  );
}

/** 빈 추가 옵션 자리표는 날짜 조회만 요청한 경우 가격 요청으로 취급하지 않는다. */
function hasPriceOptions(output: AiTurnOutput): boolean {
  return Object.entries(quoteSelection(output) ?? {}).some(
    ([key, value]) => key !== "extras" || (Array.isArray(value) && value.length > 0),
  );
}

/**
 * 일반 문의·복합 건강 질문의 모델 인계를 건너뛰지 않도록 명시적인 주문 문장만 인정한다.
 * 날짜·옵션 허용 목록과 현재 도안, 별도로 표시한 단순 주문 항목만으로 이뤄진 경우다.
 */
async function explicitOrderOnly(
  db: ShopDb,
  source: string,
): Promise<{ design?: string; sourceFields?: Readonly<Record<string, unknown>> } | undefined> {
  if (inferredHandoff(source) !== undefined || consultationQuestion(source) !== undefined || /[?？\n]/u.test(source))
    return undefined;
  const [sentence, ...details] = source
    .normalize("NFKC")
    .trim()
    .split(/[.。]/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (sentence === undefined || !/케이크\s+주문(?:할게요|하겠습니다)$/u.test(sentence)) return undefined;
  const detailFields: Record<string, unknown> = {};
  for (const detail of details.flatMap((part) => part.split(",")).map((part) => part.trim())) {
    const lettering = /^문구(?:는|를)?\s+((?:생일\s*)?축하(?:해|해요|합니다)?|없음|없어요)$/u.exec(detail)?.[1];
    const colors =
      /^색(?:은|을)?\s+((?:분홍|핑크|빨강|빨간|파랑|파란|노랑|노란|보라|하양|흰|검정|검은|초록)(?:색)?)$/u.exec(
        detail,
      )?.[1];
    const noExclusions = /^뺄\s*재료(?:는|를)?\s*없(?:음|어요|습니다)$/u.test(detail);
    if (lettering !== undefined && detailFields.lettering === undefined)
      detailFields.lettering = lettering.startsWith("없") ? "없음" : lettering;
    else if (colors !== undefined && detailFields.colors === undefined) detailFields.colors = colors;
    else if (noExclusions && detailFields.excluded_ingredients === undefined)
      detailFields.excluded_ingredients = "없음";
    else return undefined;
  }
  // 연·월·일과 오전/오후 시각을 모두 명시한 픽업 문장만 서버가 직접 읽는다. 연도를 추측하지 않는다.
  const pickup =
    /^(\d{4})년\s+(\d{1,2})월\s+(\d{1,2})일\s+(오전|오후)\s+(\d{1,2})시(?:\s*(\d{1,2})분)?\s+픽업(?:,?\s+)/u.exec(
      sentence,
    );
  const sourceFields = pickup === null ? undefined : { ...detailFields };
  if (pickup !== null && sourceFields !== undefined) {
    const day = `${pickup[1]}-${String(pickup[2]).padStart(2, "0")}-${String(pickup[3]).padStart(2, "0")}`;
    try {
      sourceFields.pickup_day = calendarDate(day, "/pickupDay");
    } catch {
      // 잘못된 날짜는 저장하지 않고 다시 묻는다.
    }
    const hour = Number(pickup[5]);
    const minute = Number(pickup[6] ?? "0");
    if (sourceFields.pickup_day !== undefined && hour >= 1 && hour <= 12 && minute >= 0 && minute <= 59) {
      const hours = (hour % 12) + (pickup[4] === "오후" ? 12 : 0);
      sourceFields.pickup_time = `${String(hours).padStart(2, "0")}:${String(minute).padStart(2, "0")}`;
    }
  }
  const designs = await db.run<{ name: string }>(
    `SELECT d.name FROM designs d JOIN price_lists p ON p.shop_id=d.shop_id AND p.id=d.price_list_id
     WHERE d.shop_id=$1 AND p.superseded_at IS NULL ORDER BY length(d.name) DESC`,
  );
  let order = (pickup === null ? sentence : sentence.replace(/^\d{4}년\s+/u, ""))
    .replace(/,/gu, " ")
    .replace(/(?:^|\s)(\d{1,2})\/(\d{1,2})(?=\s|$)/gu, " $1월 $2일");
  let design: string | undefined;
  for (const { name } of designs.rows) {
    // 등록 도안 이름 전체만 분리한다.
    if (name && order.includes(` ${name} 케이크`)) {
      design = name;
      order = order.replace(` ${name} 케이크`, " 케이크");
      break;
    }
  }
  return calendarQuestionOnly(order)
    ? { ...(design === undefined ? {} : { design }), ...(sourceFields === undefined ? {} : { sourceFields }) }
    : undefined;
}

/** 이번 차례의 가격표 이름을 확인하고 부정·비교 표현을 분리한다. */
async function namedQuoteOptions(db: ShopDb, source: string) {
  const intent = consultationIntent(source);
  const question = consultationQuestion(source);
  const scheduleOnly = question === "day" && calendarQuestionOnly(source);
  const explicitOrder = await explicitOrderOnly(db, source);
  const checkProduct = scheduleOnly || explicitOrder !== undefined;
  const useNamed = question === "quote" || checkProduct;
  const options = await db.run<{ id: string; option_group: string; name: string }>(
    `SELECT o.id,o.option_group,o.name FROM price_options o JOIN price_lists p ON p.shop_id=o.shop_id AND p.id=o.price_list_id
      WHERE o.shop_id=$1 AND p.superseded_at IS NULL AND o.option_group IN ('size','flavor') ORDER BY o.position,o.id`,
  );
  const matched = options.rows.flatMap((option) => {
    if (!option.name.trim()) return [];
    const token = option.option_group === "size" ? /^(\d+호)(?!\d)/u.exec(option.name)?.[1] : undefined;
    const text = intent.includes(option.name) ? option.name : (token ?? option.name);
    const index = intent.indexOf(text);
    if (index < 0) return [];
    const before = intent[index - 1] ?? "";
    const after = intent[index + text.length] ?? "";
    if (option.option_group === "flavor" && /[가-힣a-zA-Z0-9]/u.test(before)) return [];
    if (option.option_group === "size" && (/\d/u.test(before) || /[\d점선실기]/u.test(after))) return [];
    return [{ ...option, end: index + text.length }];
  });
  const excluded = matched.filter((option) => {
    const suffix = intent.slice(option.end);
    return /^(?:은|는|이|가|을|를|은요)?\s*(?:빼고|빼줘|없이|대신|말고|아닌|아니|제외|싫)/u.test(suffix);
  });
  const select = (group: string) => {
    const found = matched.filter((option) => option.option_group === group && !excluded.includes(option));
    return found.length === 1 ? found[0]?.name : undefined;
  };
  const size = select("size"),
    flavor = select("flavor");
  const comparison =
    /(?:중\s*(?:뭐|어느|무엇)|비교|뭐가\s*나)/u.test(intent) ||
    matched.some((option) => /^(?:이면|라면|면)\s*(?:얼마|가격|견적)/u.test(intent.slice(option.end))) ||
    ["size", "flavor"].some(
      (group) => matched.filter((option) => option.option_group === group && !excluded.includes(option)).length > 1,
    );
  const sizeTokens = [...intent.matchAll(/(?:^|[^\d])(\d{1,2}호)(?![\d점선실기])/gu)].map((match) => match[1]);
  const sizeOptions = options.rows.filter((option) => option.option_group === "size");
  const missingSize =
    sizeTokens.length === 1 &&
    !/말고|아니|제외|대신|비교|빼|없이|취소|변경/u.test(intent) &&
    sizeOptions.length > 0 &&
    sizeOptions.every((option) => /^\d+호(?:$|[\s(])/u.test(option.name)) &&
    !sizeOptions.some(
      (option) =>
        option.name === sizeTokens[0] ||
        option.name.startsWith(`${sizeTokens[0]}(`) ||
        option.name.startsWith(`${sizeTokens[0]} `),
    )
      ? { name: sizeTokens[0], choices: sizeOptions.map((option) => option.name) }
      : undefined;
  // 인용한 이름만 정확한 이름으로 취급한다. 별칭인지 알 수 없는 표현은 기존 인계 경로로 둔다.
  const flavorMatch = /맛(?:은|을|이|으로)?\s*["“「]([^"”」]{1,30})["”」]/u.exec(source.normalize("NFKC"));
  const flavorOptions = options.rows.filter((option) => option.option_group === "flavor");
  // 순수 일정 문장의 명시적인 맛 토큰은 가격표에서 실제로 확인한다. 알 수 없는 별칭으로 바꾸지 않는다.
  const explicitFlavors = checkProduct
    ? [
        ...new Set(
          [
            ...intent.matchAll(
              /(?:^|\s)(초코|생크림|딸기|바닐라)(?:가능한가요|가능할까요|가능해요|할게요|할까요|인가요|해요|되나요|돼요|은|는|이|가|을|를|으로|로|만|요|이요)?(?=\s|[.!?？]|$)/gu,
            ),
          ].map((match) => match[1]),
        ),
      ]
    : [];
  const unknownFlavor = explicitFlavors.find((name) => !flavorOptions.some((option) => option.name === name));
  const flavorName = flavorMatch?.[1]?.trim();
  const chosenIds = (
    [
      ["size", size],
      ["flavor", flavor],
    ] as const
  ).flatMap(([group, name]) =>
    name === undefined
      ? []
      : matched
          .filter((option) => option.option_group === group && option.name === name && !excluded.includes(option))
          .map((option) => option.id),
  );
  const incompatible =
    checkProduct &&
    chosenIds.length === 2 &&
    (
      await db.run(
        `SELECT r.id FROM price_option_rules r JOIN price_lists p ON p.shop_id=r.shop_id AND p.id=r.price_list_id
       WHERE r.shop_id=$1 AND p.superseded_at IS NULL AND r.rule_kind='exclude'
         AND r.option_a_id=ANY($2::uuid[]) AND r.option_b_id=ANY($2::uuid[]) LIMIT 1`,
        [chosenIds],
      )
    ).rowCount !== 0;
  const missingFlavor =
    flavorName &&
    flavorOptions.length &&
    !/말고|아니|제외|대신|비교|빼|없이|취소|변경/u.test(intent) &&
    !flavorOptions.some((option) => option.name.includes(flavorName) || flavorName.includes(option.name))
      ? { name: flavorName, choices: flavorOptions.map((option) => option.name) }
      : undefined;
  const unverifiedProduct =
    checkProduct &&
    ((sizeTokens.length > 0 && size === undefined) ||
      new Set(sizeTokens).size > 1 ||
      explicitFlavors.length > 1 ||
      (explicitFlavors.length > 0 && flavor === undefined) ||
      unknownFlavor !== undefined ||
      comparison ||
      incompatible);
  return {
    missingSize,
    missingFlavor,
    unverifiedProduct,
    explicitOrder,
    named: useNamed ? { ...(size === undefined ? {} : { size }), ...(flavor === undefined ? {} : { flavor }) } : {},
    excluded: new Set(excluded.map((option) => option.name)),
    blockedSize:
      excluded.some((option) => option.option_group === "size") ||
      matched.filter((option) => option.option_group === "size" && !excluded.includes(option)).length > 1,
    blockedFlavor: excluded.some((option) => option.option_group === "flavor"),
    comparison,
    matchedSize: useNamed && matched.some((option) => option.option_group === "size"),
  };
}

/** 일부 인자만 제안했어도 명시된 등록 옵션과 충돌하지 않는 주문은 서버가 누락 항목을 물을 수 있다. */
function recoverExplicitOrder(context: Awaited<ReturnType<typeof namedQuoteOptions>>, output: AiTurnOutput): boolean {
  if (
    context.explicitOrder === undefined ||
    context.comparison ||
    context.unverifiedProduct ||
    context.named.size === undefined ||
    context.named.flavor === undefined ||
    output.handoff !== undefined ||
    (output.card !== undefined && output.card.kind !== "order_request")
  )
    return false;
  // 정확히 읽은 전체 주문은 모델이 비운 필드나 다른 값으로 바꾸지 않는다.
  if (context.explicitOrder.sourceFields !== undefined) return true;
  if (output.card !== undefined || (output.quote_request === undefined && output.reply !== "")) return false;
  for (const proposal of [output.draft_patch, output.quote_request]) {
    if (proposal === undefined) continue;
    const sizeToken = /^(\d+호)(?!\d)/u.exec(context.named.size)?.[1];
    if (proposal.size !== undefined && proposal.size !== context.named.size && proposal.size !== sizeToken)
      return false;
    if (proposal.flavor !== undefined && proposal.flavor !== context.named.flavor) return false;
    if (
      proposal.design_option !== undefined ||
      (proposal.design !== undefined && proposal.design !== context.explicitOrder.design)
    )
      return false;
    if (Array.isArray(proposal.extras) && proposal.extras.length > 0) return false;
  }
  return true;
}

/** 빈 제안 또는 확인 문장만 돌아와도 정확한 전체 주문은 서버에서 처리한다. */
export async function recoverOrderReply(db: ShopDb, source: string, output: AiTurnOutput): Promise<boolean> {
  if (
    output.handoff !== undefined ||
    output.card !== undefined ||
    output.quote_request !== undefined ||
    !/케이크\s+주문(?:할게요|하겠습니다)/u.test(source)
  )
    return false;
  return recoverExplicitOrder(await namedQuoteOptions(db, source), output);
}

/** 이미 있던 초안의 항목을 새 전체 주문의 날짜·시간·문구로 대신하지 않는다. */
function missingRecoveredOrderFields(
  current: Awaited<ReturnType<typeof readConsultationDraft>>,
  patch: Readonly<Record<string, unknown>>,
  saved: Awaited<ReturnType<typeof readConsultationDraft>>,
): OrderField[] {
  const missing = missingOrderFields(saved);
  if (current !== undefined) {
    for (const field of ["pickup_day", "pickup_time", "lettering", "excluded_ingredients"] as const)
      if (patch[field] === undefined && !missing.includes(field)) missing.push(field);
  }
  return missing;
}

function quoteInputs(
  context: Awaited<ReturnType<typeof namedQuoteOptions>>,
  output: AiTurnOutput,
  draft: Awaited<ReturnType<typeof readConsultationDraft>>,
) {
  // 정확한 날짜·상세가 있는 전체 주문에는 모델 추측 대신 손님이 명시한 값만 넣는다.
  const recoverOrder = recoverExplicitOrder(context, output);
  const sourceFields = recoverOrder ? context.explicitOrder?.sourceFields : undefined;
  const patch = { ...(sourceFields ?? (context.comparison ? undefined : output.draft_patch)) };
  if (recoverOrder) {
    if (
      sourceFields === undefined &&
      patch.pickup_day === undefined &&
      typeof output.quote_request?.pickup_day === "string"
    )
      patch.pickup_day = output.quote_request.pickup_day;
    if (context.explicitOrder?.design !== undefined && patch.design === undefined)
      patch.design = context.explicitOrder.design;
  }
  const proposed = quoteSelection(output);
  const selection = proposed === undefined ? undefined : { ...context.named, ...proposed };
  if (context.matchedSize) {
    if (context.named.size === undefined) {
      delete patch.size;
      if (selection !== undefined) delete selection.size;
    } else {
      const token = /^(\d+호)(?!\d)/u.exec(context.named.size)?.[1];
      if (patch.size === token) patch.size = context.named.size;
      if (selection !== undefined && selection.size === token) selection.size = context.named.size;
    }
  }
  for (const field of ["size", "flavor"] as const) {
    if (typeof patch[field] === "string" && context.excluded.has(patch[field])) delete patch[field];
    if (selection !== undefined && typeof selection[field] === "string" && context.excluded.has(selection[field]))
      delete selection[field];
    if (context.comparison) delete patch[field];
    else if (
      patch[field] === undefined &&
      (recoverOrder || draft?.[field === "size" ? "size_option_id" : "flavor_option_id"] == null) &&
      context.named[field] !== undefined
    )
      patch[field] = context.named[field];
  }
  return { patch, selection };
}
function dayText(day: PickupAvailability): string {
  return [day.message, ...(day.alternatives.length ? [`가까운 날짜: ${day.alternatives.join(", ")}`] : [])].join("\n");
}
async function timeZone(db: ShopDb): Promise<string> {
  return (await db.found<{ time_zone: string }>("SELECT time_zone FROM shops WHERE id=$1")).time_zone;
}
async function escalate(db: ShopDb, input: ConsultationTurnInput, reason: KakaoHandoffReason): Promise<TurnText> {
  await recordKakaoHandoff(db, input.consultationId, input.messageId, reason, input.now);
  return { text: KAKAO_CONSULTATION_TEXT.handoff, outcome: "handed_over" };
}

async function readShopClause(db: ShopDb, input: ConsultationTurnInput, aiCallId: string): Promise<string | undefined> {
  const question = input.sourceText;
  const rows = await db.run<{
    id: string;
    title: string;
    condition_text: string;
    effect_text: string;
    clause_key: string;
    version: number;
  }>(
    `SELECT c.id,c.title,c.condition_text,c.effect_text,c.clause_key,r.version FROM operating_rules r
      JOIN rule_clauses c ON c.shop_id=$1 AND c.operating_rules_id=r.id
      WHERE r.shop_id=$1 AND r.superseded_at IS NULL ORDER BY c.position`,
  );
  const byTitle = rows.rows.filter((row) =>
    parkingQuestion(question) ? /주차/u.test(row.title) : question.includes(row.title),
  );
  const key = /취소\s*수수료/u.test(question)
    ? "cancellation_fee"
    : /제작\s*전/u.test(question)
      ? "pre_production_cancel"
      : /환불/u.test(question)
        ? "staged_refund"
        : /변경.*(?:기한|마감)/u.test(question)
          ? "change_deadline"
          : undefined;
  const choices = byTitle.length ? byTitle : rows.rows.filter((row) => row.clause_key === key);
  const clause = choices[0];
  if (choices.length !== 1 || clause === undefined) {
    await recordConsultationTool(db, input, aiCallId, "read_clause", undefined, "denied");
    return undefined;
  }
  await recordConsultationTool(db, input, aiCallId, "read_clause", undefined, "ok", clause.id);
  const text = `가게 운영규정 (버전 ${clause.version})\n${clause.title}\n${clause.condition_text}\n${clause.effect_text}`;
  return text.includes("\0") ? undefined : text;
}

function consultationPhotoQuestion(source: string): boolean {
  return (
    consultationQuestion(source) === undefined &&
    /(?:도안|참고|디자인).*사진.{0,12}(?:보내도|보낼\s*수|올려도|첨부해도)/u.test(source)
  );
}

/** 분류하지 못한 가능 문의에 모델이 임의로 내놓은 견적·날짜·카드는 질문을 해결하지 못한다. */
export function unverifiedPossibilityQuestion(source: string): boolean {
  const intent = consultationIntent(source).trim();
  // 앞서 준비한 주문 내용을 가리키는 질문은 기존 주문 카드·서버 견적 검사에서 처리한다.
  if (
    /^(?:이\s*내용으로|이대로|그대로|이걸로)\s*주문(?:할\s*수\s*있나요|해도\s*(?:되나요|될까요|돼요)|\s*가능한가요)[?？.! ]*$/u.test(
      intent,
    )
  )
    return false;
  return (
    consultationQuestion(source) === undefined &&
    !parkingQuestion(source) &&
    !consultationPhotoQuestion(source) &&
    (/(?:가능한가요|가능합니까|가능할까요|가능해요|되나요|될까요|돼요)[?？.! ]*$/u.test(intent) ||
      /(?:장식|토핑|옵션|도안|재료).*(?:있나요|있을까요|할\s*수\s*있습니까)[?？.! ]*$/u.test(intent))
  );
}

/** 도구 인자는 값 대신 종류만 기록하고 미리보기 중 만든 초안은 롤백한다. */
export async function readConsultationTool(
  db: ShopDb,
  input: ConsultationTurnInput,
  output: AiTurnOutput,
  aiCallId: string,
): Promise<{
  availability: PickupAvailability | undefined;
  quote?: unknown;
  missingQuoteFields?: boolean;
  serverAnswered?: true;
}> {
  const day = requestedDay(output);
  const availability = day === undefined ? undefined : await readPickupAvailability(db, day, input.now);
  if (availability !== undefined) await recordConsultationTool(db, input, aiCallId, "check_day", day, "ok");
  const context = await namedQuoteOptions(db, input.sourceText);
  if (context.missingSize !== undefined || context.missingFlavor !== undefined || context.unverifiedProduct)
    return { availability, missingQuoteFields: true };
  const current = await readConsultationDraft(db, input.consultationId);
  const { patch, selection } = quoteInputs(context, output, current);
  const question = consultationQuestion(input.sourceText);
  const isQuote = question === "quote";
  const scheduleOnly = question === "day" && calendarQuestionOnly(input.sourceText) && availability !== undefined;
  const recoverOrder = recoverExplicitOrder(context, output);
  if (scheduleOnly && !hasPriceOptions(output)) return { availability, serverAnswered: true };
  if (selection === undefined || (!isQuote && !recoverOrder && Object.keys(selection).length === 0))
    return { availability };
  const screened = await screenConsultationPatch(db, patch, input.sourceText);
  if (screened.unknownIngredient || screened.healthBlocked) return { availability };
  let quote: unknown;
  let missingQuoteFields = false;
  const discard = new Error("discard quote preview draft");
  try {
    await withShopSavepoint(db, async (tx) => {
      const saved = await updateConsultationDraft(
        tx,
        { ...input, timeZone: await timeZone(tx) },
        screened.patch,
        false,
        true,
      );
      if (
        saved.invalid === undefined &&
        ((recoverOrder && missingRecoveredOrderFields(current, screened.patch, saved.draft).length > 0) ||
          ((isQuote || scheduleOnly) &&
            (((context.blockedSize || saved.draft?.size_option_id == null) && selection.size === undefined) ||
              ((context.blockedFlavor || saved.draft?.flavor_option_id == null) && selection.flavor === undefined))))
      )
        missingQuoteFields = true;
      if (saved.draft !== undefined && !missingQuoteFields) {
        const result = await quoteDraftInTransaction(
          tx,
          {
            draftId: saved.draft.id,
            sourceMessageId: input.messageId,
            now: input.now,
            ...(recoverOrder ? {} : { selection }),
          },
          true,
        );
        if (result.kind === "quoted") quote = { ...customerQuote(result.quote), orderKind: result.quote.orderKind };
      }
      throw discard;
    });
  } catch (error) {
    if (error !== discard) throw error;
  }
  await recordConsultationTool(
    db,
    input,
    aiCallId,
    "quote",
    undefined,
    quote === undefined ? "denied" : "ok",
    undefined,
    quoteFieldNames(output),
  );
  return {
    availability,
    quote,
    missingQuoteFields,
    ...((scheduleOnly || recoverOrder) && quote !== undefined ? { serverAnswered: true as const } : {}),
  };
}

async function recordConsultationTool(
  db: ShopDb,
  input: ConsultationTurnInput,
  aiCallId: string,
  tool: "quote" | "check_day" | "read_clause",
  day: string | undefined,
  result: "ok" | "denied",
  targetId?: string,
  providedFields?: readonly string[],
): Promise<void> {
  await db.run(
    `INSERT INTO ai_tool_calls(shop_id,ai_call_id,consultation_id,tool_name,target_id,args_masked,result,called_at)
     VALUES($1,$2,$3,$4,$5,$6::jsonb,$7,$8)`,
    [
      aiCallId,
      input.consultationId,
      tool,
      targetId ?? null,
      JSON.stringify(providedFields !== undefined ? { providedFields } : day === undefined ? {} : { pickupDay: day }),
      result,
      input.now,
    ],
  );
}

/** 상담 행과 수신 선점을 확인한 트랜잭션에서만 초안·견적·안내를 확정한다. */
export async function prepareConsultationDecision(
  db: ShopDb,
  input: ConsultationTurnInput,
  output: AiTurnOutput,
  aiCallId: string,
): Promise<ConsultationDecision> {
  const decision = await decideConsultation(db, input, output, aiCallId);
  if (!("text" in decision) || decision.outcome === "handed_over" || decision.text === KAKAO_CONSULTATION_TEXT.fixed)
    return decision;
  const draft = await readConsultationDraft(db, input.consultationId);
  const fields =
    draft === undefined && !decision.askWithoutDraft
      ? []
      : missingOrderFields(draft).filter((field) => !decision.askedFields?.includes(field));
  const question = fields.length ? `${fields.map((field) => ORDER_FIELD_LABELS[field]).join(", ")}을 알려 주세요.` : "";
  const text = [decision.text, question].filter(Boolean).join("\n");
  if (decision.overlongRuleFallback !== undefined && [...text].length > MAX_RULE_REPLY_LENGTH) {
    const handoff = await escalate(db, input, "cannot_answer");
    return { ...handoff, text: decision.overlongRuleFallback };
  }
  return { ...decision, text };
}

async function decideConsultation(
  db: ShopDb,
  input: ConsultationTurnInput,
  output: AiTurnOutput,
  aiCallId: string,
): Promise<ConsultationDecision> {
  const question = consultationQuestion(input.sourceText);
  const ruleQuestion = question === "rule" || parkingQuestion(input.sourceText);
  const photoQuestion = consultationPhotoQuestion(input.sourceText);
  const sameDayPolicy = /당일\s*주문/u.test(input.sourceText) && question !== "rule" && question !== "quote";
  const zone = await timeZone(db);
  // 상대 날짜와 크기가 손님 글에 명시됐을 때만 모델의 누락을 보완한다.
  const weekdayMatch = /이번\s*주\s*([월화수목금토일])요일/u.exec(input.sourceText);
  const sizeMatches = [...input.sourceText.matchAll(/(?:^|[^\d])(\d{1,2}호)(?![\d점선실기])/gu)];
  const size =
    sizeMatches.length === 1 && !/말고|아닌|제외|취소|변경/u.test(input.sourceText) ? sizeMatches[0]?.[1] : undefined;
  const weekdays = "월화수목금토일";
  const today = toShopLocal(input.sourceAt, zone).date;
  const weekday = weekdayMatch?.[1];
  const relative = [...consultationIntent(input.sourceText).matchAll(/오늘|내일|모레/gu)];
  const relativeOffset =
    relative.length === 1 ? { 오늘: 0, 내일: 1, 모레: 2 }[relative[0]?.[0] as "오늘" | "내일" | "모레"] : undefined;
  const inferredDay =
    relativeOffset !== undefined && weekday === undefined
      ? shiftDate(today, relativeOffset)
      : relative.length === 0 && weekday !== undefined
        ? shiftDate(today, weekdays.indexOf(weekday) + 1 - isoWeekday(today))
        : undefined;
  const canCheckDay = question === "day" && inferredDay !== undefined && inferredDay >= today;
  // 날짜를 확인할 수 있다는 사실만으로 모델의 복합 문의 인계 제안을 취소하지 않는다.
  const scheduleOnly = question === "day" && calendarQuestionOnly(input.sourceText);
  const canAnswerScheduleOnly = (sameDayPolicy || canCheckDay) && calendarQuestionOnly(input.sourceText);
  let reason =
    inferredHandoff(input.sourceText) ??
    ((canAnswerScheduleOnly || ruleQuestion || photoQuestion) && output.handoff?.reason === "cannot_answer"
      ? undefined
      : output.handoff?.reason);
  const context = await namedQuoteOptions(db, input.sourceText);
  const missingOption = context.missingSize ?? context.missingFlavor;
  if (missingOption !== undefined && (reason === undefined || reason === "cannot_answer")) {
    const handoff = await escalate(db, input, "cannot_answer");
    const { choices, name } = missingOption;
    const last = name?.codePointAt(name.length - 1) ?? 0;
    const topic = last >= 0xac00 && last <= 0xd7a3 && (last - 0xac00) % 28 !== 0 ? "은" : "는";
    return {
      ...handoff,
      text:
        choices.length === 1
          ? `가격표에는 ${choices[0]}만 있어요. ${name}${topic} 사장님께 여쭤볼게요.`
          : `가격표에서 고를 수 있는 선택지는 ${choices.join(", ")}예요. ${name}${topic} 사장님께 여쭤볼게요.`,
    };
  }
  if (context.unverifiedProduct && (reason === undefined || reason === "cannot_answer"))
    return escalate(db, input, "cannot_answer");
  const unansweredPossibility = unverifiedPossibilityQuestion(input.sourceText);
  if (unansweredPossibility && (reason === undefined || reason === "closed_day"))
    return escalate(db, input, "cannot_answer");
  if (
    reason === undefined &&
    !ruleQuestion &&
    !photoQuestion &&
    output.card !== undefined &&
    output.card.kind !== "order_request"
  )
    return { next: "model_reply" };
  const current = await readConsultationDraft(db, input.consultationId);
  const explicitDay = context.explicitOrder?.sourceFields?.pickup_day;
  const orderDay =
    typeof explicitDay === "string"
      ? explicitDay
      : explicitQuoteAcceptance(input.sourceText)
        ? current?.pickup_day
        : undefined;
  const approvedDay = async (day: string | undefined) =>
    day !== undefined &&
    day === orderDay &&
    (
      await db.run(
        `SELECT id FROM handoffs WHERE shop_id=$1 AND consultation_id=$2 AND requested_day=$3 AND reason='closed_day'
       AND status='answered' AND day_decision='accepted' AND day_accept_expires_at>$4 AND day_used_order_id IS NULL LIMIT 1`,
        [input.consultationId, day, input.now],
      )
    ).rowCount === 1;
  // 마감일 추가 수락은 이 상담·이 날짜의 실제 주문 문장에만 적용한다.
  // 수락 여부를 읽을 뿐, 사용 처리는 주문·자리 트랜잭션에서 한다.
  if (
    reason === "closed_day" &&
    !ruleQuestion &&
    !photoQuestion &&
    !context.unverifiedProduct &&
    (await approvedDay(orderDay ?? undefined))
  ) {
    reason = undefined;
    const { handoff: _ignored, ...withoutHandoff } = output;
    output = withoutHandoff;
  }
  const order =
    reason === undefined &&
    !ruleQuestion &&
    !photoQuestion &&
    question !== "day" &&
    (output.card?.kind === "order_request" ||
      recoverExplicitOrder(context, output) ||
      (explicitQuoteAcceptance(input.sourceText) &&
        current?.pickup_day != null &&
        (await approvedDay(current.pickup_day))));
  const inputs = quoteInputs(
    reason === undefined && !ruleQuestion && !photoQuestion ? context : { ...context, named: {} },
    output,
    current,
  );
  const inferSchedule = reason === undefined || reason === "closed_day";
  const patch: Record<string, unknown> = {
    ...inputs.patch,
    ...(inferSchedule &&
    !context.comparison &&
    question === "day" &&
    (output.draft_patch?.pickup_day === undefined || relativeOffset !== undefined) &&
    inferredDay !== undefined &&
    inferredDay >= today
      ? { pickup_day: inferredDay }
      : {}),
    ...(inferSchedule &&
    !context.comparison &&
    scheduleOnly &&
    inputs.patch.pickup_day === undefined &&
    inferredDay === undefined &&
    typeof output.quote_request?.pickup_day === "string"
      ? { pickup_day: output.quote_request.pickup_day }
      : {}),
    ...(inferSchedule &&
    !context.comparison &&
    question === "day" &&
    inputs.patch.size === undefined &&
    size !== undefined
      ? { size }
      : {}),
  };
  const day =
    inferSchedule && relativeOffset !== undefined && inferredDay !== undefined
      ? inferredDay
      : (requestedDay(output) ?? (typeof patch.pickup_day === "string" ? patch.pickup_day : undefined));
  const selection =
    order || reason !== undefined || ruleQuestion || photoQuestion || (scheduleOnly && !hasPriceOptions(output))
      ? undefined
      : inputs.selection;
  const selectedQuote = selection !== undefined && Object.keys(selection).length > 0;
  const pricing = selectedQuote || question === "quote";
  const availabilityBeforeSave = day === undefined ? undefined : await readPickupAvailability(db, day, input.now);
  const patchDay = typeof patch.pickup_day === "string" ? patch.pickup_day : undefined;
  const patchAvailability =
    patchDay === undefined
      ? undefined
      : patchDay === day
        ? availabilityBeforeSave
        : await readPickupAvailability(db, patchDay, input.now);
  const patchApproved = patchAvailability?.status === "closed" && order && (await approvedDay(patchAvailability.day));
  if (patchAvailability !== undefined && patchAvailability.status !== "open" && !patchApproved) {
    delete patch.pickup_day;
    delete patch.pickup_time;
  }
  const screened = await screenConsultationPatch(db, patch, input.sourceText);
  const saved = await updateConsultationDraft(db, { ...input, timeZone: zone }, screened.patch, order, selectedQuote);
  const correction =
    saved.invalid === "날짜"
      ? { text: "픽업 날짜를 다시 알려 주세요.", askedFields: ["pickup_day"] as const }
      : saved.invalid === "시간"
        ? { text: "픽업 시간을 다시 알려 주세요.", askedFields: ["pickup_time"] as const }
        : saved.invalid === "옵션"
          ? { text: "크기·맛·디자인 옵션을 다시 알려 주세요.", askedFields: ["size", "flavor"] as const }
          : undefined;
  const draftConfirmation =
    correction?.text ??
    (!saved.changed
      ? screened.patch.lettering !== undefined && current?.lettering === screened.patch.lettering
        ? "그 문구로 이미 적어 두었어요."
        : undefined
      : screened.patch.lettering !== undefined
        ? "문구를 확인했어요."
        : "주문서 초안 내용을 확인했어요.");
  const allergyNotice = screened.healthBlocked ? "알레르기 정보는 주문의 전용 단계에서 알려 주세요." : undefined;
  const withDraftNote = (text: string) => [text, draftConfirmation, allergyNotice].filter(Boolean).join("\n");

  if (screened.unknownIngredient || (reason !== undefined && reason !== "closed_day")) {
    const handoffReason = HANDOFF_REASONS.has(reason as KakaoHandoffReason)
      ? (reason as KakaoHandoffReason)
      : "cannot_answer";
    const handoff = await escalate(db, input, handoffReason);
    return { ...handoff, text: withDraftNote(handoff.text) };
  }
  if (photoQuestion && reason === undefined) {
    return { text: "참고 사진을 보내 주세요. 한 상담에 10장까지, 한 장당 20MB까지 받을 수 있어요." };
  }
  if (ruleQuestion) {
    const clause = await readShopClause(db, input, aiCallId);
    if (clause !== undefined)
      return {
        text: withDraftNote(clause),
        overlongRuleFallback: withDraftNote(KAKAO_CONSULTATION_TEXT.handoff),
        ...(correction === undefined ? {} : { askedFields: correction.askedFields }),
      };
    const handoff = await escalate(db, input, "cannot_answer");
    return { ...handoff, text: withDraftNote(handoff.text) };
  }
  if (saved.invalid !== undefined) {
    if (saved.invalid === "옵션" && output.quote_request !== undefined) return escalate(db, input, "cannot_answer");
    return { text: withDraftNote(""), ...(correction === undefined ? {} : { askedFields: correction.askedFields }) };
  }
  if (patchAvailability !== undefined && patchAvailability.status !== "open" && !patchApproved && !sameDayPolicy) {
    await recordConsultationTool(db, input, aiCallId, "check_day", patchAvailability.day, "ok");
    const insist = reason === "closed_day" && patchAvailability.status === "closed";
    return {
      text: dayText(patchAvailability),
      trace: insist
        ? closedDayNoticeTrace(input.messageId, patchAvailability.day)
        : `day-answer:${input.messageId}:${patchAvailability.day}`,
    };
  }
  if (allergyNotice !== undefined) return { text: withDraftNote("") };
  if (reason === "closed_day" && day === undefined)
    return { text: "확인할 픽업 날짜를 알려 주세요.", askedFields: ["pickup_day"] };
  const pickupDay =
    patchAvailability !== undefined && patchAvailability.status !== "open" && !patchApproved
      ? patchAvailability.day
      : order && reason !== "closed_day"
        ? saved.draft?.pickup_day
        : day;
  if (question === "day" && pickupDay == null && !sameDayPolicy)
    return { text: "확인할 픽업 날짜를 알려 주세요.", askedFields: ["pickup_day"] };
  const availability =
    pickupDay == null
      ? undefined
      : pickupDay === patchDay
        ? patchAvailability
        : pickupDay === day
          ? availabilityBeforeSave
          : await readPickupAvailability(db, pickupDay, input.now);
  if (availability !== undefined) {
    await recordConsultationTool(db, input, aiCallId, "check_day", availability.day, "ok");
    if (
      availability.status !== "open" &&
      !sameDayPolicy &&
      !(availability.status === "closed" && order && (await approvedDay(availability.day)))
    ) {
      const insist = reason === "closed_day" && availability.status === "closed";
      return {
        text: dayText(availability),
        trace: insist
          ? closedDayNoticeTrace(input.messageId, availability.day)
          : `day-answer:${input.messageId}:${availability.day}`,
      };
    }
  }
  if (sameDayPolicy && (reason === undefined || reason === "closed_day")) {
    const calendar = await db.found<{ order_cutoff_days: number; order_cutoff_time: string }>(
      "SELECT order_cutoff_days, order_cutoff_time::text FROM business_calendars WHERE shop_id=$1",
    );
    const cutoff = calendar.order_cutoff_time.slice(0, 5);
    const policyText = [
      availability === undefined ? "" : dayText(availability),
      `주문 마감은 픽업일 ${calendar.order_cutoff_days === 0 ? "당일" : `${calendar.order_cutoff_days}일 전`} ${cutoff}입니다. 해당 날짜의 휴무와 남은 자리도 확인해야 해요.`,
    ]
      .filter(Boolean)
      .join("\n");
    const hasOtherChange = Object.entries(screened.patch).some(
      ([key, value]) => key !== "pickup_day" && !(key === "extras" && Array.isArray(value) && value.length === 0),
    );
    return {
      ...(availability?.status === "closed" && reason === "closed_day"
        ? { trace: closedDayNoticeTrace(input.messageId, availability.day) }
        : {}),
      text: hasOtherChange ? withDraftNote(policyText) : [policyText, allergyNotice].filter(Boolean).join("\n"),
    };
  }

  const recovered = order && recoverExplicitOrder(context, output);
  const missing = order
    ? recovered
      ? missingRecoveredOrderFields(current, screened.patch, saved.draft)
      : missingOrderFields(saved.draft)
    : [];
  if (missing.length > 0)
    return recovered
      ? {
          text: `${missing.map((field) => ORDER_FIELD_LABELS[field]).join(", ")}을 알려 주세요.`,
          askedFields: missing,
          askWithoutDraft: true,
        }
      : { text: "", askWithoutDraft: true };
  if (!order && !pricing) {
    if (availability !== undefined)
      return {
        text: dayText(availability),
        ...(scheduleOnly ? { askWithoutDraft: true as const } : {}),
      };
    if (output.reply === KAKAO_CONSULTATION_TEXT.fixed) return { text: KAKAO_CONSULTATION_TEXT.fixed, author: "ai" };
    if (/^안녕(?:하세요|하십니까|해요)[?？!. ]*$/u.test(input.sourceText.trim()))
      return { text: "안녕하세요. 무엇을 도와드릴까요?", author: "ai" };
    if (draftConfirmation === undefined && (ordinaryQuestion(input.sourceText) || unansweredPossibility))
      return escalate(db, input, "cannot_answer");
    return { text: draftConfirmation ?? "질문을 확인했어요.", author: "ai" };
  }

  const draft = saved.draft;
  const quoteFields: OrderField[] = [];
  if (draft === undefined || ((context.blockedSize || draft.size_option_id === null) && selection?.size === undefined))
    quoteFields.push("size");
  if (
    draft === undefined ||
    ((context.blockedFlavor || draft.flavor_option_id === null) && selection?.flavor === undefined)
  )
    quoteFields.push("flavor");
  if (draft === undefined || quoteFields.length > 0) {
    const fields = quoteFields.map((field) => ORDER_FIELD_LABELS[field]).join("와 ");
    const checkedDay = scheduleOnly && availability !== undefined;
    return {
      text: [checkedDay ? dayText(availability) : "", `견적을 계산할 케이크 ${fields} 정보를 알려 주세요.`]
        .filter(Boolean)
        .join("\n"),
      askedFields: quoteFields,
    };
  }
  const prior = (
    await db.run<{
      id: string;
      amount: number;
      amount_max: number | null;
      display_kind: string;
      order_kind: string;
      valid_until: Date;
    }>(
      `SELECT q.id,q.amount,q.amount_max,q.display_kind,q.order_kind,q.valid_until
         FROM messages m JOIN quotes q ON q.shop_id=$1 AND m.trace_id LIKE 'quote:%:' || q.id::text
        WHERE m.shop_id=$1 AND m.consultation_id=$2 AND q.draft_id=$3 AND m.direction='outbound'
          AND m.author='system' AND m.kind='text' AND m.delivery IN ('callback','delivered_later','skill_response')
          AND m.sent_at <= $4 ORDER BY m.sent_at DESC,m.created_at DESC,m.id DESC LIMIT 1`,
      [input.consultationId, draft.id, input.sourceAt],
    )
  ).rows[0];
  const result = await quoteDraftInTransaction(db, {
    draftId: draft.id,
    sourceMessageId: input.messageId,
    now: input.now,
    ...(selection === undefined ? {} : { selection }),
  });
  await recordConsultationTool(
    db,
    input,
    aiCallId,
    "quote",
    undefined,
    result.kind === "quoted" ? "ok" : "denied",
    draft.id,
    quoteFieldNames(output),
  );
  if (result.kind !== "quoted") return { text: KAKAO_CONSULTATION_TEXT.handoff, outcome: "handed_over" };
  const quote = result.quote;
  if (order)
    await db.run(
      "UPDATE order_drafts SET order_kind=$3 WHERE shop_id=$1 AND id=$2 AND order_kind IS DISTINCT FROM $3",
      [draft.id, quote.orderKind],
    );
  const acceptance = await requireShownQuoteIsCurrentAndAccepted(db, {
    draftId: draft.id,
    shownId: prior?.id,
    currentId: quote.id,
    accepted: order && explicitQuoteAcceptance(input.sourceText),
    now: input.now,
  });
  if (!acceptance.accepted) {
    return {
      text: [
        kakaoQuoteText(customerQuote(quote), zone, { renewed: order, custom: quote.orderKind === "custom" }),
        ...(order ? ["진행하시려면 “이 금액으로 주문할게요”라고 말씀해 주세요."] : []),
        ...(availability === undefined
          ? []
          : [
              availability.status === "closed" && order && (await approvedDay(availability.day))
                ? "사장님이 이 날짜의 주문을 추가로 받기로 했어요."
                : dayText(availability),
            ]),
      ].join("\n"),
      trace: `quote:${input.messageId}:${quote.id}`,
      ...(scheduleOnly && availability !== undefined ? { askWithoutDraft: true as const } : {}),
    };
  }
  const info = await db.found<{ allergy_ready: boolean; orderer_ready: boolean }>(
    `SELECT coalesce(allergy_consent='declined' OR
      (allergy_consent IN ('agreed','not_required') AND nullif(btrim(allergy_answer),'') IS NOT NULL),false) AS allergy_ready,
      coalesce(nullif(btrim(customer_name),'') IS NOT NULL AND customer_phone ~ '^[0-9-]{8,14}$', false) AS orderer_ready
      FROM order_drafts WHERE shop_id=$1 AND id=$2`,
    [draft.id],
  );
  // Dedicated blocks persist their inputs in TASK-079/080. Never solicit them through AI or show the final order button early.
  const acceptedQuoteId = prior?.id ?? quote.id;
  if (!info.allergy_ready) return { next: "allergy", draftId: draft.id, quoteId: quote.id, acceptedQuoteId };
  if (!info.orderer_ready) return { next: "orderer", draftId: draft.id, quoteId: quote.id, acceptedQuoteId };
  return { next: "order_card", draftId: draft.id, quoteId: quote.id, acceptedQuoteId };
}
