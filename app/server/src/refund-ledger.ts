export class RefundTotalTooLarge extends Error {
  override readonly name = "RefundTotalTooLarge";
}

/** 서버에서 읽은 금액만 사용한다. 별도 환불을 기다리는 몫은 취소 바탕에서 뺀다. */
export interface RefundLedgerFacts {
  readonly payments: readonly {
    readonly id: string;
    readonly arrived: number;
    readonly confirmed: number;
    readonly counted: number;
    readonly claimed: number;
    readonly separate: boolean;
    readonly retained?: number;
  }[];
  readonly refunds: readonly { readonly amount: number }[];
  readonly changes: readonly { readonly amount: number; readonly refunded: boolean }[];
  readonly includeClaimed: boolean;
}
export function refundLedgerAmounts(facts: RefundLedgerFacts) {
  const amount = (value: number) => {
    if (!Number.isSafeInteger(value) || value < 0 || value > 100_000_000)
      throw new RangeError("invalid refund ledger amount");
    return value;
  };
  let received = 0,
    confirmed = 0,
    reserved = 0;
  const ids = new Set<string>();
  for (const payment of facts.payments) {
    if (ids.has(payment.id)) throw new RangeError("duplicate payment request");
    ids.add(payment.id);
    const arrived = amount(payment.arrived),
      paid = amount(payment.confirmed),
      counted = amount(payment.counted);
    const claimed = amount(payment.claimed),
      retained = amount(payment.retained ?? 0);
    if (paid > arrived || counted > arrived || retained > arrived || (claimed > 0 && arrived > 0))
      throw new RangeError("inconsistent payment amounts");
    received += arrived + (facts.includeClaimed ? claimed : 0);
    confirmed += paid;
    if (payment.separate) reserved += Math.max(0, arrived - Math.max(paid, counted, retained));
  }
  const decided = facts.refunds.reduce((sum, refund) => sum + amount(refund.amount), 0);
  reserved += facts.changes.reduce((sum, change) => sum + (change.refunded ? 0 : amount(change.amount)), 0);
  for (const value of [received, confirmed, decided, reserved]) {
    if (!Number.isSafeInteger(value) || value < 0) throw new RangeError("invalid refund ledger total");
    if (value > 100_000_000) throw new RefundTotalTooLarge();
  }
  if (decided > received) throw new RangeError("decided refunds exceed received funds");
  return { received, confirmed, unconfirmed: received - confirmed, decided, reserved };
}

/** 앞선 환불이 셈한 입금까지 빼 중복 반환을 막는다. */
export function unconfirmedRefundAmount(input: {
  readonly arrived: number;
  readonly confirmed: number;
  readonly counted: number;
}) {
  if (
    Object.values(input).some((n) => !Number.isSafeInteger(n) || n < 0 || n > 100_000_000) ||
    input.confirmed > input.arrived ||
    input.counted > input.arrived
  )
    throw new RangeError("invalid unconfirmed refund amounts");
  return input.arrived - Math.max(input.confirmed, input.counted);
}
