// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { OwnerArea } from "./OwnerArea";

const api = parse(readFileSync(resolve(process.cwd(), "../../api/openapi.yaml"), "utf8"));
const readExamples = api.paths["/owner/orders/{orderId}"].get.responses;
const commandExamples = api.paths["/owner/orders/{orderId}/custom-decision"].post.responses;
const profile = api.paths["/owner/me"].get.responses[200].content["application/json"].examples.mvp.value;
const ex = (name: string) => structuredClone(readExamples[200].content["application/json"].examples[name].value);
const result = (name: string) => structuredClone(commandExamples[200].content["application/json"].examples[name].value);
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
const traceId = "0123456789abcdef0123456789abcdef";
const err = (status: number, code: string, extra = {}) => json({ status, code, traceId, ...extra }, status);
let order = ex("custom_requested");
let currentProfile: typeof profile;
let identityResponse: (() => Promise<Response>) | null;
let readError: Response | null;
let posts: { key: string | null; body: Record<string, unknown> }[];
let post: (n: number) => Promise<Response> | Response;
beforeEach(() => {
  order = ex("custom_requested");
  currentProfile = structuredClone(profile);
  identityResponse = null;
  readError = null;
  posts = [];
  post = () => json(result("accepted"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      if (String(input) === "/api/owner/me") return identityResponse?.() ?? json(currentProfile);
      if (init?.method === "POST") {
        posts.push({ key: new Headers(init.headers).get("Idempotency-Key"), body: JSON.parse(String(init.body)) });
        return post(posts.length);
      }
      return readError?.clone() ?? json(order);
    }),
  );
});
afterEach(() => {
  cleanup();
  for (const node of document.querySelectorAll("[data-announcer]")) node.remove();
  vi.unstubAllGlobals();
});
function open() {
  return render(
    <MemoryRouter initialEntries={[`/owner/orders/${order.orderId}/custom-decision`]}>
      <Routes>
        <Route path="/owner/login" element={<h1>로그인</h1>} />
        <Route path="/owner/*" element={<OwnerArea />} />
      </Routes>
    </MemoryRouter>,
  );
}
async function chooseAmount() {
  await screen.findByLabelText("최종 금액");
  fireEvent.change(screen.getByLabelText("최종 금액"), { target: { value: "75000" } });
  fireEvent.change(screen.getByLabelText("금액 변경 사유"), { target: { value: "장식 추가" } });
  fireEvent.click(screen.getByRole("button", { name: /^금액 변경 수락$/ }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "수락하기" }));
}
it("API-045 custom_requested: 부터 견적은 최종 금액 전용", async () => {
  open();
  await screen.findByText("70,000원부터");
  expect(screen.queryByRole("button", { name: /^수락$/ })).toBeNull();
  fireEvent.change(screen.getByLabelText("최종 금액"), { target: { value: "75000" } });
  expect(
    screen.getByText("손님에게 75,000원 결제 안내가 가요. 보신 금액 70,000원보다 높아 손님이 먼저 확인해요"),
  ).toBeTruthy();
});
it.each(["confirmed", "changed", "remake", "custom_no_answer"])("API-045 %s", async (name) => {
  order = ex(name);
  open();
  await screen.findByText(name === "custom_no_answer" ? "답 없어 닫힘" : "이미 처리됐어요", {
    exact: true,
    selector: ".ui-banner__text",
  });
  expect(screen.queryByRole("button", { name: /^거절$/ })).toBeNull();
});
it.each([
  [401, "unauthenticated", "로그인"],
  [404, "not_found", "찾을 수 없어요"],
  [500, "internal", "문제가 생겼어요. 다시 시도해 주세요"],
] as const)("API-045 %s", async (status, code, label) => {
  readError = err(status, code);
  open();
  await screen.findByText(label);
});
it("API-046 accepted: 금액 확인을 기다리는 성공", async () => {
  open();
  await chooseAmount();
  await screen.findByText("수락했어요. 손님이 새 금액을 확인하면 결제 안내가 가요");
  expect(posts[0]?.body).toMatchObject({
    baseRevision: order.revision,
    decision: "accept_with_amount",
    amount: 75000,
    amountChangeReason: "장식 추가",
  });
});
it("API-046 rejected: 거절 안내 확인 후 전송", async () => {
  post = () => json(result("rejected"));
  open();
  fireEvent.click(await screen.findByRole("button", { name: /^거절$/ }));
  fireEvent.click(screen.getByRole("button", { name: /^거절하기$/ }));
  expect(posts.length).toBe(0);
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "거절하기" }));
  await screen.findByText("거절했어요. 손님에게 알렸어요");
  expect(posts[0]?.body.decision).toBe("reject");
});
it.each([
  [401, "unauthenticated", "로그인"],
  [404, "not_found", "찾을 수 없어요"],
  [500, "internal", "문제가 생겼어요. 다시 시도해 주세요"],
  [422, "validation_failed", "입력한 내용을 확인해 주세요"],
  [422, "idempotency_key_reused", "다시 시도해 주세요"],
] as const)("API-046 %s %s", async (status, code, label) => {
  post = () => {
    if (status === 401) readError = err(status, code);
    return err(
      status,
      code,
      code === "validation_failed" ? { errors: [{ field: "/amount", code: "below_quote_min" }] } : {},
    );
  };
  open();
  await chooseAmount();
  if (status === 401 || status === 404) await screen.findByRole("heading", { name: label });
  else await screen.findByText(label, { selector: ".ui-banner__text" });
  if (code === "validation_failed")
    expect(screen.getByText("견적의 아래 끝(70,000원)보다 낮게 정할 수 없어요")).toBeTruthy();
});
it.each([
  ["version_conflict", "그 사이 바뀌었어요. 지금 상태를 확인해 주세요"],
  ["already_decided", "이미 처리됐어요"],
  ["order_cancelled", "그 사이 주문이 취소됐어요"],
  ["invalid_state", "지금 상태에서는 할 수 없어요"],
])("API-046 %s 최신 조회", async (code, label) => {
  post = () => {
    order = result("accepted").order;
    return err(409, code);
  };
  open();
  await chooseAmount();
  await screen.findByText(label, { exact: true, selector: ".ui-banner__text" });
  await waitFor(() => expect(screen.queryByRole("button", { name: /^금액 변경 수락$/ })).toBeNull());
  expect(posts.length).toBe(1);
  expect(vi.mocked(fetch).mock.calls.filter((c) => String(c[0]).endsWith(order.orderId)).length).toBeGreaterThanOrEqual(
    2,
  );
});
it.each([
  ["overbooking", "그날 남은 자리가 없어요. 추가로 받을까요?"],
  ["closed_day", "휴무일이에요. 이날로 정할까요?"],
])("API-046 confirmation_required %s 새 키", async (kind, label) => {
  post = (n) => (n === 1 ? err(409, "confirmation_required", { confirm: [{ kind }] }) : json(result("accepted")));
  open();
  await chooseAmount();
  const dialog = await screen.findByRole("dialog");
  await within(dialog).findByText(label);
  fireEvent.click(within(dialog).getByRole("button", { name: "추가로 받기" }));
  await screen.findByText("수락했어요. 손님이 새 금액을 확인하면 결제 안내가 가요");
  expect(posts).toHaveLength(2);
  expect(posts[1]?.key).not.toBe(posts[0]?.key);
  expect(posts[1]?.body.confirm).toEqual([kind]);
});
it("API-046 request_in_progress 자동 동일 키 재전송", async () => {
  post = (n) => (n === 1 ? err(409, "request_in_progress") : json(result("accepted")));
  open();
  await chooseAmount();
  await screen.findByText("처리하고 있어요. 잠시 뒤 다시 확인해 주세요");
  await screen.findByText("수락했어요. 손님이 새 금액을 확인하면 결제 안내가 가요", {}, { timeout: 3000 });
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
});

it("확정 견적의 수락과 두 번 누름은 한 명령", async () => {
  order.quote.displayKind = "fixed";
  const accepted = result("accepted");
  accepted.paymentRequest.needsAmountConfirm = false;
  post = () => json(accepted);
  open();
  fireEvent.click(await screen.findByRole("button", { name: /^수락$/ }));
  const confirm = within(await screen.findByRole("dialog")).getByRole("button", { name: "수락하기" });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await screen.findByText("수락했어요. 손님에게 결제 안내를 보냈어요");
  expect(posts).toHaveLength(1);
  expect(posts[0]?.body).toEqual({ baseRevision: order.revision, decision: "accept" });
});
it("범위의 위 끝 이하와 아래 끝 검증", async () => {
  order.quote.displayKind = "range";
  order.quote.amountMax = 90000;
  open();
  await screen.findByText("70,000~90,000원");
  expect(screen.queryByRole("button", { name: /^수락$/ })).toBeNull();
  fireEvent.change(screen.getByLabelText("최종 금액"), { target: { value: "69000" } });
  fireEvent.change(screen.getByLabelText("금액 변경 사유"), { target: { value: "정한 금액" } });
  fireEvent.click(screen.getByRole("button", { name: /^금액 변경 수락$/ }));
  expect(screen.getByText("견적의 아래 끝(70,000원)보다 낮게 정할 수 없어요")).toBeTruthy();
  expect(posts).toHaveLength(0);
  fireEvent.change(screen.getByLabelText("최종 금액"), { target: { value: "90000" } });
  expect(screen.getByText("손님에게 90,000원 결제 안내가 가요.")).toBeTruthy();
});
it("서버 확인 창의 돌아가기는 확인을 보내지 않는다", async () => {
  post = () => err(409, "confirmation_required", { confirm: [{ kind: "closed_day" }] });
  open();
  await chooseAmount();
  const dialog = await screen.findByRole("dialog");
  await within(dialog).findByText("휴무일이에요. 이날로 정할까요?");
  expect(within(dialog).queryByText("그날 남은 자리가 없어요. 추가로 받을까요?")).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "돌아가기" }));
  expect(posts).toHaveLength(1);
});
it.each([
  ["internal", 500, false],
  ["idempotency_key_reused", 422, true],
] as const)("재시도 키와 본문: %s", async (code, status, newKey) => {
  post = (n) => (n === 1 ? err(status, code) : json(result("accepted")));
  open();
  await chooseAmount();
  fireEvent.click(await screen.findByRole("button", { name: "다시 시도" }));
  await screen.findByText("수락했어요. 손님이 새 금액을 확인하면 결제 안내가 가요");
  expect(posts[0]?.body).toEqual(posts[1]?.body);
  expect(posts[0]?.key === posts[1]?.key).toBe(!newKey);
});

async function fillDraft() {
  await screen.findByLabelText("최종 금액");
  fireEvent.change(screen.getByLabelText("최종 금액"), { target: { value: "75,000" } });
  fireEvent.change(screen.getByLabelText("금액 변경 사유"), { target: { value: "장식 추가" } });
}
function restoreVisibility() {
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  fireEvent(document, new Event("visibilitychange"));
}
it("다시 보이는 동안 같은 가게의 입력과 첫 확인을 숨겼다가 복원", async () => {
  open();
  await fillDraft();
  fireEvent.click(screen.getByRole("button", { name: "금액 변경 수락" }));
  await screen.findByRole("dialog");
  let release: (r: Response) => void = () => {};
  identityResponse = () =>
    new Promise((r) => {
      release = r;
    });
  restoreVisibility();
  await waitFor(() => expect(screen.queryByLabelText("최종 금액")).toBeNull());
  expect(screen.queryByRole("dialog")).toBeNull();
  await act(async () => {
    release(json(currentProfile));
  });
  await screen.findByRole("dialog");
  expect((screen.getByLabelText("최종 금액") as HTMLInputElement).value).toBe("75,000");
  expect((screen.getByLabelText("금액 변경 사유") as HTMLTextAreaElement).value).toBe("장식 추가");
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "수락하기" }));
  await screen.findByText("수락했어요. 손님이 새 금액을 확인하면 결제 안내가 가요");
  expect(posts[0]?.body.amount).toBe(75000);
});
it("다른 가게로 돌아오면 이전 입력과 열린 확인을 버린다", async () => {
  open();
  await fillDraft();
  fireEvent.click(screen.getByRole("button", { name: "금액 변경 수락" }));
  await screen.findByRole("dialog");
  currentProfile.shop.shopId = "00000000-0000-4000-8000-000000000050";
  restoreVisibility();
  await waitFor(() => expect((screen.getByLabelText("최종 금액") as HTMLInputElement).value).toBe(""));
  expect((screen.getByLabelText("금액 변경 사유") as HTMLTextAreaElement).value).toBe("");
  expect(screen.queryByRole("dialog")).toBeNull();
});
it("같은 가게라도 revision이 달라지면 입력을 버리고 최신 상태를 알린다", async () => {
  open();
  await fillDraft();
  order = { ...order, revision: "new-revision" };
  restoreVisibility();
  await screen.findByText("그 사이 바뀌었어요. 지금 상태를 확인해 주세요", { selector: ".ui-banner__text" });
  expect((screen.getByLabelText("최종 금액") as HTMLInputElement).value).toBe("");
});
it("신원 확인 중 명령 결과가 돌아오면 같은 신원에서 결과를 보존한다", async () => {
  let resolvePost: (r: Response) => void = () => {};
  post = () =>
    new Promise((r) => {
      resolvePost = r;
    });
  open();
  await chooseAmount();
  await waitFor(() => expect(posts.length).toBe(1));
  let release: (r: Response) => void = () => {};
  identityResponse = () =>
    new Promise((r) => {
      release = r;
    });
  restoreVisibility();
  await waitFor(() => expect(screen.queryByLabelText("최종 금액")).toBeNull());
  order = result("accepted").order;
  await act(async () => {
    resolvePost(json(result("accepted")));
  });
  expect(screen.queryByText("수락했어요. 손님이 새 금액을 확인하면 결제 안내가 가요")).toBeNull();
  await act(async () => {
    release(json(currentProfile));
  });
  await screen.findByText("수락했어요. 손님이 새 금액을 확인하면 결제 안내가 가요");
  expect(posts).toHaveLength(1);
});
