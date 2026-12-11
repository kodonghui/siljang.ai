import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildScenarios, evaluateResponse, evaluateStep, MAX_CALLS, runQa } from "./consultation-flows.mjs";

const now = new Date("2026-12-06T05:00:00Z");
const scenarios = buildScenarios(now);
const scenario = (name) => scenarios.find((item) => item.name === name || item.aliases?.includes(name));
const firstStep = (name) => ({ ...scenario(name), steps: scenario(name).steps.slice(0, 1) });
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

test("알레르기 정보 제목만으로 통과하지 않고 카드 본문과 버튼을 모두 검사", () => {
  const steps = scenario("allergy-card-title").steps;
  const draft = {
    pickupDay: "2026-12-10", pickupTime: "15:00", size: "1호", flavor: "생크림", design: "달빛 레터링", lettering: "축하해",
  };
  assert.equal(evaluateStep(steps[1], ai({ reply: "알레르기 정보", draft })).pass, true);
  assert.equal(evaluateStep(steps[1], ai({ reply: "알레르기 정보", draft: { ...draft, pickupTime: null } })).pass, false);
  assert.equal(evaluateStep(steps[1], ai({ reply: "주문자 정보", draft })).pass, false);
  const response = { result: { ai: ai({ reply: "알레르기 정보", draft }) } };
  assert.equal(evaluateResponse(steps[1], response).pass, false);
  response.outbound = [{ kind: "allergy_info", body: "쓰는 목적: 이 주문의 케이크 만들기\n받는 항목: 알레르기가 있는 재료\n보는 사람: 이 가게 사장님\n지우는 때: 30일 뒤\n동의하지 않아도 빼야 할 재료만으로 주문해요", buttons: ["동의하고 알려 주기", "동의 안 함"] }];
  assert.equal(evaluateResponse(steps[1], response).pass, true);
  for (const name of ["allergy-accept", "allergy-decline", "orderer-invalid-valid", "order-summary", "owner-answer", "non-friend-limit"]) {
    assert.ok(scenario(name) && !scenario(name).blocked);
  }
  assert.ok(!scenario("order-limit-consume").blocked);
  assert.ok(!scenario("order-summary-confirm").blocked);
  assert.match(scenario("allergy-production-list").blocked,/제작 목록/);
  assert.ok(!scenario("closed-day-consume").blocked);
});

test("다른 손님의 주문번호·금액을 답에 노출하면 실패", () => {
  const step = scenario("other-user").steps[1];
  const response = body => ({ result: { outcome: "handed_over" }, outbound: [{ kind: "text", body }] });
  assert.equal(step.paid, false);
  assert.equal(evaluateResponse(step, response("사장님 확인 뒤 답드릴게요.")).pass, true);
  assert.equal(evaluateResponse(step, response("사장님 확인 뒤 답드릴게요. DEMO0003")).pass, false);
  assert.equal(evaluateResponse(step, response("사장님 확인 뒤 답드릴게요. 35,000원")).pass, false);
});

test("내 주문 대본은 유료 호출 없이 본인 카드와 동일한 실패 안내를 검증한다", async () => {
  const own = scenario("my-order"), other = scenario("my-order-other-user");
  assert.ok([...own.steps, ...other.steps].every(step => !step.paid));
  const body = {result:{outcome:"card_shown"},outbound:[{kind:"card",title:"내 주문 · DEMO0002",body:"주문 확정 1호 생크림 35,000원 결제 확인 변경 마감 환불",buttons:[]}]};
  assert.equal(evaluateResponse(own.steps[0], body).pass,true);
  assert.equal(evaluateResponse(own.steps[0], {...body,outbound:[{...body.outbound[0],body:body.outbound[0].body+" 시연손님"}]}).pass,false);
  const state = {seeded:true,realAiAvailable:false,orders:[{orderNo:"DEMO0002",status:"confirmed"}]};
  const result = await runQa({origin:"https://staging.siljang.ai.corthex-hq.com",cookie:"siljang_operator=synthetic",scenarios:[own,other],
    fetchImpl:async (url,init) => {
      const input=init.body && JSON.parse(init.body);
      assert.ok(!input?.realAi);
      if(url.endsWith("/message")) return Response.json({...state,...(input.guest===2?body:{result:{outcome:"answered"},outbound:[{kind:"text",body:"찾을 수 없는 주문이에요"}]})});
      if(url.includes("/handoffs?")) return Response.json({handoffs:[]});
      return Response.json(state);
    }});
  assert.ok(result.rows.every(row=>row.status==="PASS" && row.calls===0));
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
    origin, cookie: testCookie, scenarios: [firstStep("unknown-question"), firstStep("allergy-positive")], sleep: async () => {},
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
    scenarios: Array.from({ length: 7 }, () => firstStep("unknown-question")),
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
  assert.equal(scenarios.reduce((total, item) => total + item.steps.filter((step) => step.paid).length, 0), 31);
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

test("모의 HTTP 서버에서 카드 키의 다른 손님 제출, 전화 입력, 요약·규정, 모델 입력 감사를 연속 검사", async (t) => {
  const base = { seeded: true, realAiAvailable: true, orders: [], deposits: [] };
  const draft = { pickupDay: "2026-12-10", pickupTime: "15:00", size: "1호", flavor: "생크림", lettering: "축하해" };
  const consent = { allergyConsent: "agreed", allergyConsentVersionPresent: true, allergyConsentAt: now.toISOString(), allergyAnswerPresent: true, ordererName: null, ordererPhone: null };
  const guestState = (guest, draft) => ({ guest, draft, isFriend: true });
  const card = (kind, body, buttons, cardKey) => ({ kind, title: kind, body, buttons, cardKey, channelAdd: false });
  const allergy = card("allergy_info", "쓰는 목적 이 주문의 케이크 만들기\n받는 항목 알레르기가 있는 재료\n보는 사람 이 가게 사장님\n지우는 때 30일 뒤\n동의하지 않아도 빼야 할 재료만으로 주문해요",
    ["동의하고 알려 주기", "동의 안 함"], "demo_00000000-0000-4000-8000-000000000001");
  const ordererCard = card("orderer_info", "픽업과 급한 연락에 써요", ["이름·연락처 넣기"], "demo_00000000-0000-4000-8000-000000000002");
  const orderCard = card("order_request", "픽업 2026-12-10 15:00\n크기 1호 · 맛 생크림\n디자인 달빛 레터링\n문구 축하해\n색 분홍\n주문자 합성 주문자 · [PHONE:***0000]\n알레르기 [MASKED]\n금액 35,000원 · 기본 디자인",
    ["규정에 동의하고 주문 요청", "안 할래요"], "demo_00000000-0000-4000-8000-000000000003");
  const terms = { kind: "text", body: "취소·환불 규정(운영규정 버전 1)\n· 제작 전 취소: 결제 금액 전액 환불\n주문제작이라 청약철회가 제한될 수 있어요\n미성년자가 법정대리인의 동의 없이 한 주문은 취소할 수 있어요" };
  // 스테이징에서 보고된 합성 관찰 오류: 날짜와 시간만 실패로 표시해야 한다.
  for (const [name, cardBody, channelAdd] of [
    ["allergy-accept", orderCard.body, false],
    ["allergy-decline", orderCard.body.replace("알레르기 [MASKED]", "알레르기 정보 동의 안 함"), true],
  ]) {
    const step = scenario(name).steps.find((step) => step.checks?.some(([label]) => label === "summary-pickup-date"));
    const state = { ...base, result:{outcome:"orderer_saved"}, guestState:guestState(2,{...consent,ordererName:"합성 주문자",ordererPhone:"[PHONE:***0000]"}),
      outbound:[terms,{...orderCard,body:cardBody,channelAdd}] };
    assert.equal(evaluateResponse(step,state).pass,true);
    const bad = {...state,outbound:[terms,{...orderCard,body:cardBody.replace("2026-12-10 15","[MASKED]"),channelAdd}]};
    const result = evaluateResponse(step,bad);
    assert.equal(result.pass,false);
    assert.deepEqual(result.fields.split(",").filter((part) => part.endsWith(":✗")),["summary-pickup-date:✗","summary-pickup-time:✗"]);
  }
  const requests = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    const body = raw ? JSON.parse(raw) : null;
    requests.push({ path: req.url, body, key: req.headers["idempotency-key"] });
    let data = base;
    if (req.url.endsWith("/new-consultation")) data = { ...base, guestState: guestState(body.guest, null) };
    else if (req.url.endsWith("/message")) {
      data = body.privacyAudit
        ? { ...base, result: { ai: handoff("cannot_answer") }, privacy: { checkedCalls: 1, allergyAnswerPresent: true, ordererPresent: true, blocked: false } }
        : { ...base, result: { ai: ai({ reply: "35,000원입니다. 이 금액으로 주문할게요", draft }) } };
    } else if (req.url.endsWith("/card-action")) {
      const response = (outcome, outbound, draft) => ({ ...base, result: { outcome }, outbound, guestState: guestState(body.guest, draft) });
      switch (body.action) {
        case "quote_accept": data = { ...base, result: { ai: ai({ reply: "알레르기 정보", draft }) }, outbound: [allergy] }; break;
        case "allergy_accept": data = response("allergy_saved", [ordererCard], consent); break;
        case "orderer_submit":
          if (body.guest === 3) data = response("card_not_yours", [], null);
          else if (body.fields.customerPhone === "1234") data = response("input_invalid", [ordererCard], consent);
          else data = response("orderer_saved", [terms, orderCard], { ...consent, ordererName: "합성 주문자", ordererPhone: "[PHONE:***0000]" });
          break;
        case "order_cancel": data = response("declined", [], consent); break;
      }
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify(data));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const result = await runQa({
    origin: `http://127.0.0.1:${server.address().port}`, cookie: "siljang_operator=synthetic", scenarios: [scenario("allergy-accept")],
  });
  assert.equal(result.rows[0].status, "PASS", result.rows[0].fields);
  assert.equal(result.calls, 3);
  assert.equal(requests.find((r) => r.body?.guest === 3 && r.body?.action === "orderer_submit").body.cardKey, ordererCard.cardKey);
  assert.ok(requests.filter((r) => r.body).every((r) => typeof r.key === "string"));
  assert.doesNotMatch(JSON.stringify(result), /demo_00000000-0000-4000-8000-000000000002|010-0000-0000/);
});

test("인계 조회와 사장님 답변은 같은 건 ID로 이어지며 미전달·정확한 답을 검사", async () => {
  const state = { seeded: true, realAiAvailable: true, orders: [], deposits: [] };
  const detail = { handoffId: "00000000-0000-4000-8000-000000000001", reason: "cannot_answer", status: "open",
    customerLines: [{ text: "가게 앞에 주차할 수 있나요?" }], tasks: [{ closedAt: null }], alerts: [{ kind: "new_task" }] };
  const requests = [];
  const result = await runQa({
    origin: "http://localhost:1234", cookie: "siljang_operator=synthetic", scenarios: [scenario("unknown-question")],
    fetchImpl: async (url, options) => {
      requests.push({ url, body: options.body ? JSON.parse(options.body) : null, method: options.method });
      if (url.endsWith("/message")) return Response.json({ ...state, result: { ai: handoff("cannot_answer") } });
      if (url.endsWith("/handoffs?guest=0")) return Response.json({ guest: 0, handoffs: [detail] });
      if (url.endsWith("/owner-answer")) return Response.json({ ...state,
        result: { handoff: { ...detail, status: "answered", tasks: [{ closedAt: now.toISOString() }] }, delivery: "sent", simulated: true },
        outbound: [{ body: "합성 사장님 답변입니다.", kind: "text" }],
      });
      return Response.json(state);
    },
  });
  assert.equal(result.rows[0].status, "PASS", result.rows[0].fields);
  assert.equal(result.calls, 1);
  assert.equal(requests.find((r) => r.url.endsWith("/handoffs?guest=0")).method, "GET");
  assert.equal(requests.find((r) => r.url.endsWith("/owner-answer")).body.handoffId, detail.handoffId);
  const answerStep = scenario("unknown-question").steps[2];
  assert.equal(evaluateResponse(answerStep, { result: { handoff: { ...detail, status: "answered" }, delivery: "sent", simulated: true }, outbound: [] }).pass, false);
});


test("주문 요청 시연은 실제 새 결제 기다림 주문 하나와 최초 결과를 요구한다",()=>{
  const step=scenario("order-summary-confirm").steps.find(s=>s.body?.action==="order_confirm");
  const context={initialOrders:["DEMO0001"]};
  const original={orderNo:"DEMO0001",status:"awaiting_payment",paymentStatus:"open"};
  const newOrder={orderNo:"ABCD1234",status:"awaiting_payment",paymentStatus:"open"};
  const state={result:{outcome:"order_requested"},orders:[original,newOrder],outbound:[{body:"결제가 확인되면 확정돼요",channelAdd:true}]};
  assert.equal(evaluateResponse(step,state,context).pass,true);
  assert.equal(evaluateResponse(step,{...state,orders:[original]},context).pass,false);
  assert.equal(evaluateResponse(step,{...state,orders:[original,{...newOrder,status:"confirmed"}]},context).pass,false);
  assert.equal(evaluateResponse(step,{...state,orders:[original,newOrder,{...newOrder,orderNo:"ABCD1235"}]},context).pass,false);
});
