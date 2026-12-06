const ALLERGY = /알레르기|알러지|알러기|아나필락시스|allerg(?:y|ic|en)|anaphylax/i;
const REACTION =
  /두드러기|소화\s*불량|복통|구토|토해|설사|가렵|가려|숨이\s*(?:차|막)|목이\s*(?:붓|막)|피부가\s*붓|속이\s*(?:뒤집|불편)|체질|(?:먹|마시)(?:으)?면.{0,24}(?:반응|안\s*되|아파|병원|붓|열이)|(?:입술|혀)(?:이|가|은|는)?\s*(?:(?:퉁퉁|심하게|많이)\s*)?(?:붓|부어)|\b(?:gets?|got|have|has|had|develops?|developed)\s+hives\b|\b(?:lips?|tongue|throat)\s+(?:(?:is|are|was|were|gets?)\s+)?(?:swells?|swelling|swelled|swollen)\b/iu;
const MEDICAL =
  /당뇨|불내증|질환|진단|병력|처방|부작용|의료|복용|증상|임신|수유|치료|환자|약(?:이랑|과|을 먹)|diabet|diagnos|pregnan/i;
const LEGAL =
  /법률|법적|법에|법으로|변호사|판례|소송|위법|불법|소비자보호법|법정대리인|손해\s*배상|청약철회|legal|lawsuit/i;

// 재료·알레르기 이름이 없어도 먹어도 되는지 묻는 것은 섭취 안전 문의다.
const EDIBILITY_QUESTION =
  /(?:먹(?:어|으셔|으시어)|드(?:셔|시어|시)|섭취(?:해|하여|하셔))\s*도\s*(?:(?:전혀|아무(?:런)?|정말)\s*)?(?:되|돼|될|괜찮|안전|문제|좋|상관|무방|가능|[?？]|$)|(?:먹을|드실|섭취할)\s*수\s*있|(?:섭취|먹기)\s*(?:가능|안전|괜찮)|(?:먹는|드시는)\s*(?:장식|재료|건가|것인|거예)|먹(?:나요|습니까)|식용(?:인(?:가|지)|이(?:냐|에요|예요)|으로\s*먹)|\b(?:can|could|may|should)\b.{0,25}\b(?:eat|eaten|consume|consumed)\b|\b(?:safe|okay|ok|fine)\s+to\s+(?:eat|consume)\b|\bsafe\s+for\s+consumption\b|\b(?:is|are)\b.{0,40}\bedible\b|\bedible\s*\?/iu;

const QUOTED = /「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"]*"|'[^']*'/gu;
const LETTERING = /(?:문구|레터링|글씨)(?:는|를|을)?\s*[:：]?\s*[^,.;!?\n]+?(?:으로|로)(?=[\s,.;!?]|$)/gu;

export function consultationIntent(text: string): string {
  return text.normalize("NFKC").replace(QUOTED, " ").replace(LETTERING, " ");
}

export function containsHealthInformation(text: string): boolean {
  const normalized = text.normalize("NFKC");
  return ALLERGY.test(normalized) || MEDICAL.test(normalized) || REACTION.test(normalized);
}

export function displayGreeting(value: string): boolean {
  const normalized = value.normalize("NFKC").trim();
  return (
    /(?:축하(?:해요?|합니다)?|파이팅|화이팅|힘내(?:요)?|응원(?:해요?|합니다)?|수고(?:했어요)?)[!. ]*$/u.test(
      normalized,
    ) &&
    !REACTION.test(normalized) &&
    !ALLERGY.test(normalized) &&
    !/병력|진단|처방|복용|건강\s*정보/u.test(normalized)
  );
}

/** 실제로 지정한 응원·축하 문구는 건강 진술과 구분한다. */
export function explicitDisplayLettering(source: string, value: string): boolean {
  if (!displayGreeting(value)) return false;
  const normalized = source.normalize("NFKC");
  const literal = value.normalize("NFKC");
  return (
    [...normalized.matchAll(QUOTED)].some(([quoted]) => quoted.slice(1, -1) === literal) ||
    [...normalized.matchAll(LETTERING)].some(([phrase]) => phrase.includes(literal))
  );
}

/** 명시적인 알레르기 부정 접두어만 분리한다. 나머지 문장은 그대로 검사한다. */
function negatedAllergyOrderRemainder(text: string): string | undefined {
  const normalizedOrder = text.normalize("NFKC");
  const fixedPrefix =
    /^\s*(?:(?:저는|전|저도|저희는)\s*)?(?:알레르기|알러지|알러기)(?:가|는|도)?\s*없(?:어요|습니다)[.!](?=\s)/u.exec(
      normalizedOrder,
    );
  let remainderStart = fixedPrefix?.[0].length ?? 0;
  while (remainderStart < normalizedOrder.length && /\s/u.test(normalizedOrder[remainderStart] ?? "")) remainderStart++;
  return fixedPrefix === null ? undefined : normalizedOrder.slice(remainderStart);
}

/** 허용 목록의 전체 문장만 순수한 주문 일정 문의로 인정한다. */
function plainScheduleOrder(source: string, calendar = false): boolean {
  const orderWords = new Set([
    "오늘",
    "내일",
    "모레",
    "이번",
    "다음",
    "주",
    "월요일",
    "화요일",
    "수요일",
    "목요일",
    "금요일",
    "토요일",
    "일요일",
    "오전",
    "오후",
    "케이크",
    "주문",
    "예약",
    "픽업",
    "수령",
    "초코",
    "생크림",
    "딸기",
    "바닐라",
    "안녕하세요",
    "그리고",
    "혹시",
    "네",
    "그럼",
    "부탁",
    "문의",
    "가능",
    "되나요",
    "될까요",
    "돼요",
    "할게요",
    "하고",
    "싶어요",
    "주세요",
    "할까요",
    "가능할까요",
    "가능해요",
    "가능한가요",
  ]);
  const orderSuffixes = [
    "가능한가요",
    "가능할까요",
    "가능해요",
    "할게요",
    "할까요",
    "인가요",
    "해요",
    "되나요",
    "돼요",
    "으로",
    "이요",
    "은",
    "는",
    "이",
    "가",
    "을",
    "를",
    "에",
    "로",
    "만",
    "요",
  ];
  // 달력 확인에만 필요한 표현이다. 기존 알레르기 부정 예외의 허용 목록은 넓히지 않는다.
  if (calendar) {
    for (const word of ["당일", "받을", "수", "있나요", "있어요", "있을까요", "가능합니까"]) orderWords.add(word);
  }
  const orderRemainder = source.trim();
  let orderEnd = orderRemainder.length;
  while (orderEnd > 0 && "?？.!".includes(orderRemainder[orderEnd - 1] ?? "")) orderEnd--;
  const orderText = orderRemainder.slice(0, orderEnd);
  const orderTokens = orderText.split(/\s+/u);
  const orderStem = (word: string): string | undefined => {
    if (/^\d+(?:월|일|시|분|호|개)?$/u.test(word) || orderWords.has(word)) return word;
    const suffix = orderSuffixes.find((ending) => word.endsWith(ending));
    const stem = suffix === undefined ? "" : word.slice(0, -suffix.length);
    return orderWords.has(stem) || /^\d+(?:월|일|시|분|호|개)$/u.test(stem) ? stem : undefined;
  };
  const dateWords = new Set([
    "오늘",
    "내일",
    "모레",
    "이번",
    "다음",
    "오전",
    "오후",
    "월요일",
    "화요일",
    "수요일",
    "목요일",
    "금요일",
    "토요일",
    "일요일",
  ]);
  if (calendar) dateWords.add("당일");
  const stems = orderTokens.map(orderStem);
  return (
    !source.includes("\n") &&
    !/[.!?？…~]/u.test(orderText) &&
    stems.every((stem) => stem !== undefined) &&
    stems.some((stem) => stem !== undefined && (dateWords.has(stem) || /^\d+(?:월|일|시)$/u.test(stem))) &&
    (stems.some((stem) => stem !== undefined && ["주문", "예약", "픽업", "수령"].includes(stem)) ||
      (stems.includes("케이크") &&
        (calendar ||
          stems.some(
            (stem) =>
              stem !== undefined && (/^\d+호$/u.test(stem) || ["초코", "생크림", "딸기", "바닐라"].includes(stem)),
          ))))
  );
}

/** 모델의 인계 제안을 달력 조회로 대체할 때는 나머지 맥락이 없는 경우만 허용한다. */
export function calendarQuestionOnly(text: string): boolean {
  const normalized = text.normalize("NFKC");
  return plainScheduleOrder(negatedAllergyOrderRemainder(normalized) ?? normalized, true);
}

export function inferredHandoff(text: string): "edibility" | "legal_medical" | undefined {
  const source = consultationIntent(text);
  const medicationCombination =
    /약과\s*(?:함께|같이)/u.test(source) || /(?:이|그|저|복용\s*중인|먹는)\s*약과\s*(?:먹|섭취|복용)/u.test(source);
  const intent = source
    .replace(/질환\s*연구회/gu, " ")
    .replace(/수유역/gu, " ")
    .replace(/약과(?=를|가|는|을|\s)/gu, " ")
    .replace(/(?:임신\s*축하|치료\s*끝\s*축하|환자분\s*수고했어요)(?=\s*문구)/gu, " ");
  if (
    LEGAL.test(intent) ||
    MEDICAL.test(intent) ||
    medicationCombination ||
    /임산부|혈당|인슐린|수술/u.test(intent) ||
    /분쟁|계약.{0,12}(?:해지|위반)|개인정보|소비자원|고소(?:장|를|할\s*(?:수|거|게|것|예정)|하(?:겠|려|기|는|고\s*(?:싶|하려|할)))|고발|처벌|(?:식약처|경찰|검찰|법원|관할\s*기관|행정\s*기관|구청|시청)에.{0,20}신고|법원에|권리.{0,8}침해|피해\s*보상/u.test(
      intent,
    )
  )
    return "legal_medical";
  const fixedRemainder = negatedAllergyOrderRemainder(text);
  const orderOnly = fixedRemainder !== undefined && plainScheduleOrder(fixedRemainder);
  const allergyRiskQuestion = /먹|섭취|안전|괜찮|표시|성분|되나요|될까요|돼요|가능/u.test(intent);
  const allergyNegated = /(?:알레르기|알러지|알러기)(?:가|는|도|는요)?\s*없/u.test(intent);
  const allergyAttribution = /(?:알레르기|알러지|알러기)\s*없(?:는|게|이)/u.test(intent);
  const afterNegation = intent.replace(
    /(?:알레르기|알러지|알러기)\s*(?:(?:가|는|도|는요)\s*)?없(?:어요|습니다|음|고|는데|다고)?/gu,
    " ",
  );
  const otherAllergy = afterNegation !== intent && ALLERGY.test(afterNegation);
  const exclusionOnly = explicitIngredientExclusion(intent);
  if (
    (ALLERGY.test(intent) &&
      !orderOnly &&
      (allergyRiskQuestion || allergyAttribution || otherAllergy || (!allergyNegated && !exclusionOnly))) ||
    /(?:아기|영아).{0,15}(?:먹|섭취|줘도)/u.test(intent)
  )
    return "edibility";
  if (
    REACTION.test(intent) ||
    EDIBILITY_QUESTION.test(intent) ||
    (/비건|색소|생화/u.test(intent) && /먹어|먹을|안전|괜찮|섭취|가능|되나요|돼요/u.test(intent))
  )
    return "edibility";
  return undefined;
}

export function explicitIngredientExclusion(text: string): boolean {
  return /빼|뺄|제외|넣지|없이|쓰지|가미하지/u.test(text);
}

/** 분류에 실패해도 모델의 사실 주장을 그대로 표시하지 않는다. */
export function consultationQuestion(text: string): "quote" | "day" | "rule" | undefined {
  const intent = consultationIntent(text);
  if (
    /운영\s*규정|조문|규정|정책|환불\s*(?:이|은|도)?\s*(?:조건|기준|되|가능)|(?:취소|변경)\s*(?:수수료|기한|마감)/u.test(
      intent,
    )
  )
    return "rule";
  if (/얼마|가격|견적|비용|금액/u.test(intent) && !/이 금액으로/u.test(intent)) return "quote";
  // '날개', '요일표' 같은 디자인 이름의 부분 문자열은 날짜가 아니다.
  const dateMention =
    /(?:^|[^\p{L}\p{N}])(?:날짜|그날|날|오늘|내일|모레|당일|[월화수목금토일]요일|(?:이번|다음)\s*주)(?:[이가은는을를도에]|부터|까지|쯤|로)?(?=$|[^\p{L}\p{N}])/u.test(
      intent,
    ) ||
    /(?:^|[^\d])\d{1,2}\s*(?:월|일|\/\s*\d{1,2})(?:[이가은는을를도에]|부터|까지|쯤|로)?(?=$|[^\p{L}]|\d)/u.test(intent);
  if (
    /받을 수 있|픽업.*(?:가능|되나|돼)|자리.*(?:있|남)|마감됐|영업하|휴무|가능 여부/u.test(intent) ||
    (dateMention &&
      (/주문\s*(?:이|을|은|도)?\s*(?:가능|되나|될까|돼|할 수 있)/u.test(intent) ||
        /케이크\s*(?:가|는|도)?\s*(?:가능할까요|가능한가요|가능해요|가능합니까|되나요|될까요|돼요)[?？.! ]*$/u.test(
          intent,
        )))
  )
    return "day";
  return undefined;
}

/** 주 번호의 주차와 차량 주차를 구별한다. */
export function parkingQuestion(text: string): boolean {
  return /(?:^|[^\d\s])\s*주차/u.test(consultationIntent(text));
}

export function ordinaryQuestion(text: string): boolean {
  return /(?:나요|까요|습니까|인가요|어디|무엇|뭐예요|어떻게|알려\s*주세요)[?？.! ]*$/u.test(
    consultationIntent(text).trim(),
  );
}
