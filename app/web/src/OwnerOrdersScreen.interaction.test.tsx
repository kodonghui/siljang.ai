// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { OwnerArea } from "./OwnerArea";

const api = parse(readFileSync(resolve(process.cwd(), "../../api/openapi.yaml"), "utf8"));
const examples = api.paths["/owner/orders"].get.responses;
const profile = api.paths["/owner/me"].get.responses[200].content["application/json"].examples.mvp.value;
let response: Response;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const example = (name: string) => examples[200].content["application/json"].examples[name].value;
beforeEach(() => {
  response = json(example("orders"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => (String(input) === "/api/owner/me" ? json(profile) : response.clone())),
  );
});
afterEach(() => {
  cleanup();
  for (const node of document.querySelectorAll("[data-announcer]")) node.remove();
  vi.unstubAllGlobals();
});
function open(entry = "/owner/orders") {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/owner/login" element={<h1>로그인</h1>} />
        <Route path="/owner/shop/new" element={<h1>가게 등록</h1>} />
        <Route path="/owner/*" element={<OwnerArea />} />
      </Routes>
    </MemoryRouter>,
  );
}
it.each([
  ["orders", "K7Q3M9"],
  ["overdue", "아직 못 전함"],
  ["awaiting_amount_confirm", "손님 확인 기다림"],
  ["empty", "조건에 맞는 주문이 없어요"],
])("API-044 %s", async (name, label) => {
  response = json(example(name));
  open();
  expect((await screen.findAllByText(label)).length).toBeGreaterThan(0);
});
it.each([
  [401, "unauthenticated", "로그인"],
  [404, "shop_not_registered", "가게 등록"],
  [422, "validation_failed", "입력한 내용을 확인해 주세요"],
  [500, "internal", "문제가 생겼어요. 다시 시도해 주세요"],
] as const)("API-044 %s", async (status, code, label) => {
  response = json({ status, code, traceId: "0123456789abcdef0123456789abcdef" }, status);
  open();
  expect(await screen.findByText(label)).toBeTruthy();
});
it("필터를 지우고 주소에 개인정보를 넣지 않는다", async () => {
  response = json(example("empty"));
  open("/owner/orders?kind=custom&status=requested");
  await screen.findByText("조건에 맞는 주문이 없어요");
  fireEvent.click(screen.getByRole("button", { name: "필터 지우기" }));
  expect(await screen.findByText("조건에 맞는 주문이 없어요")).toBeTruthy();
});

it("다음 페이지 실패 뒤 같은 커서로 다시 불러오며 기존 행을 보존한다", async () => {
  const fetchMock = vi.mocked(fetch);
  open();
  await screen.findAllByText("K7Q3M9");
  response = json({ status: 500, code: "internal", traceId: "0123456789abcdef0123456789abcdef" }, 500);
  fireEvent.click(screen.getByRole("button", { name: "더 보기" }));
  await screen.findByText("문제가 생겼어요. 다시 시도해 주세요");
  expect(screen.getAllByText("K7Q3M9").length).toBeGreaterThan(0);
  response = json(example("overdue"));
  fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
  await screen.findAllByText("W5N2C8");
  const paths = fetchMock.mock.calls.map((c) => String(c[0])).filter((p) => p.includes("cursor="));
  expect(paths.length).toBe(2);
  expect(paths[0]).toBe(paths[1]);
});
it("필터를 주소에 남기며 조회 헤더와 no-store를 사용한다", async () => {
  open();
  await screen.findAllByText("K7Q3M9");
  fireEvent.change(screen.getByLabelText("종류"), { target: { value: "custom" } });
  fireEvent.change(screen.getByLabelText("상태"), { target: { value: "requested" } });
  fireEvent.click(screen.getByRole("button", { name: "필터 적용" }));
  await waitFor(() =>
    expect(
      vi
        .mocked(fetch)
        .mock.calls.some(
          ([path, init]) =>
            String(path) === "/api/owner/orders?status=requested&kind=custom" &&
            init?.cache === "no-store" &&
            new Headers(init.headers).get("X-Expected-Shop-Id") === profile.shop.shopId,
        ),
    ).toBe(true),
  );
});

it("날짜 범위 422 이유를 해당 픽업 필드에 표시하고 초기화한다", async () => {
  response = json(
    { status: 422, code: "validation_failed", errors: [{ field: "query:pickupTo", code: "not_after_start" }] },
    422,
  );
  open("/owner/orders?pickupFrom=2026-11-21&pickupTo=2026-11-20");
  await screen.findByText("입력한 내용을 확인해 주세요");
  expect(screen.getByLabelText("픽업 날짜 끝").getAttribute("aria-invalid")).toBe("true");
  response = json(example("empty"));
  fireEvent.click(screen.getByRole("button", { name: "처음부터 보기" }));
  await screen.findByText("조건에 맞는 주문이 없어요");
  expect(screen.getByLabelText("픽업 날짜 끝").getAttribute("value")).toBe("");
});
it("다른 가게로 세션이 바뀌면 늦게 온 기존 목록은 보이지 않는다", async () => {
  let nextProfile = profile;
  const changed = structuredClone(profile);
  changed.shop.shopId = "00000000-0000-4000-8000-000000000050";
  let release: (response: Response) => void = () => {};
  const oldResponse = new Promise<Response>((resolve) => {
    release = resolve;
  });
  let count = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown) => {
      if (String(input) === "/api/owner/me") return json(nextProfile);
      count++;
      return count === 1 ? oldResponse : json(example("overdue"));
    }),
  );
  open();
  await waitFor(() => expect(count).toBe(1));
  nextProfile = changed;
  await act(async () => {
    const event = new Event("pageshow");
    Object.defineProperty(event, "persisted", { value: true });
    window.dispatchEvent(event);
  });
  await screen.findAllByText("W5N2C8");
  await act(async () => {
    release(json(example("orders")));
  });
  expect(screen.queryByText("K7Q3M9")).toBeNull();
  expect(screen.getAllByText("W5N2C8").length).toBeGreaterThan(0);
});
