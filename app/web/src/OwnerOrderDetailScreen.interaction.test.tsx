// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { OwnerArea } from "./OwnerArea";
import type { Order } from "./owner-order-types";

const api = parse(readFileSync(resolve(process.cwd(), "../../api/openapi.yaml"), "utf8"));
const examples = api.paths["/owner/orders/{orderId}"].get.responses;
const profile = api.paths["/owner/me"].get.responses[200].content["application/json"].examples.mvp.value;
const example = (name: string) => structuredClone(examples[200].content["application/json"].examples[name].value);
let response: Response;
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
beforeEach(() => {
  response = json(example("confirmed"));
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
function open(id = example("confirmed").orderId) {
  return render(
    <MemoryRouter initialEntries={[`/owner/orders/${id}`]}>
      <Routes>
        <Route path="/owner/login" element={<h1>로그인</h1>} />
        <Route path="/owner/*" element={<OwnerArea />} />
      </Routes>
    </MemoryRouter>,
  );
}
it("주문 상세에서 가게의 픽업 날짜로 제작·픽업 목록을 연결한다", async () => {
  const order = example("confirmed");
  open(order.orderId);
  expect((await screen.findByRole("link", { name: "제작 목록 보기" })).getAttribute("href")).toBe(
    `/owner/production?day=${order.pickupDay}`,
  );
  expect(screen.getByRole("link", { name: "픽업 목록 보기" }).getAttribute("href")).toBe(
    `/owner/pickups?day=${order.pickupDay}`,
  );
});
it("열린 변경 요청의 정확한 ID로 이동한다", async () => {
  const order = example("confirmed");
  const change = structuredClone(
    api.paths["/owner/change-requests/{changeRequestId}"].get.responses[200].content["application/json"].examples
      .requested.value,
  );
  change.changeDeadlineAt = new Date(Date.now() + 3600000).toISOString();
  order.changeRequests = [
    {
      changeRequestId: change.changeRequestId,
      status: "requested",
      baseVersion: change.baseVersion,
      createdAt: change.createdAt,
    },
  ];
  response = json(order);
  open(order.orderId);
  const link = await screen.findByRole("link", { name: "변경 요청 보기" });
  expect(link.getAttribute("href")).toBe(`/owner/change-requests/${change.changeRequestId}`);
  response = json(change);
  fireEvent.click(link);
  expect(await screen.findByRole("button", { name: "수락" })).toBeTruthy();
});
it.each(["custom_requested", "confirmed", "changed", "remake", "custom_no_answer"])("API-045 %s", async (name) => {
  const order = example(name);
  response = json(order);
  open(order.orderId);
  await screen.findByText(order.orderNo, { exact: true });
  for (const heading of ["주문 내용", "결제", "제작", "변경·신고·환불"])
    expect(screen.getByText(heading, { exact: true, selector: "summary" })).toBeTruthy();
  if (name === "custom_requested") expect(screen.getByText("남은 자리 0 / 하루 최대 5")).toBeTruthy();
  if (name === "custom_no_answer") expect(screen.getByText("답 없어 닫힘", { exact: true })).toBeTruthy();
  if (name === "remake") expect(screen.getByText("재제작", { exact: true })).toBeTruthy();
  if (name === "changed") {
    fireEvent.click(screen.getByRole("button", { name: "이전 버전 보기" }));
    expect(screen.getByLabelText("주문 내용 버전")).toBeTruthy();
  }
});
it.each([
  [401, "unauthenticated", "로그인"],
  [404, "not_found", "찾을 수 없어요"],
  [500, "internal", "문제가 생겼어요. 다시 시도해 주세요"],
] as const)("API-045 %s", async (status, code, label) => {
  response = json({ status, code, traceId: "0123456789abcdef0123456789abcdef" }, status);
  open();
  expect(await screen.findByText(label)).toBeTruthy();
});
it("다른 주문 응답을 화면에 보이지 않는다", async () => {
  response = json(example("custom_requested"));
  open();
  await screen.findByText("문제가 생겼어요. 다시 시도해 주세요");
  expect(screen.queryByText(example("custom_requested").details[0].customerName)).toBeNull();
});

it("알레르기 미동의 응답은 답을 노출하지 않는다", async () => {
  const order = example("confirmed");
  order.details[0].allergyConsent = "declined";
  order.details[0].allergyAnswer = "노출 금지 합성 알레르기";
  response = json(order);
  open(order.orderId);
  await screen.findByText("동의 안 함(빼야 할 재료만 받음)");
  expect(screen.queryByText("노출 금지 합성 알레르기")).toBeNull();
});
it("사진 주소가 만료되면 URL을 이미지에 넣지 않고 갱신한다", async () => {
  const order = example("custom_requested");
  response = json(order);
  open(order.orderId);
  await screen.findByRole("button", { name: "다시 불러오기" });
  expect(screen.queryByRole("img", { name: "참고 사진 1" })).toBeNull();
  const url = new URL(order.referencePhotos[0].url);
  url.searchParams.set("exp", String(Math.floor(Date.now() / 1000) + 900));
  order.referencePhotos[0].url = url.href;
  response = json(order);
  fireEvent.click(screen.getByRole("button", { name: "다시 불러오기" }));
  const img = await screen.findByRole("img", { name: "참고 사진 1" });
  expect(img.getAttribute("referrerpolicy")).toBe("no-referrer");
});

it("가게 사정 취소는 확인 창에서만 한 번 요청하고 되돌릴 수 없음을 알린다", async () => {
  const order = example("confirmed");
  const cancelled =
    api.paths["/owner/orders/{orderId}/shop-cancel"].post.responses[200].content["application/json"].examples
      .cancelled_unpaid.value;
  const fetcher = vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/owner/me") return json(profile);
    if (url.includes("/tasks?")) return json({ items: [], nextCursor: null, alertChannelFriend: false });
    if (init?.method === "POST") return json({ ...cancelled, order: { ...cancelled.order, orderId: order.orderId } });
    return response.clone();
  });
  vi.stubGlobal("fetch", fetcher);
  open();
  fireEvent.click(await screen.findByRole("button", { name: "가게 사정 취소" }));
  const dialog = await screen.findByRole("dialog");
  expect(within(dialog).getByText(/되돌릴 수 없어요/)).toBeTruthy();
  const confirm = within(dialog).getByRole("button", { name: "취소하기" }) as HTMLButtonElement;
  expect(confirm.disabled).toBe(true);
  fireEvent.change(within(dialog).getByLabelText("사유"), { target: { value: "합성 취소 사유" } });
  fireEvent.click(confirm);
  fireEvent.click(confirm);
  await waitFor(() => expect(fetcher.mock.calls.filter((c) => c[1]?.method === "POST")).toHaveLength(1));
  const post = fetcher.mock.calls.find((c) => c[1]?.method === "POST")?.[1];
  expect(JSON.parse(String(post?.body))).toEqual({ baseRevision: order.revision, reason: "합성 취소 사유" });
  expect(new Headers(post?.headers).get("Idempotency-Key")).toBeTruthy();
});

const cancelExamples =
  api.paths["/owner/orders/{orderId}/shop-cancel"].post.responses[200].content["application/json"].examples;
const cancelPreview =
  api.paths["/owner/orders/{orderId}/refund-preview"].get.responses[200].content["application/json"].examples
    .shop_cancel.value;
const cancelError = (status: number, code: string, extra = {}) =>
  json({ status, code, traceId: "0123456789abcdef0123456789abcdef", ...extra }, status);
function setupCancel(
  options: { outcome?: string; target?: boolean; preview?: unknown; first?: () => Response; photo?: boolean } = {},
) {
  let current = example("confirmed");
  const initial = current;
  let login = true;
  const posts: { body: unknown; key: string | null }[] = [];
  const mock = vi.fn(async (url: string, init?: RequestInit) => {
    if (url === "/api/owner/me") return login ? json(profile) : cancelError(401, "unauthenticated");
    if (url.includes("/tasks?"))
      return json({
        items:
          options.target && current.status === "cancelled" && current.refunds.length === 0
            ? [
                {
                  taskId: "11111111-1111-4111-8111-111111111111",
                  kind: "refund_decision",
                  summary: "환불 결정",
                  subject: { type: "order", id: current.orderId },
                  order: { orderId: current.orderId, orderNo: current.orderNo },
                  refundTarget: { cause: "shop_cancel", paymentRequestId: null, changeRequestId: null },
                  waitStatus: "waiting",
                  waitDueAt: null,
                  closedAt: null,
                  openedAt: "2026-11-13T03:00:00+09:00",
                },
              ]
            : [],
        nextCursor: null,
        alertChannelFriend: false,
      });
    if (url.includes("/refund-preview?"))
      return json({ ...cancelPreview, revision: current.revision, ...(options.preview as object) });
    if (init?.method === "POST") {
      posts.push({ body: JSON.parse(String(init.body)), key: new Headers(init.headers).get("Idempotency-Key") });
      if (posts.length === 1 && options.first) {
        const r = options.first();
        if (r.status === 401) login = false;
        if (r.status === 409) current = { ...current, revision: "new" };
        return r;
      }
      const result = structuredClone(cancelExamples[options.outcome ?? "cancelled_unpaid"].value);
      if (options.photo) result.order.referencePhotos = example("custom_requested").referencePhotos;
      current = result.order;
      return json(result);
    }
    return json(current);
  });
  vi.stubGlobal("fetch", mock);
  open(initial.orderId);
  return {
    posts,
    initial,
    mock,
    updateOrder: (update: (o: Order) => Order) => {
      current = update(current);
    },
  };
}
async function openCancel(reason = "합성 사유") {
  fireEvent.click(await screen.findByRole("button", { name: "가게 사정 취소" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.change(dialog.getByLabelText("사유"), { target: { value: reason } });
  return dialog;
}
const banner = (label: string) => screen.findByText(label, { selector: ".ui-banner__text" });
it.each([
  "requested",
  "awaiting_payment",
  "payment_overdue",
  "confirmed",
  "received",
  "no_pickup",
  "rejected",
  "cancelled",
])("%s에서 서버가 허용한 상태만 취소 버튼", async (status) => {
  const o = { ...example("confirmed"), status };
  response = json(o);
  open(o.orderId);
  await screen.findByRole("button", { name: "상담 대화 보기" });
  expect(Boolean(screen.queryByRole("button", { name: "가게 사정 취소" }))).toBe(
    ["requested", "awaiting_payment", "payment_overdue", "confirmed"].includes(status),
  );
});
it("확인 창 돌아가기와 입력 한도, 실제 POST 없음", async () => {
  const { posts } = setupCancel();
  const dialog = await openCancel(" ");
  expect((dialog.getByRole("button", { name: "취소하기" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(dialog.getByLabelText("사유"), { target: { value: "가".repeat(201) } });
  expect((dialog.getByRole("button", { name: "취소하기" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(dialog.getByRole("button", { name: "돌아가기" }));
  expect(posts).toHaveLength(0);
});
it.each([
  ["cancelled_paid", true, "취소했어요. 받은 금액의 환불을 정해 주세요"],
  ["cancelled_paid", false, "취소했어요. 손님에게 안내를 전할게요"],
  ["cancelled_unpaid", false, "취소했어요. 손님에게 안내를 전할게요"],
  ["unchanged", false, "이미 가게 사정으로 취소된 주문이에요"],
] as const)("%s (열린 대상 %s) 성공 상태", async (outcome, target, label) => {
  const { posts } = setupCancel({ outcome, target });
  const dialog = await openCancel();
  fireEvent.click(dialog.getByRole("button", { name: "취소하기" }));
  await banner(label);
  expect(posts).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "가게 사정 취소" })).toBeNull();
  expect(Boolean(screen.queryByRole("button", { name: "환불 결정" }))).toBe(target);
  expect(window.location.href).not.toContain("합성 사유");
  expect(JSON.stringify(window.localStorage)).not.toContain("합성 사유");
  expect(JSON.stringify(window.sessionStorage)).not.toContain("합성 사유");
});
it.each([false, true])("취소 결과 뒤 사진 재조회는 최신 주문을 반영한다 (환불 변경 %s)", async (refunded) => {
  const { posts, updateOrder } = setupCancel({ outcome: "cancelled_paid", target: true, photo: true });
  fireEvent.click((await openCancel()).getByRole("button", { name: "취소하기" }));
  await banner("취소했어요. 받은 금액의 환불을 정해 주세요");
  const reload = await screen.findByRole("button", { name: "다시 불러오기" });
  const refundId = "11111111-1111-4111-8111-111111111112";
  const url = new URL("https://files.siljang.example/v1/photo");
  url.searchParams.set("exp", String(Math.floor(Date.now() / 1000) + 900));
  updateOrder((order) => ({
    ...order,
    referencePhotos: [{ url: url.href }],
    ...(refunded
      ? {
          revision: "after-refund",
          refunds: [
            {
              refundId,
              cause: "shop_cancel",
              decision: "full",
              amount: 36000,
              decidedAt: "2026-11-14T10:00:00+09:00",
              sentAt: null,
              cancelledOrderId: order.orderId,
            },
          ],
        }
      : {}),
  }));
  fireEvent.click(reload);
  const img = await screen.findByRole("img", { name: "참고 사진 1" });
  expect(img.getAttribute("src")).toBe(url.href);
  if (refunded) {
    expect(screen.getByRole("link", { name: "환불 보내기" }).getAttribute("href")).toBe(`/owner/refunds/${refundId}`);
    await banner("취소했어요. 손님에게 안내를 전할게요");
    expect(screen.queryByRole("button", { name: "환불 결정" })).toBeNull();
  } else await banner("취소했어요. 받은 금액의 환불을 정해 주세요");
  expect(screen.queryByRole("button", { name: "가게 사정 취소" })).toBeNull();
  expect(posts).toHaveLength(1);
});
it.each([
  ["version_conflict", "그 사이 바뀌었어요. 지금 상태를 확인해 주세요"],
  ["invalid_state", "지금 상태에서는 할 수 없어요"],
  ["already_decided", "이미 처리됐어요"],
])("409 %s은 재조회하고 적은 사유 유지", async (code, label) => {
  const { posts } = setupCancel({ first: () => cancelError(409, code) });
  fireEvent.click((await openCancel()).getByRole("button", { name: "취소하기" }));
  await banner(label);
  fireEvent.click(await screen.findByRole("button", { name: "가게 사정 취소" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByDisplayValue("합성 사유")).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "취소하기" }));
  await banner("취소했어요. 손님에게 안내를 전할게요");
  expect(posts[1]?.body).toEqual({ baseRevision: "new", reason: "합성 사유" });
  expect(posts[1]?.key).not.toBe(posts[0]?.key);
});
it("422 사유 오류는 필드 옆에 두고 직접 입력 보존", async () => {
  const { posts } = setupCancel({
    first: () => cancelError(422, "validation_failed", { errors: [{ field: "/reason", code: "too_long" }] }),
  });
  fireEvent.click((await openCancel()).getByRole("button", { name: "취소하기" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByDisplayValue("합성 사유").getAttribute("aria-invalid")).toBe("true");
  expect(dialog.getByText("입력한 내용을 확인해 주세요")).toBeTruthy();
  expect(posts).toHaveLength(1);
});
it.each([
  [409, "request_in_progress"],
  [422, "idempotency_key_reused"],
  [500, "internal"],
] as const)("%s %s 재시도 키와 같은 본문", async (status, code) => {
  const { posts } = setupCancel({ first: () => cancelError(status, code) });
  fireEvent.click((await openCancel()).getByRole("button", { name: "취소하기" }));
  if (status !== 409) fireEvent.click(await screen.findByRole("button", { name: "다시 시도" }));
  await waitFor(() => expect(posts).toHaveLength(2), { timeout: 2500 });
  expect(posts[1]?.body).toEqual(posts[0]?.body);
  if (status === 422) expect(posts[1]?.key).not.toBe(posts[0]?.key);
  else expect(posts[1]?.key).toBe(posts[0]?.key);
});
it.each([
  [401, "unauthenticated", "로그인"],
  [404, "not_found", "찾을 수 없어요"],
] as const)("%s %s에서 개인정보 숨김 및 올바른 경로", async (status, code, text) => {
  setupCancel({ first: () => cancelError(status, code) });
  fireEvent.click((await openCancel()).getByRole("button", { name: "취소하기" }));
  await screen.findByText(text, { selector: status === 404 ? "h2" : "h1" });
  expect(screen.queryByText(example("confirmed").orderNo, { exact: true })).toBeNull();
  if (status === 404) expect(screen.getByRole("button", { name: "주문 목록으로" })).toBeTruthy();
});
it("이미 정한 환불과 따로 셈한 환불이 있으면 전액 계산값이라고 단정하지 않음", async () => {
  const { mock } = setupCancel({
    preview: { calculatedAmount: 30000, minAmount: 30000, basis: { ...cancelPreview.basis, excludedAmount: 6000 } },
  });
  const dialog = await openCancel();
  await waitFor(() => expect(mock.mock.calls.some((c) => c[0].includes("/refund-preview?"))).toBe(true));
  expect(dialog.queryByText(/전액 환불 계산값/)).toBeNull();
  expect(dialog.getByText("환불은 따로 정해 주세요.")).toBeTruthy();
});
