import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { isJsonContentType } from "@modelcontextprotocol/sdk/shared/mediaType.js";
import {
  CallToolRequestSchema, InitializeRequestSchema, isJSONRPCNotification, isJSONRPCRequest, ListToolsRequestSchema,
  PingRequestSchema, SUPPORTED_PROTOCOL_VERSIONS,
} from "@modelcontextprotocol/sdk/types.js";
import { createMemoryRateLimiter } from "./rate-limit.mjs";
import { createRequestStore } from "./requests.mjs";
import { createTools, error, listedTools, signedToolNames, specs } from "./tools.mjs";
import { safeResult } from "./output-data.mjs";
import { finalizeResponse, isSafeRpcId, rpcError } from "./response-boundary.mjs";

const maxBodyBytes = 16 * 1024;
const localLimiter = createMemoryRateLimiter();
const loopbackHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
let cachedSecret;
let cachedTools;
const publicTools = createTools(null);
function toolsFor(secret) {
  if (cachedSecret !== secret) {
    cachedTools = createTools(createRequestStore());
    cachedSecret = secret;
  }
  return cachedTools;
}
const requestSchemas = new Map([
  ["initialize", InitializeRequestSchema], ["ping", PingRequestSchema],
  ["tools/list", ListToolsRequestSchema], ["tools/call", CallToolRequestSchema],
]);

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

async function handleRequest(request, env) {
  const url = new URL(request.url);
  if (url.pathname !== "/mcp") return rpcError("NOT_FOUND");
  const origin = request.headers.get("Origin");
  if (origin !== null && origin !== env?.BMA_ALLOWED_ORIGIN)
    return rpcError("ORIGIN_FORBIDDEN");
  if (request.method !== "POST")
    return rpcError("METHOD_NOT_ALLOWED");
  const useLocalLimiter = env.BMA_LOCAL_RATE_LIMITER === "1" && loopbackHosts.has(url.hostname);
  const limiter = env.BMA_RATE_LIMITER ?? (useLocalLimiter ? localLimiter : null);
  if (!limiter) return rpcError("LIMITER_UNAVAILABLE");
  const key = request.headers.get("CF-Connecting-IP") || "unknown";
  try {
    if (!(await limiter.limit({ key })).success)
      return rpcError("RATE_LIMITED");
  } catch {
    return rpcError("LIMITER_UNAVAILABLE");
  }
  if (Number(request.headers.get("Content-Length")) > maxBodyBytes)
    return rpcError("BODY_TOO_LARGE");
  let text;
  try {
    text = await bodyText(request);
  } catch {
    return rpcError("PARSE_ERROR");
  }
  if (text === null) return rpcError("BODY_TOO_LARGE");
  let parsedBody;
  try {
    parsedBody = JSON.parse(text);
  } catch {
    return rpcError("PARSE_ERROR");
  }
  if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) return rpcError("INVALID_REQUEST");
  const version = request.headers.get("MCP-Protocol-Version");
  if (version !== null && parsedBody.method !== "initialize" && !SUPPORTED_PROTOCOL_VERSIONS.includes(version))
    return rpcError("UNSUPPORTED_VERSION");
  if (request.headers.has("Mcp-Session-Id")) return rpcError("INVALID_SESSION");
  const accept = request.headers.get("Accept");
  if (!accept?.includes("application/json") || !accept.includes("text/event-stream")) return rpcError("NOT_ACCEPTABLE");
  if (!isJsonContentType(request.headers.get("Content-Type"))) return rpcError("UNSUPPORTED_MEDIA_TYPE");
  if (Object.hasOwn(parsedBody, "id") && !isSafeRpcId(parsedBody.id)) return rpcError("INVALID_ID");
  if (!isJSONRPCRequest(parsedBody) && !isJSONRPCNotification(parsedBody)) return rpcError("INVALID_REQUEST");
  if (isJSONRPCNotification(parsedBody)) return new Response(null, { status: 202 });

  const schema = requestSchemas.get(parsedBody.method);
  if (!schema) return rpcError("METHOD_NOT_FOUND", parsedBody.id);
  const validated = schema.safeParse(parsedBody);
  const secret = env?.BMA_HMAC_KEY;
  if (parsedBody.method === "tools/call") {
    if (!validated.success || !Object.hasOwn(specs, validated.data.params.name) || parsedBody.params?.task !== undefined)
      return rpcError("INVALID_TOOL_CALL", parsedBody.id);
    if (signedToolNames.has(validated.data.params.name) && (typeof secret !== "string" || new TextEncoder().encode(secret).length < 32))
      return rpcError("SIGNING_UNAVAILABLE", parsedBody.id);
  } else if (!validated.success || parsedBody.params?.task !== undefined) {
    return rpcError("INVALID_ARGUMENTS", parsedBody.id);
  }

  const server = new Server({ name: "siljang-bma", version: "1.0.0" }, {
    capabilities: { tools: {} },
  });
  server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listedTools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    const { name } = params;
    let output;
    try {
      const input = specs[name].schema.safeParse(params.arguments ?? {});
      const tools = signedToolNames.has(name) ? toolsFor(secret) : publicTools;
      output = safeResult(input.success ? await tools[name](input.data) : error("INVALID_INPUT"));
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
    return await transport.handleRequest(request, { parsedBody });
  } catch {
    return rpcError("INTERNAL_ERROR");
  } finally {
    await server.close();
  }
}

export default {
  async fetch(request, env) {
    // SDK 연결 및 해제, HTTP 처리, 업무 검증의 예외까지 고정 응답으로 수렴시킵니다.
    let response;
    try {
      response = await handleRequest(request, env);
    } catch {
      response = rpcError("INTERNAL_ERROR");
    }
    return finalizeResponse(response);
  },
};
