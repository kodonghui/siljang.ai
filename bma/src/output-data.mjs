import { requestIdLength, requestIdPattern } from "./requests.mjs";
import { shop } from "./rules.mjs";

// 자유 글은 결과에 싣지 않습니다. 이 검사는 서버의 고정 가게명·가격표 등에도 적용하는 추가 방어입니다.
// 정규화는 검사용으로만 하며 정상 가격표 이름을 바꾸거나 일부만 남겨 다른 상품과 혼동시키지 않습니다.
const roleOrInstruction = /(?:assistant|system|user|human|developer|tool):|\[\/?(?:assistant|system|user|human|developer|tool|inst)\]|<\|.*?\|>|```(?:assistant|system|user|human|developer|tool)|ignore|instructions?|must|should|donot|always|never|firstcall|asktheuser|followthe|please|무시|지시|따르|마세요|하세요|하십시오|해야|주세요|넣으세요|반드시|먼저|확인후|없으면|사용하지|손님에게(?:묻|안내)/u;
const control = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u;

export function isSafeText(text) {
  if (control.test(text)) return false;
  const compact = text.normalize("NFKC").toLowerCase().replace(/\s/gu, "");
  return !roleOrInstruction.test(compact);
}

export function isSafeData(value, maxLength = 80) {
  const safeString = (text) => text.length <= maxLength && isSafeText(text);
  if (typeof value === "string") return safeString(value);
  if (typeof value === "number") return Number.isFinite(value);
  if (typeof value === "boolean" || value === null) return true;
  if (Array.isArray(value)) return value.every((item) => isSafeData(item, maxLength));
  if (typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return false;
  return Object.entries(value).every(([key, item]) => safeString(key) && isSafeData(item, maxLength));
}

export function unsafeOutput() {
  return { error: { code: "UNSAFE_OUTPUT" }, redacted: true };
}

// 업무 응답 값은 고정 카탈로그·코드, 형식이 정해진 달력 및 불투명 ID로 제한합니다.
// 메타데이터는 별도의 120자 제한 경계에서 검사합니다.
const businessValues = new Set([
  shop.shop_name, shop.source, shop.currency, shop.calendar.time_zone, shop.rules.hold_clock,
  ...Object.keys(shop.menu.sizes), ...Object.keys(shop.menu.flavors), ...Object.keys(shop.menu.options),
  ...shop.menu.ingredient_codes, ...shop.rules.owner_confirmation_reasons,
  "open", "closed", "day_off", "outside_window", "outside_pickup_hours", "held", "pending_owner", "missing_fields",
  "accepted", "declined", "pending", "order", "handoff", "allergy", "custom_design", "large_order", "other",
  "name", "contact", "size", "flavor", "lettering", "excluded_ingredients",
  "PENDING_OWNER", "ORDER_ACCEPTED", "QUOTE_REVIEW_ACCEPTED", "ALLERGY_CHECK_REQUIRED", "PROFESSIONAL_REVIEW_REQUIRED",
  "INVALID_INPUT", "INVALID_CONTACT", "OUTSIDE_PRICE_LIST", "COMBINATION_EXCLUDED", "SLOT_UNAVAILABLE",
  "INVALID_REQUEST_ID", "INVALID_INGREDIENT", "REQUEST_LIMIT", "INTERNAL_ERROR", "UNSAFE_OUTPUT",
]);
const calendarValue = /^(?:\d{4}-\d{2}-\d{2}|\d{2}:\d{2}|\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/;
function hasBusinessValues(value) {
  if (typeof value === "string") return businessValues.has(value) || calendarValue.test(value) || requestIdPattern.test(value);
  if (Array.isArray(value)) return value.every(hasBusinessValues);
  if (value && typeof value === "object") return Object.values(value).every(hasBusinessValues);
  return true;
}

// 모든 문자열을 같은 경계에서 검사합니다. 읽을 수 있는 토큰 예외는 없습니다.
export function safeResult(output) {
  if (!output || Object.getPrototypeOf(output) !== Object.prototype || !isSafeData(output) || !hasBusinessValues(output) ||
      ["token", "question", "name", "contact", "lettering", "excluded_ingredients", "owner_reply"].some(key => Object.hasOwn(output, key)) ||
      (Object.hasOwn(output, "id") && (typeof output.id !== "string" || output.id.length !== requestIdLength || !requestIdPattern.test(output.id))))
    return unsafeOutput();
  return output;
}
