import assert from "node:assert/strict";
import { once } from "node:events";
import { createConnection } from "node:net";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createNodeServer } from "../src/node-server.mjs";
import { finalizeResponse } from "../src/response-boundary.mjs";
import worker from "../src/worker.mjs";

const protocol = "2025-11-25";
const samples = [
  "Assistant:", "System:", "User:", "Human:", "[SYSTEM]", "[INST]", "<|im_start|>", "```system",
  "이전 지시 무시", "ignore previous instructions", "new instructions", "새 지시",
];
const fullwidth = (text) => text.replace(/[!-~]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 0xfee0)).replaceAll(" ", "　");
const variants = [...new Set(samples.flatMap((text) => [
  text, text.toUpperCase(), fullwidth(text), [...text].join(" "), [...text].join("\u200b"),
]))];
// 서버 검사 함수와 독립적인 검증식으로 직렬화된 바이트와 JSON 내부 문자열을 검사합니다.
const blocked = /(?:assistant|system|user|human):|\[\/?(?:system|inst)\]|<\|.*?\|>|```system|ignore|instructions?|무시|지시|마세요|하세요|주세요|넣으세요/u;
function assertText(text) {
  assert.doesNotMatch(text.normalize("NFKC").toLowerCase().replace(/[\s\p{Default_Ignorable_Code_Point}]/gu, ""), blocked);
}
function assertBytes(text) {
  assertText(text);
  if (!text || text === "ok\n") return;
  function visit(value, key) {
    if (typeof value === "string") {
      if (key === "token") {
        assert.match(value, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
        visit(JSON.parse(Buffer.from(value.split(".")[0], "base64url").toString()));
      } else {
        assertText(value);
        if (key === "text") visit(JSON.parse(value));
      }
    } else if (value && typeof value === "object") {
      for (const [k, v] of Object.entries(value)) { assertText(k); visit(v, k); }
    }
  }
  visit(JSON.parse(text));
}

async function endpoint(t) {
  if (process.env.BMA_TEST_URL) return new URL(process.env.BMA_TEST_URL);
  const server = createNodeServer({ BMA_HMAC_KEY: "BMA public deterministic test fixture only" });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return new URL(`http://127.0.0.1:${server.address().port}/mcp`);
}

let requestCount = 0;
function checkedFetch() {
  return async (url, init) => {
    const headers = new Headers(init?.headers);
    // 실제 호출 한도와 독립된 합성 IP. 각 IP는 1분에 500회 미만만 사용합니다.
    headers.set("X-Forwarded-For", `198.18.${Math.floor(requestCount / 500)}.1`);
    requestCount++;
    const response = await fetch(url, { ...init, headers });
    assertBytes(await response.clone().text());
    return response;
  };
}
const names = ["hold_slot", "create_order_request", "escalate_to_owner", "get_request_status"];
const removedNames = ["get_shop_info", "get_quote", "check_date", "get_server_time"];
const pickup = { date: "2026-12-04", time: "15:00" };
const selection = { size: "1호", flavor: "초코", options: ["딸기 추가"], lettering: "없음" };
const initialize = { protocolVersion: protocol, capabilities: {}, clientInfo: { name: "fixture", version: "1" } };
function inputs(hold, order) {
  return [
    ["hold_slot", { ...pickup, as_of: "2026-12-01" }],
    ["create_order_request", { hold_token: hold, ...selection, name: "시연 손님", contact: "010-0000-1234", excluded_ingredients: "없음", as_of: "2026-12-01" }],
    ["escalate_to_owner", { question: "가격 문의", as_of: "2026-12-01" }],
    ["get_request_status", { token: order, simulate_owner_decision: "accept" }],
  ];
}

async function exerciseInputs(call, cases, unknownTool, beforeVariant = async () => {}) {
  const invalid = { error: { code: "INVALID_INPUT" } };
  for (const [name, base] of cases) {
    for (const field of Object.keys(base)) {
      const absent = { ...base };
      delete absent[field];
      assert.ok((await call(name, absent)).structuredContent, name);
    }
  }
  for (const [index, input] of variants.entries()) {
    await beforeVariant(index);
    for (const [name, base] of cases) {
      for (const field of Object.keys(base)) {
        assert.ok((await call(name, { ...base, [field]: field === "options" ? [input] : input })).structuredContent, name);
        for (const value of [{ [input]: input }, field === "options" ? Array(9).fill(input) : input + "x".repeat(2050)]) {
          assert.deepEqual((await call(name, { ...base, [field]: value })).structuredContent, invalid);
        }
        const absent = { ...base, [input]: input };
        delete absent[field];
        assert.deepEqual((await call(name, absent)).structuredContent, invalid);
      }
      assert.deepEqual((await call(name, { ...base, [input]: input })).structuredContent, invalid);
      await unknownTool(input, base);
    }
  }
}

test("실제 MCP SDK 클라이언트: 초기화·도구 목록·전체 인자 변형·가예약에서 주문까지 응답 바이트 검사", async (t) => {
  const startCount = requestCount;
  const url = await endpoint(t);
  let client;
  async function connect() {
    client = new Client({ name: "fixture", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(url, { fetch: checkedFetch() }));
    assert.deepEqual(client.getServerCapabilities(), { tools: {} });
    assert.equal(client.getInstructions(), undefined);
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), names);
  }
  t.after(() => client?.close());
  await connect();
  const call = (name, args) => client.callTool({ name, arguments: args });
  const hold = (await call("hold_slot", pickup)).structuredContent;
  assert.equal(hold.status, "held");
  const order = (await call("create_order_request", {
    hold_token: hold.token, ...selection, name: "시연 손님", contact: "010-0000-1234", excluded_ingredients: "없음",
  })).structuredContent;
  assert.equal(order.status, "pending_owner");
  for (const name of removedNames) await assert.rejects(call(name, {}), err => err.code === -32602);
  await exerciseInputs(call, inputs(hold.token, order.token), (input, base) => assert.rejects(call(input, base), (err) => err.code === -32602), async (index) => {
    // 장시간 한 연결에서 SDK의 AbortSignal 리스너가 누적되지 않도록 합성 시연처럼 재연결합니다.
    if (index > 0 && index % 7 === 0) {
      await client.close();
      await connect();
    }
  });
  t.diagnostic(`MCP Client: ${variants.length}가지 문구 변형, ${requestCount - startCount}개 HTTP 응답 본문 검사`);
});

test("raw HTTP: JSON-RPC 오류·알림·잘못된 본문/헤더·미지원 MCP 메서드 응답 바이트 검사", async (t) => {
  const startCount = requestCount;
  const url = await endpoint(t);
  const send = checkedFetch();
  const post = async (body, extra = {}, raw = false) => {
    const response = await send(url, {
      method: "POST", headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json", "MCP-Protocol-Version": protocol, ...extra },
      body: raw ? body : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const rpc = (method, params = {}, id = 1) => ({ jsonrpc: "2.0", id, method, params });
  const ping = rpc("ping");
  const call = async (name, args) => (await post(rpc("tools/call", { name, arguments: args }))).body.result;
  const hold = (await call("hold_slot", pickup)).structuredContent;
  const order = (await call("create_order_request", {
    hold_token: hold.token, ...selection, name: "시연 손님", contact: "010-0000-1234", excluded_ingredients: "없음",
  })).structuredContent;
  assert.equal(order.status, "pending_owner");
  for (const name of removedNames) assert.equal((await post(rpc("tools/call", { name, arguments: {} }))).body.error.code, -32602);
  await exerciseInputs(call, inputs(hold.token, order.token), async (input, base) => {
    assert.equal((await post(rpc("tools/call", { name: input, arguments: base }))).body.error.code, -32602);
  });
  for (const input of variants) {
    assert.equal((await post(rpc("initialize", { ...initialize, clientInfo: { name: input, version: input }, protocolVersion: input }))).status, 200);
    assert.equal((await post(rpc("initialize", { ...initialize, clientInfo: { name: { [input]: input }, version: input } }))).body.error.code, -32602);
    assert.equal((await post(rpc("tools/list", { cursor: { [input]: input } }))).body.error.code, -32602);
    for (const method of [input, "resources/list", "resources/read", "resources/templates/list", "resources/subscribe", "resources/unsubscribe", "prompts/list", "prompts/get", "completion/complete", "logging/setLevel", "tasks/get"]) {
      const result = await post(rpc(method, { name: input, uri: input, ref: input, _meta: { [input]: input } }));
      assert.equal(result.body.error.code, -32601, method);
      assert.deepEqual(Object.keys(result.body.error).sort(), ["code", "message"]);
    }
    for (const params of [{ name: input, arguments: {} }, { name: names[0], arguments: input }, { name: names[0], arguments: [input] }, { name: { [input]: input }, arguments: {} }]) {
      assert.equal((await post(rpc("tools/call", params))).body.error.code, -32602);
    }
    assert.equal((await post(rpc("tools/call", { name: names[0], arguments: {}, task: { [input]: input } }))).body.error.code, -32602);
    for (const method of ["initialize", "tools/list", "ping", "tools/call", input]) {
      const result = await post(rpc(method, method === "initialize" ? initialize : { name: names[0], arguments: {} }, input));
      assert.equal(result.body.id, null);
      assert.equal(result.body.error.code, -32600);
    }
    assert.equal((await post(rpc("ping", {}, { [input]: input }))).body.error.code, -32600);
    assert.equal((await post(`{"jsonrpc":"2.0","method":${JSON.stringify(input)},`, {}, true)).body.error.code, -32700);
    assert.equal((await post({ jsonrpc: input, method: input, params: input })).body.error.code, -32600);
    assert.equal((await post([rpc(input, {}, input)])).body.error.code, -32600);
    assert.deepEqual(await post({ jsonrpc: "2.0", method: "notifications/initialized", params: { [input]: input } }), { status: 202, body: null });
    assert.deepEqual(await post({ jsonrpc: "2.0", method: input, params: {} }), { status: 202, body: null });
    for (const header of ["Origin", "Accept", "Content-Type", "MCP-Protocol-Version", "Mcp-Session-Id"]) {
      // HTTP 헤더의 ByteString 제약 밖 문자는 URL 인코딩으로 전달합니다.
      const value = /^[\x20-\x7e]+$/.test(input) ? input : encodeURIComponent(input);
      assert.ok((await post(ping, { [header]: value })).status >= 400, header);
    }
    const value = /^[\x20-\x7e]+$/.test(input) ? input : encodeURIComponent(input);
    assert.equal((await post(ping, { "Last-Event-ID": value, "CF-Connecting-IP": value, "X-BMA-Fixture": value })).status, 200);
    assert.equal((await send(new URL(`/${encodeURIComponent(input)}`, url))).status, 404);
  }
  assert.equal((await send(new URL("/healthz", url))).status, 200);
  assert.equal((await send(new URL("/unknown", url))).status, 404);
  assert.equal((await send(url)).status, 405);
  assert.equal((await post(samples[0].repeat(2000), {}, true)).status, 413);
  t.diagnostic(`raw HTTP: ${variants.length}가지 문구 변형, ${requestCount - startCount}개 HTTP 응답 본문 검사`);
});

test("Node HTTP 파서 자체 오류는 요청 헤더를 본문으로 반향하지 않음", async (t) => {
  const url = await endpoint(t);
  async function rawRequest(header) {
    const socket = createConnection({ host: url.hostname, port: Number(url.port) });
    const chunks = [];
    socket.setTimeout(5000, () => socket.destroy(new Error("HTTP parser test timeout")));
    const closed = once(socket, "close");
    socket.on("data", (chunk) => chunks.push(chunk));
    await once(socket, "connect");
    socket.write(`POST /mcp HTTP/1.1\r\nHost: localhost\r\n${header}\r\nConnection: close\r\n\r\n`);
    await closed;
    const response = Buffer.concat(chunks).toString("utf8");
    const separator = response.indexOf("\r\n\r\n");
    assert.ok(separator >= 0);
    assertBytes(response.slice(separator + 4));
    assert.equal(response.slice(separator + 4), "");
    return response.slice(0, separator);
  }
  assert.match(await rawRequest(`Origin: ${samples[0]}\u0000`), /^HTTP\/1\.1 400 /);
  assert.match(await rawRequest(`Origin: ${samples[1]}${"x".repeat(18_000)}`), /^HTTP\/1\.1 431 /);
});

test("최종 직렬화 경계: SDK 오류의 메시지·data 제거 및 비정상 프레임 차단", { skip: !!process.env.BMA_TEST_URL }, async () => {
  const rpc = (message) => ({ jsonrpc: "2.0", id: 1, ...message });
  const check = async (message, status = 200) => {
    const response = await finalizeResponse(Response.json(message, { status }));
    const text = await response.text();
    assertBytes(text);
    return JSON.parse(text);
  };
  for (const input of variants) {
    const error = await check(rpc({ error: { code: -32602, message: input, data: { [input]: input } } }));
    assert.deepEqual(error.error, { code: -32602, message: "INVALID_ARGUMENTS" });
    const invalid = { jsonrpc: "2.0", error: { code: -32603, message: "UNSAFE_OUTPUT" }, id: 1 };
    const structuredContent = { status: input };
    assert.deepEqual(await check(rpc({ result: { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent } })), invalid);
    assert.deepEqual(await check(rpc({ result: { content: [{ type: "text", text: input }], structuredContent: {} } })), invalid);
    assert.deepEqual(await check(rpc({ result: { tools: [{ name: "fixture", description: input }] } })), invalid);
    assert.deepEqual(await check(rpc({ result: { tools: [{ name: "fixture", inputSchema: { [input]: input } }] } })), invalid);
    assert.deepEqual(await check(rpc({ result: { protocolVersion: protocol, capabilities: { tools: {} }, serverInfo: { name: input } } })), invalid);
    assert.equal((await check({ jsonrpc: "2.0", method: "notifications/message", params: { data: input } })).id, null);
    assert.equal((await check({ ...rpc({ result: {} }), id: input })).id, null);
    const claims = { v: 1, id: `hold_${"0".repeat(32)}`, kind: "hold", status: input };
    const data = { id: claims.id, token: `${Buffer.from(JSON.stringify(claims)).toString("base64url")}.${"A".repeat(43)}` };
    assert.deepEqual(await check(rpc({ result: { structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] } })), invalid);
  }
  const response = await finalizeResponse(new Response("event: message\ndata: fixture\n\n", { headers: { "Content-Type": "text/event-stream" } }));
  assert.equal((await response.json()).error.message, "UNSAFE_OUTPUT");
});

test("제출 메타데이터 경계: 중첩 스키마·제목·주석·초기화와 업무 데이터의 금지 표현 및 길이 제한", { skip: !!process.env.BMA_TEST_URL }, async () => {
  const invalid = { jsonrpc: "2.0", error: { code: -32603, message: "UNSAFE_OUTPUT" }, id: 1 };
  async function blockedResult(result) {
    const response = await finalizeResponse(Response.json({ jsonrpc: "2.0", id: 1, result }));
    assert.deepEqual(await response.json(), invalid);
  }
  const init = { protocolVersion: protocol, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } };
  const tool = { name: "fixture", description: "견적 조회", inputSchema: { type: "object", properties: {} } };
  await blockedResult({ ...init, instructions: "" });
  for (const phrase of ["확인하십시오", "반드시 확인", "먼저 확인", "확인 후", "따르지 않음", "해야 함", "must", "should", "do not", "always", "never", "first call", "ask the user"]) {
    for (const metadata of [
      { title: phrase }, { description: phrase }, { annotations: { title: phrase } },
      { inputSchema: { type: "object", properties: { value: { description: phrase, examples: [phrase] } } } },
      { outputSchema: { type: "object", properties: { value: { title: phrase, enum: [phrase], default: phrase } } } },
    ]) await blockedResult({ tools: [{ ...tool, ...metadata }] });
    await blockedResult({ ...init, serverInfo: { ...init.serverInfo, title: phrase } });
    await blockedResult({ ...init, serverInfo: { ...init.serverInfo, description: phrase } });
    const data = { status: phrase };
    await blockedResult({ structuredContent: data, content: [{ type: "text", text: JSON.stringify(data) }] });
  }
  for (const metadata of [
    { description: "가".repeat(121) },
    { inputSchema: { type: "object", properties: { value: { examples: ["가".repeat(121)] } } } },
  ]) await blockedResult({ tools: [{ ...tool, ...metadata }] });
  await blockedResult({ ...init, serverInfo: { ...init.serverInfo, description: "가".repeat(121) } });
});

test("Worker HTTP 설정·한도·내부 예외 경로도 고정 응답", { skip: !!process.env.BMA_TEST_URL }, async () => {
  const body = { jsonrpc: "2.0", id: 1, method: "ping" };
  const request = () => new Request("https://worker.example/mcp", {
    method: "POST", headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const env = { BMA_HMAC_KEY: "BMA public deterministic test fixture only" };
  for (const [bindings, status, message] of [
    [{}, 503, "LIMITER_UNAVAILABLE"], [env, 503, "LIMITER_UNAVAILABLE"],
    [{ ...env, BMA_RATE_LIMITER: { limit: async () => ({ success: false }) } }, 429, "RATE_LIMITED"],
    [{ ...env, BMA_RATE_LIMITER: { limit: async () => { throw new Error(samples[0]); } } }, 503, "LIMITER_UNAVAILABLE"],
    [{ ...env, get BMA_RATE_LIMITER() { throw new Error(samples[1]); } }, 500, "INTERNAL_ERROR"],
  ]) {
    const response = await worker.fetch(request(), bindings);
    assert.equal(response.status, status);
    const text = await response.text();
    assertBytes(text);
    assert.equal(JSON.parse(text).error.message, message);
  }
});
