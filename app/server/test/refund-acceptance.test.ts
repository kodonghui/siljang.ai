import { expect, it } from "vitest";
import { quoteOrderCancellation } from "../src/order-refund-quote";
import { refundLedgerAmounts, unconfirmedRefundAmount } from "../src/refund-ledger";
import type { ShopDb } from "../src/shop-scope";

const now = new Date("2026-11-19T06:00:00Z");
const defaults = {
  rule_id: "rules",
  version: 2,
  cancellation_fee_krw: 5000,
  pre_production_refund_pct: 100,
  date_change_refund_basis: "original_pickup",
  pickup_at: new Date("2026-11-20T06:00:00Z"),
  original_pickup_at: new Date("2026-11-20T06:00:00Z"),
  custom_material_ordered_at: null,
  production_started_at: null,
};
async function quote(
  input: {
    received?: number;
    decided?: number;
    reserved?: number;
    reason?: "shop" | "customer";
    rule?: Record<string, unknown>;
    tiers?: readonly unknown[];
  } = {},
) {
  const rule = { ...defaults, ...input.rule };
  const pickup = rule.date_change_refund_basis === "original_pickup" ? rule.original_pickup_at : rule.pickup_at;
  const marks: readonly unknown[] = [rule.custom_material_ordered_at, rule.production_started_at];
  const db = {
    found: async () => ({
      ...rule,
      hours_before: Math.max(0, Math.floor((pickup.getTime() - now.getTime()) / 3600000)),
      started: marks.some((at) => at instanceof Date && at.getTime() <= now.getTime()),
    }),
    run: async (sql: string) => ({
      rows: sql.includes("refund_tiers")
        ? (input.tiers ?? [])
        : [{ title: input.tiers?.length ? "제작 뒤 취소" : "제작 전 취소" }],
    }),
  } as unknown as ShopDb;
  return quoteOrderCancellation(db, {
    orderId: "00000000-0000-4000-8000-000000000001",
    cancelledAt: now,
    funds: { received: input.received ?? 50000, decided: input.decided ?? 0, reserved: input.reserved ?? 0 },
    reason: input.reason ?? "customer",
  });
}
const tiers = [
  { hours_before_min: 0, hours_before_max: 72, refund_pct: 0 },
  { hours_before_min: 72, hours_before_max: null, refund_pct: 50 },
];
it("SPEC-016 #1 제작 전 50000원에서 수수료 5000원을 뺀다", async () => {
  expect(await quote()).toMatchObject({ amount: 45000, clauseTitle: "제작 전 취소" });
});
it("SPEC-016 #2 가게 사정 취소는 바탕 전액이다", async () => {
  expect((await quote({ reason: "shop" })).amount).toBe(50000);
});
it("SPEC-016 #3 맞추는 중 31000원은 받은 금액이다", () => {
  const f = refundLedgerAmounts({
    payments: [{ id: "p", arrived: 31000, confirmed: 0, counted: 0, claimed: 0, separate: false }],
    refunds: [],
    changes: [],
    includeClaimed: false,
  });
  expect(f.received).toBe(31000);
});
it("SPEC-016 #4 초과 입금은 확인된 결제를 뺀다", () => {
  expect(unconfirmedRefundAmount({ arrived: 6000, confirmed: 5000, counted: 0 })).toBe(1000);
});
it("SPEC-016 #5 다시 들어온 입금은 이전에 셈한 금액을 뺀다", () => {
  expect(unconfirmedRefundAmount({ arrived: 11000, confirmed: 5000, counted: 6000 })).toBe(5000);
});
it("SPEC-016 #6 제작 뒤 80시간은 50퍼센트다", async () => {
  expect(
    await quote({
      tiers,
      rule: {
        pickup_at: new Date(now.getTime() + 80 * 3600000),
        original_pickup_at: new Date(now.getTime() + 80 * 3600000),
        production_started_at: now,
      },
    }),
  ).toMatchObject({ amount: 22500, clauseTitle: "제작 뒤 취소" });
});
it("SPEC-016 #7 71시간 30분은 71시간으로 버린다", async () => {
  expect(
    await quote({
      tiers,
      rule: {
        pickup_at: new Date(now.getTime() + 71.5 * 3600000),
        original_pickup_at: new Date(now.getTime() + 71.5 * 3600000),
        production_started_at: now,
      },
    }),
  ).toMatchObject({ amount: 0, basis: { hoursBefore: 71 } });
});
it("SPEC-016 #8 수수료가 바탕보다 크면 0원이다", async () => {
  expect(await quote({ received: 3000 })).toMatchObject({ amount: 0, basis: { base: 3000, configuredFee: 5000 } });
});
it("SPEC-016 #9 비율을 곱한 원 미만을 버린다", async () => {
  expect(
    (await quote({ received: 33333, rule: { cancellation_fee_krw: 0, pre_production_refund_pct: 50 } })).amount,
  ).toBe(16666);
});
it("SPEC-016 #10 정한 환불을 먼저 뺀다", async () => {
  expect((await quote({ decided: 10000 })).amount).toBe(35000);
});
it("SPEC-016 #11 원래 픽업일을 기준으로 계산한다", async () => {
  expect(
    await quote({ tiers, rule: { pickup_at: new Date("2026-11-27T06:00:00Z"), production_started_at: now } }),
  ).toMatchObject({ amount: 0, basis: { hoursBefore: 24, pickupAt: "2026-11-20T06:00:00.000Z" } });
});
