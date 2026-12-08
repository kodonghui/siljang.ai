import assert from "node:assert/strict";
import test from "node:test";
import { readPickupAvailability } from "../../app/server/src/booking-capacity.ts";
import { maskMessageText, messageNumbers } from "../../app/server/src/message-masking.ts";
import { customerQuote, quoteDraftInTransaction } from "../../app/server/src/quotes.ts";
import { assessPickup, dateTime, maskedPhone, normalizePhone, quoteSelection, shop } from "../src/rules.mjs";

const result = (rows = []) => ({ rows, rowCount: rows.length });

function quoteDb() {
  const priceOptions = [
    ...Object.entries(shop.menu.sizes).map(([name, amount]) => ({ option_group: "size", name, amount })),
    ...Object.entries(shop.menu.flavors).map(([name, amount]) => ({ option_group: "flavor", name, amount })),
    ...Object.entries(shop.menu.options).map(([name, amount]) => ({ option_group: "extra", name, amount })),
    { option_group: "extra", name: "레터링", amount: shop.menu.lettering.amount },
  ].map((option) => ({
    ...option, id: `${option.option_group}:${option.name}`, price_kind: "fixed", amount_max: null, in_standard: true,
  }));
  const rules = [
    ...shop.menu.surcharges.map((rule) => ({ ...rule, rule_kind: "surcharge" })),
    ...shop.menu.exclusions.map((rule) => ({ ...rule, rule_kind: "exclude", amount: null })),
  ].map((rule, index) => ({
    id: String(index), rule_kind: rule.rule_kind, amount: rule.amount,
    option_a_id: `flavor:${rule.flavor}`, option_b_id: `extra:${rule.option}`,
  }));

  return {
    owned: async () => "draft",
    async found(sql) {
      if (sql.includes("JOIN consultations")) return { consultation_id: "consultation", customer_id: "customer" };
      if (sql.includes("SELECT status FROM consultations")) return { status: "active" };
      if (sql.includes("SELECT consultation_id,revision")) return {
        consultation_id: "consultation", revision: 1, size_option_id: null, flavor_option_id: null,
        design_option_id: null, design_id: null, excluded_ingredients: null,
      };
      if (sql.includes("FROM customers")) return { id: "customer" };
      if (sql.includes("FROM messages")) return { id: "message" };
      assert.fail(`Unknown quote fixture query: ${sql}`);
    },
    async run(sql) {
      if (sql.includes("FROM price_lists")) return result([{ id: "price", version: 1 }]);
      if (sql.includes("FROM operating_rules")) return result([{ id: "rules", version: 1, quote_valid_hours: shop.quote_valid_hours }]);
      if (sql.includes("FROM price_option_rules")) return result(rules);
      if (sql.includes("FROM price_options") && sql.includes("AND price_list_id=")) return result(priceOptions);
      if (sql.includes("FROM orders") || sql.includes("FROM order_draft_extras") ||
          sql.includes("FROM price_options") || sql.includes("FROM reference_photos")) return result();
      assert.fail(`Unknown quote fixture query: ${sql}`);
    },
  };
}

test("고정가, 중복 옵션, 할증, 조합 제외, 미등록 선택을 본 앱 견적과 대조", { skip: "시험 브랜치 미등록 도구" }, async () => {
  const base = { size: "1호", flavor: "초코", options: [], lettering: null };
  const now = dateTime("2026-12-01", "00:00");
  const db = quoteDb();
  for (const input of [
    base,
    { ...base, lettering: "생일 축하해", options: ["딸기 추가", "딸기 추가"] },
    { ...base, size: "2호", flavor: "바닐라", options: ["초 추가"] },
    { ...base, flavor: "말차", options: ["초코 장식"] },
    { ...base, size: "없는 크기" },
  ]) {
    const extras = input.lettering ? [...input.options, "레터링"] : input.options;
    const main = await quoteDraftInTransaction(db, {
      draftId: "draft", sourceMessageId: "message", now, selection: { size: input.size, flavor: input.flavor, extras },
    }, true);
    const demo = quoteSelection(input);
    if (main.kind === "quoted") {
      assert.equal(demo.amount, customerQuote(main.quote).amount);
    } else {
      assert.equal(demo.code, { option_missing: "OUTSIDE_PRICE_LIST", combination_excluded: "COMBINATION_EXCLUDED" }[main.reason]);
    }
  }
});

const calendar = shop.calendar;
const calendarDb = {
  async found(sql) {
    assert.match(sql, /SELECT s.time_zone FROM shops/);
    return { time_zone: calendar.time_zone };
  },
  async run(sql) {
    if (sql.includes("pg_advisory_xact_lock_shared")) return result();
    if (sql.includes("FROM business_calendars")) return result([{
      closed_weekdays: calendar.closed_weekdays,
      daily_capacity: calendar.daily_capacity,
      order_cutoff_days: calendar.cutoff_days,
      order_cutoff_time: calendar.cutoff_time,
    }]);
    if (sql.includes("FROM calendar_days")) return result(
      calendar.manually_closed_dates.map((day) => ({ day, closed: false, capacity: null, manually_closed_at: dateTime(day, "00:00") })),
    );
    if (sql.includes("FROM slot_holds")) return result(
      calendar.demo_full_dates.flatMap((day) => Array.from({ length: calendar.daily_capacity }, () => ({ day, overbooked: false }))),
    );
    assert.fail(`Unknown calendar fixture query: ${sql}`);
  },
};

test("휴무·수용량·마감 시각·조회 범위와 추천 순서를 본 앱 날짜 판정과 대조", { skip: "시험 브랜치 미등록 도구" }, async () => {
  for (const now of [dateTime("2026-12-01", "00:00"), dateTime("2026-12-03", "18:00")]) {
    for (const date of ["2026-11-30", "2026-12-04", "2026-12-05", "2026-12-06", "2026-12-07", "2027-01-30"]) {
      const main = await readPickupAvailability(calendarDb, date, now);
      const demo = assessPickup({ date, time: "15:00" }, now);
      assert.equal(demo.status, main.status, date);
      assert.deepEqual(demo.alternatives.map((slot) => slot.date), main.alternatives, date);
    }
  }
});

test("지원 전화번호의 정규화와 표시자를 본 앱의 마스킹과 대조", { skip: "시험 브랜치 미등록 도구" }, async () => {
  const db = {
    scope: { shopId: "demo" },
    owned: async () => "consultation",
    found: async () => ({ n: 0 }),
    run: async () => result(),
  };
  const cryptoFixture = () => ({
    valueHashes: async () => [], valueHash: async () => "fixture", seal: async () => "fixture",
  });
  for (const contact of [
    "010-0000-1234", "＋８２ １０ ００００ １２３４", "02-000-1234", "070-0000-1234",
    "0502-000-1234", "0508-0000-1234", "1588-0000", "010-12-34", "+1-202-555-0100",
    "공일공-공공공공-일이삼사",
  ]) {
    const detected = messageNumbers(contact);
    assert.equal(detected.length, 1);
    assert.equal(detected[0].kind, "phone");
    assert.equal(normalizePhone(contact), detected[0].digits);
    assert.equal(await maskMessageText(db, cryptoFixture, "consultation", contact), maskedPhone);
  }
  for (const other of ["0501-000-1234", "0509-0000-1234", "15880000", "0101234"]) {
    assert.notEqual(messageNumbers(other)[0]?.kind, "phone");
    assert.equal(normalizePhone(other), null);
  }
});
