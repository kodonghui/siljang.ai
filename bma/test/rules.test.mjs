import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createMemoryRateLimiter } from "../src/rate-limit.mjs";
import { assessPickup, quoteSelection, normalizePhone, shop, dateTime } from "../src/rules.mjs";
import { createTokens } from "../src/tokens.mjs";
import { createTools } from "../src/tools.mjs";

const fixture = "BMA public deterministic test fixture only";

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

test("가격표 선택과 조합 규칙", { skip: "시험 브랜치 미등록 도구" }, () => {
  const base = { size: "1호", flavor: "바닐라", options: [], lettering: null };
  assert.deepEqual(quoteSelection(base), { amount: 38000 });
  assert.deepEqual(quoteSelection({ ...base, options: ["딸기 추가", "딸기 추가"] }), { amount: 43000 });
  assert.deepEqual(quoteSelection({ ...base, flavor: "없는 맛" }), { code: "OUTSIDE_PRICE_LIST" });
  assert.deepEqual(quoteSelection({ ...base, flavor: "말차", options: ["초코 장식"] }), { code: "COMBINATION_EXCLUDED" });
});

test("서울 날짜 기준 주문 마감, 휴무, 가득 찬 날과 픽업 시간대", { skip: "시험 브랜치 미등록 도구" }, () => {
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

test("지원하는 번호 표기의 정규화", { skip: "시험 브랜치 미등록 도구" }, () => {
  assert.equal(normalizePhone("＋８２ １０ ００００ １２３４"), "01000001234");
  assert.equal(normalizePhone("02-000-1234"), "020001234");
  assert.equal(normalizePhone("0502-000-1234"), "05020001234");
  assert.equal(normalizePhone("1588-0000"), "15880000");
  assert.equal(normalizePhone("someone@example.com"), null);
  assert.equal(normalizePhone("010-0000-1234 010-0000-5678"), null);
});

test("서명 토큰은 짝이 다른 키, 수정된 본문과 잘못된 종류를 거절", async () => {
  const tokens = createTokens(fixture);
  const scope = { date: "2026-12-04", time: "15:00", issued_at: "2026-11-30T15:00:00.000Z", clock: "demo" };
  const hold = await tokens.issue("hold", scope);
  assert.deepEqual(await tokens.issue("hold", scope), hold);
  assert.equal((await tokens.read(hold.token, ["hold"])).id, hold.id);
  assert.equal(await tokens.read(hold.token, ["order"]), null);
  assert.equal(await createTokens(fixture + " other").read(hold.token, ["hold"]), null);
  const [body, signature] = hold.token.split(".");
  const changed = (body[0] === "A" ? "B" : "A") + body.slice(1);
  assert.equal(await tokens.read(`${changed}.${signature}`, ["hold"]), null);
});

test("명시한 기준일은 서울 자정으로 적용하고 기존 시연 토큰과 이어짐", { skip: "시험 브랜치 미등록 도구" }, async () => {
  const tokens = createTokens(fixture);
  const tools = createTools(tokens);
  const as_of = "2026-12-02";
  const pickup = { date: "2026-12-04", time: "15:00", as_of };
  const hold = await tools.hold_slot(pickup);
  const input = {
    hold_token: hold.token, as_of, name: "손님", contact: "010-0000-1234", size: "1호", flavor: "바닐라",
    lettering: null, excluded_ingredients: null, options: [],
  };
  const previousHold = await tokens.issue("hold", {
    date: pickup.date, time: pickup.time, issued_at: "2026-12-01T15:00:00.000Z", clock: "demo",
  });
  assert.equal(hold.token, previousHold.token);
  assert.equal(hold.id, previousHold.id);
  assert.equal(hold.expires_at, "2026-12-01T15:30:00.000Z");
  assert.equal((await tools.create_order_request(input)).status, "pending_owner");
  assert.equal((await tools.create_order_request({ ...input, as_of: "2026-12-01" })).error.code, "INVALID_TOKEN");
  const oldLiveHold = await tokens.issue("hold", {
    date: pickup.date, time: pickup.time, issued_at: "2026-12-01T15:00:00.000Z", clock: "live",
  });
  assert.equal((await tools.create_order_request({ ...input, hold_token: oldLiveHold.token })).error.code, "INVALID_TOKEN");
  assert.equal(tools.check_date({ ...pickup, date: "2026-12-01" }).status, "outside_window");
  assert.equal(tools.get_quote(input).valid_until, "2026-12-02T15:00:00.000Z");
  assert.equal((await tools.escalate_to_owner({ question: "가격표 밖 요청", as_of })).requested_at, "2026-12-01T15:00:00.000Z");
});

test("시연 가예약과 주문은 실제 서울 자정 전후 같고 기준일 생략 시에도 유지", { skip: "시험 브랜치 미등록 도구" }, async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-11-29T00:00:00Z") });
  const tools = createTools(createTokens(fixture));
  const as_of = "2026-12-01";
  const pickup = { date: "2026-12-04", time: "15:00", as_of };
  const hold = await tools.hold_slot(pickup);
  const claims = await createTokens(fixture).read(hold.token, ["hold"]);
  const input = {
    hold_token: hold.token, as_of, name: "손님", contact: "010-0000-1234", size: "1호", flavor: "바닐라",
    lettering: null, excluded_ingredients: null,
  };
  assert.equal(Object.hasOwn(claims, "iat"), false);
  t.mock.timers.setTime(Date.parse("2026-11-29T14:59:59.999Z"));
  assert.deepEqual(await tools.hold_slot(pickup), hold);
  const order = await tools.create_order_request(input);
  assert.equal(order.status, "pending_owner");
  t.mock.timers.setTime(Date.parse("2026-11-29T15:00:00Z"));
  assert.deepEqual(await tools.hold_slot(pickup), hold);
  assert.deepEqual(await tools.create_order_request(input), order);
  t.mock.timers.setTime(Date.parse("2027-01-01T00:00:00Z"));
  assert.deepEqual(await tools.hold_slot(pickup), hold);
  assert.deepEqual(await tools.create_order_request(input), order);
  const { as_of: _pickupDate, ...implicitPickup } = pickup;
  const { as_of: _orderDate, ...implicitInput } = input;
  assert.deepEqual(await tools.hold_slot(implicitPickup), hold);
  assert.deepEqual(await tools.create_order_request(implicitInput), order);
});
