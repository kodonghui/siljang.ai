import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/worker.mjs";

const url = process.env.BMA_TEST_URL ?? "http://localhost:8787/mcp";
const protocol = "2025-11-25";
const env = { BMA_HMAC_KEY: "BMA public deterministic test fixture only", BMA_LOCAL_RATE_LIMITER: "1" };
const as_of = "2026-12-01";
const names = [
  "get_shop_info", "get_quote", "check_date", "hold_slot",
  "create_order_request", "escalate_to_owner", "get_request_status",
];

const nextTestIp = (() => {
  let octet = 1;
  return () => `192.0.2.${octet++}`;
})();

function post(body, ip = nextTestIp(), version = protocol) {
  return new Request(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": version,
      "CF-Connecting-IP": process.env.BMA_TEST_CONTAINER === "1" ? "198.51.100.2" : ip,
      "X-Forwarded-For": `198.51.100.1, ${ip}`,
    },
    body: JSON.stringify(body),
  });
}

const sendRpc = (request) => process.env.BMA_TEST_URL ? fetch(request) : worker.fetch(request, env);

function session(ip = nextTestIp()) {
  let id = 0;
  const frames = [];
  async function rpc(method, params = {}, notification = false) {
    const response = await sendRpc(post({ jsonrpc: "2.0", ...(!notification && { id: ++id }), method, params }, ip));
    assert.equal(response.headers.get("Mcp-Session-Id"), null);
    assert.equal(response.status, notification ? 202 : 200);
    if (notification) return;
    const bytes = Buffer.from(await response.arrayBuffer());
    frames.push(bytes);
    const body = JSON.parse(bytes);
    assert.equal(body.id, id);
    assert.ok(body.result, JSON.stringify(body.error));
    return body.result;
  }

  return {
    frames,
    async start() {
      const init = await rpc("initialize", {
        protocolVersion: protocol,
        capabilities: {},
        clientInfo: { name: "siljang-demo-test", version: "1.0.0" },
      });
      assert.equal(init.protocolVersion, protocol);
      assert.equal(init.serverInfo.name, "siljang-bma");
      await rpc("notifications/initialized", {}, true);
      const { tools } = await rpc("tools/list");
      assert.deepEqual(tools.map((tool) => tool.name), names);
      for (const tool of tools) {
        assert.equal(tool.inputSchema.type, "object");
        assert.equal(tool.inputSchema.additionalProperties, false);
        assert.ok(tool.description);
      }
    },
    async call(name, args, isError = false) {
      const result = await rpc("tools/call", { name, arguments: args });
      assert.equal(Object.hasOwn(result, "isError"), isError);
      if (isError) assert.equal(result.isError, true);
      assert.equal(result.content[0].type, "text");
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
      return result.structuredContent;
    },
  };
}

const selection = { size: "1호", flavor: "초코", options: ["딸기 추가"], lettering: "생일 축하해" };
const pickup = { date: "2026-12-04", time: "15:00" };
const contact = "010-0000-1234";

const scenarios = {
  async "레터링 견적부터 사장님 수락까지"(client, dateArgs) {
    const shop = await client.call("get_shop_info", {});
    assert.equal(shop.shop_name, "온도 케이크");
    const quote = await client.call("get_quote", { ...selection, ...dateArgs });
    assert.equal(quote.amount, 49500);
    assert.equal(quote.valid_until, "2026-12-01T15:00:00.000Z");
    assert.match(quote.message, /자리는 잡지 않아요/);
    assert.equal((await client.call("check_date", { ...pickup, ...dateArgs })).available, true);
    const hold = await client.call("hold_slot", { ...pickup, ...dateArgs });
    assert.equal(hold.expires_at, "2026-11-30T15:30:00.000Z");
    assert.match(hold.message, /시연.*30분/);
    assert.match(hold.message, /실제 픽업 자리는 확보되지/);
    assert.equal(Object.hasOwn(hold, "iat"), false);
    const base = { hold_token: hold.token, ...selection, ...dateArgs };
    const missing = await client.call("create_order_request", base);
    assert.deepEqual(missing.missing_fields, ["name", "contact", "excluded_ingredients"]);
    assert.equal(Object.hasOwn(missing, "token"), false);
    const order = await client.call("create_order_request", {
      ...base, name: "시연 손님", contact, excluded_ingredients: "없음",
    });
    assert.equal(order.status, "pending_owner");
    assert.equal(order.contact_masked, "[전화번호1]");
    assert.equal(order.amount, quote.amount);
    const decision = await client.call("get_request_status", {
      token: order.token, simulate_owner_decision: "accept",
    });
    assert.equal(decision.status, "accepted");
    assert.equal(decision.id, order.id);
    assert.equal((await client.call("get_request_status", { token: decision.token })).status, "accepted");
    const encoded = order.token.split(".")[0];
    assert.doesNotMatch(Buffer.from(encoded, "base64url").toString(), /010-0000-1234|01000001234|시연 손님|생일 축하해/);
  },
  async "마감일에 가까운 날짜 세 개 추천 뒤 가예약"(client, dateArgs) {
    const closed = { ...pickup, date: "2026-12-05", ...dateArgs };
    const result = await client.call("check_date", closed);
    assert.equal(result.status, "closed");
    assert.deepEqual(result.alternatives.map((slot) => slot.date), ["2026-12-04", "2026-12-03", "2026-12-02"]);
    assert.equal((await client.call("hold_slot", closed)).code, "SLOT_UNAVAILABLE");
    const hold = await client.call("hold_slot", { ...result.alternatives[0], ...dateArgs });
    assert.equal(hold.status, "held");
  },
  async "알레르기 질문을 사장님께 전달"(client, dateArgs) {
    const question = "우유 알레르기 있는데 먹어도 돼요?";
    const handoff = await client.call("escalate_to_owner", { question, ...dateArgs });
    assert.equal(handoff.reason, "edibility");
    assert.equal(handoff.status, "pending_owner");
    assert.equal(handoff.requested_at, "2026-11-30T15:00:00.000Z");
    assert.match(handoff.message, /사장님/);
    assert.match(handoff.example_owner_reply, /교차 접촉/);
    assert.doesNotMatch(Buffer.from(handoff.token.split(".")[0], "base64url").toString(), /우유 알레르기/);
    const status = await client.call("get_request_status", { token: handoff.token });
    assert.equal(status.status, "pending_owner");
    const general = await client.call("escalate_to_owner", { question: "이 장식을 먹어도 되나요?", ...dateArgs });
    assert.equal(general.reason, "edibility");
    assert.equal(general.status, "pending_owner");
  },
};

for (const [name, run] of Object.entries(scenarios)) {
  test(`${name} · 심사 이후 기준일 생략 3회와 명시 1회 응답 바이트 일치`, async (t) => {
    const judgingDates = [
      "2026-12-15T00:00:00Z", "2026-12-16T15:00:00Z",
      "2027-01-01T00:00:00Z", "2027-02-01T00:00:00Z",
    ];
    if (!process.env.BMA_TEST_URL) t.mock.timers.enable({ apis: ["Date"], now: new Date(judgingDates[0]) });
    const runs = [];
    for (const [i, judgingDate] of judgingDates.entries()) {
      if (!process.env.BMA_TEST_URL) t.mock.timers.setTime(Date.parse(judgingDate));
      const client = session();
      await client.start();
      await run(client, i === 3 ? { as_of } : {});
      runs.push(client.frames);
    }
    assert.deepEqual(runs[1], runs[0]);
    assert.deepEqual(runs[2], runs[0]);
    assert.deepEqual(runs[3], runs[0]);
  });
}

test("가예약과 주문 요청 한쪽만 기준일 생략해도 동일하고 다른 기준일은 거절", async (t) => {
  if (!process.env.BMA_TEST_URL)
    t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-12-15T00:00:00Z") });
  const client = session();
  const explicitHold = await client.call("hold_slot", { ...pickup, as_of });
  const input = {
    hold_token: explicitHold.token, ...selection, name: "시연 손님", contact, excluded_ingredients: null,
  };
  const implicitOrder = await client.call("create_order_request", input);
  assert.equal(implicitOrder.status, "pending_owner");
  assert.deepEqual(await client.call("create_order_request", { ...input, as_of }), implicitOrder);
  const implicitHold = await client.call("hold_slot", pickup);
  assert.deepEqual(implicitHold, explicitHold);
  assert.deepEqual(await client.call("create_order_request", { ...input, hold_token: implicitHold.token, as_of }), implicitOrder);
  assert.equal((await client.call("create_order_request", { ...input, as_of: "2026-12-02" })).code, "INVALID_TOKEN");

  const otherHold = await client.call("hold_slot", { ...pickup, as_of: "2026-12-02" });
  assert.notEqual(otherHold.id, implicitHold.id);
  assert.equal((await client.call("create_order_request", { ...input, hold_token: otherHold.token })).code, "INVALID_TOKEN");
  assert.equal((await client.call("create_order_request", {
    ...input, hold_token: otherHold.token, as_of: "2026-12-02",
  })).status, "pending_owner");
});

test("입력 오류, 위조 토큰, 종류 및 종결 상태를 고정 코드로 구분", async () => {
  const client = session();
  await client.start();
  assert.deepEqual(await client.call("get_quote", { ...selection, lettering: "가".repeat(31) }), {
    code: "INVALID_INPUT", message: "도구 입력 형식과 길이를 확인해 주세요.",
  });
  assert.equal((await client.call("get_request_status", { token: "abc.def" })).code, "INVALID_TOKEN");
  const hold = await client.call("hold_slot", { ...pickup, as_of });
  assert.equal((await client.call("get_request_status", { token: hold.token })).code, "INVALID_TOKEN");
  const handoff = await client.call("escalate_to_owner", { question: "가격표에 없는 모형 케이크도 되나요?" });
  const rejected = await client.call("get_request_status", { token: handoff.token, simulate_owner_decision: "reject" });
  assert.equal(rejected.status, "rejected");
  assert.deepEqual(await client.call("get_request_status", {
    token: rejected.token, simulate_owner_decision: "reject",
  }), rejected);
  const conflict = await client.call("get_request_status", {
    token: rejected.token, simulate_owner_decision: "accept",
  });
  assert.equal(conflict.code, "DECISION_FINAL");
  assert.match(conflict.message, /제출한 토큰/);
  assert.equal((await client.call("get_request_status", { token: handoff.token })).status, "pending_owner");
});

test("레터링 없음 문자열과 null은 같은 견적", async () => {
  const client = session();
  const without = await client.call("get_quote", { ...selection, lettering: null });
  assert.equal(without.amount, 46500);
  assert.deepEqual(await client.call("get_quote", { ...selection, lettering: "없음" }), without);
  assert.deepEqual(await client.call("get_quote", { ...selection, lettering: " 없음 " }), without);
});

test("없음·null 주문은 같은 토큰과 ID, 누락·공백은 추가 질문", async () => {
  const client = session();
  const hold = await client.call("hold_slot", pickup);
  const { lettering: _lettering, ...items } = selection;
  const base = { hold_token: hold.token, ...items, name: "시연 손님", contact };
  const missing = await client.call("create_order_request", base);
  assert.deepEqual(missing.missing_fields, ["lettering", "excluded_ingredients"]);
  assert.deepEqual((await client.call("create_order_request", { ...base, lettering: "", excluded_ingredients: "  " })).missing_fields, missing.missing_fields);
  const none = await client.call("create_order_request", { ...base, lettering: null, excluded_ingredients: null });
  assert.equal(none.status, "pending_owner");
  assert.equal(none.amount, 46500);
  for (const [lettering, excluded_ingredients] of [["없음", "없음"], [null, "없음"], ["없음", null], [" 없음 ", " 없음 "]]) {
    assert.deepEqual(await client.call("create_order_request", { ...base, lettering, excluded_ingredients }), none);
  }
});

test("업무 결과는 오류 플래그 없이 코드와 메시지 전달", async () => {
  const client = session();
  for (const [args, code] of [
    [{ ...selection, size: "등록되지 않은 크기" }, "OUTSIDE_PRICE_LIST"],
    [{ ...selection, flavor: "말차", options: ["초코 장식"] }, "COMBINATION_EXCLUDED"],
  ]) {
    const result = await client.call("get_quote", args);
    assert.equal(result.code, code);
    assert.ok(result.message);
  }
  const closed = await client.call("hold_slot", { ...pickup, date: "2026-12-05" });
  assert.equal(closed.code, "SLOT_UNAVAILABLE");
  assert.deepEqual(closed.alternatives.map((slot) => slot.date), ["2026-12-04", "2026-12-03", "2026-12-02"]);
  const hold = await client.call("hold_slot", pickup);
  const invalidContact = await client.call("create_order_request", {
    hold_token: hold.token, ...selection, name: "시연 손님", contact: "전화번호 아님", excluded_ingredients: "없음",
  });
  assert.equal(invalidContact.code, "INVALID_CONTACT");
  assert.ok(invalidContact.message);
});

test("내부 오류만 MCP 오류 플래그로 전달", { skip: !!process.env.BMA_TEST_URL }, async (t) => {
  t.mock.method(crypto.subtle, "sign", async () => { throw new Error("합성 내부 오류"); });
  const client = session();
  const result = await client.call("hold_slot", { ...pickup, time: "18:00" }, true);
  assert.equal(result.code, "INTERNAL_ERROR");
  assert.doesNotMatch(result.message, /합성 내부 오류/);
});

test("가예약 캐시는 서명 값 변경 후 이전 결과를 공유하지 않음", { skip: !!process.env.BMA_TEST_URL }, async () => {
  const request = () => post({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "hold_slot", arguments: pickup } });
  const syntheticA = { ...env, BMA_HMAC_KEY: "BMA public deterministic fixture A only" };
  const syntheticB = { ...env, BMA_HMAC_KEY: "BMA public deterministic fixture B only" };
  const hold = async (bindings) => (await (await worker.fetch(request(), bindings)).json()).result.structuredContent;
  const [first, other] = await Promise.all([hold(syntheticA), hold(syntheticB)]);
  assert.equal(first.status, "held");
  assert.equal(other.status, "held");
  assert.notEqual(first.id, other.id);
  assert.notEqual(first.token, other.token);
  assert.deepEqual(await hold(syntheticA), first);
});

test("도구 목록에 실제 달력 일자, 공백이 아닌 질문, 제출 토큰 상태 제약을 표시", async () => {
  const response = await sendRpc(post({ jsonrpc: "2.0", id: 1, method: "tools/list" }));
  const { result: { tools } } = await response.json();
  const schema = (name) => tools.find((tool) => tool.name === name).inputSchema.properties;
  const description = (name) => tools.find((tool) => tool.name === name).description;
  for (const name of ["get_quote", "create_order_request"]) {
    assert.match(description(name), /없으면.*없음/);
    assert.doesNotMatch(description(name), /null/);
  }
  assert.match(schema("check_date").date.description, /실제 달력 일자/);
  assert.match(schema("hold_slot").as_of.description, /실제 달력 일자/);
  for (const name of ["get_quote", "check_date", "hold_slot", "create_order_request", "escalate_to_owner"]) {
    assert.match(schema(name).as_of.description, /2026-12-01/);
    assert.match(schema(name).as_of.description, /시연에서는 생략합니다\. 실제 오늘 날짜나 픽업 날짜를 넣지 않습니다/);
  }
  for (const name of ["check_date", "hold_slot"]) {
    assert.match(description(name), /상대 날짜는 시연 기준일\(2026-12-01 화요일\)로 계산해 YYYY-MM-DD로 date에 넣습니다/);
  }
  for (const name of ["get_shop_info", "get_quote", "create_order_request", "escalate_to_owner", "get_request_status"]) {
    assert.doesNotMatch(description(name), /상대 날짜/);
  }
  assert.equal(new RegExp(schema("escalate_to_owner").question.pattern).test(" \t\n"), false);
  assert.match(tools.find((tool) => tool.name === "get_request_status").description, /제출한 토큰/);
  const client = session();
  const shop = await client.call("get_shop_info", {});
  assert.equal(shop.demo_reference_date, as_of);
  assert.equal(shop.demo_reference_weekday, "화요일");
  assert.equal((await client.call("check_date", { ...pickup, date: "2026-02-30" })).code, "INVALID_INPUT");
  assert.equal((await client.call("check_date", { ...pickup, date: "이번 주 토요일" })).code, "INVALID_INPUT");
  assert.equal((await client.call("escalate_to_owner", { question: " \t" })).code, "INVALID_INPUT");
});

test("잘못된 도구명과 인자 컨테이너는 JSON-RPC -32602로 응답", async () => {
  for (const params of [
    { name: "unknown", arguments: {} },
    ...[[], null, "잘못된 입력"].map((args) => ({ name: "get_quote", arguments: args })),
  ]) {
    const response = await sendRpc(post({ jsonrpc: "2.0", id: "call-id", method: "tools/call", params }));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.id, "call-id");
    assert.equal(body.error.code, -32602);
    assert.match(body.error.message, /도구|인자/);
  }
});

const ping = { jsonrpc: "2.0", id: 1, method: "ping" };

test("POST 한 건에 JSON-RPC 배열을 거절", async () => {
  const response = await sendRpc(post([ping]));
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, -32600);
});

test("미지원 MCP 버전은 도구명·인자 검사보다 먼저 동일하게 거절", async () => {
  for (const params of [
    { name: "unknown", arguments: {} },
    { name: "get_quote", arguments: [] },
    { name: "get_quote", arguments: selection },
  ]) {
    const body = { jsonrpc: "2.0", id: 1, method: "tools/call", params };
    const response = await sendRpc(post(body, nextTestIp(), "2000-01-01"));
    assert.equal(response.status, 400);
    assert.equal((await response.json()).error.code, -32000);
  }
});

test("IP별 600회 제한과 Cloudflare 바인딩 우선 적용", async () => {
  const ip = nextTestIp();
  // 분이 바뀌면 허용 횟수가 초기화되므로 고정 시계 대체는 별도 단위 시험에서 검증합니다.
  if (!process.env.BMA_TEST_URL) {
    const keys = [];
    const denied = { ...env, BMA_RATE_LIMITER: { async limit({ key }) { keys.push(key); return { success: false }; } } };
    const response = await worker.fetch(post(ping, ip), denied);
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("Retry-After"), "60");
    assert.equal((await response.json()).error.code, -32029);
    assert.deepEqual(keys, [ip]);
  }
  const responses = [];
  for (let count = 0; count < 601; count += 30) {
    responses.push(...await Promise.all(Array.from({ length: Math.min(30, 601 - count) }, () => sendRpc(post(ping, ip)))));
  }
  assert.equal(responses.filter((response) => response.status === 200).length, 600);
  assert.equal(responses.filter((response) => response.status === 429).length, 1);
  assert.equal((await sendRpc(post(ping))).status, 200);
});

test("HTTP 경로, 출처, 메서드, 본문 크기와 설정 오류", async () => {
  const send = (route, init) => {
    const request = new Request(new URL(route, url), init);
    return process.env.BMA_TEST_URL ? fetch(request) : worker.fetch(request, env);
  };
  assert.equal((await send("/unknown")).status, 404);
  assert.equal((await send("/mcp", { headers: { Origin: "https://other.example" } })).status, 403);
  assert.equal((await send("/mcp")).status, 405);
  assert.equal((await send("/mcp", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: " ".repeat(17_000),
  })).status, 413);
  if (!process.env.BMA_TEST_URL) {
    const response = await worker.fetch(new Request(url, { method: "POST" }), {});
    assert.equal(response.status, 503);
    const missingBinding = await worker.fetch(post(ping), { BMA_HMAC_KEY: env.BMA_HMAC_KEY });
    assert.equal(missingBinding.status, 503);
    assert.equal((await missingBinding.json()).error.code, -32000);
    const publicRequest = new Request("https://worker.example/mcp", post(ping));
    assert.equal((await worker.fetch(publicRequest, env)).status, 503);
    const explicitLocal = await worker.fetch(post(ping), env);
    assert.equal(explicitLocal.status, 200);
  }
});
