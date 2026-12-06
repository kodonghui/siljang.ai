import { expect, it, vi } from "vitest";
import { kakaoOrderRequestMessage } from "../src/kakao-order-request-message";
import { orderCardDeadline, readPreparedOrderSummary } from "../src/order-card-presentation";
import type { ShopDb } from "../src/shop-scope";

const row = {
  pickup_day: "2026-11-20",
  pickup_time: "15:00:00",
  courier_pickup: false,
  size_name: "1호",
  flavor_name: "바닐라",
  design_name: "꽃",
  design_notes: null,
  lettering: "Happy Birthday 지우",
  colors: "분홍",
  customer_name: "합성 손님",
  customer_phone: "010-0000-0000",
  allergy_consent: "declined",
  allergy_answer: null,
  excluded_ingredients: null,
  order_kind: "custom",
  time_zone: "Asia/Seoul",
  has_photos: false,
};
const card = {
  title: "주문 요청 확인",
  confirmLabel: "규정에 동의하고 주문 요청",
  blockId: "synthetic-card",
  cardKey: "synthetic_order_card_1234",
};
const expiry = new Date("2026-11-19T06:30:00Z");
const policy = { version: 3, clauses: [{ title: "취소", condition: "제작 전", effect: "환불" }] };

it("SPEC-028 #4: 서버 초안과 범위 견적을 그대로 카드에 표시한다", async () => {
  const run = vi.fn().mockResolvedValue({ rows: [row] });
  const summary = await readPreparedOrderSummary({ run } as unknown as ShopDb, {
    draftId: "draft",
    consultationId: "consultation",
    quote: { amount: 50000, amountMax: 70000, displayKind: "range", orderKind: "custom", priceListId: "price" },
  });
  expect(summary).not.toBeNull();
  const body = kakaoOrderRequestMessage({
    state: "normal",
    policy,
    isFriend: true,
    card: {
      ...card,
      description: orderCardDeadline(
        summary?.textFor(expiry, "normal") ?? "",
        summary?.timeZone ?? "Asia/Seoul",
        expiry,
      ),
    },
  });
  const text = JSON.stringify(body);
  expect(text).toContain("50,000~70,000원");
  expect(text).toContain("사장님이 보고 금액을 정해 수락한 뒤 결제 안내가 가요");
  expect(run).toHaveBeenCalledOnce();
});

it("SPEC-028 #6: 날짜·시각·문구·색·금액을 서버 초안 그대로 표시한다", async () => {
  const run = vi.fn().mockResolvedValue({ rows: [{ ...row, order_kind: "standard" }] });
  const summary = await readPreparedOrderSummary({ run } as unknown as ShopDb, {
    draftId: "draft",
    consultationId: "consultation",
    quote: { amount: 35000, amountMax: null, displayKind: "fixed", orderKind: "standard", priceListId: "price" },
  });
  expect(summary).not.toBeNull();
  for (const value of ["2026-11-20 15:00", "Happy Birthday 지우", "분홍", "35,000원"])
    expect(summary?.textFor(expiry, "stale")).toContain(value);
  expect(run).toHaveBeenCalledOnce();
  expect(run.mock.calls[0]?.[0]).toMatch(/^SELECT/);
});

it.each([
  [null, 400],
  ["꽃", 400],
  [null, 500],
  ["꽃", 500],
] as const)(
  "긴 디자인 설명은 필수 내용을 보존하면서 한도 안에 요약한다: 디자인 %s, 길이 %i",
  async (designName, notesLength) => {
    const run = vi
      .fn()
      .mockResolvedValue({ rows: [{ ...row, design_name: designName, design_notes: "가".repeat(notesLength) }] });
    const summary = await readPreparedOrderSummary({ run } as unknown as ShopDb, {
      draftId: "draft",
      consultationId: "consultation",
      quote: { amount: 50000, amountMax: 70000, displayKind: "range", orderKind: "custom", priceListId: "price" },
    });
    expect(summary).not.toBeNull();
    for (const value of [
      "2026-11-20 15:00",
      "Happy Birthday 지우",
      "분홍",
      "50,000~70,000원",
      "합성 손님",
      "알레르기 정보 동의 안 함",
      "디자인 설명은 대화 내용 참고",
    ])
      expect(summary?.textFor(expiry, "stale")).toContain(value);
    const body = kakaoOrderRequestMessage({
      state: "stale",
      policy,
      isFriend: false,
      card: { ...card, description: `${summary?.textFor(expiry, "stale")}\n15:30까지 눌러 주세요` },
    });
    const output = body.template.outputs.at(-1);
    expect(output).toHaveProperty("textCard");
    expect(JSON.stringify(body)).toContain("Happy Birthday 지우");
  },
);

it("이름 없는 긴 디자인과 긴 문구·알레르기 답도 변경 고지와 함께 표시한다", async () => {
  const lettering = "문".repeat(50);
  const allergy = "알".repeat(125);
  const run = vi.fn().mockResolvedValue({
    rows: [
      {
        ...row,
        design_name: null,
        design_notes: "가".repeat(400),
        lettering,
        allergy_consent: "agreed",
        allergy_answer: allergy,
      },
    ],
  });
  const summary = await readPreparedOrderSummary({ run } as unknown as ShopDb, {
    draftId: "draft",
    consultationId: "consultation",
    quote: { amount: 50000, amountMax: 70000, displayKind: "range", orderKind: "custom", priceListId: "price" },
  });
  expect(summary).not.toBeNull();
  expect(summary?.textFor(expiry, "stale")?.match(/대화 내용 참고/g)).toHaveLength(1);
  for (const value of [lettering, allergy, "분홍", "50,000~70,000원"])
    expect(summary?.textFor(expiry, "stale")).toContain(value);
  const body = kakaoOrderRequestMessage({
    state: "stale",
    policy,
    isFriend: false,
    card: { ...card, description: `${summary?.textFor(expiry, "stale")}\n15:30까지 눌러 주세요` },
  });
  const output = body.template.outputs.at(-1);
  expect(output).toMatchObject({ textCard: { description: expect.stringContaining("내용이 바뀌었어요") } });
});

it("SPEC-028 필수 주문 정보는 400자 한도를 맞추려고 줄이지 않는다", async () => {
  const customerName = "가".repeat(30);
  const required = {
    customer_name: customerName,
    design_notes: "설".repeat(400),
    lettering: "문".repeat(40),
    colors: "색".repeat(20),
    allergy_consent: "agreed",
    excluded_ingredients: "재".repeat(20),
  };
  for (const allergyLength of [60, 100]) {
    const run = vi
      .fn()
      .mockResolvedValue({ rows: [{ ...row, ...required, allergy_answer: "알".repeat(allergyLength) }] });
    const summary = await readPreparedOrderSummary({ run } as unknown as ShopDb, {
      draftId: "draft",
      consultationId: "consultation",
      quote: { amount: 50000, amountMax: 70000, displayKind: "range", orderKind: "custom", priceListId: "price" },
    });
    const text = summary?.textFor(expiry, "stale");
    if (allergyLength === 100) expect(text).toBeNull();
    else {
      for (const value of [
        `주문자 ${customerName} · 010-0000-0000`,
        "크기 1호 · 맛 바닐라",
        "디자인 꽃",
        "디자인 설명은 대화 내용 참고",
      ])
        expect(text).toContain(value);
    }
  }
});
