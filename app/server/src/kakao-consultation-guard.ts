const ALLERGY = /알레르기|알러지|알러기|아나필락시스|allerg(?:y|ic|en)|anaphylax/i;
const REACTION =
  /두드러기|소화\s*불량|복통|구토|토해|설사|가렵|가려|숨이\s*(?:차|막)|목이\s*(?:붓|막)|피부가\s*붓|속이\s*(?:뒤집|불편)|체질|(?:먹|마시)(?:으)?면.{0,24}(?:반응|안\s*되|아파|병원|붓|열이)/iu;
const MEDICAL =
  /당뇨|질환|진단|병력|처방|부작용|의료|복용|증상|임신|수유|치료|환자|약(?:이랑|과|을 먹)|diabet|diagnos|pregnan/i;
const LEGAL =
  /법률|법적|법에|법으로|변호사|판례|소송|위법|불법|소비자보호법|법정대리인|손해\s*배상|청약철회|legal|lawsuit/i;

const QUOTED = /「[^」]*」|『[^』]*』|“[^”]*”|‘[^’]*’|"[^"]*"|'[^']*'/gu;
const LETTERING = /(?:문구|레터링|글씨)(?:는|를|을)?\s*[:：]?\s*[^,.;!?\n]+?(?:으로|로)(?=[\s,.;!?]|$)/gu;

export function consultationIntent(text: string): string {
  return text.normalize("NFKC").replace(QUOTED, " ").replace(LETTERING, " ");
}

export function containsHealthInformation(text: string): boolean {
  const normalized = text.normalize("NFKC");
  return ALLERGY.test(normalized) || MEDICAL.test(normalized) || REACTION.test(normalized);
}

/** Celebratory lettering is an explicit display request, not a medical history. */
export function explicitCelebrationLettering(source: string, value: string): boolean {
  return (
    /^임신\s*(?:(?:을\s*)?축하)(?:해(?:요)?|합니다)?[!. ]*$/u.test(value.trim()) &&
    source.normalize("NFKC").includes(value.normalize("NFKC")) &&
    (/(?:문구|레터링|글씨)/u.test(source) ||
      [...source.matchAll(QUOTED)].some(([quoted]) => quoted.slice(1, -1) === value))
  );
}

export function inferredHandoff(text: string): "edibility" | "legal_medical" | undefined {
  const intent = consultationIntent(text);
  if (LEGAL.test(intent) || MEDICAL.test(intent)) return "legal_medical";
  if (
    REACTION.test(intent) ||
    ((ALLERGY.test(intent) || /비건|색소|생화/u.test(intent)) &&
      /먹어|먹을|안전|괜찮|섭취|가능|되나요|돼요/u.test(intent))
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
  if (/운영\s*규정|조문|규정|정책|환불\s*(?:조건|기준|되|가능)|(?:취소|변경)\s*(?:수수료|기한|마감)/u.test(intent))
    return "rule";
  if (/얼마|가격|견적|비용|금액/u.test(intent) && !/이 금액으로/u.test(intent)) return "quote";
  if (/받을 수 있|픽업.*(?:가능|되나|돼)|자리.*(?:있|남)|마감됐|영업하|휴무|가능 여부/u.test(intent)) return "day";
  return undefined;
}
