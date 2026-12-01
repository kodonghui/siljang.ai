import type { customerQuote } from "./quotes";
import { toShopLocal } from "./time";

/** 금액을 계산하지 않는다. customerQuote로 좁힌 실제 견적만 손님 문구로 만든다. */
export function kakaoQuoteText(
  quote: ReturnType<typeof customerQuote>,
  timeZone: string,
  options: { readonly custom?: boolean; readonly renewed?: boolean } = {},
) {
  if (!Number.isSafeInteger(quote.amount) || quote.amount < 1) throw new RangeError("invalid quote amount");
  let amount = `${quote.amount.toLocaleString("ko-KR")}원`;
  if (quote.displayKind === "range") {
    if (!Number.isSafeInteger(quote.amountMax) || (quote.amountMax ?? 0) < quote.amount)
      throw new RangeError("invalid quote range");
    amount = `${quote.amount.toLocaleString("ko-KR")}~${quote.amountMax?.toLocaleString("ko-KR")}원`;
  } else if ((quote.displayKind !== "fixed" && quote.displayKind !== "from") || quote.amountMax !== null)
    throw new RangeError("invalid quote display");
  else if (quote.displayKind === "from") amount += "부터";
  const until = toShopLocal(new Date(quote.validUntil), timeZone);
  const expires = `${Number(until.date.slice(5, 7))}월 ${Number(until.date.slice(8, 10))}일 ${until.time}`;
  return [
    ...(options.renewed ? ["새 견적이에요. 이 금액으로 주문할까요?"] : []),
    `${amount} · ${expires}까지`,
    "견적만으로 그날 자리를 잡아 두지는 않아요",
    ...(options.custom ? ["사장님이 보고 금액을 정해 수락해야 결제 안내가 가요"] : []),
  ].join("\n");
}
