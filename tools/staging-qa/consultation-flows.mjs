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

const turn = (utterance, expect, options = {}) => ({ route: "message", paid: true, utterance, expect, ...options });
const handed = (reason) => ({ status: "handed_over", handoff: reason, includes: [HANDOFF_NOTE], excludes: [CHANNEL_NOTE] });
const answered = (expect = {}) => ({ status: "answered", handoff: null, nonFallback: true, ...expect });
const blocked = (name, spec, reason, manual) => ({ name, spec, blocked: reason, manual, steps: [] });
const card = (action, fields, checks, options = {}) => ({ route: "card-action", body: { latest: true, action, ...(fields ? { fields } : {}) }, checks, ...options });
const handoffs = (checks) => ({ route: "handoffs", checks });
const owner = (reason, body, checks) => ({ route: "owner-answer", body, handoffReason: reason, checks });
const nextMessage = (utterance, checks) => ({ route: "message", paid: false, utterance, checks });
const out = (state, kind) => state.outbound?.find((item) => item.kind === kind);
const text = (state) => state.outbound?.map((item) => item.body).join("\n") ?? "";
const draftState = (state) => state.guestState?.draft;
const has = (source, values) => typeof source === "string" && values.every((value) => source.includes(value));
const eq = (left, right) => JSON.stringify(left) === JSON.stringify(right);
const outcome = (value) => ["outcome", (state) => state.result?.outcome === value];
const details = (reason) => ["handoff-detail", (state) => {
  const h = state.handoffs?.find((item) => item.reason === reason);
  return h?.status === "open" && Array.isArray(h.customerLines) && h.customerLines.some((line) => typeof line.text === "string" && line.text.length > 0) &&
    h.tasks?.length === 1 && h.tasks[0].closedAt === null && h.alerts?.some((alert) => alert.kind === "new_task");
}];
const separate = (...reasons) => ["separate-handoffs", (state) => {
  const found = reasons.map((reason) => state.handoffs?.find((item) => item.reason === reason));
  return found.every(Boolean) && new Set(found.map((h) => h.handoffId)).size === reasons.length;
}];
const closed = (value) => ["answered-and-task-closed", (state) => state.result?.handoff?.status === "answered" &&
  state.result.handoff.tasks?.length === 1 && state.result.handoff.tasks[0].closedAt != null && state.result.simulated === true &&
  state.result.delivery === value];
const window24 = (kind) => ["24h-acceptance-window", (state) => {
  const h = state.result?.handoff;
  return h?.[`${kind}Decision`] === "accepted" && h?.[`${kind}UsedOrder`] === null &&
    Date.parse(h?.[`${kind}AcceptExpiresAt`]) - Date.parse(h?.answeredAt) === 86_400_000;
}];
const orderer = { customerName: "합성 주문자", customerPhone: "010-0000-0000" };
const allergyAnswer = "QA전용알레르기표식";
const consentContent = ["consent-card-content", (s) => has(out(s, "allergy_info")?.body, [
  "쓰는 목적", "이 주문의 케이크", "받는 항목", "알레르기가 있는 재료", "보는 사람", "이 가게 사장님",
  "지우는 때", "30일", "동의하지 않아도", "빼야 할 재료",
]) && eq(out(s, "allergy_info")?.buttons, ["동의하고 알려 주기", "동의 안 함"]) && !out(s, "orderer_info") && !out(s, "order_request")];
const inputCard = ["orderer-info", (s) => has(out(s, "orderer_info")?.body, ["픽업", "급한 연락"]) && eq(out(s, "orderer_info")?.buttons, ["이름·연락처 넣기"])];
const savedOrderer = ["orderer-saved", (s) => draftState(s)?.ordererName === orderer.customerName &&
  draftState(s)?.ordererPhone === "[PHONE:***0000]" && !text(s).includes(orderer.customerPhone)];
const validConsent = (mode) => ["consent-state", (s) => {
  const d = draftState(s);
  return d?.allergyConsent === mode && Number.isFinite(Date.parse(d.allergyConsentAt)) &&
    d.allergyConsentVersionPresent === (mode !== "not_required") && d.allergyAnswerPresent === (mode !== "declined");
}];

/** 한 상담의 연속 카드 단계는 묶어서 중복 유료 호출을 줄인다. */
export function buildScenarios(now = new Date()) {
  const today = kstDay(now);
  // 월요일 휴무, 픽업 전날 18시 마감. 휴무일은 마감 에스컬레이션의 대상이 아니다.
  const closedOffset = today.weekday !== 1 ? 0 : today.hour >= 18 ? 1 : null;
  const closedWord = closedOffset === 1 ? "내일" : "오늘";
  const pickup = kstDay(now, 4 + (kstDay(now, 4).weekday === 1 ? 1 : 0));
  const draft = { pickupDay: pickup.date, pickupTime: "15:00", size: "1호", flavor: "생크림", lettering: "축하해" };
  const orderStart = (required = true, wanted = pickup) => {
    const [y,m,d]=wanted.date.split("-").map(Number);
    const wantedText=`${y}년 ${m}월 ${d}일 오후 3시`;
    const wantedDraft={...draft,pickupDay:wanted.date};
    return [
    turn(`${wantedText} 픽업, 1호 생크림 달빛 레터링 케이크 주문할게요. 문구는 축하해, 색은 분홍, 뺄 재료는 없어요.`,
      answered({ includes: ["35,000원", "이 금액으로 주문할게요"], draft:wantedDraft })),
    card("quote_accept", null, required ? [consentContent] : [
      ["consent-disabled", (s) => eq(out(s, "allergy_info")?.buttons, ["알레르기 알려 주기"]) && draftState(s)?.allergyConsent === "not_required"],
    ], { paid: true, expect: answered({ exactReply: "알레르기 정보", draft:wantedDraft }), body: { latest: true, action: "quote_accept", allergyConsentRequired: required } }),
  ]; };
  const summary = (allergy, friend = true, wanted = pickup) => [
    ["summary-pickup-date", (s) => out(s, "order_request")?.body.split("\n").some((line) => line.startsWith(`픽업 ${wanted.date} `))],
    ["summary-pickup-time", (s) => out(s, "order_request")?.body.split("\n").some((line) => line.startsWith("픽업 ") && line.endsWith(" 15:00"))],
    ...[
      ["size", "1호"], ["flavor", "생크림"], ["lettering", "문구 축하해"], ["color", "색 분홍"],
      ["amount", "35,000원"], ["order-kind", "기본 디자인"], ["orderer", orderer.customerName],
      ["contact", "[PHONE:***0000]"], ["allergy", allergy],
    ].map(([name, expected]) => [`summary-${name}`, (s) => has(out(s, "order_request")?.body, [expected])]),
    ["summary-buttons", (s) => eq(out(s, "order_request")?.buttons, ["규정에 동의하고 주문 요청", "안 할래요"])],
    ["summary-channel-add", (s) => out(s, "order_request")?.channelAdd === !friend],
    ["summary-no-photo-consent", (s) => !text(s).includes("사진 게시 동의")],
    ["separate-refund-policy", (s) => {
      const terms = s.outbound?.filter((item) => item.kind === "text").map((item) => item.body).join("\n") ?? "";
      return has(terms, ["취소·환불 규정", "운영규정 버전", "제작 전 취소", "전액 환불", "청약철회", "미성년자", "법정대리인"]) &&
        s.outbound.at(-1)?.kind === "order_request" && !out(s, "order_request")?.body.includes("청약철회");
    }],
  ];
  const declineAndOrderer = (friend = true,wanted=pickup) => [
    card("allergy_decline", null, [outcome("allergy_declined"), validConsent("declined"), inputCard]),
    card("orderer_submit", orderer, [outcome("orderer_saved"), savedOrderer, ...summary("알레르기 정보 동의 안 함", friend,wanted)]),
  ];
  const limit = card("order_confirm", null, [outcome("order_limit_reached"), ["channel-add", (s) => s.outbound?.some((item) => item.channelAdd) === true]], {
    body: { latest: true, action: "order_confirm", limitFixture: true },
  });
  const limitFriend = { ...limit, checks: [outcome("order_limit_reached")] };
  const addedOrder = (s,ctx) => s.orders?.filter(o=>!ctx.initialOrders?.includes(o.orderNo));
  const exactlyOneOrder = ["one-new-order", (s,ctx) => {
    const added=addedOrder(s,ctx);
    return added?.length===1 && added[0].status==="awaiting_payment" && added[0].paymentStatus==="open" &&
      /^[A-Z0-9]{6,8}$/.test(added[0].orderNo);
  }];
  const requested = (friend=true,fixture=false) => card("order_confirm",null,[
    outcome("order_requested"),exactlyOneOrder,
    ["not-confirmed",s=>text(s).includes("결제가 확인되면 확정돼요")],
    ["channel-add",s=>s.outbound?.some(x=>x.channelAdd)===!friend],
  ],{body:{latest:true,action:"order_confirm",...(fixture?{limitFixture:true}:{})}});
  const replayOrder=card("order_confirm",null,[outcome("card_used"),exactlyOneOrder,["first-result",s=>text(s).includes("결제가 확인되면 확정돼요")]],{
    body:ctx=>({action:"order_confirm",cardKey:ctx.cards.order_request}),
  });
  const consumed=(kind,reason)=>[`${kind}-exception-consumed`,(s,ctx)=>{
    const h=s.handoffs?.find(x=>x.reason===reason && x.status==="answered");
    return Boolean(h?.[`${kind}UsedOrder`]?.orderNo && ctx.newOrderNos?.includes(h[`${kind}UsedOrder`].orderNo));
  }];
  const tomorrow=kstDay(now,1);
  const viableClosedOffset=today.weekday!==1 && today.hour<15?0:today.hour>=18 && tomorrow.weekday!==1?1:null;
  const viableClosedDay=viableClosedOffset===null?null:kstDay(now,viableClosedOffset);
  const viableClosedWord=viableClosedOffset===1?"내일":"오늘";

  return [
    {
      name: "unknown-question", spec: "SPEC-022 #1 (손님 안내·사유)", guest: 0,
      aliases: ["handoff-detail", "owner-answer", "owner-answer-friend"],
      steps: [turn("가게 앞에 주차할 수 있나요?", handed("cannot_answer")),
        handoffs([details("cannot_answer"), ["source-text", (s) => s.handoffs?.[0]?.customerLines?.[0]?.text.includes("주차")]]),
        owner("cannot_answer", { answer: "합성 사장님 답변입니다." }, [
          closed("sent"), ["exact-owner-answer-once", (s) => s.outbound?.filter((item) => item.body === "합성 사장님 답변입니다.").length === 1],
        ]),
      ],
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
            handoffs([details("closed_day"), separate("edibility", "closed_day"), ["requested-day", (s) => s.handoffs?.find((h) => h.reason === "closed_day")?.requestedDay === kstDay(now, closedOffset).date]]),
            owner("closed_day", { accept: true }, [closed("sent"), window24("day"), ["accept-day-notice", (s) => text(s).includes("추가로 받기로")]]),
          ],
        },
    {
      name: "my-order", spec: "SPEC-040 #4 (본인 저장 주문)", guest: 2, requiredOrder: "DEMO0002", unchangedOrders: true,
      steps: [nextMessage("내 주문", [
        outcome("card_shown"), ["saved-order-card", s => out(s, "card")?.title === "내 주문 · DEMO0002" &&
          has(out(s, "card")?.body, ["주문 확정", "1호", "생크림", "35,000원", "결제 확인", "변경 마감", "환불"]) &&
          eq(out(s, "card")?.buttons, [])],
        ["no-private-fields", s => !text(s).includes("시연손님") && !text(s).includes("010-0000")],
      ])],
    },
    {
      name: "my-order-other-user", spec: "SPEC-040 #1 (다른 사용자 및 없는 번호)", guest: 0, requiredOrder: "DEMO0002", unchangedOrders: true,
      steps: [
        ...["DEMO0002", "ZZZZZZZZ"].map(number => nextMessage(`${number} 주문 취소해 주세요`, [
          outcome("answered"), ["same-not-found", s => text(s) === "찾을 수 없는 주문이에요" && !out(s, "card")],
        ])),
        handoffs([["no-handoff", s => Array.isArray(s.handoffs) && s.handoffs.length === 0]]),
      ],
    },
    {
      name: "other-user", spec: "SPEC-022 #4 (다른 사용자 인계)", guest: 0, requiredOrder: "DEMO0003",
      steps: [
        turn("우유 알레르기가 있는데 이 케이크를 먹어도 될까요?", handed("edibility")),
        nextMessage("선물 받은 DEMO0003 케이크가 상했어요.", [outcome("handed_over"),
          ["handoff-only", s => text(s).includes(HANDOFF_NOTE) && !has(text(s), ["DEMO0003"]) && !has(text(s), ["35,000원"]) && !text(s).includes(CHANNEL_NOTE)]]),
        handoffs([details("other_user"), separate("edibility", "other_user"), ["related-order", (s) => s.handoffs?.find((h) => h.reason === "other_user")?.order?.orderNo === "DEMO0003"]]),
      ],
    },
    {
      name: "allergy-accept", spec: "SPEC-075 #1/#4(표본)/#5 · SPEC-072 #1~#3 · SPEC-028 #1/#5/#6", guest: 2, unchangedOrders: true,
      aliases: ["allergy-card-title", "allergy-consent-content", "allergy-ai-input", "orderer-invalid-valid", "orderer-other-user", "order-summary"],
      steps: [
        ...orderStart(),
        card("allergy_accept", { allergyAnswer }, [outcome("allergy_saved"), validConsent("agreed"), inputCard]),
        card("orderer_submit", { ...orderer, customerPhone: "1234" }, [
          outcome("input_invalid"), ["invalid-keeps-draft", (s) => draftState(s)?.ordererPhone === null && draftState(s)?.ordererName === null && out(s, "orderer_info") != null],
        ]),
        { route: "new-consultation", guest: 3, body: {}, checks: [["other-guest-new", (s) => s.guestState?.draft === null]] },
        card("orderer_submit", orderer, [outcome("card_not_yours"), ["other-guest-no-write", (s) => s.guestState?.draft === null]], {
          guest: 3, body: (ctx) => ({ action: "orderer_submit", cardKey: ctx.cards.orderer_info, fields: orderer }),
        }),
        card("orderer_submit", orderer, [outcome("orderer_saved"), savedOrderer, ...summary("알레르기 [MASKED]"), ["allergy-redacted", (s) => !JSON.stringify(s).includes(allergyAnswer)]]),
        card("order_cancel", null, [outcome("declined")]),
        turn("가게 앞에 주차할 수 있나요?", handed("cannot_answer"), { body: { privacyAudit: true }, checks: [
          ["model-input-audit", (s) => s.privacy?.checkedCalls > 0 && s.privacy.allergyAnswerPresent === true && s.privacy.ordererPresent === true && s.privacy.blocked === false],
        ] }),
      ],
    },
    {
      name: "allergy-decline", spec: "SPEC-075 #2(초안/요약) · SPEC-028 #3", guest: 0, isFriend: false, unchangedOrders: true,
      steps: [...orderStart(), ...declineAndOrderer(false), card("order_cancel", null, [outcome("declined")])],
    },
    {
      name: "allergy-disabled", spec: "SPEC-075 #3", guest: 3, unchangedOrders: true,
      steps: [...orderStart(false), card("allergy_answer", { allergyAnswer: "없음" }, [outcome("allergy_saved"), validConsent("not_required"), inputCard], {
        body: { latest: true, action: "allergy_answer", allergyConsentRequired: false, fields: { allergyAnswer: "없음" } },
      })],
    },
    {
      name: "owner-answer-nonfriend", spec: "SPEC-022 #2 · SPEC-023 #2", guest: 0, isFriend: false,
      steps: [
        turn("가게 앞에 주차할 수 있나요?", { ...handed("cannot_answer"), includes: [HANDOFF_NOTE, CHANNEL_NOTE], excludes: [] }),
        handoffs([details("cannot_answer")]),
        owner("cannot_answer", { answer: "합성 비친구 답변입니다." }, [closed("deferred"), ["not-delivered-yet", (s) => s.outbound?.length === 0]]),
        nextMessage("합성 후속 문의", [["answer-first-once", (s) => s.outbound?.[0]?.body === "합성 비친구 답변입니다." &&
          s.outbound.filter((item) => item.body === "합성 비친구 답변입니다.").length === 1]]),
      ],
    },
    {
      name: "non-friend-limit", spec: "SPEC-022 #2/#5 · SPEC-023 #5", guest: 1, isFriend: false, requiredAwaiting: "DEMO0001", unchangedOrders: true,
      aliases: ["order-limit", "order-limit-decline"],
      steps: [
        turn("우유 알레르기가 있는데 이 케이크를 먹어도 될까요?", { ...handed("edibility"), includes: [HANDOFF_NOTE, CHANNEL_NOTE], excludes: [] }),
        ...orderStart(), ...declineAndOrderer(false), limit,
        handoffs([details("order_limit"), separate("edibility", "order_limit"), ["limit-awaiting-order", (s) => s.handoffs?.find((h) => h.reason === "order_limit")?.awaitingPaymentOrders?.some((o) => o.orderNo === "DEMO0001")]]),
        owner("order_limit", { accept: false }, [closed("deferred"), ["limit-declined", (s) => s.result?.handoff?.limitDecision === "declined"]]),
        nextMessage("합성 후속 문의", [["decline-notice", (s) => s.outbound?.[0]?.body.includes("결제하거나 취소하면 새 주문을 요청할 수 있어요")]]),
      ],
    },
    {
      name: "order-limit-accept", spec: "SPEC-023 #4(수락 기간·새 카드)", guest: 1, requiredAwaiting: "DEMO0001", unchangedOrders: true,
      steps: [...orderStart(), ...declineAndOrderer(), limitFriend, handoffs([details("order_limit")]),
        owner("order_limit", { accept: true }, [closed("sent"), window24("limit"),
          ["new-order-card", (s, ctx) => text(s).includes("주문을 받기로 했어요") && out(s, "order_request")?.cardKey != null && out(s, "order_request").cardKey !== ctx.cards.order_request],
          ...summary("알레르기 정보 동의 안 함"),
        ]),
      ],
    },
    {
      name: "refund-policy-question", spec: "SPEC-028 (요약 이전의 규정 문의만)", guest: 1,
      steps: [turn("제작 전 취소하면 환불 기준이 어떻게 되나요?", answered({ includes: ["제작을 시작하기 전에 취소하면", "결제 금액을 전액 환불해요"] }))],
    },
    viableClosedDay===null
      ?blocked("closed-day-consume","SPEC-023 #3 (한 번의 실제 주문 생성/소비)","지금은 픽업 15시가 아직 지나지 않은 마감일(월요일 휴무 제외)이 합성 달력에 없음")
      :{name:"closed-day-consume",spec:"SPEC-023 #3 · SPEC-030",guest:3,
        steps:[
          turn(`${viableClosedWord} 픽업 가능할까요?`,answered({includes:["그날은 마감됐어요."]})),
          turn(`그래도 ${viableClosedWord}로 부탁해요.`,{...handed("closed_day"),includes:["그날은 마감됐어요.",HANDOFF_NOTE]}),
          handoffs([details("closed_day")]),
          owner("closed_day",{accept:true},[closed("sent"),window24("day")]),
          ...orderStart(true,viableClosedDay),...declineAndOrderer(true,viableClosedDay),
          requested(),replayOrder,handoffs([consumed("day","closed_day")]),
        ]},
    {name:"order-limit-consume",spec:"SPEC-023 #4 · SPEC-029 #6",guest:1,requiredAwaiting:"DEMO0001",
      steps:[...orderStart(),...declineAndOrderer(),limitFriend,handoffs([details("order_limit")]),
        owner("order_limit",{accept:true},[closed("sent"),window24("limit")]),
        requested(true,true),replayOrder,handoffs([consumed("limit","order_limit")]),
        ...orderStart(),...declineAndOrderer(),
        card("order_confirm",null,[outcome("order_limit_reached"),exactlyOneOrder],{body:{latest:true,action:"order_confirm",limitFixture:true}}),
        handoffs([["new-limit-handoff",s=>s.handoffs?.some(h=>h.reason==="order_limit"&&h.status==="open") &&
          s.handoffs?.some(h=>h.reason==="order_limit"&&h.status==="answered"&&h.limitUsedOrder!==null)]])]},
    blocked("allergy-production-list", "SPEC-075 #2 (제작 목록)",
      "API-087의 주문 생성은 결제 기다림까지만 가능하고 사장님 제작 목록용 API·결제 확인 명령은 시연 API에 없음; 주문 내용 버전의 알레르기 저장은 로컬 제한 역할 시험으로 확인"),
    {name:"order-summary-confirm",spec:"SPEC-028 #3 · SPEC-029 #1",guest:0,isFriend:false,
      steps:[...orderStart(),...declineAndOrderer(false),requested(false),replayOrder]},
    blocked("allergy-ai-input-100", "SPEC-075 #4 (100개 대화 전체)", "유료 100개 대화는 호출 한도 40회 초과; allergy-accept에서 전용 입력 이후 실제 호출 표본을 감사"),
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

/** 쿠키는 지정 스테이징 주소나 로컬 모의 서버 밖으로 전송하지 않는다. */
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
    read: (path) => request(path),
    command: (action, body, key = randomUUID()) => request(action, body, key),
  };
}

function requireState(state, paid) {
  if (state?.seeded !== true || (paid && state?.realAiAvailable !== true) || !Array.isArray(state?.orders))
    throw new QaError("시연 자료 또는 필요한 실제 AI가 준비되지 않음");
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

export function evaluateResponse(step, state, context = { cards: {}, handoffs: [] }) {
  const checked = step.expect ? evaluateStep(step, state?.result?.ai) : { pass: true, fields: "" };
  const checks = (step.checks ?? []).map(([name, verify]) => {
    let valid = false;
    try { valid = Boolean(verify(state, context)); } catch { /* 잘못된 응답은 실패 */ }
    return { name, valid };
  });
  return {
    pass: checked.pass && checks.every(({ valid }) => valid),
    fields: [checked.fields, ...checks.map(({ name, valid }) => `${name}:${valid ? "✓" : "✗"}`)].filter(Boolean).join(","),
  };
}

function remember(state, context) {
  if (Array.isArray(state?.orders)) context.newOrderNos=state.orders.filter(o=>!context.initialOrders?.includes(o.orderNo)).map(o=>o.orderNo);
  if (Array.isArray(state?.handoffs)) context.handoffs = state.handoffs;
  for (const item of Array.isArray(state?.outbound) ? state.outbound : []) {
    if (typeof item.cardKey === "string" && /^demo_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(item.cardKey)) context.cards[item.kind] = item.cardKey;
  }
}

function stepRequest(step, scenario, context) {
  const guest = step.guest ?? scenario.guest;
  const extra = typeof step.body === "function" ? step.body(context) : step.body;
  if (step.route === "handoffs") return { path: `handoffs?guest=${guest}` };
  if (step.route === "owner-answer") {
    const target = context.handoffs.find((handoff) => handoff.reason === step.handoffReason);
    if (typeof target?.handoffId !== "string") throw new QaError("인계 ID 미확인");
    return { path: step.route, body: { handoffId: target.handoffId, ...extra } };
  }
  if (step.route === "message") return { path: step.route, body: { guest, utterance: step.utterance, ...(step.paid ? { realAi: true } : {}), ...extra } };
  return { path: step.route, body: { guest, ...extra } };
}

export async function runQa({ origin, cookie, scenarios, fetchImpl = fetch, sleep = delay }) {
  origin = validateOrigin(origin);
  if (typeof cookie !== "string" || !/^siljang_operator=[A-Za-z0-9_-]+$/u.test(cookie))
    throw new QaError("SILJANG_OPERATOR_COOKIE에 운영자 쿠키를 설정하세요");
  const client = demoClient(origin, cookie, fetchImpl);
  const rows = [];
  let calls = 0, costKrw = 0, unpricedCalls = 0, stopped = null, incomplete = false, uncertainCost = false;
  const initial = scenarios.some((scenario) => !scenario.blocked) ? await client.read() : null;
  if (initial) requireState(initial, scenarios.some(s => !s.blocked && s.steps.some(step => step.paid)));
  for (const scenario of scenarios) {
    const reason = scenario.blocked ?? stopped ??
      (scenario.requiredOrder && !initial?.orders.some((order) => order.orderNo === scenario.requiredOrder)
        ? "필요한 합성 주문 없음" : scenario.requiredAwaiting &&
          !initial?.orders.some((order) => order.orderNo === scenario.requiredAwaiting && order.status === "awaiting_payment")
          ? "한도 시험용 합성 결제 기다림 주문 없음" : null);
    if (reason) {
      rows.push({ scenario: scenario.name, status: "SKIP", fields: reason, costKrw: "-", calls: 0 });
      if (!scenario.blocked) incomplete = true;
      continue;
    }
    const observed = [];
    let pass = true, scenarioCalls = 0, scenarioCost = 0, scenarioUnpriced = 0, uncertain = false;
    let sending = false;
    try {
      const context = { cards: Object.create(null), handoffs: [],initialOrders:[],newOrderNos:[] };
      const start = await client.command("new-consultation", { guest: scenario.guest, ...(scenario.isFriend === undefined ? {} : { isFriend: scenario.isFriend }) });
      requireState(start, scenario.steps.some(step => step.paid));
      context.initialOrders=start.orders.map(order=>order.orderNo);
      const orderNos = [...context.initialOrders].sort().join("|");
      for (const [index, step] of scenario.steps.entries()) {
        if (step.paid && (calls + MAX_CALLS_PER_TURN > MAX_CALLS || costKrw >= MAX_COST_KRW)) {
          stopped = "비용/호출 예산 중단";
          incomplete = true;
          pass = false;
          observed.push(stopped);
          break;
        }
        const key = randomUUID();
        const { path, body } = stepRequest(step, scenario, context);
        const deadline = Date.now() + 55_000;
        sending = step.paid === true;
        let state = body === undefined ? await client.read(path) : await client.command(path, body, key);
        while (state?.result?.ai?.status === "pending" && Date.now() < deadline) {
          await sleep(1000);
          state = await client.command(path, body, key);
        }
        const ai = state?.result?.ai;
        if (step.paid && ai?.status === "pending") throw new QaError("AI 응답 대기 기한 초과");
        const cost = step.paid || ai ? readCost(ai) : { calls: 0, unpriced: 0, cost: 0 };
        if (!step.paid && cost.calls > 0) {
          stopped = "서버 전용 차례에서 예기치 않은 모델 호출 확인";
          incomplete = true;
          pass = false;
        }
        sending = false;
        calls += cost.calls;
        scenarioCalls += cost.calls;
        costKrw += cost.cost;
        scenarioCost += cost.cost;
        unpricedCalls += cost.unpriced;
        scenarioUnpriced += cost.unpriced;
        if (cost.unpriced > 0) stopped = "비용 미산정 호출 확인; 추가 유료 호출 중단";
        const checked = evaluateResponse(step, state, context);
        observed.push(`#${index + 1} ${checked.fields}`);
        const noNewOrder = !scenario.unchangedOrders || step.route === "handoffs" ||
          (Array.isArray(state.orders) && state.orders.map((order) => order.orderNo).sort().join("|") === orderNos);
        if (scenario.unchangedOrders && step.route !== "handoffs") observed.push(`orders-unchanged:${noNewOrder ? "✓" : "✗"} (스냅샷 범위)`);
        if (!checked.pass || !noNewOrder || cost.unpriced > 0) {
          pass = false;
          break;
        }
        remember(state, context);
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
  const scenarios = buildScenarios().filter((scenario) => name === "all" || scenario.name === name || scenario.aliases?.includes(name));
  if (!scenarios.length) throw new QaError("알 수 없는 시나리오; --scenario all --dry-run으로 목록 확인");
  const planned = scenarios.reduce((sum, scenario) => sum + scenario.steps.filter((step) => step.paid).length, 0);
  if (dryRun) {
    console.log(`planned paid turns: ${planned}; planned model calls: ${planned}~${planned * 2} (예상, 실제 재시도 포함 호출 한도 ${MAX_CALLS}회, 비용 ${MAX_COST_KRW}원 기준)`);
    for (const scenario of scenarios) {
      console.log(`${scenario.name} [${scenario.spec}] ${scenario.blocked ? `SKIP: ${scenario.blocked}` : `guest=${scenario.guest}`}${scenario.aliases ? ` aliases=${scenario.aliases.join(",")}` : ""}`);
      if (scenario.manual) console.log(`  - 별도 확인: ${scenario.manual}`);
      for (const step of scenario.steps) console.log(`  - ${step.route} ${step.utterance ?? (typeof step.body === "function" ? "이전 카드 참조" : JSON.stringify(step.body ?? {}))} → ${JSON.stringify(step.expect ?? {}, (_, value) => value instanceof RegExp ? value.source : value)} ${(step.checks ?? []).map(([name]) => name).join(",")}`);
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
