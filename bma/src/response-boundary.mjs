import { isSafeData, isSafeText, safeResult } from "./output-data.mjs";
import { fromBase64Url } from "../../app/server/src/encoding.ts";

// HTTP 상태·JSON-RPC 코드·메시지는 서버의 고정 목록에서만 선택합니다.
const errors = Object.freeze({
  NOT_FOUND: [404, -32000], ORIGIN_FORBIDDEN: [403, -32000], METHOD_NOT_ALLOWED: [405, -32000],
  SIGNING_UNAVAILABLE: [503, -32000], LIMITER_UNAVAILABLE: [503, -32000], RATE_LIMITED: [429, -32029],
  BODY_TOO_LARGE: [413, -32600], PARSE_ERROR: [400, -32700], INVALID_REQUEST: [400, -32600],
  INVALID_ID: [400, -32600], UNSUPPORTED_VERSION: [400, -32000], INVALID_SESSION: [400, -32001],
  NOT_ACCEPTABLE: [406, -32000], UNSUPPORTED_MEDIA_TYPE: [415, -32000],
  INVALID_TOOL_CALL: [200, -32602], INVALID_ARGUMENTS: [200, -32602], METHOD_NOT_FOUND: [200, -32601],
  INTERNAL_ERROR: [500, -32603], UNSAFE_OUTPUT: [500, -32603],
});

// 요청 ID는 서버 발급 토큰과 달리 신뢰하지 않습니다. 숫자 또는 제한된 안전한 ASCII 식별자만 반향합니다.
export function isSafeRpcId(id) {
  return Number.isSafeInteger(id) || (typeof id === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/.test(id) && isSafeText(id));
}

export function rpcError(reason, id = null) {
  if (!Object.hasOwn(errors, reason)) reason = "INTERNAL_ERROR";
  const [status, code] = errors[reason];
  const bytes = JSON.stringify({ jsonrpc: "2.0", error: { code, message: reason }, id: isSafeRpcId(id) ? id : null });
  if (!isSafeText(bytes)) return new Response('{"jsonrpc":"2.0","error":{"code":-32603,"message":"UNSAFE_OUTPUT"},"id":null}', {
    status: 500, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
  return new Response(bytes, {
    status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...(reason === "RATE_LIMITED" && { "Retry-After": "60" }),
      ...(reason === "METHOD_NOT_ALLOWED" && { Allow: "POST" }) },
  });
}

const object = (value) => value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
const onlyKeys = (value, keys) => object(value) && Object.keys(value).every((key) => keys.includes(key));

function canonicalError(status, error, id) {
  // SDK의 message/data는 복사하지 않습니다. 고정 코드와 일치하는 경우에도 새 객체를 만듭니다.
  if (typeof error?.message === "string" && Object.hasOwn(errors, error.message)) {
    const [knownStatus, knownCode] = errors[error.message];
    if (status === knownStatus && error.code === knownCode) return rpcError(error.message, id);
  }
  const reason = ({
    400: error?.code === -32700 ? "PARSE_ERROR" : "INVALID_REQUEST",
    403: "ORIGIN_FORBIDDEN", 404: "NOT_FOUND", 405: "METHOD_NOT_ALLOWED", 406: "NOT_ACCEPTABLE",
    413: "BODY_TOO_LARGE", 415: "UNSUPPORTED_MEDIA_TYPE", 429: "RATE_LIMITED", 500: "INTERNAL_ERROR", 503: "LIMITER_UNAVAILABLE",
  })[status] ?? ({ [-32601]: "METHOD_NOT_FOUND", [-32602]: "INVALID_ARGUMENTS" })[error?.code] ?? "INTERNAL_ERROR";
  return rpcError(reason, id);
}

function safeToolResult(result) {
  if (!onlyKeys(result, ["content", "structuredContent", "isError"]) || !object(result.structuredContent) ||
      (result.isError !== undefined && typeof result.isError !== "boolean")) return false;
  const data = result.structuredContent;
  if (safeResult(data) !== data) return false;
  if (!Array.isArray(result.content) || result.content.length !== 1 ||
      !onlyKeys(result.content[0], ["type", "text"]) || result.content[0].type !== "text" ||
      result.content[0].text !== JSON.stringify(data)) return false;
  if (data.token !== undefined) {
    // Base64url 예외의 공개 본문도 검사합니다. 토큰 발급/검증 자체는 업무 도구에서 담당합니다.
    const claims = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fromBase64Url(data.token.split(".")[0])));
    if (!object(claims) || claims.v !== 1 || claims.id !== data.id || !/^(?:hold|order|handoff)_[0-9a-f]{32}$/.test(data.id) || !isSafeData(claims)) return false;
  }
  return true;
}

function safeResultEnvelope(result) {
  if (!object(result)) return false;
  if (Object.hasOwn(result, "content") || Object.hasOwn(result, "structuredContent")) return safeToolResult(result);
  // tools/list 및 initialize는 서버가 작성한 메타데이터입니다. 업무 데이터보다 긴 설명만 허용합니다.
  if (onlyKeys(result, ["tools"]) && Array.isArray(result.tools)) return isSafeData(result, 120);
  if (onlyKeys(result, ["protocolVersion", "capabilities", "serverInfo"]) && typeof result.protocolVersion === "string" &&
      onlyKeys(result.capabilities, ["tools"]) && object(result.capabilities.tools) && Object.keys(result.capabilities.tools).length === 0 &&
      object(result.serverInfo)) return isSafeData(result, 120);
  return Object.keys(result).length === 0; // ping
}

// POST JSON 모드의 마지막 응답 경계. SDK 오류, 성공 응답, 알림 모두 이 함수를 통과합니다.
// SSE·배치·외부 콘텐츠는 제공하지 않으며 예상하지 못한 프레임은 고정 오류로 대체합니다.
export async function finalizeResponse(response) {
  let id = null;
  try {
    if (response.status === 202 && response.body === null)
      return new Response(null, { status: 202, headers: { "Cache-Control": "no-store" } });
    if (response.headers.get("Content-Type")?.split(";", 1)[0] !== "application/json") {
      await response.body?.cancel();
      return rpcError("UNSAFE_OUTPUT");
    }
    const message = await response.json();
    if (!object(message) || message.jsonrpc !== "2.0" || (message.id !== null && !isSafeRpcId(message.id)))
      return rpcError("UNSAFE_OUTPUT");
    id = message.id;
    if (onlyKeys(message, ["jsonrpc", "id", "error"]) && object(message.error))
      return canonicalError(response.status, message.error, id);
    if (response.status !== 200 || id === null || !onlyKeys(message, ["jsonrpc", "id", "result"]) || !safeResultEnvelope(message.result))
      return rpcError("UNSAFE_OUTPUT", id);
    const bytes = JSON.stringify(message);
    // content.text의 구조화 JSON 복제본까지 위에서 검사했습니다. 공개 본문 검사가 끝난 토큰의 인코딩만 제외합니다.
    const token = message.result.structuredContent?.token;
    if (!isSafeText(token === undefined ? bytes : bytes.replaceAll(token, ""))) return rpcError("UNSAFE_OUTPUT", id);
    return new Response(bytes, { status: 200, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
  } catch {
    return rpcError("UNSAFE_OUTPUT", id);
  }
}
