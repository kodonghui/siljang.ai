import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createMemoryRateLimiter } from "../src/rate-limit.mjs";
import { assessPickup, quoteSelection, normalizePhone, shop, dateTime } from "../src/rules.mjs";
import { createRequestStore, requestIdPattern } from "../src/requests.mjs";
import { createTools } from "../src/tools.mjs";

test("메모리 호출 한도는 같은 IP의 첫 요청부터 60초 뒤 초기화", async () => {
  let now = 0;
  const limiter = createMemoryRateLimiter(() => now);
  const key = "192.0.2.1";
  for (let count = 0; count < 600; count += 1)
    assert.equal((await limiter.limit({ key })).success, true);
  now = 59_999;
  assert.equal((await limiter.limit({ key })).success, false);
  assert.equal((await limiter.limit({ key: "192.0.2.2" })).success, true);
  now = 60_000;
  assert.equal((await limiter.limit({ key })).success, true);
});

test("Worker 바인딩도 60초당 600회로 설정", () => {
  const config = JSON.parse(readFileSync(new URL("../wrangler.jsonc", import.meta.url)));
  assert.deepEqual(config.ratelimits.find(({ name }) => name === "BMA_RATE_LIMITER").simple, { limit: 600, period: 60 });
});

test("가격표 선택과 조합 규칙", () => {
  const base = { size: "1호", flavor: "바닐라", options: [], lettering: null };
  assert.deepEqual(quoteSelection(base), { amount: 38000 });
  assert.deepEqual(quoteSelection({ ...base, options: ["딸기 추가", "딸기 추가"] }), { amount: 43000 });
  assert.deepEqual(quoteSelection({ ...base, flavor: "없는 맛" }), { code: "OUTSIDE_PRICE_LIST" });
  assert.deepEqual(quoteSelection({ ...base, flavor: "말차", options: ["초코 장식"] }), { code: "COMBINATION_EXCLUDED" });
});

test("서울 날짜 기준 주문 마감, 휴무, 가득 찬 날과 픽업 시간대", () => {
  const now = dateTime("2026-12-01", "00:00");
  const find = (date, time = "15:00") => assessPickup({ date, time }, now);
  assert.equal(find("2026-12-07").status, "day_off");
  assert.equal(find("2026-12-06").status, "closed");
  assert.equal(find("2026-12-04", "14:00").status, "outside_pickup_hours");
  assert.equal(find("2026-12-04", "14:00").alternatives[0].date, "2026-12-04");
  assert.equal(find("2027-02-01").status, "outside_window");
  const boundary = (time) => assessPickup({ date: "2026-12-04", time: "15:00" }, dateTime("2026-12-03", time));
  assert.equal(boundary("17:59").status, "open");
  assert.equal(boundary("18:00").status, "closed");
  assert.deepEqual(assessPickup({ date: "2099-12-31", time: "15:00" }, dateTime("2099-12-31", "00:00")).alternatives, []);
  assert.equal(shop.calendar.daily_capacity, 3);
});

test("지원하는 번호 표기의 정규화", () => {
  assert.equal(normalizePhone("＋８２ １０ ００００ １２３４"), "01000001234");
  assert.equal(normalizePhone("02-000-1234"), "020001234");
  assert.equal(normalizePhone("0502-000-1234"), "05020001234");
  assert.equal(normalizePhone("1588-0000"), "15880000");
  assert.equal(normalizePhone("someone@example.com"), null);
  assert.equal(normalizePhone("010-0000-1234 010-0000-5678"), null);
});


test("유한 요청 저장소: ID 종류·만료·용량·결정 불변", () => {
  let now = 0;
  const store = createRequestStore({ now: () => now, ttlMs: 100, maxEntries: 3 });
  const hold = store.issueHold({ date: "2026-12-04", time: "15:00", as_of: "2026-12-01" });
  const order = store.issueOrder();
  const handoff = store.issueHandoff("edibility");
  for (const id of [hold, order, handoff]) assert.match(id, requestIdPattern);
  assert.equal(new Set([hold, order, handoff]).size, 3);
  assert.equal(store.status(hold), null);
  assert.equal(store.readHold(order), null);
  assert.equal(store.readHold("req_" + "0".repeat(32)), null);
  assert.deepEqual(store.readHold(hold), { date: "2026-12-04", time: "15:00", as_of: "2026-12-01" });
  assert.equal(store.issueOrder(), null);
  assert.equal(store.status(order).status, "pending_owner");
  const terminal = store.status(order);
  assert.equal(terminal.answer_code, "ORDER_ACCEPTED");
  assert.deepEqual(store.status(order), terminal);
  assert.equal(store.status(handoff).status, "pending_owner");
  assert.equal(store.status(handoff).answer_code, "ALLERGY_CHECK_REQUIRED");
  now = 99;
  assert.ok(store.readHold(hold));
  now = 100;
  assert.equal(store.readHold(hold), null);
  assert.equal(store.status(order), null);
  assert.ok(store.issueOrder());
});

test("명시 기준일은 서울 자정, 가예약과 주문 요약 일치", () => {
  const tools = createTools(createRequestStore());
  const as_of = "2026-12-02";
  const pickup = { date: "2026-12-04", time: "15:00", as_of };
  const hold = tools.hold_slot(pickup);
  const input = {
    hold_id: hold.id, as_of, name: "손님", contact: "010-0000-1234", size: "1호", flavor: "바닐라",
    lettering: null, excluded_ingredients: [], options: [],
  };
  assert.equal(hold.expires_at, "2026-12-01T15:30:00.000Z");
  const order = tools.create_order_request(input);
  assert.equal(order.status, "pending_owner");
  assert.equal(order.lettering_length, 0);
  assert.equal(order.amount, 38000);
  assert.equal(tools.create_order_request({ ...input, as_of: "2026-12-01" }).error.code, "INVALID_REQUEST_ID");
  assert.equal(tools.check_date({ ...pickup, date: "2026-12-01" }).status, "outside_window");
  assert.equal(tools.get_quote(input).valid_until, "2026-12-02T15:00:00.000Z");
  assert.equal(tools.get_request_status({ id: order.id }).status, "pending_owner");
  assert.equal(tools.get_request_status({ id: order.id }).status, "accepted");
});

test("같은 요청의 동시 조회는 대기 한 번과 동일한 결정", async () => {
  const tools = createTools(createRequestStore());
  const handoff = tools.escalate_to_owner({ reason: "outside_price_list" });
  const responses = await Promise.all(Array.from({ length: 10 }, async () => tools.get_request_status({ id: handoff.id })));
  assert.equal(responses.filter(result => result.status === "pending_owner").length, 1);
  assert.equal(responses.filter(result => result.answer_code === "QUOTE_REVIEW_ACCEPTED").length, 9);
  assert.deepEqual(responses[9], tools.get_request_status({ id: handoff.id }));
});
