import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { createTokens } from "./tokens.mjs";
import { createTools, error, listedTools, specs } from "./tools.mjs";

const maxBodyBytes = 16 * 1024;
const transportError = (status, code, message, headers = {}) => Response.json(
  { jsonrpc: "2.0", error: { code, message }, id: null }, { status, headers },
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

    const tools = createTools(createTokens(secret));
    const server = new Server({ name: "siljang-bma", version: "1.0.0" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: listedTools }));
    server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
      const { name } = params;
      let output;
      try {
        const input = Object.hasOwn(specs, name) ? specs[name].schema.safeParse(params.arguments ?? {}) : null;
        output = input?.success ? await tools[name](input.data) : error("INVALID_INPUT");
      } catch {
        output = error("INTERNAL_ERROR");
      }
      return {
        content: [{ type: "text", text: JSON.stringify(output) }],
        structuredContent: output,
        ...(output.code && { isError: true }),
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
