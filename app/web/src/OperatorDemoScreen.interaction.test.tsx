// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "./App";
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
const shopId = "de000000-0000-4000-8000-000000000001";
const availableShop = { id: shopId, name: "[시연] 달빛 케이크" };
const seeded = { seeded: true, availableShop, orders: [order], deposits: [] };
const empty = { seeded: false, availableShop, orders: [], deposits: [] };
const json = (data: unknown) => Response.json(data);

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("서버가 시연 기능을 열지 않으면 시연 화면을 표시하지 않는다", async () => {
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
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/operator/me"]);
});

it.each(["/operator/Demo", "/operator%2Fdemo"])("SPA 폴백의 %s에서 시연 화면과 API를 열지 않는다", (path) => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  render(
    <MemoryRouter initialEntries={[path]}>
      <App />
    </MemoryRouter>,
  );
  expect(screen.queryByRole("heading", { name: "데이터 만들기" })).toBeNull();
  expect(screen.queryByRole("button", { name: "시연 자료 만들기" })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

it("시연 조회가 성공하면 화면을 열 수 있다", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) =>
      Promise.resolve(
        url.endsWith("/me") ? Response.json(identity, { headers: { "Siljang-Operator-Demo": "true" } }) : json(empty),
      ),
    ),
  );
  render(
    <MemoryRouter initialEntries={["/operator/demo"]}>
      <OperatorArea />
    </MemoryRouter>,
  );
  expect(await screen.findByRole("heading", { name: "데이터 만들기" })).toBeTruthy();
  expect(await screen.findByRole("button", { name: "시연 자료 만들기" })).toBeTruthy();
});

it.each([null, "false", "TRUE", "true"])("서버 시연 설정이 %s일 때 링크 표시에 반영한다", async (flag) => {
  const fetch = vi.fn(async (url: string) => {
    if (url === "/api/operator/me") {
      return Response.json(identity, flag === null ? undefined : { headers: { "Siljang-Operator-Demo": flag } });
    }
    return new Response(null, { status: 404 });
  });
  vi.stubGlobal("fetch", fetch);
  render(
    <MemoryRouter initialEntries={["/operator/shops"]}>
      <OperatorArea />
    </MemoryRouter>,
  );
  await screen.findByRole("heading", { name: "영업 신고 확인 목록" });
  expect(screen.queryByRole("link", { name: "데이터 만들기" })?.getAttribute("href") ?? null).toBe(
    flag === "true" ? "/operator/demo" : null,
  );
  expect(fetch.mock.calls.some(([url]) => url === "/api/operator/demo")).toBe(false);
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
      return json({
        ...seeded,
        deposits: [
          { id: "deposit-demo", orderNo: "DEMO0001", paymentRequestId: order.paymentRequestId, amount: 34000 },
        ],
      });
    if (url.endsWith("/reconcile"))
      return json({
        ...seeded,
        orders: [{ ...order, paymentStatus: "mismatch" }],
        result: { reconciliation: "mismatch" },
      });
    if (url.endsWith("/clear")) return json(empty);
    return json(seeded);
  });
  vi.stubGlobal("fetch", fetch);
  render(<OperatorDemoScreen blocked={false} onSessionExpired={vi.fn()} onBusyChange={vi.fn()} />);
  fireEvent.change(await screen.findByLabelText("메시지"), { target: { value: "레터링 케이크 문의" } });
  expect(screen.queryByRole("checkbox", { name: "실제 AI로 보내기(유료)" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "메시지 보내기" }));
  expect(await screen.findByText("가게에 전달했어요.")).toBeTruthy();
  expect(fetch.mock.calls.find(([url]) => url.endsWith("/message"))?.[1].body).toBe(
    JSON.stringify({ shopId, guest: 0, utterance: "레터링 케이크 문의" }),
  );
  fireEvent.change(screen.getByLabelText("입금액(원)"), { target: { value: "34000" } });
  fireEvent.click(screen.getByRole("button", { name: "입금 넣기" }));
  expect(await screen.findByText("DEMO0001 · 34,000원")).toBeTruthy();
  expect(fetch.mock.calls.some(([url]) => url.endsWith("/reconcile"))).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "대조 실행" }));
  expect(await screen.findByText("입금액이 달라 금액 불일치로 기록했어요.")).toBeTruthy();
  expect(fetch.mock.calls.find(([url]) => url.endsWith("/reconcile"))?.[1].body).toBe(
    JSON.stringify({ shopId, depositId: "deposit-demo" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "시연 자료 지우기" }));
  expect(fetch.mock.calls.some(([url]) => url.endsWith("/clear"))).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "지우기" }));
  await waitFor(() => expect(screen.queryByRole("heading", { name: "시연 주문" })).toBeNull());
});

it.each(["환불 기록", "실제 AI 상담의 비용 기록을 보존해야 해서 시연 자료를 초기화할 수 없어요."])(
  "삭제가 차단되면 사유(%s)를 표시하고 시연 주문을 유지한다",
  async (detail) => {
    const message = "시연 가게에 지우기 범위 밖 기록(장부·보관 기록 등)이 있어 초기화하지 않았어요";
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (!url.endsWith("/clear")) return json(seeded);
        return Response.json(
          {
            type: "/problems/demo_reset_blocked",
            title: message,
            status: 409,
            code: "demo_reset_blocked",
            traceId: "00000000000000000000000000000000",
            detail,
          },
          { status: 409, headers: { "content-type": "application/problem+json" } },
        );
      }),
    );
    render(<OperatorDemoScreen blocked={false} onSessionExpired={vi.fn()} onBusyChange={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "시연 자료 지우기" }));
    fireEvent.click(screen.getByRole("button", { name: "지우기" }));
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.getByText(detail)).toBeTruthy();
    expect(screen.getByRole("heading", { name: "시연 주문" })).toBeTruthy();
  },
);

it("QA API에 실제 AI가 열려 있어도 화면은 선택한 가게의 모의 수신만 보낸다", async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => json({ ...seeded, realAiAvailable: true }));
  vi.stubGlobal("fetch", fetch);
  render(<OperatorDemoScreen blocked={false} onSessionExpired={vi.fn()} onBusyChange={vi.fn()} />);
  const shop = await screen.findByLabelText<HTMLSelectElement>("가게");
  expect([...shop.options].map(({ value }) => value)).toEqual(["", shopId]);
  fireEvent.change(shop, { target: { value: "" } });
  expect(screen.queryByLabelText("메시지")).toBeNull();
  fireEvent.change(shop, { target: { value: shopId } });
  expect(screen.queryByRole("checkbox", { name: "실제 AI로 보내기(유료)" })).toBeNull();
  fireEvent.change(screen.getByLabelText("메시지"), { target: { value: "합성 문의" } });
  fireEvent.click(screen.getByRole("button", { name: "메시지 보내기" }));
  await waitFor(() =>
    expect(fetch.mock.calls.find(([url]) => url.endsWith("/message"))?.[1].body).toBe(
      JSON.stringify({ shopId, guest: 0, utterance: "합성 문의" }),
    ),
  );
});

it("대조가 거부되면 실패를 알리고 방금 기록한 입금을 화면에 유지한다", async () => {
  const deposit = {
    id: "demo-deposit",
    orderNo: order.orderNo,
    paymentRequestId: order.paymentRequestId,
    amount: 35000,
  };
  const fetch = vi.fn(async (url: string) => {
    if (url.endsWith("/deposit")) return json({ ...seeded, deposits: [deposit] });
    if (url.endsWith("/reconcile")) {
      return Response.json(
        { type: "/problems/invalid_state", title: "지금 상태에서는 할 수 없어요", status: 409, code: "invalid_state" },
        { status: 409, headers: { "content-type": "application/problem+json" } },
      );
    }
    return json(seeded);
  });
  vi.stubGlobal("fetch", fetch);
  render(<OperatorDemoScreen blocked={false} onSessionExpired={vi.fn()} onBusyChange={vi.fn()} />);
  fireEvent.click(await screen.findByRole("button", { name: "입금 넣기" }));
  fireEvent.click(await screen.findByRole("button", { name: "대조 실행" }));
  expect(await screen.findByRole("heading", { name: "지금 상태에서는 할 수 없어요" })).toBeTruthy();
  expect(screen.getByText("DEMO0001 · 35,000원")).toBeTruthy();
  expect(screen.getByRole("button", { name: "대조 실행" })).toBeTruthy();
});

it("선택한 손님의 새 상담을 시작한다", async () => {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => json(seeded));
  vi.stubGlobal("fetch", fetch);
  render(<OperatorDemoScreen blocked={false} onSessionExpired={vi.fn()} onBusyChange={vi.fn()} />);
  fireEvent.change(await screen.findByLabelText("시연 손님"), { target: { value: "1" } });
  fireEvent.click(screen.getByRole("button", { name: "새 상담 시작" }));
  await waitFor(() =>
    expect(
      fetch.mock.calls.some(
        ([url, init]) => url.endsWith("/new-consultation") && init?.body === JSON.stringify({ shopId, guest: 1 }),
      ),
    ).toBe(true),
  );
});

it("준비된 주문 요청 카드는 모델 없이 제출하고 마스킹된 결제 안내를 표시한다", async () => {
  const fetch = vi.fn(async (url: string, _init: RequestInit) => {
    if (!url.endsWith("/card-action")) return json(seeded);
    return json({
      ...seeded,
      result: { outcome: "order_requested" },
      outbound: [
        {
          kind: "text",
          title: null,
          body: "주문을 요청했어요(주문번호 DEMO0001). 결제가 확인되면 확정돼요",
          buttons: [],
          cardKey: null,
        },
        {
          kind: "text",
          title: null,
          body: "결제 안내 · 주문번호 DEMO0001\n결제할 금액 35,000원\n계좌번호 [MASKED]\n이 안내가 전달된 때부터 12시간 안",
          buttons: [],
          cardKey: null,
        },
      ],
    });
  });
  vi.stubGlobal("fetch", fetch);
  render(<OperatorDemoScreen blocked={false} onSessionExpired={vi.fn()} onBusyChange={vi.fn()} />);
  fireEvent.change(await screen.findByLabelText("시연 손님"), { target: { value: "1" } });
  fireEvent.click(screen.getByRole("button", { name: "준비된 주문 요청 확인" }));
  expect(await screen.findByText(/계좌번호 \[MASKED\]/)).toBeTruthy();
  expect(screen.getByText(/12시간 안/)).toBeTruthy();
  expect(fetch.mock.calls.filter(([url]) => url.endsWith("/card-action")).map(([, init]) => init.body)).toEqual([
    JSON.stringify({ shopId, guest: 1, action: "order_confirm", latest: true }),
  ]);
  expect(fetch.mock.calls.some(([url]) => url.endsWith("/message"))).toBe(false);
});

it.each([
  ["새 금액 카드 보기", { action: "amount_confirm_show" }],
  ["이 금액으로 할게요", { action: "amount_confirm_confirm" }],
  ["안 할래요", { action: "amount_confirm_decline" }],
  ["결제 확인 카드 보기", { action: "payment_claim_show" }],
  ["결제 확인 요청", { action: "payment_claim_confirm" }],
  ["합성 입금자 이름으로 요청", { action: "payment_claim_depositor", fields: { depositorName: "합성 입금자" } }],
  ["결제 확인 요청 안 함", { action: "payment_claim_decline" }],
] as const)("모델 없이 선택한 손님의 %s 카드를 실행한다", async (label, action) => {
  const fetch = vi.fn(async (_url: string, _init?: RequestInit) => json(seeded));
  vi.stubGlobal("fetch", fetch);
  render(<OperatorDemoScreen blocked={false} onSessionExpired={vi.fn()} onBusyChange={vi.fn()} />);
  fireEvent.change(await screen.findByLabelText("시연 손님"), { target: { value: "1" } });
  fireEvent.click(screen.getByRole("button", { name: label }));
  await waitFor(() =>
    expect(fetch.mock.calls.filter(([url]) => url.endsWith("/card-action")).map(([, init]) => init?.body)).toEqual([
      JSON.stringify({
        shopId,
        guest: 1,
        action: action.action,
        latest: true,
        ...("fields" in action ? { fields: action.fields } : {}),
      }),
    ]),
  );
  expect(fetch.mock.calls.some(([url]) => url.endsWith("/message"))).toBe(false);
});
