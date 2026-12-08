// 로컬 합성 입력으로 실제 MCP JSON-RPC 메타데이터를 생성합니다. 배포 서버·비밀 값 사용 없음.
import assert from "node:assert/strict";
import worker from "../src/worker.mjs";

const protocol = "2025-11-25";
const env = { BMA_HMAC_KEY: "BMA public deterministic test fixture only", BMA_LOCAL_RATE_LIMITER: "1" };
const headers = {
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
  "MCP-Protocol-Version": protocol,
};
async function rpc(id, method, params) {
  const response = await worker.fetch(new Request("http://localhost:8787/mcp", {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", ...(id !== null && { id }), method, params }),
  }), env);
  assert.equal(response.status, id === null ? 202 : 200);
  if (id === null) return;
  const frame = await response.json();
  assert.equal(frame.id, id);
  assert.ok(frame.result);
  return frame;
}

const initialize = await rpc(1, "initialize", {
  protocolVersion: protocol, capabilities: {},
  clientInfo: { name: "siljang-demo-test", version: "1.0.0" },
});
assert.equal(Object.hasOwn(initialize.result, "instructions"), false);
await rpc(null, "notifications/initialized", {});
const tools = await rpc(2, "tools/list", {});
assert.deepEqual(tools.result.tools.map(tool => tool.name), ["get_shop_info", "get_quote", "check_date"]);
console.log(JSON.stringify({ initialize, "tools/list": tools }, null, 2));
