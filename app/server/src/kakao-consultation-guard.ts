const ALLERGY = /알레르기|알러지|알러기|아나필락시스|allerg(?:y|ic|en)|anaphylax/i;
const MEDICAL = /당뇨|질환|진단|병력|처방|부작용|의료|복용|증상|임신|수유|치료|환자|diabet|diagnos|pregnan/i;
const LEGAL =
  /법률|법적|법에|법으로|변호사|판례|소송|위법|불법|소비자보호법|법정대리인|손해\s*배상|청약철회|legal|lawsuit/i;

export function containsHealthInformation(text: string): boolean {
  const normalized = text.normalize("NFKC");
  return ALLERGY.test(normalized) || MEDICAL.test(normalized);
}

export function inferredHandoff(text: string): "edibility" | "legal_medical" | undefined {
  const normalized = text.normalize("NFKC");
  if (LEGAL.test(normalized) || MEDICAL.test(normalized)) return "legal_medical";
  if (
    (ALLERGY.test(normalized) || /비건|색소|생화/u.test(normalized)) &&
    /먹어|먹을|안전|괜찮|섭취|가능|되나요|돼요/u.test(normalized)
  )
    return "edibility";
  return undefined;
}

export function explicitIngredientExclusion(text: string): boolean {
  return /빼|제외|넣지|없이|쓰지|가미하지/u.test(text);
}

/** 분류에 실패해도 모델의 사실 주장을 그대로 표시하지 않는다. */
export function consultationQuestion(text: string): "quote" | "day" | "rule" | undefined {
  if (/운영\s*규정|조문|규정|정책|환불\s*(?:조건|기준|되|가능)|(?:취소|변경)\s*(?:수수료|기한|마감)/u.test(text))
    return "rule";
  if (/얼마|가격|견적|비용|금액/u.test(text) && !/이 금액으로/u.test(text)) return "quote";
  if (/받을 수 있|픽업.*(?:가능|되나|돼)|자리.*(?:있|남)|마감됐|영업하|휴무|가능 여부/u.test(text)) return "day";
  return undefined;
}
