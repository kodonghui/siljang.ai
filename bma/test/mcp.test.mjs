import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/worker.mjs";

const url = process.env.BMA_TEST_URL ?? "http://localhost:8787/mcp";
const protocol = "2025-11-25";
const env = { BMA_HMAC_KEY: "BMA public deterministic test fixture only" };
const as_of = "2026-12-01";
const names = [
  "get_shop_info", "get_quote", "check_date", "hold_slot",
  "create_order_request", "escalate_to_owner", "get_request_status",
];

function session() {
  let id = 0;
  const frames = [];
  async function rpc(method, params = {}, notification = false) {
    const request = new Request(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": protocol,
      },
      body: JSON.stringify({ jsonrpc: "2.0", ...(!notification && { id: ++id }), method, params }),
    });
    const response = await (process.env.BMA_TEST_URL ? fetch(request) : worker.fetch(request, env));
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
      assert.equal(Boolean(result.isError), isError);
      assert.equal(result.content[0].type, "text");
      assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
      return result.structuredContent;
    },
  };
}

const selection = { size: "1호", flavor: "초코", options: ["딸기 추가"], lettering: "생일 축하해" };
const pickup = { date: "2026-12-04", time: "15:00", as_of };
const contact = "010-0000-1234";

const scenarios = {
  async "레터링 견적부터 사장님 수락까지"(client) {
    const shop = await client.call("get_shop_info", {});
    assert.equal(shop.shop_name, "온도 케이크");
    const quote = await client.call("get_quote", { ...selection, as_of });
    assert.equal(quote.amount, 49500);
    assert.equal(quote.valid_until, "2026-12-01T15:00:00.000Z");
    assert.match(quote.message, /자리는 잡지 않아요/);
    assert.equal((await client.call("check_date", pickup)).available, true);
    const hold = await client.call("hold_slot", pickup);
    assert.equal(hold.expires_at, "2026-11-30T15:30:00.000Z");
    const base = { hold_token: hold.token, ...selection, as_of };
    const missing = await client.call("create_order_request", base);
    assert.deepEqual(missing.missing_fields, ["name", "contact", "excluded_ingredients"]);
    assert.equal(Object.hasOwn(missing, "token"), false);
    const order = await client.call("create_order_request", {
      ...base, name: "시연 손님", contact, excluded_ingredients: null,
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
  async "마감일에 가까운 날짜 세 개 추천 뒤 가예약"(client) {
    const closed = { ...pickup, date: "2026-12-05" };
    const result = await client.call("check_date", closed);
    assert.equal(result.status, "closed");
    assert.deepEqual(result.alternatives.map((slot) => slot.date), ["2026-12-04", "2026-12-03", "2026-12-02"]);
    assert.equal((await client.call("hold_slot", closed, true)).code, "SLOT_UNAVAILABLE");
    const hold = await client.call("hold_slot", { ...result.alternatives[0], as_of });
    assert.equal(hold.status, "held");
  },
  async "알레르기 질문을 사장님께 전달"(client) {
    const question = "우유 알레르기 있는데 먹어도 돼요?";
    const handoff = await client.call("escalate_to_owner", { question, as_of });
    assert.equal(handoff.reason, "edibility");
    assert.equal(handoff.status, "pending_owner");
    assert.match(handoff.message, /사장님/);
    assert.match(handoff.example_owner_reply, /교차 접촉/);
    assert.doesNotMatch(Buffer.from(handoff.token.split(".")[0], "base64url").toString(), /우유 알레르기/);
    const status = await client.call("get_request_status", { token: handoff.token });
    assert.equal(status.status, "pending_owner");
  },
};

for (const [name, run] of Object.entries(scenarios)) {
  test(`${name} · 새 초기화마다 3회 응답 바이트 일치`, async () => {
    const runs = [];
    for (let i = 0; i < 3; i += 1) {
      const client = session();
      await client.start();
      await run(client);
      runs.push(client.frames);
    }
    assert.deepEqual(runs[1], runs[0]);
    assert.deepEqual(runs[2], runs[0]);
  });
}

test("입력 오류, 위조 토큰, 종류 및 종결 상태를 고정 코드로 구분", async () => {
  const client = session();
  await client.start();
  assert.deepEqual(await client.call("get_quote", { ...selection, lettering: "가".repeat(31) }, true), {
    code: "INVALID_INPUT", message: "도구 입력 형식과 길이를 확인해 주세요.",
  });
  assert.equal((await client.call("get_request_status", { token: "abc.def" }, true)).code, "INVALID_TOKEN");
  const hold = await client.call("hold_slot", pickup);
  assert.equal((await client.call("get_request_status", { token: hold.token }, true)).code, "INVALID_TOKEN");
  const handoff = await client.call("escalate_to_owner", { question: "가격표에 없는 모형 케이크도 되나요?" });
  const rejected = await client.call("get_request_status", { token: handoff.token, simulate_owner_decision: "reject" });
  assert.equal(rejected.status, "rejected");
  assert.deepEqual(await client.call("get_request_status", {
    token: rejected.token, simulate_owner_decision: "reject",
  }), rejected);
  assert.equal((await client.call("get_request_status", {
    token: rejected.token, simulate_owner_decision: "accept",
  }, true)).code, "DECISION_FINAL");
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
  }
});
