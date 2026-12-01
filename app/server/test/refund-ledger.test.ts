import { expect, it } from "vitest";
import { RefundTotalTooLarge, refundLedgerAmounts, unconfirmedRefundAmount } from "../src/refund-ledger";

const empty = { payments: [], refunds: [], changes: [], includeClaimed: false } as const;
it("받은 금액 합의 1억 원 경계는 응답 스키마 상한과 같다", () => {
  const payment = { id: "p", arrived: 100_000_000, confirmed: 0, counted: 0, claimed: 0, separate: false };
  expect(refundLedgerAmounts({ ...empty, payments: [payment] }).received).toBe(100_000_000);
  expect(() => refundLedgerAmounts({ ...empty, payments: [payment, { ...payment, id: "q", arrived: 1 }] })).toThrow(
    RefundTotalTooLarge,
  );
});
it("확인된 결제와 맞추는 중인 금액을 받은 금액에 포함한다", () => {
  expect(
    refundLedgerAmounts({
      ...empty,
      payments: [
        { id: "first", arrived: 5000, confirmed: 5000, counted: 0, claimed: 0, separate: false },
        { id: "second", arrived: 31000, confirmed: 0, counted: 0, claimed: 0, separate: false },
      ],
    }),
  ).toMatchObject({ received: 36000, confirmed: 5000, unconfirmed: 31000, decided: 0, reserved: 0 });
});
it("더 들어온 금액에서 이미 셈한 금액을 빼고 새 금액만 따로 둔다", () => {
  expect(
    refundLedgerAmounts({
      ...empty,
      payments: [{ id: "p", arrived: 11000, confirmed: 5000, counted: 6000, claimed: 0, separate: true }],
      refunds: [{ amount: 1000 }],
    }),
  ).toMatchObject({ received: 11000, decided: 1000, reserved: 5000 });
});
it("금액이 내려간 변경은 환불을 정하지 않았을 때만 별도로 둔다", () => {
  expect(
    refundLedgerAmounts({
      ...empty,
      payments: [{ id: "p", arrived: 50000, confirmed: 50000, counted: 0, claimed: 0, separate: false }],
      changes: [
        { amount: 10000, refunded: false },
        { amount: 3000, refunded: true },
      ],
    }),
  ).toMatchObject({ reserved: 10000 });
});
it("손님 취소 미리보기에서만 확인 요청 금액을 가정한다", () => {
  const facts = {
    ...empty,
    payments: [{ id: "p", arrived: 0, confirmed: 0, counted: 0, claimed: 31000, separate: false }],
  };
  expect(refundLedgerAmounts(facts).received).toBe(0);
  expect(refundLedgerAmounts({ ...facts, includeClaimed: true }).received).toBe(31000);
});
it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1])("잘못된 금액을 거부한다(%s)", (amount) => {
  expect(() => refundLedgerAmounts({ ...empty, refunds: [{ amount }] })).toThrow(RangeError);
});
it("확인된 결제가 들어온 금액을 넘으면 계산하지 않는다", () => {
  expect(() =>
    refundLedgerAmounts({
      ...empty,
      payments: [{ id: "p", arrived: 1000, confirmed: 2000, counted: 0, claimed: 0, separate: false }],
    }),
  ).toThrow(RangeError);
});
it("맞추는 중 취소한 뒤 추가 입금은 처음 맞추던 금액과 분리한다", () => {
  expect(
    refundLedgerAmounts({
      ...empty,
      payments: [{ id: "p", arrived: 41000, confirmed: 0, counted: 0, claimed: 0, separate: true, retained: 31000 }],
    }),
  ).toMatchObject({ received: 41000, reserved: 10000 });
});
it("이미 정한 환불과 별도 환불을 합친 금액이 받은 금액을 넘어도 원장 금액 자체는 보존한다", () => {
  expect(
    refundLedgerAmounts({
      ...empty,
      payments: [{ id: "p", arrived: 10000, confirmed: 10000, counted: 0, claimed: 0, separate: false }],
      refunds: [{ amount: 8000 }],
      changes: [{ amount: 5000, refunded: false }],
    }),
  ).toMatchObject({ received: 10000, decided: 8000, reserved: 5000 });
});
it("안내 5000원에 6000원이 들어와 5000원이 확인되면 별도 환불은 1000원이다", () => {
  expect(unconfirmedRefundAmount({ arrived: 6000, confirmed: 5000, counted: 0 })).toBe(1000);
});
it("초과분 1000원을 정한 뒤 5000원이 더 들어오면 새 몫은 5000원이다", () => {
  expect(unconfirmedRefundAmount({ arrived: 11000, confirmed: 5000, counted: 6000 })).toBe(5000);
});
