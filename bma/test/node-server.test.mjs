import assert from "node:assert/strict";
import { once } from "node:events";
import { ReadableStream } from "node:stream/web";
import test from "node:test";
import { createNodeServer, rateLimitIp } from "../src/node-server.mjs";

const headers = {
  Host: "builder.example",
  "Content-Type": "application/json",
  Accept: "application/json, text/event-stream",
};
const ping = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" });
const settings = { BMA_HMAC_KEY: "BMA public deterministic test fixture only" };

async function serve(t, env) {
  const server = createNodeServer(env);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve, reject) => server.close((err) => err ? reject(err) : resolve())));
  return (path, init) => fetch(`http://127.0.0.1:${server.address().port}${path}`, init);
}

const post = (extraHeaders = {}, body = ping) => ({
  method: "POST", headers: { ...headers, ...extraHeaders }, body,
});

test("컨테이너는 외부 호스트의 MCP 요청을 받고 상태 확인 경로를 제공", async (t) => {
  const send = await serve(t, settings);
  assert.equal((await send("/healthz")).status, 200);
  assert.equal((await send("/mcp", post())).status, 200);
  assert.equal((await send("/mcp", post({ Origin: "https://other.example" }))).status, 403);
  assert.equal((await send("/mcp")).status, 405);
});

test("키 누락과 짧은 값의 공개 ping 200, 변경 호출은 503, 임시 설정은 요청 ID 발급", async (t) => {
  for (const env of [{}, { BMA_HMAC_KEY: "short", BMA_GENERATE_EPHEMERAL_KEY: "1" }]) {
    const send = await serve(t, env);
    assert.equal((await send("/healthz")).status, 200);
    assert.equal((await send("/mcp", post())).status, 200);
    const denied = await send("/mcp", post({}, JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hold_slot", arguments: { date: "2026-12-04", time: "15:00" } },
    })));
    assert.equal(denied.status, 503);
    assert.equal((await denied.json()).error.message, "SIGNING_UNAVAILABLE");
  }
  const send = await serve(t, { BMA_GENERATE_EPHEMERAL_KEY: "1" });
  const call = (name, args) => post({}, JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args },
  }));
  const hold = async (endpoint) => {
    const response = await endpoint("/mcp", call("hold_slot", { date: "2026-12-04", time: "15:00" }));
    assert.equal(response.status, 200);
    const result = (await response.json()).result.structuredContent;
    assert.equal(result.status, "held");
    return result;
  };
  const first = await hold(send);
  assert.match(first.id, /^req_[0-9a-f]{32}$/);
  assert.notEqual((await hold(send)).id, first.id);
  const other = await serve(t, { BMA_GENERATE_EPHEMERAL_KEY: "1" });
  assert.notEqual((await hold(other)).id, first.id);
});

test("Origin 허용 설정과 스트리밍 본문의 16 KiB 상한 및 잘못된 UTF-8", async (t) => {
  const send = await serve(t, { ...settings, BMA_ALLOWED_ORIGIN: "https://builder.example, https://proxy.example" });
  assert.equal((await send("/mcp", post({ Origin: "https://builder.example" }))).status, 200);
  assert.equal((await send("/mcp", post({ Origin: "https://proxy.example" }))).status, 200);
  assert.equal((await send("/mcp", post({ Origin: "https://other.example" }))).status, 403);

  const chunked = new ReadableStream({
    start(controller) {
      for (let i = 0; i < 5; i++) controller.enqueue(new Uint8Array(4096).fill(32));
      controller.close();
    },
  });
  const large = await send("/mcp", { ...post({}, chunked), duplex: "half" });
  assert.equal(large.status, 413);
  assert.equal((await large.json()).error.code, -32600);
  const invalid = await send("/mcp", post({}, Uint8Array.of(0xff)));
  assert.equal(invalid.status, 400);
  assert.equal((await invalid.json()).error.code, -32700);
});

test("호출 한도는 프록시의 마지막 전달 IP만 사용하며 없거나 유효하지 않으면 소켓 주소 사용", () => {
  const socket = "127.0.0.1";
  assert.equal(rateLimitIp("192.0.2.1, 198.51.100.1", socket), "198.51.100.1");
  assert.equal(rateLimitIp("192.0.2.2, 198.51.100.1", socket), "198.51.100.1");
  assert.equal(rateLimitIp(" 2001:db8::1 ", socket), "2001:db8::1");
  assert.equal(rateLimitIp("192.0.2.1, invalid", socket), socket);
  assert.equal(rateLimitIp("192.0.2.1, ", socket), socket);
  assert.equal(rateLimitIp(null, socket), socket);
  assert.equal(rateLimitIp(null, undefined), "unknown");
});

test("전달 IP가 없는 요청은 소켓 주소로 한도를 공유", async (t) => {
  const send = await serve(t, settings);
  const statuses = [];
  for (let count = 0; count < 601; count += 30) {
    statuses.push(...await Promise.all(Array.from({ length: Math.min(30, 601 - count) }, async (_, i) => {
      const response = await send("/mcp", post({ "CF-Connecting-IP": `192.0.2.${i + 1}` }));
      await response.arrayBuffer();
      return response.status;
    })));
  }
  assert.equal(statuses.filter((status) => status === 200).length, 600);
  assert.equal(statuses.filter((status) => status === 429).length, 1);
  assert.equal((await send("/mcp", post({ "X-Forwarded-For": "192.0.2.1, invalid" }))).status, 429);
  assert.equal((await send("/mcp", post({ "X-Forwarded-For": "192.0.2.1, 198.51.100.1" }))).status, 200);
});
