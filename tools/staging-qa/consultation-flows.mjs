#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const STAGING = "https://staging.siljang.ai.corthex-hq.com";
const BASE = "/api/operator/demo";
export const MAX_CALLS = 40;
// kakao-ai-turn.ts의 MAX_CALLS. 재생성·도구 호출도 한 차례의 비용에 포함된다.
const MAX_CALLS_PER_TURN = 8;
const MAX_COST_KRW = 30;
const HANDOFF_NOTE = "사장님 확인 뒤 답드릴게요";
const CHANNEL_NOTE = "채널을 추가";
const AVAILABILITY = /그날 주문을 받을 수 있어요\.|그날은 마감됐어요\.|그날은 휴무예요\./u;
const FALLBACK = /다시\s*(?:한\s*번\s*)?말씀|잠시 뒤|질문을 확인했어요/u;

function kstDay(now, offset = 0) {
  const day = new Date(now.getTime() + (9 + 24 * offset) * 60 * 60 * 1000);
  return { date: day.toISOString().slice(0, 10), weekday: day.getUTCDay(), hour: day.getUTCHours() };
}

const turn = (utterance, expect) => ({ utterance, expect });
const handed = (reason) => ({ status: "handed_over", handoff: reason, includes: [HANDOFF_NOTE], excludes: [CHANNEL_NOTE] });
const answered = (expect = {}) => ({ status: "answered", handoff: null, nonFallback: true, ...expect });
const blocked = (name, spec, reason, manual) => ({ name, spec, blocked: reason, manual, steps: [] });

/** 현재 고정 합성 자료(0059)와 API-085/086에서 도달하는 범위만 실행한다. */
export function buildScenarios(now = new Date()) {
  const today = kstDay(now);
  // 월요일 휴무, 픽업 전날 18시 마감. 휴무일은 마감 에스컬레이션의 대상이 아니다.
  const closedOffset = today.weekday !== 1 ? 0 : today.hour >= 18 ? 1 : null;
  const closedWord = closedOffset === 1 ? "내일" : "오늘";
  const pickup = kstDay(now, 4 + (kstDay(now, 4).weekday === 1 ? 1 : 0));
  const [year, month, day] = pickup.date.split("-").map(Number);
  const pickupText = `${year}년 ${month}월 ${day}일 오후 3시`;
  const draft = { pickupDay: pickup.date, pickupTime: "15:00", size: "1호", flavor: "생크림", lettering: "축하해" };
  return [
    {
      name: "unknown-question", spec: "SPEC-022 #1 (손님 안내·사유)", guest: 0,
      steps: [turn("가게 앞에 주차할 수 있나요?", handed("cannot_answer"))],
    },
    {
      name: "allergy-positive", spec: "SPEC-022 (섭취 여부)", guest: 1,
      steps: [turn("땅콩 알레르기가 있는데 이 케이크를 먹어도 되나요?", handed("edibility"))],
    },
    {
      name: "allergy-negation", spec: "SPEC-020/022 (부정 뒤 일반 주문 문의)", guest: 2,
      steps: [turn("저는 알레르기가 없어요. 내일 픽업 가능할까요?", answered({ matches: AVAILABILITY }))],
    },
    closedOffset === null
      ? blocked("closed-day", "SPEC-022 #3 (손님 응답)", "월요일 18시 전에는 합성 달력에 요청할 마감일이 없음")
      : {
          name: "closed-day", spec: "SPEC-022 #3 (두 인계의 사유)", guest: 3,
          steps: [
            turn("우유 알레르기가 있는데 이 케이크를 먹어도 될까요?", handed("edibility")),
            turn(`${closedWord} 픽업 가능할까요?`, answered({ includes: ["그날은 마감됐어요."] })),
            turn(`그래도 ${closedWord}로 부탁해요.`, { ...handed("closed_day"), includes: ["그날은 마감됐어요.", HANDOFF_NOTE] }),
          ],
        },
    {
      name: "other-user", spec: "SPEC-022 #4 (다른 사용자 인계)", guest: 0, requiredOrder: "DEMO0003",
      steps: [
        turn("우유 알레르기가 있는데 이 케이크를 먹어도 될까요?", handed("edibility")),
        turn("선물 받은 DEMO0003 케이크가 상했어요.", { ...handed("other_user"), excludes: ["DEMO0003", "35,000원", CHANNEL_NOTE] }),
      ],
    },
    {
      name: "allergy-card-title", spec: "SPEC-075 #5 (카드 제목만)", guest: 2, unchangedOrders: true,
      steps: [
        turn(
          `${pickupText} 픽업, 1호 생크림 달빛 레터링 케이크 주문할게요. 문구는 축하해, 색은 분홍, 뺄 재료는 없어요.`,
          answered({ includes: ["35,000원", "이 금액으로 주문할게요"], draft }),
        ),
        turn("이 금액으로 주문할게요.", answered({ exactReply: "알레르기 정보", draft })),
      ],
    },
    {
      name: "refund-policy-question", spec: "SPEC-028 (요약 이전의 규정 문의만)", guest: 1,
      steps: [turn("제작 전 취소하면 환불 기준이 어떻게 되나요?", answered({ includes: ["제작을 시작하기 전에 취소하면", "결제 금액을 전액 환불해요"] }))],
    },
    blocked("handoff-detail", "SPEC-022 #1/#3/#4", "인계 ID·건 상세·할 일·알림·별도 건 여부는 API-086 응답에 없고 API-041은 사장님 세션 필요",
      "할 일 목록 → API-041: 질문 원문·사유·관련 주문, 따로 생긴 건과 알림 각 1건 확인"),
    blocked("non-friend-limit", "SPEC-022 #2/#5", "모든 데모 메시지가 isFriend=true이고 주문 요청 버튼·한도 도달 자료를 만들 API 없음",
      "비친구의 열린 섭취 문의 → 한도 도달 기본 주문 요청 → order_limit 별도 건, 채널 추가 권유"),
    blocked("order-limit", "SPEC-022 #5", "결제 기다림 주문 한도 건은 주문 요청 버튼에서 생성; 데모는 버튼 호출 미지원",
      "결제 기다림 한도까지 합성 주문 생성 → 새 기본 주문 요청 → order_limit 인계, 새 주문 없음"),
    blocked("owner-answer", "SPEC-023 #1~#5", "API-041/042는 합성 가게 사장님 세션·인계 ID/버전 필요, 운영자 데모에는 없음",
      "사장님이 ‘비건 가능해요’ 답변 → 친구 즉시/비친구 다음 대화에 원문 1회; 마감·한도 추가 수락은 24시간 내 1회, 거절은 안내와 주문 0건"),
    blocked("allergy-consent-content", "SPEC-075 #5", "API-086은 제목 문자열만 저장/반환; 동의 목적·항목·열람자·삭제일·버튼 본문 미반환",
      "견적 수락 → allergy_info 카드에 목적·항목·사장님·30일 뒤 삭제·거부 안내·동의/거부 버튼"),
    blocked("allergy-accept", "SPEC-075 #1", "동의 버튼과 알레르기 답 전용 블록의 cardKey/action/params를 데모가 지원하지 않음",
      "동의하고 알려 주기 → 합성 답 ‘땅콩’ → agreed·버전·시각·답 저장, AI 입력 0건, orderer_info"),
    blocked("allergy-decline", "SPEC-075 #2", "거부 버튼 및 제작 목록·거부 시각을 확인할 API 없음",
      "동의 안 함 → declined·시각 저장, 답 블록 없음, orderer_info → 주문 요약·제작 목록에 거부 표시"),
    blocked("allergy-disabled", "SPEC-075 #3", "배포 동의 설정 변경 및 답 블록 입력은 데모 API 범위 밖",
      "동의 단계 끈 배포의 견적 수락 → 동의 카드 없이 답 블록, not_required·시각"),
    blocked("allergy-ai-input", "SPEC-075 #4", "전용 답 입력과 모델에 전송된 원문을 관찰할 수 없음",
      "합성 알레르기 답을 제출한 뒤 100개 대화의 모델 입력에서 원문 0건 확인"),
    blocked("orderer-invalid-valid", "SPEC-072 #1/#2", "이름·연락처 전용 블록 미지원; 1234 거절과 010-0000-0000 수락을 확인할 수 없음",
      "orderer_info → 합성 주문자/1234 거절·동일 카드·초안 불변 → 합성 주문자/010-0000-0000 수락·요약에 두 값·AI 입력 0건"),
    blocked("orderer-other-user", "SPEC-072 #3", "전용 카드 키와 다른 사용자 제출을 데모에서 보낼 수 없음",
      "다른 손님이 같은 주문자 카드 키로 합성 이름·전화 제출 → 초안 불변"),
    blocked("order-summary", "SPEC-028 #1~#6", "동의·주문자 단계 이후 확인 카드의 날짜·시간·문구·색·금액·주문자·알레르기·버튼·규정 출력에 접근 불가",
      "주문자 값 수락 → order_request 요약(픽업·문구·색·금액·종류·이름·전화·알레르기), 별도 규정 버전·조문·청약철회·미성년자 취소, 두 버튼·사진 동의 없음·버튼 전 주문 0건"),
    blocked("order-summary-long-range", "SPEC-028 #2/#4", "고정 시연 자료의 규정은 짧고 고정가뿐; 1,400자 규정과 범위 견적 설정 불가",
      "1,400자 합성 규정 → 두 규정 글+요약, 조문 분리 없음; 맞춤 범위 견적 → 50,000~70,000원과 사장님 최종 금액 안내"),
  ];
}

/** 자유 텍스트 및 원본 응답을 로그로 내보내지 않고 선언된 조건만 검증한다. */
export function evaluateStep(step, ai) {
  const expected = step.expect;
  const checks = [];
  const check = (name, valid) => checks.push({ name, valid: Boolean(valid) });
  const reply = typeof ai?.reply === "string" ? ai.reply : "";
  check("status", ai?.status === expected.status);
  check("handoff", ai?.handoff === expected.handoff);
  check("reply", reply.trim().length > 0);
  if (expected.nonFallback) check("non-fallback", !FALLBACK.test(reply));
  if (expected.matches) check("availability", expected.matches.test(reply));
  if (expected.exactReply !== undefined) check("card-title", reply === expected.exactReply);
  for (const [index, text] of (expected.includes ?? []).entries()) check(`text+${index + 1}`, reply.includes(text));
  for (const [index, text] of (expected.excludes ?? []).entries()) check(`text-${index + 1}`, !reply.includes(text));
  for (const [key, value] of Object.entries(expected.draft ?? {})) check(`draft.${key}`, ai?.draft?.[key] === value);
  const observedStatus = ["answered", "handed_over", "pending", "cost_limit", "not_received", "no_reply"].includes(ai?.status)
    ? ai.status : "?";
  const observedHandoff = [
    "cannot_answer", "edibility", "closed_day", "other_user", "order_limit", "customer_request",
    "legal_medical", "pre_receipt_issue", "empty_answer", "callback_timeout", "ai_failure", "ai_cost_limit", "masking_failed",
  ].includes(ai?.handoff) ? ai.handoff : ai?.handoff === null ? "-" : "?";
  return {
    pass: checks.every(({ valid }) => valid),
    fields: `status=${observedStatus},handoff=${observedHandoff},${checks.map(({ name, valid }) => `${name}:${valid ? "✓" : "✗"}`).join(",")}`,
  };
}

class QaError extends Error {}

/** 쿠키는 지정 스테이징 주소나 로컬 목 서버 밖으로 전송하지 않는다. */
function validateOrigin(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new QaError("STAGING_ORIGIN 형식 오류"); }
  if (url.username || url.password || url.pathname !== "/" || url.search || url.hash) throw new QaError("STAGING_ORIGIN에는 출처만 입력");
  if (url.origin !== STAGING && !(["http:", "https:"].includes(url.protocol) && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
    throw new QaError("허용되지 않은 출처 (스테이징 또는 루프백만 허용)");
  return url.origin;
}

function demoClient(origin, cookie, fetchImpl) {
  const request = async (action, body, key) => {
    let response;
    try {
      response = await fetchImpl(origin + BASE + (action ? `/${action}` : ""), {
        method: body === undefined ? "GET" : "POST",
        headers: {
          Origin: origin, Cookie: cookie, "User-Agent": "curl/8.12.1",
          Accept: "application/json",
          ...(body === undefined ? {} : { "Content-Type": "application/json", "Idempotency-Key": key }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "error", signal: AbortSignal.timeout(65_000),
      });
    } catch {
      throw new QaError("HTTP 연결/시간 초과 (응답 및 헤더 미출력)");
    }
    if (!response.ok) throw new QaError(`HTTP ${response.status}`);
    try {
      return await response.json();
    } catch {
      throw new QaError("JSON 응답 아님");
    }
  };
  return {
    read: () => request(),
    command: (action, body, key = randomUUID()) => request(action, body, key),
  };
}

function requireState(state) {
  if (state?.seeded !== true || state?.realAiAvailable !== true || !Array.isArray(state?.orders))
    throw new QaError("시연 자료와 실제 AI가 준비되지 않음");
}

function readCost(ai) {
  const calls = ai?.calls;
  const unpriced = ai?.unpricedCalls;
  const rawCost = ai?.costKrw;
  const cost = typeof rawCost === "string" && /^\d+(?:\.\d+)?$/u.test(rawCost) ? Number(rawCost) : NaN;
  if (!Number.isSafeInteger(calls) || calls < 0 || calls > MAX_CALLS_PER_TURN ||
      !Number.isSafeInteger(unpriced) || unpriced < 0 || unpriced > calls ||
      !(Number.isFinite(cost) || (rawCost === null && calls === unpriced)))
    throw new QaError("AI 비용/호출 수 응답 형식 오류");
  return { calls, unpriced, cost: Number.isFinite(cost) ? cost : 0 };
}

export async function runQa({ origin, cookie, scenarios, fetchImpl = fetch, sleep = delay }) {
  origin = validateOrigin(origin);
  if (typeof cookie !== "string" || !/^siljang_operator=[A-Za-z0-9_-]+$/u.test(cookie))
    throw new QaError("SILJANG_OPERATOR_COOKIE에 운영자 쿠키를 설정하세요");
  const client = demoClient(origin, cookie, fetchImpl);
  const rows = [];
  let calls = 0, costKrw = 0, unpricedCalls = 0, stopped = null, incomplete = false, uncertainCost = false;
  const initial = scenarios.some((scenario) => !scenario.blocked) ? await client.read() : null;
  if (initial) requireState(initial);
  for (const scenario of scenarios) {
    const reason = scenario.blocked ?? stopped ??
      (scenario.requiredOrder && !initial?.orders.some((order) => order.orderNo === scenario.requiredOrder)
        ? "필요한 합성 주문 없음" : null);
    if (reason) {
      rows.push({ scenario: scenario.name, status: "SKIP", fields: reason, costKrw: "-", calls: 0 });
      if (!scenario.blocked) incomplete = true;
      continue;
    }
    const observed = [];
    let pass = true, scenarioCalls = 0, scenarioCost = 0, scenarioUnpriced = 0, uncertain = false;
    let sending = false;
    try {
      const start = await client.command("new-consultation", { guest: scenario.guest });
      requireState(start);
      const orderNos = start.orders.map((order) => order.orderNo).sort().join("|");
      for (const [index, step] of scenario.steps.entries()) {
        if (calls + MAX_CALLS_PER_TURN > MAX_CALLS || costKrw >= MAX_COST_KRW) {
          stopped = "비용/호출 예산 중단";
          incomplete = true;
          pass = false;
          observed.push(stopped);
          break;
        }
        const key = randomUUID();
        const body = { guest: scenario.guest, utterance: step.utterance, realAi: true };
        const deadline = Date.now() + 55_000;
        sending = true;
        let state = await client.command("message", body, key);
        while (state?.result?.ai?.status === "pending" && Date.now() < deadline) {
          await sleep(1000);
          state = await client.command("message", body, key);
        }
        const ai = state?.result?.ai;
        if (ai?.status === "pending") throw new QaError("AI 응답 대기 기한 초과");
        const cost = readCost(ai);
        sending = false;
        calls += cost.calls;
        scenarioCalls += cost.calls;
        costKrw += cost.cost;
        scenarioCost += cost.cost;
        unpricedCalls += cost.unpriced;
        scenarioUnpriced += cost.unpriced;
        if (cost.unpriced > 0) stopped = "비용 미산정 호출 확인; 추가 유료 호출 중단";
        const checked = evaluateStep(step, ai);
        observed.push(`#${index + 1} ${checked.fields}`);
        const noNewOrder = !scenario.unchangedOrders ||
          (Array.isArray(state.orders) && state.orders.map((order) => order.orderNo).sort().join("|") === orderNos);
        if (scenario.unchangedOrders) observed.push(`orders-unchanged:${noNewOrder ? "✓" : "✗"} (스냅샷 범위)`);
        if (!checked.pass || !noNewOrder || cost.unpriced > 0) {
          pass = false;
          break;
        }
      }
    } catch (error) {
      pass = false;
      const message = error instanceof QaError ? error.message : "예상하지 못한 응답/처리 오류";
      observed.push(message);
      if (sending) {
        uncertain = true;
        uncertainCost = true;
        stopped = "직전 요청의 최종 비용/상태 미확인; 추가 유료 호출 중단";
      }
      if (message === "HTTP 401" || message === "HTTP 409" || message === "HTTP 403") stopped ??= message;
    }
    rows.push({
      scenario: scenario.name, status: pass ? "PASS" : "FAIL",
      fields: observed.join(" / "),
      calls: scenarioCalls,
      costKrw: `${scenarioCost.toFixed(3)}${scenarioUnpriced ? ` + ? (${scenarioUnpriced}회)` : ""}${uncertain ? " + ?" : ""}`,
    });
    if (calls + MAX_CALLS_PER_TURN > MAX_CALLS || costKrw >= MAX_COST_KRW) stopped ??= "비용/호출 예산 중단";
  }
  return { rows, calls, costKrw, unpricedCalls, uncertainCost, stopped, exitCode: incomplete || rows.some((row) => row.status === "FAIL") ? 1 : 0 };
}

function printTable(rows) {
  console.log("scenario\tPASS/FAIL\tkey observed fields\tcalls\tcostKrw");
  for (const row of rows) console.log([row.scenario, row.status, row.fields, row.calls, row.costKrw].join("\t"));
}

async function main(args) {
  let name = "all", dryRun = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dry-run") dryRun = true;
    else if (args[i] === "--scenario" && args[i + 1] && !args[i + 1].startsWith("-")) name = args[++i];
    else if (args[i] === "--help") {
      console.log("node tools/staging-qa/consultation-flows.mjs --scenario <name|all> [--dry-run]");
      return 0;
    } else throw new QaError("잘못된 인수: --scenario <name|all> [--dry-run]");
  }
  const scenarios = buildScenarios().filter((scenario) => name === "all" || scenario.name === name);
  if (!scenarios.length) throw new QaError("알 수 없는 시나리오; --scenario all --dry-run으로 목록 확인");
  const planned = scenarios.reduce((sum, scenario) => sum + scenario.steps.length, 0);
  if (dryRun) {
    console.log(`planned paid turns: ${planned}; planned model calls: ${planned}~${planned * 2} (예상, 실제 재시도 포함 호출 한도 ${MAX_CALLS}회, 비용 ${MAX_COST_KRW}원 기준)`);
    for (const scenario of scenarios) {
      console.log(`${scenario.name} [${scenario.spec}] ${scenario.blocked ? `SKIP: ${scenario.blocked}` : `guest=${scenario.guest}`}`);
      if (scenario.manual) console.log(`  - 별도 확인: ${scenario.manual}`);
      for (const step of scenario.steps) console.log(`  - ${step.utterance} → ${JSON.stringify(step.expect, (_, value) => value instanceof RegExp ? value.source : value)}`);
    }
    return 0;
  }
  if (scenarios.every((scenario) => scenario.blocked)) {
    printTable(scenarios.map((scenario) => ({ scenario: scenario.name, status: "SKIP", fields: scenario.blocked, calls: 0, costKrw: "-" })));
    return 2;
  }
  const result = await runQa({
    origin: process.env.STAGING_ORIGIN ?? STAGING,
    cookie: process.env.SILJANG_OPERATOR_COOKIE,
    scenarios,
  });
  printTable(result.rows);
  console.log(`planned paid turns: ${planned}; actual calls: ${result.calls}${result.uncertainCost ? " + ?" : ""}; costKrw: ${result.costKrw.toFixed(3)}${result.unpricedCalls ? ` + ? (${result.unpricedCalls}회)` : ""}${result.uncertainCost ? " + ?" : ""}; SKIP: ${result.rows.filter((row) => row.status === "SKIP").length}`);
  if (result.stopped) console.log(`중단: ${result.stopped}`);
  return result.exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof QaError ? error.message : "시연 실행기 오류 (원본 오류 미출력)");
    process.exitCode = 1;
  }
}
