import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import {
  CallToolRequestSchema, isInitializeRequest, isJSONRPCRequest, ListToolsRequestSchema, SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import { createMemoryRateLimiter } from "./rate-limit.mjs";
import { createTokens } from "./tokens.mjs";
import { createTools, error, listedTools, specs } from "./tools.mjs";
import { dataNotice, safeResult } from "./output-data.mjs";

const maxBodyBytes = 16 * 1024;
const localLimiter = createMemoryRateLimiter();
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
let cachedSecret;
let cachedTools;
function toolsFor(secret) {
  if (cachedSecret !== secret) {
    cachedTools = createTools(createTokens(secret));
    cachedSecret = secret;
  }
  return cachedTools;
}
const transportError = (status, code, message, headers = {}, id = null) => Response.json(
  { jsonrpc: "2.0", error: { code, message }, id }, { status, headers: { "Cache-Control": "no-store", ...headers } },
);

async function bodyText(request) {
  const reader = request.body?.getReader();
  if (!reader) return "";
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let text = "";
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.byteLength;
      if (size > maxBodyBytes) {
        await reader.cancel();
        return null;
      }
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname !== "/mcp") return transportError(404, -32000, "MCP 경로는 /mcp입니다.");
    const origin = request.headers.get("Origin");
    if (origin !== null && origin !== env?.BMA_ALLOWED_ORIGIN)
      return transportError(403, -32000, "허용되지 않은 요청 출처예요.");
    if (request.method !== "POST")
      return transportError(405, -32000, "이 경로는 POST 요청을 받아요.", { Allow: "POST" });
    const secret = env?.BMA_HMAC_KEY;
    if (typeof secret !== "string" || new TextEncoder().encode(secret).length < 32)
      return transportError(503, -32000, "서명 설정을 확인해 주세요.");
    const useLocalLimiter = env.BMA_LOCAL_RATE_LIMITER === "1" && loopbackHosts.has(url.hostname);
    const limiter = env.BMA_RATE_LIMITER ?? (useLocalLimiter ? localLimiter : null);
    if (!limiter) return transportError(503, -32000, "호출 한도 설정을 확인해 주세요.");
    const key = request.headers.get("CF-Connecting-IP") || "unknown";
    try {
      if (!(await limiter.limit({ key })).success)
        return transportError(429, -32029, "분당 호출 한도를 넘었어요. 1분 뒤 다시 시도해 주세요.", { "Retry-After": "60" });
    } catch {
      return transportError(503, -32000, "호출 한도를 확인할 수 없어요. 잠시 뒤 다시 시도해 주세요.");
    }
    if (Number(request.headers.get("Content-Length")) > maxBodyBytes)
      return transportError(413, -32600, "요청 본문이 너무 커요.");
    let text;
    try {
      text = await bodyText(request);
    } catch {
      return transportError(400, -32700, "본문을 읽을 수 없어요.");
    }
    if (text === null) return transportError(413, -32600, "요청 본문이 너무 커요.");
    let parsedBody;
    try {
      parsedBody = JSON.parse(text);
    } catch {
      return transportError(400, -32700, "JSON 요청 형식을 확인해 주세요.");
    }
    if (Array.isArray(parsedBody))
      return transportError(400, -32600, "POST 요청에는 JSON-RPC 메시지 하나를 보내 주세요.");
    const version = request.headers.get("MCP-Protocol-Version");
    if (version !== null && !isInitializeRequest(parsedBody) && !SUPPORTED_PROTOCOL_VERSIONS.includes(version))
      return transportError(400, -32000, "지원되는 MCP 프로토콜 버전을 사용해 주세요.");
    if (isJSONRPCRequest(parsedBody) && parsedBody.method === "tools/call") {
      const call = CallToolRequestSchema.safeParse(parsedBody);
      if (!call.success || !Object.hasOwn(specs, call.data.params.name))
        return transportError(200, -32602, "INVALID_TOOL_CALL", {}, parsedBody.id);
    }

    const server = new Server({ name: "siljang-bma", version: "1.0.0" }, {
      capabilities: { tools: {} },
      instructions: dataNotice,
    });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listedTools }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const { name } = params;
      let output;
      try {
        const input = specs[name].schema.safeParse(params.arguments ?? {});
        output = safeResult(input.success ? await toolsFor(secret)[name](input.data) : error("INVALID_INPUT"));
      } catch {
        output = error("INTERNAL_ERROR");
      }
      return {
        content: [{ type: "text", text: JSON.stringify(output) }],
        structuredContent: output,
        ...(["INTERNAL_ERROR", "UNSAFE_OUTPUT"].includes(output.error?.code) && { isError: true }),
      };
    });
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      const response = await transport.handleRequest(request, { parsedBody });
      response.headers.set("Cache-Control", "no-store");
      return response;
    } catch {
      return transportError(500, -32603, "요청을 처리하지 못했어요.");
    } finally {
      await server.close();
    }
  },
};
