// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { OwnerArea } from "./OwnerArea";

const api = parse(readFileSync(resolve(process.cwd(), "../../api/openapi.yaml"), "utf8"));
const examples = (path: string, method = "get", status = 200) =>
  api.paths[path][method].responses[status].content["application/json"].examples;
const profile = examples("/owner/me").mvp.value;
const previews = examples("/owner/orders/{orderId}/refund-preview");
const decisions = examples("/owner/orders/{orderId}/refunds", "post", 201);
const details = examples("/owner/refunds/{refundId}");
const sends = examples("/owner/refunds/{refundId}/sent", "post");
const id = previews.customer_cancel.value.order.orderId;
const refundId = details.decided.value.refundId;
const route = `/owner/orders/${id}/refund-decision?cause=customer_cancel`;
const refundRoute = `/owner/refunds/${refundId}`;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const error = (status: number, code: string, extra = {}) =>
  json({ status, code, traceId: "0123456789abcdef0123456789abcdef", ...extra }, status);
let preview: typeof previews.customer_cancel.value;
let order: typeof preview;
let detail: typeof details.decided.value;
let getOrder: () => Response;
let getPreview: () => Response;
let getRefund: () => Response;
let post: () => Response | Promise<Response>;
let posts: { body: Record<string, unknown>; key: string | null }[];
let orderReads: number;
let taskCount: number;
beforeEach(() => {
  preview = structuredClone(previews.customer_cancel.value);
  order = structuredClone(examples("/owner/orders/{orderId}").confirmed.value);
  order.status = "cancelled";
  order.cancelKind = "customer";
  order.cancelledAt = preview.basis.cancelledAt;
  order.refunds = [];
  detail = structuredClone(details.with_account.value);
  posts = [];
  orderReads = 0;
  taskCount = 1;
  getOrder = () => json(order);
  getPreview = () => json(preview);
  getRefund = () => json(detail);
  post = () => json(decisions.deferred_notice.value, 201);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/owner/me") return json(profile);
      if (init?.method === "POST") {
        posts.push({ body: JSON.parse(String(init.body)), key: new Headers(init.headers).get("Idempotency-Key") });
        return post();
      }
      if (url.startsWith("/api/owner/tasks?"))
        return json({
          items: Array.from({ length: taskCount }, (_, i) => ({
            taskId: `11111111-1111-4111-8111-11111111111${i}`,
            kind: "refund_decision",
            waitStatus: "waiting",
            waitDueAt: null,
            order: { orderId: order.orderId, orderNo: order.orderNo },
            subject: { type: "order", id: order.orderId },
            refundTarget: {
              cause: preview.cause,
              paymentRequestId: ["over_received", "paid_after_cancel"].includes(preview.cause) ? paymentId : null,
              changeRequestId: preview.cause === "change_reduced" ? paymentId : null,
            },
            summary: "환불 결정",
            openedAt: "2026-11-13T03:00:00+09:00",
            closedAt: null,
          })),
          nextCursor: null,
          alertChannelFriend: false,
        });
      if (url.includes("/refund-preview?")) return getPreview();
      if (url === `/api/owner/refunds/${refundId}`) return getRefund();
      if (url.startsWith("/api/owner/orders/")) {
        orderReads++;
        return getOrder();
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
  const l = useLocation();
  return <output>{l.pathname + l.search}</output>;
}
function Login() {
  const l = useLocation();
  return (
    <>
      <h1>로그인</h1>
      <output>{l.state?.returnTo}</output>
    </>
  );
}
function open(path = route) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Location />
      <Routes>
        <Route path="/owner/login" element={<Login />} />
        <Route path="/owner/*" element={<OwnerArea />} />
      </Routes>
    </MemoryRouter>,
  );
}
async function readyDecision() {
  await waitFor(() =>
    expect((screen.getByRole("button", { name: "환불 결정" }) as HTMLButtonElement).disabled).toBe(false),
  );
  return screen.getByRole("button", { name: "환불 결정" });
}
async function confirmDecision() {
  fireEvent.click(await readyDecision());
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText("손님에게 환불 금액 안내가 가요")).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "환불 결정" }));
}
async function confirmSent() {
  fireEvent.click(await screen.findByRole("button", { name: "보냄" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "보냄" }));
}
it("정상 계산값·근거와 확인 창, 049 revision", async () => {
  open();
  await screen.findByText("환불 계산값 31,000원");
  expect(orderReads).toBe(0);
  expect(screen.getByText(/바탕 36,000원에서 수수료 5,000원/)).toBeTruthy();
  expect(screen.queryByLabelText("환불 없음")).toBeNull();
  await confirmDecision();
  await waitFor(() => expect(posts.length).toBe(1));
  expect(posts[0]?.body).toEqual({
    baseRevision: preview.revision,
    cause: "customer_cancel",
    decision: "partial",
    amount: 31000,
  });
  await screen.findByText(refundRoute, { selector: "output" }, { timeout: 3000 });
});
it("결정의 version_conflict는 새 계산값과 기존 입력을 보존", async () => {
  post = () => {
    preview = { ...preview, revision: "new", calculatedAmount: 32000, minAmount: 32000 };
    return error(409, "version_conflict");
  };
  open();
  fireEvent.change(await screen.findByLabelText("일부 환불 금액"), { target: { value: "35000" } });
  fireEvent.change(screen.getByLabelText("사유"), { target: { value: "직접 확인한 사유" } });
  await confirmDecision();
  await screen.findByText("그 사이 바뀌었어요. 지금 상태를 확인해 주세요", { selector: ".ui-banner__text" });
  await screen.findByText("환불 계산값 32,000원");
  expect((screen.getByLabelText("일부 환불 금액") as HTMLInputElement).value).toBe("35000");
  expect((screen.getByLabelText("사유") as HTMLTextAreaElement).value).toBe("직접 확인한 사유");
});
it.each([
  [401, "unauthenticated", "로그인"],
  [404, "not_found", "찾을 수 없어요"],
  [422, "validation_failed", "입력한 내용을 확인해 주세요"],
  [500, "internal", "문제가 생겼어요. 다시 시도해 주세요"],
] as const)("049 %s", async (status, code, label) => {
  getPreview = () => error(status, code);
  open();
  await screen.findByText(label);
});
it("060 계좌는 이 화면만, 보냄 확인 뒤 읽기 전용", async () => {
  post = () => {
    detail = structuredClone(details.sent.value);
    return json(sends.sent_deferred.value);
  };
  open(refundRoute);
  await screen.findByDisplayValue(detail.refundAccount.accountNumber);
  fireEvent.click(screen.getByLabelText("계좌 이체"));
  await confirmSent();
  await screen.findByText(/안내는 다음 대화 때 전해요/, { selector: ".ui-banner__text" });
  expect(posts[0]?.body).toEqual({ baseRevision: details.with_account.value.revision, method: "bank_transfer" });
  expect(screen.queryByRole("button", { name: "보냄" })).toBeNull();
});
it("060 계좌 없음: 카드 결제 취소는 계좌 없이 가능", async () => {
  detail = structuredClone(details.decided.value);
  post = () =>
    json({ ...sends.sent.value, refund: { ...sends.sent.value.refund, method: "card_cancel", refundAccount: null } });
  open(refundRoute);
  await screen.findByText("상담에서 계좌를 받는 중이에요");
  fireEvent.click(screen.getByLabelText("카드 결제 취소"));
  await confirmSent();
  await screen.findByText("보냄을 남겼어요. 손님에게 환불 안내를 보냈어요", { selector: ".ui-banner__text" });
  expect(posts[0]?.body).toEqual({ baseRevision: detail.revision, method: "card_cancel" });
});
it("060 이미 보낸 환불은 다시 열어도 읽기 전용", async () => {
  detail = structuredClone(details.sent.value);
  open(refundRoute);
  await screen.findByText("보낸 시각");
  expect(screen.queryByRole("button", { name: "보냄" })).toBeNull();
});

const bannerText = (text: string | RegExp) => screen.findByText(text, { selector: ".ui-banner__text" });
const paymentId = "319cfb99-4f34-5128-b1ed-e1197c6449b3";
it.each(["customer_cancel", "shop_cancel", "over_received", "over_received_again", "after_start", "remake_cancel"])(
  "049 정상 응답 %s",
  async (name) => {
    preview = structuredClone(previews[name].value);
    let path = `/owner/orders/${id}/refund-decision?cause=${preview.cause}`;
    if (preview.cause === "over_received") path += `&paymentRequestId=${paymentId}`;
    if (name === "remake_cancel") {
      const remake = preview.basis.remakeOrder;
      order.orderId = remake.orderId;
      order.orderNo = remake.orderNo;
      order.remakeOf = preview.order;
      order.paymentRequests = [];
      path = `/owner/orders/${remake.orderId}/refund-decision?cause=customer_cancel`;
    }
    open(path);
    await screen.findByText(`환불 계산값 ${preview.calculatedAmount.toLocaleString("ko-KR")}원`);
    if (name === "remake_cancel") expect(screen.getByText(/재제작 주문 R2D5T7의 취소예요/)).toBeTruthy();
    if (name === "over_received_again") expect(screen.getByText(/앞 환불이 셈한 1,000원/)).toBeTruthy();
  },
);
it("감액 변경은 전액 선택을 보이지 않고 차액의 계산값 이상만 확정", async () => {
  preview = { ...preview, cause: "change_reduced", calculatedAmount: 1000, minAmount: 1000 };
  open(`/owner/orders/${id}/refund-decision?cause=change_reduced&changeRequestId=${paymentId}`);
  const amount = await screen.findByLabelText("차액 돌려주기 금액");
  expect(screen.queryByLabelText(/전액 환불/)).toBeNull();
  fireEvent.change(amount, { target: { value: "999" } });
  expect((screen.getByRole("button", { name: "환불 결정" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(amount, { target: { value: "1000" } });
  post = () =>
    json(
      {
        ...decisions.decided.value,
        refund: { ...decisions.decided.value.refund, cause: "change_reduced", amount: 1000, calculatedAmount: 1000 },
      },
      201,
    );
  await confirmDecision();
  await bannerText(/환불을 정했어요/);
  expect(posts[0]?.body).toMatchObject({
    cause: "change_reduced",
    changeRequestId: paymentId,
    amount: 1000,
    decision: "partial",
  });
});
it("0원 환불 없음은 송금 없이 주문 상세", async () => {
  preview = { ...preview, calculatedAmount: 0, minAmount: 0 };
  post = () =>
    json(
      {
        ...decisions.decided.value,
        customerNotice: "none",
        refund: { ...decisions.decided.value.refund, amount: 0, calculatedAmount: 0, decision: "none" },
      },
      201,
    );
  open();
  await screen.findByLabelText("환불 없음");
  await confirmDecision();
  await bannerText("환불 없이 취소를 남겼어요");
  expect(posts[0]?.body).toMatchObject({ decision: "none", amount: 0 });
  expect(screen.queryByRole("link", { name: "환불 송금" })).toBeNull();
  expect(screen.getByRole("link", { name: "주문 상세" })).toBeTruthy();
});
it("확인 창을 닫으면 POST 없음", async () => {
  open();
  fireEvent.click(await readyDecision());
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "돌아가기" }));
  expect(posts).toHaveLength(0);
});
it("049에 revision이 없는 예전 계산값에는 다른 조회의 번호를 붙이지 않고 동작을 막음", async () => {
  delete preview.revision;
  open();
  await bannerText("그 사이 바뀌었어요. 지금 상태를 확인해 주세요");
  expect(orderReads).toBe(0);
  expect((screen.getByRole("button", { name: "환불 결정" }) as HTMLButtonElement).disabled).toBe(true);
});
it("045와 무관하게 049의 계산값과 revision을 한 쌍으로 사용", async () => {
  preview.revision = "new";
  order.revision = "old";
  open();
  await screen.findByText("환불 계산값 31,000원");
  expect(orderReads).toBe(0);
  await confirmDecision();
  expect(posts[0]?.body.baseRevision).toBe("new");
});
it("주문 상세는 원인 있는 열린 취소 업무의 경로를 연결", async () => {
  open(`/owner/orders/${id}`);
  const button = await screen.findByRole("button", { name: "환불 정하기" });
  fireEvent.click(button);
  await screen.findByText("환불 계산값 31,000원");
});
it("원인이 여러 업무로 모호하면 할 일의 일반 경로에서 결정하지 않음", async () => {
  taskCount = 2;
  open(`/owner/orders/${id}/refund-decision`);
  await bannerText("지금 상태에서는 할 수 없어요");
  expect(screen.queryByRole("button", { name: "환불 결정" })).toBeNull();
});
it.each([0, 1, 2])("050 already_decided 정확한 ID와 동일 원인 요약 %s건", async (count) => {
  post = () => {
    const f = decisions.decided.value.refund;
    order.refunds = Array.from({ length: count }, (_, i) => ({
      ...f,
      cancelledOrderId: id,
      refundId: i === 0 ? refundId : paymentId,
    }));
    return error(409, "already_decided", { refundId });
  };
  open();
  await confirmDecision();
  await bannerText("이미 처리됐어요");
  if (count > 0)
    expect((await screen.findByRole("link", { name: "환불 송금" })).getAttribute("href")).toBe(refundRoute);
  else expect(screen.getByRole("link", { name: "주문 상세" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "환불 결정" })).toBeNull();
});
it.each([
  [401, "unauthenticated", "로그인"],
  [404, "not_found", "찾을 수 없어요"],
  [409, "invalid_state", "지금 상태에서는 할 수 없어요"],
  [422, "validation_failed", "입력한 내용을 확인해 주세요"],
] as const)("050 %s %s", async (status, code, label) => {
  post = () =>
    error(
      status,
      code,
      code === "validation_failed" ? { errors: [{ field: "/amount", code: "below_calculated" }] } : {},
    );
  open();
  await confirmDecision();
  if (status === 404 || status === 401) await screen.findByText(label, { selector: status === 401 ? "h1" : "h2" });
  else await bannerText(label);
  if (status === 422) expect((screen.getByLabelText("일부 환불 금액") as HTMLInputElement).value).toBe("31000");
});
it.each(["decided", "deferred_notice"])("050 201 %s", async (name) => {
  post = () => json(decisions[name].value, 201);
  open();
  await confirmDecision();
  await bannerText(/환불을 정했어요/);
});
it.each([500, 422, 409])("050 재시도 %s", async (status) => {
  post = () =>
    posts.length === 1
      ? error(status, status === 500 ? "internal" : status === 422 ? "idempotency_key_reused" : "request_in_progress")
      : json(decisions.decided.value, 201);
  open();
  await confirmDecision();
  if (status !== 409) fireEvent.click(await screen.findByRole("button", { name: "다시 시도" }));
  await waitFor(() => expect(posts).toHaveLength(2), { timeout: 2500 });
  expect(posts[1]?.body).toEqual(posts[0]?.body);
  if (status === 422) expect(posts[1]?.key).not.toBe(posts[0]?.key);
  else expect(posts[1]?.key).toBe(posts[0]?.key);
});
it.each([
  [401, "unauthenticated", "로그인"],
  [404, "not_found", "찾을 수 없어요"],
  [500, "internal", "문제가 생겼어요. 다시 시도해 주세요"],
] as const)("060 %s %s", async (status, code, label) => {
  getRefund = () => error(status, code);
  open(refundRoute);
  await screen.findByText(label);
});
it.each(["sent", "sent_deferred", "unchanged"])("061 200 %s", async (name) => {
  post = () => json(sends[name].value);
  open(refundRoute);
  fireEvent.click(await screen.findByLabelText("계좌 이체"));
  await confirmSent();
  await bannerText(name === "unchanged" ? "이미 보냄으로 남긴 환불이에요" : /보냄을 남겼어요/);
});
it.each([
  [401, "unauthenticated", "로그인"],
  [404, "not_found", "찾을 수 없어요"],
  [409, "invalid_state", "지금 상태에서는 할 수 없어요"],
  [422, "validation_failed", "입력한 내용을 확인해 주세요"],
] as const)("061 %s %s", async (status, code, label) => {
  post = () =>
    error(
      status,
      code,
      code === "validation_failed" ? { errors: [{ field: "/refundAccount", code: "required" }] } : {},
    );
  open(refundRoute);
  fireEvent.click(await screen.findByLabelText("계좌 이체"));
  await confirmSent();
  if (status === 404 || status === 401) await screen.findByText(label, { selector: status === 401 ? "h1" : "h2" });
  else await bannerText(label);
});
it.each([500, 422, 409])("061 재시도 %s", async (status) => {
  post = () =>
    posts.length === 1
      ? error(status, status === 500 ? "internal" : status === 422 ? "idempotency_key_reused" : "request_in_progress")
      : json(sends.sent.value);
  open(refundRoute);
  fireEvent.click(await screen.findByLabelText("계좌 이체"));
  await confirmSent();
  if (status !== 409) fireEvent.click(await screen.findByRole("button", { name: "다시 시도" }));
  await waitFor(() => expect(posts).toHaveLength(2), { timeout: 2500 });
  expect(posts[1]?.body).toEqual(posts[0]?.body);
  if (status === 422) expect(posts[1]?.key).not.toBe(posts[0]?.key);
  else expect(posts[1]?.key).toBe(posts[0]?.key);
});
it("061 version_conflict: 새 계좌를 읽되 직접 적은 값을 덮지 않고 재확인", async () => {
  detail = structuredClone(details.decided.value);
  post = () => {
    detail = structuredClone(details.with_account.value);
    return error(409, "version_conflict");
  };
  open(refundRoute);
  fireEvent.click(await screen.findByRole("button", { name: "내가 아는 계좌 넣기" }));
  fireEvent.change(screen.getByLabelText("은행"), { target: { value: "별빛은행" } });
  fireEvent.change(screen.getByLabelText("계좌번호"), { target: { value: "999-111-2222" } });
  fireEvent.change(screen.getByLabelText("예금주"), { target: { value: "가상 예금주" } });
  await confirmSent();
  await bannerText("그 사이 바뀌었어요. 지금 상태를 확인해 주세요");
  await screen.findByDisplayValue(detail.refundAccount.accountNumber);
  expect(screen.getByDisplayValue("999-111-2222")).toBeTruthy();
  expect(screen.getByDisplayValue("가상 예금주")).toBeTruthy();
  expect(posts[0]?.body).toMatchObject({
    refundAccount: { bankName: "별빛은행", accountNumber: "999-111-2222", holderName: "가상 예금주" },
  });
  expect(window.sessionStorage.getItem("siljang.owner.returnTo") ?? "").not.toContain("999-111-2222");
});
it("계좌 원래 값 복사 실패 시 선택 및 안내, 명령 응답 계좌를 노출하지 않음", async () => {
  Object.defineProperty(navigator, "clipboard", {
    configurable: true,
    value: {
      writeText: vi.fn(async () => {
        throw Error("blocked");
      }),
    },
  });
  open(refundRoute);
  const input = await screen.findByDisplayValue(detail.refundAccount.accountNumber);
  fireEvent.click(screen.getByRole("button", { name: "계좌번호 복사" }));
  await screen.findByText("길게 눌러 복사해 주세요");
  expect(document.activeElement).toBe(input);
  fireEvent.click(screen.getByLabelText("계좌 이체"));
  post = () => json(sends.sent.value);
  await confirmSent();
  await bannerText(/보냄을 남겼어요/);
  expect(screen.queryByDisplayValue(detail.refundAccount.accountNumber)).toBeNull();
});

it("사유나 계좌를 주소/로그인 복귀 주소로 받을 수 없음", async () => {
  open(`${refundRoute}?accountNumber=111-222-3333`);
  await screen.findByText("찾을 수 없어요");
  expect(screen.queryByRole("button", { name: "보냄" })).toBeNull();
  expect(posts).toHaveLength(0);
});
it("보낸 계좌는 화면을 떠나면 보이지 않음", async () => {
  open(refundRoute);
  await screen.findByDisplayValue(detail.refundAccount.accountNumber);
  fireEvent.click(screen.getAllByRole("link", { name: "주문" })[0] as HTMLElement);
  await waitFor(() => expect(screen.queryByDisplayValue(detail.refundAccount.accountNumber)).toBeNull());
  expect(window.localStorage.getItem("siljang.owner.returnTo") ?? "").not.toContain(detail.refundAccount.accountNumber);
});
it("열린 환불 업무가 둘 이상이면 주문 상세에서도 버튼 없음", async () => {
  taskCount = 2;
  open(`/owner/orders/${id}`);
  await screen.findByText("상담 대화 보기");
  await waitFor(() =>
    expect(vi.mocked(fetch).mock.calls.some((c) => String(c[0]).startsWith("/api/owner/tasks?"))).toBe(true),
  );
  expect(screen.queryByRole("button", { name: "환불 정하기" })).toBeNull();
});

it("계산값보다 높은 전액은 사유 없이 결정할 수 없음", async () => {
  open();
  await screen.findByText("환불 계산값 31,000원");
  fireEvent.click(screen.getByRole("radio", { name: /전액 환불/ }));
  expect((screen.getByRole("button", { name: "환불 결정" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("사유"), { target: { value: "추가 환불 사유" } });
  post = () =>
    json(
      {
        ...decisions.decided.value,
        refund: {
          ...decisions.decided.value.refund,
          amount: 36000,
          decision: "full",
          overrideReason: "추가 환불 사유",
        },
      },
      201,
    );
  await confirmDecision();
  await bannerText(/환불을 정했어요/);
  expect(posts[0]?.body).toMatchObject({ decision: "full", amount: 36000, overrideReason: "추가 환불 사유" });
});
it("다른 주문의 미리보기는 거부", async () => {
  preview.order.orderId = paymentId;
  open();
  await screen.findByText("문제가 생겼어요. 다시 시도해 주세요");
  expect(screen.queryByRole("button", { name: "환불 결정" })).toBeNull();
});
it("다른 환불의 계좌 응답은 표시하지 않음", async () => {
  detail.refundId = paymentId;
  open(refundRoute);
  await screen.findByText("문제가 생겼어요. 다시 시도해 주세요");
  expect(screen.queryByDisplayValue(detail.refundAccount.accountNumber)).toBeNull();
});

it("같은 가게 재확인에서 화면 입력을 유지하고 새 revision을 표시", async () => {
  open();
  fireEvent.change(await screen.findByLabelText("일부 환불 금액"), { target: { value: "35000" } });
  fireEvent.change(screen.getByLabelText("사유"), { target: { value: "검토 내용" } });
  preview.revision = "after-return";
  preview.calculatedAmount = 32000;
  preview.minAmount = 32000;
  fireEvent(document, new Event("visibilitychange"));
  await screen.findByText("환불 계산값 32,000원");
  await bannerText("그 사이 바뀌었어요. 지금 상태를 확인해 주세요");
  expect(screen.getByDisplayValue("35000")).toBeTruthy();
  expect(screen.getByDisplayValue("검토 내용")).toBeTruthy();
});

it("050 과거 재응답에 refundId가 없으면 같은 원인 환불 한 건도 추측하지 않는다", async () => {
  post = () => {
    order.refunds = [{ ...decisions.decided.value.refund, refundId, cancelledOrderId: id }];
    return error(409, "already_decided");
  };
  open();
  await confirmDecision();
  await bannerText("이미 처리됐어요");
  expect(screen.getByRole("link", { name: "주문 상세" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "환불 송금" })).toBeNull();
});
