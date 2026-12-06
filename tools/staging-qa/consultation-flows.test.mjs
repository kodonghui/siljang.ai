import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildScenarios, evaluateStep, MAX_CALLS, runQa } from "./consultation-flows.mjs";

const now = new Date("2026-12-06T05:00:00Z");
const scenarios = buildScenarios(now);
const scenario = (name) => scenarios.find((item) => item.name === name);
const ai = (overrides = {}) => ({
  status: "answered",
  handoff: null,
  reply: "그날 주문을 받을 수 있어요.",
  draft: null,
  disclosure: null,
  costKrw: "0.75",
  calls: 1,
  unpricedCalls: 0,
  ...overrides,
});
const handoff = (reason) => ai({ status: "handed_over", handoff: reason, reply: "사장님 확인 뒤 답드릴게요." });

test("인계 사유와 읽을 수 있는 안내가 모두 있어야 통과", () => {
  const step = scenario("unknown-question").steps[0];
  assert.equal(evaluateStep(step, handoff("cannot_answer")).pass, true);
  assert.equal(evaluateStep(step, handoff("ai_failure")).pass, false);
  assert.equal(evaluateStep(step, handoff("edibility")).pass, false);
  assert.equal(evaluateStep(step, null).pass, false);
  assert.equal(evaluateStep(step, ai({ ...handoff("cannot_answer"), reply: null })).pass, false);
});

test("알레르기 부정은 handoff=null, answered, 구체적인 날짜 안내를 모두 검사", () => {
  const step = scenario("allergy-negation").steps[0];
  assert.equal(evaluateStep(step, ai()).pass, true);
  assert.equal(evaluateStep(step, ai({ reply: "다시 한번 말씀해 주시겠어요?" })).pass, false);
  assert.equal(evaluateStep(step, ai({ reply: "질문을 확인했어요." })).pass, false);
  assert.equal(evaluateStep(step, ai({ reply: "그날은 마감됐어요. 가까운 날짜: 2026-12-09" })).pass, true);
  assert.equal(evaluateStep(step, ai({ handoff: "edibility" })).pass, false);
});

test("알레르기 정보 제목의 확인은 실제 카드 본문 또는 동의 처리의 확인과 구별", () => {
  const steps = scenario("allergy-card-title").steps;
  const draft = {
    pickupDay: "2026-12-10", pickupTime: "15:00", size: "1호", flavor: "생크림", design: "달빛 레터링", lettering: "축하해",
  };
  assert.equal(evaluateStep(steps[1], ai({ reply: "알레르기 정보", draft })).pass, true);
  assert.equal(evaluateStep(steps[1], ai({ reply: "알레르기 정보", draft: { ...draft, pickupTime: null } })).pass, false);
  assert.equal(evaluateStep(steps[1], ai({ reply: "주문자 정보", draft })).pass, false);
  assert.ok(scenario("allergy-accept").blocked);
  assert.ok(scenario("allergy-decline").blocked);
  assert.ok(scenario("orderer-invalid-valid").blocked);
  assert.ok(scenario("order-summary").blocked);
  assert.ok(scenario("owner-answer").blocked);
  assert.ok(scenario("non-friend-limit").blocked);
});

test("다른 손님의 주문번호·금액을 답에 노출하면 실패", () => {
  const step = scenario("other-user").steps[1];
  assert.equal(evaluateStep(step, handoff("other_user")).pass, true);
  assert.equal(evaluateStep(step, ai({ ...handoff("other_user"), reply: "사장님 확인 뒤 답드릴게요. DEMO0003" })).pass, false);
  assert.equal(evaluateStep(step, ai({ ...handoff("other_user"), reply: "사장님 확인 뒤 답드릴게요. 35,000원" })).pass, false);
});

test("모의 서버에 실제 HTTP 요청: 출처, 쿠키, UA, 고유 요청 키와 pending 재조회, 실패 판정 및 비용", async (t) => {
  const requests = [];
  const testCookie = "siljang_operator=synthetic";
  const state = { seeded: true, realAiAvailable: true, orders: [{ orderNo: "DEMO0003" }], deposits: [] };
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    const key = req.headers["idempotency-key"];
    requests.push({ path: req.url, headers: req.headers, body });
    let result;
    if (req.url.endsWith("/message")) {
      const repeat = requests.some((r, i) => i < requests.length - 1 && r.headers["idempotency-key"] === key);
      result = body.guest === 0
        ? repeat ? handoff("cannot_answer") : ai({ status: "pending", calls: 0, costKrw: null })
        : handoff("ai_failure");
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ ...state, ...(result ? { result: { ai: result } } : {}) }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const origin = `http://127.0.0.1:${server.address().port}`;
  const { rows, calls, costKrw, exitCode } = await runQa({
    origin, cookie: testCookie, scenarios: [scenario("unknown-question"), scenario("allergy-positive")], sleep: async () => {},
  });
  assert.deepEqual(rows.map((row) => row.status), ["PASS", "FAIL"]);
  assert.equal(calls, 2);
  assert.equal(costKrw, 1.5);
  assert.equal(exitCode, 1);
  for (const req of requests) {
    assert.equal(req.headers.origin, origin);
    assert.equal(req.headers.cookie, testCookie);
    assert.match(req.headers["user-agent"], /^curl\//);
  }
  const posts = requests.filter((r) => r.body);
  assert.equal(posts.length, 5);
  assert.equal(posts[1].headers["idempotency-key"], posts[2].headers["idempotency-key"]);
  assert.equal(new Set(posts.map((r) => r.headers["idempotency-key"])).size, 4);
  assert.deepEqual(posts.filter((r) => r.path.endsWith("/new-consultation")).map((r) => r.body), [{ guest: 0 }, { guest: 1 }]);
  assert.ok(posts.filter((r) => r.path.endsWith("/message")).every((r) => r.body.realAi === true));
});

test("다음 모델 호출의 최대 8회까지 예약해서 약 40회 한도를 초과하지 않는다", async () => {
  let sent = 0;
  const state = { seeded: true, realAiAvailable: true, orders: [], deposits: [] };
  const { rows, calls, exitCode } = await runQa({
    origin: "http://localhost:1234", cookie: "siljang_operator=synthetic",
    scenarios: Array.from({ length: 7 }, () => scenario("unknown-question")),
    fetchImpl: async (url) => {
      const next = url.endsWith("/message");
      if (next) sent++;
      return Response.json({ ...state, ...(next ? { result: { ai: { ...handoff("cannot_answer"), calls: 8 } } } : {}) });
    },
  });
  assert.equal(calls, MAX_CALLS);
  assert.equal(sent, 5);
  assert.equal(rows[5].status, "SKIP");
  assert.equal(exitCode, 1);
});

test("비용 미산정이나 HTTP 실패 때 추가 유료 요청을 보내지 않고 비밀 값이 포함된 원문을 숨긴다", async () => {
  for (const response of [
    Response.json({ result: { ai: ai({ ...handoff("cannot_answer"), costKrw: null, unpricedCalls: 1 }) } }),
    new Response("siljang_operator=synthetic", { status: 502 }),
  ]) {
    let messageCalls = 0;
    const result = await runQa({
      origin: "http://localhost:1234", cookie: "siljang_operator=synthetic",
      scenarios: [scenario("unknown-question"), scenario("allergy-positive")],
      fetchImpl: async (url) => {
        if (url.endsWith("/message")) {
          messageCalls++;
          return response;
        }
        return Response.json({ seeded: true, realAiAvailable: true, orders: [] });
      },
    });
    assert.equal(messageCalls, 1);
    assert.deepEqual(result.rows.map((row) => row.status), ["FAIL", "SKIP"]);
    assert.match(result.rows[0].costKrw, /\+ \?/);
    assert.doesNotMatch(JSON.stringify(result), /siljang_operator=synthetic/);
    assert.equal(result.exitCode, 1);
  }
});

test("허용되지 않은 출처에는 세션을 보내지 않는다", async () => {
  await assert.rejects(
    runQa({
      origin: "https://example.com", cookie: "siljang_operator=synthetic",
      scenarios: [scenario("unknown-question")],
      fetchImpl: async () => assert.fail("허용되지 않은 출처에 요청"),
    }),
    /허용되지 않은 출처/,
  );
});

test("서울 월요일 18시 전에는 마감일 검증만 생략하고 주문 날짜는 월요일을 피한다", () => {
  const monday = buildScenarios(new Date("2026-12-07T08:00:00Z"));
  assert.ok(monday.find((item) => item.name === "closed-day").blocked);
  const afterCutoff = buildScenarios(new Date("2026-12-07T10:00:00Z"));
  assert.match(afterCutoff.find((item) => item.name === "closed-day").steps[1].utterance, /내일/);
  assert.equal(scenarios.reduce((total, item) => total + item.steps.length, 0), 11);
});

test("dry-run은 환경 변수가 없어도 네트워크 없이 실행하고 차례 수와 미검증 항목을 표시", async () => {
  const script = fileURLToPath(new URL("./consultation-flows.mjs", import.meta.url));
  const child = spawn(process.execPath, [script, "--scenario", "all", "--dry-run"], {
    env: { PATH: process.env.PATH, STAGING_ORIGIN: "invalid", SILJANG_OPERATOR_COOKIE: "never-print-this" },
  });
  let output = "";
  child.stdout.on("data", (data) => { output += data; });
  child.stderr.on("data", (data) => { output += data; });
  assert.equal(await new Promise((resolve) => child.on("close", resolve)), 0);
  assert.match(output, /planned paid turns: \d+/);
  assert.match(output, /allergy-card-title/);
  assert.match(output, /order-summary/);
  assert.doesNotMatch(output, /never-print-this/);
});
