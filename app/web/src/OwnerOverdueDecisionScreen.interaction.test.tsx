// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { formatSeoulDate } from "./format-date";
import { OwnerArea } from "./OwnerArea";
import type { Order, OrderCommandResult } from "./owner-order-types";

const api = parse(readFileSync(resolve(process.cwd(), "../../api/openapi.yaml"), "utf8"));
const ex = (path: string, method = "get") =>
  api.paths[path][method].responses[200].content["application/json"].examples;
const reads = ex("/owner/orders/{orderId}");
const writes = ex("/owner/orders/{orderId}/overdue-decision", "post");
const profile = ex("/owner/me").mvp.value;
const traceId = "0123456789abcdef0123456789abcdef";
const json = (v: unknown, status = 200) => new Response(JSON.stringify(v), { status });
const error = (status: number, code: string, extra = {}) => json({ status, code, traceId, ...extra }, status);
const result = (name: string): OrderCommandResult => structuredClone(writes[name].value);
const id = result("waited").order.orderId;
const detail = `/owner/orders/${id}`;
const route = `${detail}/overdue-decision`;
const pickup = () => new Date(Date.now() + 86_400_000).toISOString();
function overdue(): Order {
  const o = result("cancelled").order;
  const pickupAt = pickup();
  return {
    ...o,
    status: "payment_overdue",
    cancelledAt: null,
    cancelKind: null,
    pickupAt,
    pickupDay: formatSeoulDate(pickupAt),
    details: o.details.map((d) => ({ ...d, pickupAt })),
    revision: "overdue",
    paymentRequests: o.paymentRequests,
  };
}
let order: Order;
let readError: Response | null;
let posts: { key: string | null; body: Record<string, unknown> }[];
let post: (n: number) => Response | Promise<Response>;
let readsCount: number;
beforeEach(() => {
  order = overdue();
  readError = null;
  posts = [];
  readsCount = 0;
  post = () => json(result("waited"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/owner/me") return json(profile);
      if (url.startsWith("/api/owner/tasks?"))
        return json({
          items: [
            {
              taskId: "11111111-1111-4111-8111-111111111111",
              kind: "payment_overdue",
              waitStatus: null,
              waitDueAt: null,
              order: { orderId: id, orderNo: order.orderNo },
              subject: { type: "order", id },
              summary: "결제 기한 지난 주문 결정",
              openedAt: "2026-11-13T03:00:00+09:00",
              closedAt: null,
            },
          ],
          nextCursor: null,
          alertChannelFriend: false,
        });
      if (url.startsWith("/api/owner/payment-requests/")) return json(order.paymentRequests[0]);
      if (url === `/api${route}` && init?.method === "POST") {
        posts.push({ key: new Headers(init.headers).get("Idempotency-Key"), body: JSON.parse(String(init.body)) });
        return post(posts.length);
      }
      if (url === `/api${detail}`) {
        readsCount++;
        return readError?.clone() ?? json(order);
      }
      return error(404, "not_found");
    }),
  );
});
afterEach(() => {
  cleanup();
  for (const node of document.querySelectorAll("[data-announcer]")) node.remove();
  vi.unstubAllGlobals();
});
function Location() {
  const location = useLocation();
  return <output>{location.pathname}</output>;
}
function LoginProbe() {
  const location = useLocation();
  return (
    <>
      <h1>로그인</h1>
      <output>{location.state?.returnTo}</output>
    </>
  );
}
function open(entry = route) {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Location />
      <Routes>
        <Route path="/owner/login" element={<LoginProbe />} />
        <Route path="/owner/*" element={<OwnerArea />} />
      </Routes>
    </MemoryRouter>,
  );
}
async function choose(decision = "wait") {
  await screen.findByText(/결제 기한.*지나 자리가 풀렸어요/);
  fireEvent.click(await screen.findByRole("button", { name: decision === "wait" ? "결제 기한 연장" : "주문 취소" }));
  return within(await screen.findByRole("dialog"));
}
async function submit(decision = "wait") {
  const dialog = await choose(decision);
  fireEvent.click(dialog.getByRole("button", { name: decision === "wait" ? "결제 기한 연장하기" : "주문 취소하기" }));
}
it("API-045 normal: 결제 안내와 자리 및 주문 요약, 두 결정 모두 확인 창", async () => {
  open();
  await screen.findByText(/결제 기한.*지나 자리가 풀렸어요/);
  expect(screen.getByText(/남은 자리 .*하루 최대/)).toBeTruthy();
  const cancel = await choose("cancel");
  expect(cancel.getByText(/손님에게 주문 취소 안내가 가요/)).toBeTruthy();
  fireEvent.click(cancel.getByRole("button", { name: "돌아가기" }));
  const wait = await choose();
  expect(wait.getByText(/손님에게.*결제 안내/)).toBeTruthy();
  fireEvent.click(wait.getByRole("button", { name: "돌아가기" }));
  expect(posts).toHaveLength(0);
});
it.each(["custom_requested", "confirmed", "changed", "remake", "custom_no_answer"])(
  "API-045 %s: stale",
  async (name) => {
    order = { ...structuredClone(reads[name].value), orderId: id };
    for (const p of order.paymentRequests) p.order.orderId = id;
    open();
    await screen.findByText("이미 처리됐어요");
    expect(screen.queryByRole("button", { name: "결제 기한 연장" })).toBeNull();
    expect(screen.queryByRole("button", { name: "주문 취소" })).toBeNull();
  },
);
it.each([
  [401, "unauthenticated", "로그인"],
  [404, "not_found", "찾을 수 없어요"],
  [500, "internal", "문제가 생겼어요. 다시 시도해 주세요"],
] as const)("API-045 %s", async (status, code, label) => {
  readError = error(status, code);
  open();
  await screen.findByText(label);
  if (status === 401) expect(screen.getByText(route, { selector: "output" })).toBeTruthy();
});
it.each([
  ["wait", "waited", "결제 기한을 연장했어요. 새 결제 안내를 보냈어요"],
  ["cancel", "cancelled", "취소했어요. 손님에게 알렸어요"],
])("API-047 %s", async (decision, example, label) => {
  post = () => json(result(example));
  open();
  await submit(decision);
  await screen.findByText(label, { selector: ".ui-banner__text" });
  expect(posts[0]?.body).toEqual({ baseRevision: "overdue", decision });
  expect(posts[0]?.key).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "주문 상세" }));
  await screen.findByRole("heading", { name: "주문 상세" });
});
it.each([
  [401, "unauthenticated", "로그인"],
  [404, "not_found", "찾을 수 없어요"],
  [422, "validation_failed", "입력한 내용을 확인해 주세요"],
  [422, "idempotency_key_reused", "다시 시도해 주세요"],
  [500, "internal", "문제가 생겼어요. 다시 시도해 주세요"],
] as const)("API-047 %s %s", async (status, code, label) => {
  post = () => {
    if (status === 401) readError = error(status, code);
    return error(
      status,
      code,
      code === "validation_failed" ? { errors: [{ field: "/decision", code: "not_allowed" }] } : {},
    );
  };
  open();
  await submit();
  if (status === 401 || status === 404) await screen.findByRole("heading", { name: label });
  else await screen.findByText(label, { selector: ".ui-banner__text" });
  if (status === 401) expect(screen.getByText(route, { selector: "output" })).toBeTruthy();
});
it.each([
  ["version_conflict", "그 사이 바뀌었어요. 지금 상태를 확인해 주세요"],
  ["already_decided", "이미 처리됐어요"],
  ["invalid_state", "지금 상태에서는 할 수 없어요"],
])("API-047 %s: 재조회", async (code, label) => {
  post = () => {
    order = code === "invalid_state" ? { ...order, pickupAt: "2026-01-01T00:00:00+09:00" } : result("cancelled").order;
    return error(409, code);
  };
  open();
  await submit();
  await screen.findByText(label);
  await waitFor(() => expect(readsCount).toBeGreaterThan(1));
  expect(screen.queryByRole("button", { name: "결제 기한 연장" })).toBeNull();
  if (code === "invalid_state") expect(await screen.findByRole("button", { name: "주문 취소" })).toBeTruthy();
});
it("API-047 confirmation_required: 세 가지 확인값을 모두 새 키로 전송", async () => {
  const confirm = ["overbooking", "closed_day", "past_cutoff"];
  post = (n) =>
    n === 1
      ? error(409, "confirmation_required", { confirm: confirm.map((kind) => ({ kind, day: order.pickupDay })) })
      : json(result("waited"));
  open();
  await submit();
  const dialog = within(await screen.findByRole("dialog", { name: "저장하기 전에 확인해 주세요" }));
  expect(dialog.getByText(/그날 남은 자리가 없어요. 추가로 받을까요\?/)).toBeTruthy();
  expect(dialog.getByText(/휴무일이에요. 이날로 정할까요\?/)).toBeTruthy();
  expect(dialog.getByText(/주문 마감이 지난 날이에요/)).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "추가로 받기" }));
  await screen.findByText(/결제 기한을 연장했어요/, { selector: ".ui-banner__text" });
  expect(posts[1]?.body).toEqual({ ...posts[0]?.body, confirm });
  expect(posts[1]?.key).not.toBe(posts[0]?.key);
});
it.each(["request_in_progress", "internal", "idempotency_key_reused"])("API-047 %s: 재시도 키", async (code) => {
  post = (n) =>
    n > 1
      ? json(result("waited"))
      : error(code === "internal" ? 500 : code === "request_in_progress" ? 409 : 422, code);
  open();
  await submit();
  if (code !== "request_in_progress") fireEvent.click(await screen.findByRole("button", { name: "다시 시도" }));
  await screen.findByText(/결제 기한을 연장했어요/, { selector: ".ui-banner__text" }, { timeout: 4000 });
  expect(posts).toHaveLength(2);
  expect(posts[1]?.body).toEqual(posts[0]?.body);
  if (code === "idempotency_key_reused") expect(posts[1]?.key).not.toBe(posts[0]?.key);
  else expect(posts[1]?.key).toBe(posts[0]?.key);
});
it("픽업 일시 경과는 취소만", async () => {
  order.pickupAt = "2026-01-01T00:00:00+09:00";
  open();
  await screen.findByText("연장할 수 없어요(픽업 일시 지남)");
  expect(screen.queryByRole("button", { name: "결제 기한 연장" })).toBeNull();
  expect(screen.getByRole("button", { name: "주문 취소" })).toBeTruthy();
});
it("기한 뒤 확인 요청은 입금 사실 확인 요청과 이관 결과를 안내", async () => {
  const p = order.paymentRequests[0];
  if (!p) throw new Error("결제 안내 예시 누락");
  p.status = "claimed";
  p.claimedAt = p.expiredAt;
  p.depositorName = "이하늘";
  open();
  await screen.findByText(/손님이 결제 기한 뒤에 입금했다고 알렸어요/);
  const dialog = await choose();
  expect(dialog.getByText(/새 결제 안내로 확인 요청을 이어가요/)).toBeTruthy();
});
it("이미 들어온 금액이 있으면 실패할 두 결정은 보이지 않음", async () => {
  const p = order.paymentRequests[0];
  if (!p) throw new Error("결제 안내 예시 누락");
  p.arrivedAmount = 75000;
  open();
  await screen.findByText("지금 상태에서는 할 수 없어요");
  expect(screen.queryByRole("button", { name: "결제 기한 연장" })).toBeNull();
  expect(screen.queryByRole("button", { name: "주문 취소" })).toBeNull();
});
it("새 금액 미확인 · 전달되지 않음 구분 및 연장 안내", async () => {
  const p = order.paymentRequests[0];
  if (!p) throw new Error("결제 안내 예시 누락");
  p.needsAmountConfirm = true;
  p.amountConfirmedAt = null;
  p.deliveredAt = null;
  open();
  await screen.findByText("손님 확인 기다림");
  expect(screen.getByText("아직 못 전함")).toBeTruthy();
  const renewed = result("waited");
  if (!renewed.paymentRequest) throw new Error("다시 낸 결제 안내 예시 누락");
  const nextPayment = {
    ...renewed.paymentRequest,
    needsAmountConfirm: true,
    amountConfirmedAt: null,
    amountDeclinedAt: null,
    deliveredAt: null,
  };
  renewed.paymentRequest = nextPayment;
  renewed.order.paymentRequests = renewed.order.paymentRequests.map((item) =>
    item.paymentRequestId === nextPayment.paymentRequestId ? nextPayment : item,
  );
  post = () => json(renewed);
  const dialog = await choose();
  expect(dialog.getByText(/새 금액 확인 카드/)).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "결제 기한 연장하기" }));
  await screen.findByText("결제 기한을 연장했어요. 손님이 새 금액을 확인하면 결제 안내가 가요", {
    selector: ".ui-banner__text",
  });
  expect(screen.queryByText("결제 기한을 연장했어요. 새 결제 안내를 보냈어요")).toBeNull();
});
it("주문 상세에서 진입하고 상위 주문 상세로 복귀", async () => {
  open(detail);
  fireEvent.click(await screen.findByRole("button", { name: "결제 기한 지난 주문" }));
  await screen.findByText(/결제 기한.*지나 자리가 풀렸어요/);
  fireEvent.click(screen.getByRole("link", { name: "뒤로" }));
  await screen.findByRole("heading", { name: "주문 상세" });
});
it("입금 대조에서 진입", async () => {
  open(`/owner/payment-requests/${order.paymentRequests[0]?.paymentRequestId}`);
  fireEvent.click(await screen.findByRole("link", { name: "결제 기한 지난 주문" }));
  await screen.findByText(/결제 기한.*지나 자리가 풀렸어요/);
  fireEvent.click(screen.getByRole("link", { name: "뒤로" }));
  await screen.findByRole("heading", { name: "주문 상세" });
  const backToPayment = await waitFor(() => {
    const link = screen
      .getAllByRole("link", { name: "입금 대조" })
      .find(
        (el) => el.getAttribute("href") === `/owner/payment-requests/${order.paymentRequests[0]?.paymentRequestId}`,
      );
    if (!link) throw new Error("결제 안내 링크 누락");
    return link;
  });
  fireEvent.click(backToPayment);
  await screen.findByRole("heading", { name: "입금 대조" });
});
it("할 일에서 진입", async () => {
  open("/owner");
  fireEvent.click((await screen.findAllByRole("link", { name: "결제 기한 지남" }))[0] as HTMLElement);
  await screen.findByText(/결제 기한.*지나 자리가 풀렸어요/);
  fireEvent.click(screen.getByRole("link", { name: "뒤로" }));
  await screen.findByRole("heading", { name: "주문 상세" });
  // 제목은 로딩 중에도 그려진다. 주문을 읽기 전에는 메뉴 이동도 막혀 있으므로 본문 액션까지 기다린다.
  await screen.findByRole("button", { name: "상담 대화 보기" });
  const home = (await screen.findAllByRole("link", { name: "할 일" }))[0];
  if (!home) throw new Error("할 일 메뉴 누락");
  fireEvent.click(home);
  await screen.findByRole("heading", { name: "할 일" });
});

it("자동 취소 이후 invalid_state는 이미 처리된 주문 안내만 보임", async () => {
  post = () => {
    order = result("cancelled").order;
    return error(409, "invalid_state");
  };
  open();
  await submit();
  await screen.findByText("이미 처리됐어요");
  expect(screen.queryByRole("button", { name: "주문 취소" })).toBeNull();
});
it("기한 뒤 확인 요청을 취소할 때 입금 대조는 남음을 안내", async () => {
  const p = order.paymentRequests[0];
  if (!p) throw new Error("결제 안내 예시 누락");
  p.status = "claimed";
  p.claimedAt = p.expiredAt;
  p.depositorName = "이하늘";
  open();
  const dialog = await choose("cancel");
  expect(dialog.getByText(/들어온 입금 대조는 남아요/)).toBeTruthy();
});
it("확인 창 돌아가기는 명령 한 번 이후 새 확인을 보내지 않음", async () => {
  post = () => error(409, "confirmation_required", { confirm: [{ kind: "overbooking", day: order.pickupDay }] });
  open();
  await submit();
  const dialog = within(await screen.findByRole("dialog", { name: "저장하기 전에 확인해 주세요" }));
  fireEvent.click(dialog.getByRole("button", { name: "돌아가기" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(posts).toHaveLength(1);
  expect(screen.getByRole("button", { name: "결제 기한 연장" })).not.toHaveProperty("disabled", true);
});
it("서버가 invalid_state로 거절한 동일한 revision에는 연장 버튼을 다시 내지 않음", async () => {
  post = () => error(409, "invalid_state");
  open();
  await submit();
  await screen.findByText("지금 상태에서는 할 수 없어요");
  expect(screen.queryByRole("button", { name: "결제 기한 연장" })).toBeNull();
  expect(screen.getByRole("button", { name: "주문 취소" })).toBeTruthy();
});
it("API-047 응답이 다른 주문이면 성공 처리하지 않음", async () => {
  post = () => {
    const res = result("waited");
    res.order.orderId = "11111111-1111-4111-8111-111111111111";
    return json(res);
  };
  open();
  await submit();
  await screen.findByText("문제가 생겼어요. 다시 시도해 주세요", { selector: ".ui-banner__text" });
  expect(screen.queryByText(/결제 기한을 연장했어요/)).toBeNull();
});

it("만료 실행 시각과 결제 기한을 구분하고 기한 전 미처리 확인은 상한을 표시", async () => {
  const p = order.paymentRequests[0];
  if (!p) throw new Error("결제 안내 예시 누락");
  p.claimedAt = "2026-11-13T02:00:00+09:00";
  p.expiredAt = "2026-11-18T18:05:00+09:00";
  p.depositorName = "이하늘";
  open();
  await screen.findByText("결제 기한 11월 18일 18:00에 지나 자리가 풀렸어요");
  expect(screen.getByRole("button", { name: "결제 기한 연장" })).toBeTruthy();
});
