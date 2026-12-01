import { expect, it } from "vitest";
import { kakaoCancelCardMessage } from "../src/kakao-cancel-card-message";
import { expectSchema } from "./support/contract";

const card = {
  orderNo: "AB1234CD",
  pickupAt: "2026-12-05T05:00:00Z",
  timeZone: "Asia/Seoul",
  expiresAt: "2026-12-01T06:30:00Z",
  cardKey: "synthetic_cancel_card_key_01",
  blockId: "synthetic-card",
  refund: { amount: 31000, clauseTitles: ["제작 전 취소"], ifConfirmed: false },
} as const;
it.each(["normal", "stale", "expired"] as const)("취소 카드 %s의 버튼과 제한을 지킨다", (state) => {
  const body = kakaoCancelCardMessage({ ...card, state });
  expectSchema("SkillTemplateResponse", body);
  expect(body.template.outputs.length).toBeLessThanOrEqual(3);
  const output = body.template.outputs.at(-1);
  if (!output || !("textCard" in output)) throw new Error("card missing");
  expect([...output.textCard.title, ...output.textCard.description].length).toBeLessThanOrEqual(400);
  expect(output.textCard.buttons.map((button) => button.label)).toEqual(["주문 취소하기", "취소 안 함"]);
  expect(JSON.stringify(body)).toContain("31,000원(제작 전 취소)");
  if (state !== "normal")
    expect(JSON.stringify(body)).toContain(
      state === "expired" ? "시간이 지나 새 카드를 보내 드려요" : "내용이 바뀌었어요. 새 카드를 확인해 주세요",
    );
});
it("결제 전, 0원 환불, 입금 확인 중을 구분한다", () => {
  expect(JSON.stringify(kakaoCancelCardMessage({ ...card, state: "normal", refund: null }))).toContain(
    "결제 전이라 환불할 금액이 없어요",
  );
  expect(
    JSON.stringify(kakaoCancelCardMessage({ ...card, state: "normal", refund: { ...card.refund, amount: 0 } })),
  ).toContain("환불 0원");
  expect(
    JSON.stringify(kakaoCancelCardMessage({ ...card, state: "normal", refund: { ...card.refund, ifConfirmed: true } })),
  ).toContain("들어온 것이 확인되면");
});
it.each([
  [{ state: "done", outcome: "paid" }, "주문을 취소했어요. 환불은 사장님이 정한 뒤 알려 드려요"],
  [{ state: "done", outcome: "unpaid" }, "주문을 취소했어요"],
  [{ state: "done", outcome: "declined" }, "알겠어요. 더 궁금한 것이 있으면 말씀해 주세요"],
  [{ state: "stale", currentStatus: "이미 받은 주문이에요" }, "지금은 할 수 없어요: 이미 받은 주문이에요"],
  [{ state: "permission", reason: "card_not_yours" }, "이 버튼은 카드를 받은 분만 누를 수 있어요"],
  [
    { state: "permission", reason: "not_accepting", contactPhone: "02-000-0000" },
    "아직 상담을 받지 않아요. 가게로 연락해 주세요: 02-000-0000",
  ],
  [{ state: "error", reason: "retry_needed" }, "다시 눌러 주세요"],
  [{ state: "error", reason: "server_error" }, "잠시 뒤 다시 말씀해 주세요"],
] as const)("응답 상태의 문구를 보인다", (view, text) => {
  const body = kakaoCancelCardMessage(view);
  expectSchema("SkillTemplateResponse", body);
  expect(JSON.stringify(body)).toContain(text);
});
it("긴 조문 이름은 출력 한도를 지키며 생략하지 않는다", () => {
  const titles = Array.from({ length: 8 }, (_, i) => `${i}${"가".repeat(59)}`);
  const body = kakaoCancelCardMessage({ ...card, state: "normal", refund: { ...card.refund, clauseTitles: titles } });
  expectSchema("SkillTemplateResponse", body);
  expect(body.template.outputs.length).toBeLessThanOrEqual(3);
  for (const title of titles) expect(JSON.stringify(body)).toContain(title);
});
