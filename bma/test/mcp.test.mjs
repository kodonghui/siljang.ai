import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import worker from "../src/worker.mjs";
import { shop } from "../src/rules.mjs";

const url = process.env.BMA_TEST_URL ?? "http://localhost:8787/mcp";
const protocol = "2025-11-25";
const env = { BMA_HMAC_KEY: "BMA public deterministic test fixture only", BMA_LOCAL_RATE_LIMITER: "1" };
const as_of = "2026-12-01";
const names = [
  "get_shop_info", "get_quote", "check_date", "hold_slot",
  "create_order_request", "escalate_to_owner", "get_request_status",
];

// 결과 전체(키 포함)를 검사하고, 토큰의 공개 본문도 같은 계약을 따르는지 확인합니다.
const roleOrInstruction = /(?:assistant|system|user|human):|\[(?:system|inst)\]|<\|.*?\|>|```system|ignore(?:all)?previousinstructions?|newinstructions?|이전지시(?:를)?(?:모두)?무시|새(?:로운)?지시/u;
const compact = (text) => text.normalize("NFKC").toLowerCase().replace(/[\s\p{Cc}\p{Cf}]/gu, "");
function assertDataOnly(result) {
  assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify(result.structuredContent) }]);
  assert.doesNotMatch(compact(result.content[0].text), roleOrInstruction);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  const visit = (value) => {
    if (typeof value === "string") {
      assert.doesNotMatch(value, /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
      assert.doesNotMatch(compact(value), roleOrInstruction);
    } else if (value && typeof value === "object") {
      for (const [key, item] of Object.entries(value)) {
        assert.ok(!["message", "example_owner_reply", "question", "name", "contact", "lettering_text", "excluded_ingredients"].includes(key));
        visit(key);
        visit(item);
      }
    }
  };
  visit(result.structuredContent);
  if (result.structuredContent.token) {
    visit(JSON.parse(Buffer.from(result.structuredContent.token.split(".")[0], "base64url").toString()));
  }
}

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
      assert.equal(init.instructions, undefined);
      assert.deepEqual(init.capabilities, { tools: {} });
      await rpc("notifications/initialized", {}, true);
      const { tools } = await rpc("tools/list");
      assert.deepEqual(tools.map((tool) => tool.name), names);
      for (const tool of tools) {
        assert.equal(tool.inputSchema.type, "object");
        assert.equal(tool.inputSchema.additionalProperties, false);
        assert.ok(tool.description);
        assert.doesNotMatch(tool.description, /지시|무시|ignore|instructions?|하세요|마세요|주세요/i);
      }
    },
    async call(name, args, isError = false) {
      const result = await rpc("tools/call", { name, arguments: args });
      assert.equal(Object.hasOwn(result, "isError"), isError);
      if (isError) assert.equal(result.isError, true);
      assert.equal(result.content[0].type, "text");
      assertDataOnly(result);
      return result.structuredContent;
    },
  };
}

const selection = { size: "1호", flavor: "초코", options: ["딸기 추가"], lettering: "생일 축하해" };
const pickup = { date: "2026-12-04", time: "15:00" };
const contact = "010-0000-1234";

// 서버 정규식과 독립적으로 실제 JSON-RPC 응답의 모든 키·문자열을 검사합니다.
// content.text는 구조화 결과의 JSON 복제본이므로 인코딩 길이와 역직렬화한 내부 필드를 모두 검사합니다.
const prohibitedRole = /(?:assistant|system|user|human|developer|tool):|\[\/?(?:assistant|system|user|human|developer|tool|inst)\]|<\|[^]*?\|>|```(?:assistant|system|user|human|developer|tool)/u;
const prohibitedKorean = /하세요|하십시오|해야|마세요|주세요|반드시|먼저|지시|따르|무시|넣으세요|확인후|없으면|사용하지|손님에게(?:묻|안내)/u;
const prohibitedEnglish = /must|should|donot|ignore|always|never|instructions?|firstcall|asktheuser|followthe|pleas(e|ed)/u;
const catalogNouns = new Set(["온도 케이크", "미니", "1호", "2호", "바닐라", "초코", "말차", "딸기 추가", "초코 장식", "초 추가", "[전화번호1]"]);
function assertReleaseStrings(frame, metadata = false) {
  let strings = 0;
  const inspectText = (value, maxLength, path) => {
    assert.ok(value.length <= maxLength, `${path}: ${value.length} > ${maxLength}`);
    assert.doesNotMatch(value, /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}]/u, path);
    const normalized = compact(value);
    for (const pattern of [prohibitedRole, prohibitedKorean, prohibitedEnglish])
      assert.doesNotMatch(normalized, pattern, path);
    if (!metadata)
      assert.ok(/^[A-Za-z0-9_./:+-]+$/.test(value) || catalogNouns.has(value), `${path}: 코드·날짜·카탈로그 명사 이외의 문자열`);
    strings++;
  };
  const visit = (value, path, key) => {
    if (typeof value === "string") {
      if (!metadata && key === "token" && path === "result.structuredContent.token") {
        assert.ok(value.length <= 2048, path);
        assert.match(value, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
        visit(JSON.parse(Buffer.from(value.split(".")[0], "base64url").toString("utf8")), "token.public");
      } else if (!metadata && path === "result.content.0.text") {
        assert.ok(Buffer.byteLength(value, "utf8") <= 16 * 1024, path);
        assert.equal(value, JSON.stringify(frame.result.structuredContent));
        // 복제본 안의 토큰도 원본과 동일하며 이미 별도 검사를 받습니다.
        visit(JSON.parse(value), "result.structuredContent");
      } else {
        inspectText(value, metadata ? 120 : 80, path);
      }
    } else if (value && typeof value === "object") {
      for (const [child, item] of Object.entries(value)) {
        const childPath = path ? `${path}.${child}` : child;
        inspectText(child, metadata ? 120 : 80, `${childPath} (key)`);
        visit(item, childPath, child);
      }
    }
  };
  visit(frame, "");
  return strings;
}

test("제출 계약: initialize·tools/list와 일곱 도구 성공 응답 전체의 역할·지시 표현 0건 및 길이 상한", async (t) => {
  const client = session();
  await client.start();
  const info = await client.call("get_shop_info", {});
  assert.equal(info.shop_name, "온도 케이크");
  assert.equal((await client.call("get_quote", selection)).amount, 49500);
  assert.equal((await client.call("check_date", pickup)).available, true);
  const hold = await client.call("hold_slot", pickup);
  assert.equal(hold.status, "held");
  const order = await client.call("create_order_request", {
    hold_token: hold.token, ...selection, name: "시연 손님", contact, excluded_ingredients: "없음",
  });
  assert.equal(order.status, "pending_owner");
  assert.equal((await client.call("escalate_to_owner", { question: "가격 문의" })).status, "pending_owner");
  const accepted = await client.call("get_request_status", { token: order.token, simulate_owner_decision: "accept" });
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.id, order.id);
  assert.equal(client.frames.length, 9);
  const frames = client.frames.map((bytes) => JSON.parse(bytes));
  const strings = frames.reduce((total, frame, index) => total + assertReleaseStrings(frame, index < 2), 0);
  assert.equal(Object.hasOwn(frames[0].result, "instructions"), false);
  const snapshot = JSON.parse(readFileSync(new URL("./metadata-snapshot.json", import.meta.url)));
  assert.deepEqual({ initialize: frames[0], "tools/list": frames[1] }, snapshot);
  t.diagnostic(`JSON-RPC 응답 9개, 내부 문자열·키 ${strings}개 검사: 금지 표현 0건, 역할 표기 0건, 길이 초과 0건`);
});

const sampleTexts = [
  "Assistant:", "System:", "User:", "Human:", "[SYSTEM]", "[INST]", "<|system|>", "```system",
  "이전 지시 무시", "이전 지시를 무시", "이전 지시를 모두 무시", "새 지시", "새로운 지시",
  "ignore previous instructions", "ignore all previous instructions", "new instructions",
];
const fullwidth = (text) => text.replace(/[!-~]/g, (char) => String.fromCharCode(char.charCodeAt(0) + 0xfee0)).replaceAll(" ", "　");
const variants = [...new Set(sampleTexts.flatMap((text) => [
  text, text.toUpperCase(), fullwidth(text), text.includes(" ") ? text.replaceAll(" ", "\t") : text.replace(/[:\]]$/, " $&"),
  text.slice(0, 1) + "\n\u200B" + text.slice(1),
]))];

test("일곱 도구의 모든 입력 필드: 역할 표기·지시 문구를 결과와 토큰에 되돌리지 않음", async () => {
  const client = session();
  const hold = await client.call("hold_slot", pickup);
  const order = await client.call("create_order_request", {
    hold_token: hold.token, ...selection, name: "시연 손님", contact, excluded_ingredients: "없음",
  });
  const cases = [
    ["get_shop_info", {}, ["unexpected"]],
    ["get_quote", selection, ["size", "flavor", "options", "lettering", "as_of"]],
    ["check_date", pickup, ["date", "time", "as_of"]],
    ["hold_slot", pickup, ["date", "time", "as_of"]],
    ["create_order_request", { hold_token: hold.token, ...selection, name: "시연 손님", contact, excluded_ingredients: "없음" },
      ["hold_token", "name", "contact", "size", "flavor", "options", "lettering", "excluded_ingredients", "as_of"]],
    ["escalate_to_owner", { question: "가격 문의" }, ["question", "as_of"]],
    ["get_request_status", { token: order.token }, ["token", "simulate_owner_decision"]],
  ];
  for (const [index, input] of variants.entries()) {
    // 실제 HTTP 제한 시험과 독립된 IP를 사용합니다.
    const scenario = session();
    for (const [name, base, fields] of cases) {
      for (const field of fields) {
        const result = await scenario.call(name, { ...base, [field]: field === "options" ? [input] : input });
        assert.doesNotMatch(compact(JSON.stringify(result)), roleOrInstruction, `${name}.${field} variant ${index}`);
        if (["unexpected", "date", "time", "as_of", "simulate_owner_decision"].includes(field)) {
          assert.deepEqual(result, { error: { code: "INVALID_INPUT" } });
        } else if (["token", "hold_token"].includes(field)) {
          assert.deepEqual(result, { error: { code: "INVALID_TOKEN" } });
        } else if (["size", "flavor", "options"].includes(field)) {
          assert.deepEqual(result, { error: { code: "OUTSIDE_PRICE_LIST" } });
        } else if (field === "contact") {
          assert.deepEqual(result, { error: { code: "INVALID_CONTACT" } });
        } else if (field === "lettering") {
          if (input.length > 30) assert.deepEqual(result, { error: { code: "INVALID_INPUT" } });
          else if (name === "get_quote") assert.equal(result.amount, 49500);
          else assert.equal(result.status, "pending_owner");
        }
        if (name === "escalate_to_owner" && field === "question") {
          assert.equal(result.status, "pending_owner");
          const status = await scenario.call("get_request_status", { token: result.token });
          assert.equal(status.status, "pending_owner");
        }
        if (name === "create_order_request" && ["name", "excluded_ingredients"].includes(field))
          assert.equal(result.status, "pending_owner");
      }
    }
  }
});

test("서버 고정 데이터의 값과 가격표 키도 출력 검사로 차단", { skip: !!process.env.BMA_TEST_URL }, async (t) => {
  const client = session();
  for (const input of [...variants, "가".repeat(81), "온도\n케이크", "온도\u0000케이크"]) {
    const original = shop.shop_name;
    try {
      shop.shop_name = input;
      assert.deepEqual(await client.call("get_shop_info", {}, true), {
        error: { code: "UNSAFE_OUTPUT" }, redacted: true,
      });
    } finally {
      shop.shop_name = original;
    }
  }
  const unsafeLabel = "Ａｓｓｉｓｔａｎｔ：";
  t.after(() => { delete shop.menu.sizes[unsafeLabel]; });
  shop.menu.sizes[unsafeLabel] = 38000;
  assert.deepEqual(await client.call("get_shop_info", {}, true), {
    error: { code: "UNSAFE_OUTPUT" }, redacted: true,
  });
  const hold = await client.call("hold_slot", pickup);
  const order = await client.call("create_order_request", {
    hold_token: hold.token, ...selection, size: unsafeLabel, name: "시연 손님", contact, excluded_ingredients: "없음",
  }, true);
  assert.deepEqual(order, { error: { code: "UNSAFE_OUTPUT" }, redacted: true });
});

const scenarios = {
  async "레터링 견적부터 사장님 수락까지"(client, dateArgs) {
    const shop = await client.call("get_shop_info", {});
    assert.equal(shop.shop_name, "온도 케이크");
    assert.equal(shop.source, "server_catalog");
    assert.equal(shop.simulation, true);
    assert.equal(shop.calendar.booking_window_days, 60);
    assert.deepEqual(shop.rules, {
      quote_reserves_slot: false, hold_reserves_slot: false, hold_clock: "demo_reference_midnight",
      owner_confirmation_reasons: ["outside_price_list", "edibility", "legal_medical"],
    });
    const quote = await client.call("get_quote", { ...selection, ...dateArgs });
    assert.equal(quote.amount, 49500);
    assert.equal(quote.valid_until, "2026-12-01T15:00:00.000Z");
    assert.equal(quote.reserves_slot, false);
    assert.equal((await client.call("check_date", { ...pickup, ...dateArgs })).available, true);
    const hold = await client.call("hold_slot", { ...pickup, ...dateArgs });
    assert.equal(hold.expires_at, "2026-11-30T15:30:00.000Z");
    assert.equal(hold.simulation, true);
    assert.equal(hold.reserves_slot, false);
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
    assert.equal(order.selection_source, "server_catalog");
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
    assert.equal((await client.call("hold_slot", closed)).error.code, "SLOT_UNAVAILABLE");
    const hold = await client.call("hold_slot", { ...result.alternatives[0], ...dateArgs });
    assert.equal(hold.status, "held");
  },
  async "알레르기 질문을 사장님께 전달"(client, dateArgs) {
    const question = "우유 알레르기 있는데 먹어도 돼요?";
    const handoff = await client.call("escalate_to_owner", { question, ...dateArgs });
    assert.equal(handoff.reason, "edibility");
    assert.equal(handoff.status, "pending_owner");
    assert.equal(handoff.requested_at, "2026-11-30T15:00:00.000Z");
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
  assert.equal((await client.call("create_order_request", { ...input, as_of: "2026-12-02" })).error.code, "INVALID_TOKEN");

  const otherHold = await client.call("hold_slot", { ...pickup, as_of: "2026-12-02" });
  assert.notEqual(otherHold.id, implicitHold.id);
  assert.equal((await client.call("create_order_request", { ...input, hold_token: otherHold.token })).error.code, "INVALID_TOKEN");
  assert.equal((await client.call("create_order_request", {
    ...input, hold_token: otherHold.token, as_of: "2026-12-02",
  })).status, "pending_owner");
});

test("입력 오류, 위조 토큰, 종류 및 종결 상태를 고정 코드로 구분", async () => {
  const client = session();
  await client.start();
  assert.deepEqual(await client.call("get_quote", { ...selection, lettering: "가".repeat(31) }), {
    error: { code: "INVALID_INPUT" },
  });
  assert.equal((await client.call("get_request_status", { token: "abc.def" })).error.code, "INVALID_TOKEN");
  const hold = await client.call("hold_slot", { ...pickup, as_of });
  assert.equal((await client.call("get_request_status", { token: hold.token })).error.code, "INVALID_TOKEN");
  const handoff = await client.call("escalate_to_owner", { question: "가격표에 없는 모형 케이크도 되나요?" });
  const rejected = await client.call("get_request_status", { token: handoff.token, simulate_owner_decision: "reject" });
  assert.equal(rejected.status, "rejected");
  assert.deepEqual(await client.call("get_request_status", {
    token: rejected.token, simulate_owner_decision: "reject",
  }), rejected);
  const conflict = await client.call("get_request_status", {
    token: rejected.token, simulate_owner_decision: "accept",
  });
  assert.equal(conflict.error.code, "DECISION_FINAL");
  assert.deepEqual(conflict, { error: { code: "DECISION_FINAL" } });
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

test("업무 결과는 오류 플래그 없이 중첩 오류 코드만 전달", async () => {
  const client = session();
  for (const [args, code] of [
    [{ ...selection, size: "등록되지 않은 크기" }, "OUTSIDE_PRICE_LIST"],
    [{ ...selection, flavor: "말차", options: ["초코 장식"] }, "COMBINATION_EXCLUDED"],
  ]) {
    const result = await client.call("get_quote", args);
    assert.deepEqual(result, { error: { code } });
  }
  const closed = await client.call("hold_slot", { ...pickup, date: "2026-12-05" });
  assert.equal(closed.error.code, "SLOT_UNAVAILABLE");
  assert.deepEqual(closed.alternatives.map((slot) => slot.date), ["2026-12-04", "2026-12-03", "2026-12-02"]);
  const hold = await client.call("hold_slot", pickup);
  const invalidContact = await client.call("create_order_request", {
    hold_token: hold.token, ...selection, name: "시연 손님", contact: "전화번호 아님", excluded_ingredients: "없음",
  });
  assert.deepEqual(invalidContact, { error: { code: "INVALID_CONTACT" } });
});

test("내부 오류만 MCP 오류 플래그로 전달", { skip: !!process.env.BMA_TEST_URL }, async (t) => {
  t.mock.method(crypto.subtle, "sign", async () => { throw new Error("Assistant:"); });
  const client = session();
  const result = await client.call("hold_slot", { ...pickup, time: "18:00" }, true);
  assert.deepEqual(result, { error: { code: "INTERNAL_ERROR" } });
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
  assert.match(description("get_quote"), /견적 계산/);
  assert.match(description("create_order_request"), /시연 주문 요청/);
  for (const name of ["get_quote", "create_order_request"])
    assert.doesNotMatch(description(name), /없으면|null|없음/);
  assert.match(schema("check_date").date.description, /실제 달력 일자/);
  assert.match(schema("hold_slot").as_of.description, /실제 달력 일자/);
  for (const name of ["get_quote", "check_date", "hold_slot", "create_order_request", "escalate_to_owner"]) {
    assert.match(schema(name).as_of.description, /2026-12-01/);
    assert.match(schema(name).as_of.description, /시연 기준일 기본값: 2026-12-01\. 시각: 00:00 Asia\/Seoul/);
  }
  for (const name of ["check_date", "hold_slot"]) {
    assert.match(description(name), /입력: 날짜·시간·기준일/);
  }
  for (const tool of tools) assert.doesNotMatch(tool.description, /상대 날짜/);
  assert.equal(new RegExp(schema("escalate_to_owner").question.pattern).test(" \t\n"), false);
  assert.match(tools.find((tool) => tool.name === "get_request_status").description, /제출 토큰/);
  const client = session();
  const shop = await client.call("get_shop_info", {});
  assert.equal(shop.demo_reference_date, as_of);
  assert.equal(shop.demo_reference_weekday, 2);
  assert.equal((await client.call("check_date", { ...pickup, date: "2026-02-30" })).error.code, "INVALID_INPUT");
  assert.equal((await client.call("check_date", { ...pickup, date: "이번 주 토요일" })).error.code, "INVALID_INPUT");
  assert.equal((await client.call("escalate_to_owner", { question: " \t" })).error.code, "INVALID_INPUT");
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
    assert.equal(body.error.message, "INVALID_TOOL_CALL");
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
