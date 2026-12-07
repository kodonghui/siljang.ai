import { tokenMaxLength } from "./tokens.mjs";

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

// 토큰만 80자 제한의 예외입니다. 서명된 공개 본문은 발급·조회 시 별도로 검사하며,
// 여기에서는 최상위 token 필드의 정해진 인코딩 형식만 허용합니다.
export function safeResult(output) {
  const { token, ...data } = output;
  if (!isSafeData(data) || (token !== undefined && !isTokenEncoding(token)))
    return unsafeOutput();
  return output;
}

export function isTokenEncoding(token) {
  return typeof token === "string" && token.length <= tokenMaxLength && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(token);
}
