import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { type ConfirmCardView, NOT_YOURS, RETRY_NEEDED } from "../src/confirm-card-store";
import { kakaoConfirmCardReply } from "../src/kakao-confirm-card";
import { kakaoConsultationMessage } from "../src/kakao-consultation-message";
import { kakaoReply } from "../src/kakao-reply";
import type { ShopRequest } from "../src/routes";
import { expectSchema } from "./support/contract";

const screen = readFileSync(new URL("../../../docs/08-screens/SCR-009.md", import.meta.url), "utf8");
const rows = [...screen.matchAll(/^\| (API-071#[^ |]+) \| ([^|]+) \|/gm)].map((m) => ({
  response: m[1],
  state: /SCR-009#([a-z-]+)/.exec(m[2] ?? "")?.[1] ?? null,
}));
const responder: Pick<ShopRequest, "json"> = {
  json: (body, status = 200, headers = {}) => Response.json(body, { status, headers }),
};
const card = {
  kind: "cancel",
  cardKey: "synthetic_cancel_card_key_01",
  blockId: "synthetic-card",
  title: "주문 취소",
  description: "주문번호 AB1234CD",
  confirmLabel: "주문 취소하기",
  cancel: {
    orderNo: "AB1234CD",
    pickupAt: "2026-12-05T05:00:00Z",
    timeZone: "Asia/Seoul",
    expiresAt: "2026-12-01T06:30:00Z",
    refund: { amount: 31000, clauseTitles: ["제작 전 취소"], ifConfirmed: false },
  },
} as const satisfies ConfirmCardView;
it("SCR-009의 29개 응답 행은 정의한 상태와 표시를 따른다", async () => {
  const cases: { response: string; state: string | null; body: unknown }[] = [];
  const add = (outcome: string, state: string, body: unknown) =>
    cases.push({ response: `API-071#200:${outcome}`, state, body });
  const reply = async (answer: Parameters<typeof kakaoConfirmCardReply>[1]) =>
    await kakaoConfirmCardReply(responder, answer).json();
  const normal = kakaoConsultationMessage({ state: "normal", contents: [card] });
  expectSchema("SkillTemplateResponse", normal);
  expect(JSON.stringify(normal)).toContain("주문 취소하기");
  add(
    "order_cancelled",
    "done",
    await reply({
      kind: "cancel",
      outcome: "order_cancelled",
      text: "주문을 취소했어요. 환불은 사장님이 정한 뒤 알려 드려요",
    }),
  );
  add(
    "declined",
    "done",
    await reply({ kind: "cancel", outcome: "declined", text: "알겠어요. 더 궁금한 것이 있으면 말씀해 주세요" }),
  );
  for (const [outcome, state] of [
    ["card_stale", "stale"],
    ["card_expired", "expired"],
  ] as const)
    add(outcome, state, await reply({ outcome, text: "새 카드", card }));
  add("card_not_yours", "permission", await reply(NOT_YOURS));
  add(
    "card_used",
    "done",
    await reply({
      kind: "cancel",
      outcome: "card_used",
      text: "이미 처리했어요",
      firstResult: { outcome: "order_cancelled", text: "주문을 취소했어요" },
    }),
  );
  add("retry_needed", "error", await reply(RETRY_NEEDED));
  add(
    "not_allowed_now",
    "stale",
    await reply({ kind: "cancel", outcome: "not_allowed_now", text: "지금은 할 수 없어요: 이미 받은 주문이에요" }),
  );
  add(
    "not_accepting",
    "permission",
    await (await kakaoReply(responder, "not_accepting", { contactPhone: "02-000-0000" })).json(),
  );
  add("server_error", "error", await (await kakaoReply(responder, "server_error")).json());
  for (const outcome of [
    "allergy_saved",
    "allergy_declined",
    "orderer_saved",
    "order_requested",
    "payment_claimed",
    "amount_confirmed",
    "amount_declined",
    "change_requested",
    "issue_reported",
    "photo_consent_saved",
    "consent_withdrawn",
    "input_invalid",
    "day_full",
    "order_limit_reached",
    "block_verified",
    "channel_linked",
  ])
    cases.push({ response: `API-071#200:${outcome}`, state: null, body: null });
  for (const response of ["401:skill_key_invalid", "422:validation_failed", "default:internal"])
    cases.push({ response: `API-071#${response}`, state: "error", body: null });
  expect(rows).toHaveLength(29);
  expect(new Set(cases.map((x) => x.response)).size).toBe(29);
  expect(
    cases.map(({ response, state }) => ({ response, state })).sort((a, b) => a.response.localeCompare(b.response)),
  ).toEqual(rows.sort((a, b) => (a.response ?? "").localeCompare(b.response ?? "")));
  for (const item of cases) if (item.body !== null) expectSchema("SkillTemplateResponse", item.body);
  expect(JSON.stringify(cases.find((x) => x.response.endsWith("card_used"))?.body)).toContain("주문을 취소했어요");
  expect(JSON.stringify(cases.find((x) => x.response.endsWith("card_used"))?.body)).not.toContain("이미 처리했어요");
  for (const outcome of ["card_stale", "card_expired"])
    expect(JSON.stringify(cases.find((x) => x.response.endsWith(outcome))?.body)).toContain(
      outcome === "card_stale" ? "내용이 바뀌었어요. 새 카드를 확인해 주세요" : "시간이 지나 새 카드를 보내 드려요",
    );
});
