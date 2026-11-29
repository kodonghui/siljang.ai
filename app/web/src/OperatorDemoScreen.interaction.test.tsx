// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { OperatorArea } from "./OperatorArea";
import { OperatorDemoScreen } from "./OperatorDemoScreen";

const identity = { operatorId: "4dd22346-ea1b-4e58-8ab9-8e4ef86a5c61", displayName: "시연 운영자" };
const order = {
  orderNo: "DEMO0001",
  status: "awaiting_payment",
  pickupDay: "2026-12-02",
  paymentStatus: "open",
  paymentRequestId: "e16a92d2-dd47-408a-b320-d1ba26c08f1f",
  amount: 35000,
  hasPickupNotice: false,
};
const seeded = { seeded: true, orders: [order], deposits: [] };
const empty = { seeded: false, orders: [], deposits: [] };
const json = (data: unknown) => Response.json(data);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("시연 조회가 404면 실행 버튼을 표시하지 않는다", async () => {
  const fetch = vi.fn((url: string) =>
    Promise.resolve(url.endsWith("/me") ? json(identity) : new Response(null, { status: 404 })),
  );
  vi.stubGlobal("fetch", fetch);
  render(
    <MemoryRouter initialEntries={["/operator/demo"]}>
      <OperatorArea />
    </MemoryRouter>,
  );
  await screen.findByText("찾을 수 없어요");
  expect(screen.queryByRole("button", { name: "시연 자료 만들기" })).toBeNull();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/operator/me", "/api/operator/demo"]);
});

it("시연 조회가 성공하면 화면을 열 수 있다", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => Promise.resolve(json(url.endsWith("/me") ? identity : empty))),
  );
  render(
    <MemoryRouter initialEntries={["/operator/demo"]}>
      <OperatorArea />
    </MemoryRouter>,
  );
  expect(await screen.findByRole("heading", { name: "데이터 만들기" })).toBeTruthy();
  expect(await screen.findByRole("button", { name: "시연 자료 만들기" })).toBeTruthy();
});

it("메시지 응답 카드와 대조 금액을 표시하고 삭제를 한 번 더 확인한다", async () => {
  const fetch = vi.fn(async (url: string, _init: RequestInit) => {
    if (url.endsWith("/message"))
      return json({
        ...seeded,
        result: {
          outcome: "ai_key_missing",
          card: { version: "2.0", template: { outputs: [{ simpleText: { text: "가게에 전달했어요." } }] } },
        },
      });
    if (url.endsWith("/deposit"))
      return json({ ...seeded, deposits: [{ id: "deposit-demo", orderNo: "DEMO0001", amount: 34000 }] });
    if (url.endsWith("/clear")) return json(empty);
    return json(seeded);
  });
  vi.stubGlobal("fetch", fetch);
  render(<OperatorDemoScreen blocked={false} onSessionExpired={vi.fn()} onBusyChange={vi.fn()} />);
  fireEvent.change(await screen.findByLabelText("메시지"), { target: { value: "레터링 케이크 문의" } });
  fireEvent.click(screen.getByRole("button", { name: "메시지 보내기" }));
  expect(await screen.findByText("가게에 전달했어요.")).toBeTruthy();
  expect(fetch.mock.calls.find(([url]) => url.endsWith("/message"))?.[1].body).toBe(
    JSON.stringify({ guest: 0, utterance: "레터링 케이크 문의" }),
  );
  fireEvent.change(screen.getByLabelText("입금액(원)"), { target: { value: "34000" } });
  fireEvent.click(screen.getByRole("button", { name: "입금 기록 추가" }));
  expect(await screen.findByText("DEMO0001 · 34,000원")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "시연 자료 지우기" }));
  expect(fetch.mock.calls.some(([url]) => url.endsWith("/clear"))).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "지우기" }));
  await waitFor(() => expect(screen.queryByRole("heading", { name: "시연 주문" })).toBeNull());
});
