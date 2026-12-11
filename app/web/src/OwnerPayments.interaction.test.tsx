// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { OwnerArea } from "./OwnerArea";

const api = parse(readFileSync(resolve(process.cwd(), "../../api/openapi.yaml"), "utf8"));
const examples = (p: string, method = "get") =>
  api.paths[p][method].responses[200].content["application/json"].examples;
const list = examples("/owner/payment-requests");
const detail = examples("/owner/payment-requests/{paymentRequestId}");
const command = examples("/owner/payment-requests/{paymentRequestId}/reconciliation", "post");
const profile = examples("/owner/me").mvp.value;
const claimed = detail.claimed.value;
const path = "/owner/payment-requests";
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const problem = (status: number, code: string, errors: unknown[] = []) =>
  json({ status, code, errors, traceId: "0123456789abcdef0123456789abcdef" }, status);
let read: Response;
let write: Response;
let order: Response;
let calls: { body: Record<string, unknown>; key: string | null }[];
let hold: Promise<void> | null;
function Location() {
  const loc = useLocation();
  return <output>{loc.pathname + loc.search}</output>;
}
function open(entry = `${path}/${claimed.paymentRequestId}`) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Location />
      <Routes>
        <Route path="/owner/login" element={<h1>로그인</h1>} />
        <Route path="/owner/shop/new" element={<h1>가게 등록</h1>} />
        <Route path="/owner/*" element={<OwnerArea />} />
      </Routes>
    </MemoryRouter>,
  );
}
beforeEach(() => {
  read = json(claimed);
  write = json(command.confirmed.value);
  order = json(command.confirmed.value.order);
  calls = [];
  hold = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/owner/me") return json(profile);
      if (url.startsWith("/api/owner/orders/")) return order.clone();
      if (url.startsWith("/api/owner/tasks?")) return json({ items: [], nextCursor: null, alertChannelFriend: false });
      if (init?.method === "POST") {
        calls.push({ body: JSON.parse(String(init.body)), key: new Headers(init.headers).get("Idempotency-Key") });
        const result = write.clone();
        if (hold) await hold;
        return result;
      }
      return read.clone();
    }),
  );
});
afterEach(() => {
  cleanup();
  for (const node of document.querySelectorAll("[data-announcer]")) node.remove();
  vi.unstubAllGlobals();
});
it("기본 확인 요청 탭에서 계약의 목록을 열고 개인정보를 주소에 넣지 않는다", async () => {
  read = json({ items: [claimed], nextCursor: null });
  open(path);
  const link = (await screen.findAllByRole("link", { name: claimed.order.orderNo }))[0];
  expect(link?.getAttribute("href")).toBe(`${path}/${claimed.paymentRequestId}`);
  expect(
    vi
      .mocked(fetch)
      .mock.calls.some(
        ([url, init]) =>
          String(url) === "/api/owner/payment-requests?status=claimed" &&
          init?.cache === "no-store" &&
          new Headers(init.headers).get("X-Expected-Shop-Id") === profile.shop.shopId,
      ),
  ).toBe(true);
});
it.each([
  [200, "empty", "대조할 결제 안내가 없어요"],
  [401, "unauthenticated", "로그인"],
  [404, "shop_not_registered", "가게 등록"],
  [422, "validation_failed", "입력한 내용을 확인해 주세요"],
  [500, "internal", "문제가 생겼어요. 다시 시도해 주세요"],
])("목록 응답 %s %s", async (status, code, label) => {
  read = status === 200 ? json(list.empty.value) : problem(Number(status), String(code));
  open(path);
  expect(await screen.findByText(String(label))).toBeTruthy();
});
it("확인 창에서 돌아가면 보내지 않고 확인 뒤 중복 클릭과 동일 키 재시도를 제어한다", async () => {
  open();
  const click = await screen.findByRole("button", { name: "입금됨" });
  fireEvent.click(click);
  await screen.findByRole("dialog");
  fireEvent.click(screen.getByRole("button", { name: "돌아가기" }));
  expect(calls).toHaveLength(0);
  fireEvent.click(click);
  await screen.findByRole("dialog");
  write = problem(500, "internal");
  let release = () => {};
  hold = new Promise<void>((r) => {
    release = r;
  });
  const confirm = screen.getByRole("button", { name: "입금됨으로 남기기" });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await waitFor(() => expect(calls).toHaveLength(1));
  expect(calls[0]?.body).toEqual({ result: "received", baseRevision: claimed.revision });
  expect(calls[0]?.key).toBeTruthy();
  hold = null;
  await act(async () => release());
  await screen.findAllByText("문제가 생겼어요. 다시 시도해 주세요");
  write = json(command.confirmed.value);
  fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
  await screen.findAllByText("입금됨을 남겼어요. 주문이 확정됐어요");
  expect(calls[1]).toEqual(calls[0]);
});
it.each(["version_conflict", "slot_released", "already_decided", "invalid_state"])(
  "409 %s 뒤 다시 읽고 입력값을 그대로 보인다",
  async (code) => {
    open();
    fireEvent.click(await screen.findByRole("button", { name: "금액 불일치" }));
    fireEvent.change(screen.getByLabelText("들어온 금액"), { target: { value: "12000" } });
    fireEvent.click(screen.getByRole("button", { name: "금액 불일치로 남기기" }));
    await screen.findByRole("dialog");
    write = problem(409, code);
    read = json({ ...claimed, revision: "new" });
    fireEvent.click(screen.getByRole("dialog").querySelector("button:last-child") as HTMLButtonElement);
    await waitFor(() =>
      expect(
        vi.mocked(fetch).mock.calls.filter(([u]) => u === `/api${path}/${claimed.paymentRequestId}`).length,
      ).toBeGreaterThan(1),
    );
    expect(((await screen.findByLabelText("들어온 금액")) as HTMLInputElement).value).toBe("12000");
  },
);
it("금액 입력 오류를 필드 옆에 표시하고 요청하지 않는다", async () => {
  open();
  fireEvent.click(await screen.findByRole("button", { name: "금액 불일치" }));
  fireEvent.change(screen.getByLabelText("들어온 금액"), { target: { value: "360001" } });
  fireEvent.click(screen.getByRole("button", { name: "금액 불일치로 남기기" }));
  expect(screen.getByLabelText("들어온 금액").getAttribute("aria-invalid")).toBe("true");
  expect(calls).toHaveLength(0);
});
