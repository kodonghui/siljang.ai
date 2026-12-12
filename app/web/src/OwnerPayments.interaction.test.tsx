// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
let preview: Response;
let tasks: Response;
let calls: { body: Record<string, unknown>; key: string | null }[];
let hold: Promise<void> | null;
function refundTask(p: typeof claimed, cause: string) {
  return json({
    items: [
      {
        taskId: "11111111-1111-4111-8111-111111111111",
        kind: "refund_decision",
        order: p.order,
        subject: { type: "order", id: p.order.orderId },
        refundTarget: { cause, paymentRequestId: p.paymentRequestId, changeRequestId: null },
        waitStatus: "waiting",
        waitDueAt: null,
        openedAt: "2026-11-13T03:00:00+09:00",
        closedAt: null,
        summary: "환불 결정",
      },
    ],
    nextCursor: null,
    alertChannelFriend: false,
  });
}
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
  preview = problem(404, "not_found");
  tasks = json({ items: [], nextCursor: null, alertChannelFriend: false });
  calls = [];
  hold = null;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/owner/me") return json(profile);
      if (url.includes("/refund-preview?")) return preview.clone();
      if (url.startsWith("/api/owner/orders/")) return order.clone();
      if (url.startsWith("/api/owner/tasks?")) return tasks.clone();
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
  const link = (await screen.findAllByRole("link", { name: new RegExp(claimed.order.orderNo) }))[0];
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

it("전체 탭 커서 페이지의 순서와 기존 행을 보존하고 실패한 페이지를 다시 읽는다", async () => {
  const openPayment = detail.awaiting_amount_confirm.value;
  read = json({ items: [openPayment], nextCursor: "next_page" });
  open(`${path}?status=all`);
  await screen.findAllByText(openPayment.order.orderNo);
  read = problem(500, "internal");
  fireEvent.click(screen.getByRole("button", { name: "더 보기" }));
  await screen.findAllByText("문제가 생겼어요. 다시 시도해 주세요");
  expect(screen.getAllByText(openPayment.order.orderNo).length).toBeGreaterThan(0);
  read = json({ items: [claimed], nextCursor: null });
  fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
  await screen.findAllByText(claimed.order.orderNo);
  const rows = document.querySelectorAll(".ui-list__table tbody tr");
  expect(rows[0]?.textContent).toContain(openPayment.order.orderNo);
  expect(rows[1]?.textContent).toContain(claimed.order.orderNo);
  expect(vi.mocked(fetch).mock.calls.filter(([url]) => String(url).includes("cursor=next_page"))).toHaveLength(2);
});
it("틀린 주소를 처음부터 보기로 복구한다", async () => {
  read = json(list.empty.value);
  open(`${path}?limit=0`);
  await screen.findByText("입력한 내용을 확인해 주세요");
  fireEvent.click(screen.getByRole("button", { name: "처음부터 보기" }));
  await screen.findByText("대조할 결제 안내가 없어요");
});
it.each([
  ["claimed", "입금됨"],
  ["mismatch", "대조 완료"],
  ["expired", "결제 기한이 지나 자리가 풀린 안내예요"],
  ["awaiting_amount_confirm", "손님 확인 기다림"],
])("상세 조회 200 %s", async (name, label) => {
  const fixture = detail[String(name)].value;
  read = json(fixture);
  open(`${path}/${fixture.paymentRequestId}`);
  expect((await screen.findAllByText(String(label))).length).toBeGreaterThan(0);
  if (name === "expired") {
    expect(screen.queryByRole("button", { name: "입금됨" })).toBeNull();
    expect(screen.getByRole("link", { name: "결제 기한 지난 주문" }).getAttribute("href")).toBe(
      `/owner/orders/${fixture.order.orderId}/overdue-decision`,
    );
  }
});
it.each([
  [401, "unauthenticated", "로그인"],
  [404, "not_found", "찾을 수 없어요"],
  [500, "internal", "문제가 생겼어요. 다시 시도해 주세요"],
])("상세 조회 오류 %s", async (status, code, label) => {
  read = problem(Number(status), String(code));
  open();
  expect((await screen.findAllByText(String(label))).length).toBeGreaterThan(0);
});
it.each([
  [401, "unauthenticated", "로그인"],
  [404, "not_found", "찾을 수 없어요"],
])("명령 응답 %s에서 데이터 숨김", async (status, code, label) => {
  open();
  fireEvent.click(await screen.findByRole("button", { name: "입금됨" }));
  write = problem(Number(status), String(code));
  fireEvent.click(screen.getByRole("dialog").querySelector("button:last-child") as HTMLButtonElement);
  expect((await screen.findAllByText(String(label))).length).toBeGreaterThan(0);
  expect(screen.queryByText(claimed.depositorName)).toBeNull();
});
it("422 필드 오류에 입력 보존, 같은 키 다른 본문 응답은 새 키로 재전송", async () => {
  open();
  fireEvent.click(await screen.findByRole("button", { name: "금액 불일치" }));
  const field = screen.getByLabelText("들어온 금액") as HTMLInputElement;
  fireEvent.change(field, { target: { value: "31000" } });
  fireEvent.click(screen.getByRole("button", { name: "금액 불일치로 남기기" }));
  write = problem(422, "validation_failed", [{ field: "/mismatchAmount", code: "out_of_range" }]);
  fireEvent.click(screen.getByRole("dialog").querySelector("button:last-child") as HTMLButtonElement);
  await screen.findAllByText("입력한 내용을 확인해 주세요");
  expect(field.value).toBe("31000");
  expect(field.getAttribute("aria-invalid")).toBe("true");
  fireEvent.change(field, { target: { value: "30000" } });
  fireEvent.click(screen.getByRole("button", { name: "금액 불일치로 남기기" }));
  write = problem(422, "idempotency_key_reused");
  fireEvent.click(screen.getByRole("dialog").querySelector("button:last-child") as HTMLButtonElement);
  await screen.findAllByText("다시 시도해 주세요");
  write = json(command.mismatch.value);
  fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
  await screen.findAllByText("금액 불일치를 남겼어요. 결제 기한을 멈추고 자리를 지켜요");
  expect(calls[0]?.key).not.toBe(calls[1]?.key);
  expect(calls[1]?.key).not.toBe(calls[2]?.key);
  expect(calls[1]?.body).toEqual(calls[2]?.body);
});
it("처리 중 응답은 1초 뒤 같은 키로 재시도한다", async () => {
  open();
  fireEvent.click(await screen.findByRole("button", { name: "입금됨" }));
  write = problem(409, "request_in_progress");
  fireEvent.click(screen.getByRole("dialog").querySelector("button:last-child") as HTMLButtonElement);
  await screen.findByText("처리하고 있어요. 잠시 뒤 다시 확인해 주세요");
  write = json(command.confirmed.value);
  await waitFor(() => expect(calls.length).toBe(2), { timeout: 2000 });
  expect(calls[0]).toEqual(calls[1]);
  await screen.findAllByText("입금됨을 남겼어요. 주문이 확정됐어요");
});
it("대조 완료에 선택한 사유와 안내를 확인한다", async () => {
  read = json(detail.mismatch.value);
  open();
  fireEvent.click(await screen.findByRole("button", { name: "대조 완료" }));
  fireEvent.change(screen.getByLabelText("대조 완료 사유"), { target: { value: "shortfall_paid" } });
  fireEvent.click(screen.getByRole("button", { name: "대조 완료로 남기기" }));
  expect(screen.getByText("손님에게 주문 확정 안내가 가요")).toBeTruthy();
  fireEvent.click(screen.getByRole("dialog").querySelector("button:last-child") as HTMLButtonElement);
  await screen.findAllByText("입금됨을 남겼어요. 주문이 확정됐어요");
  expect(calls[0]?.body).toEqual({
    baseRevision: detail.mismatch.value.revision,
    result: "resolved",
    resolution: "shortfall_paid",
  });
});
it("확인된 안내에서 추가 입금과 결제 확인 취소를 구분한다", async () => {
  const paid = command.confirmed.value.paymentRequest;
  read = json(paid);
  open();
  fireEvent.click(await screen.findByRole("button", { name: "결제 확인 취소" }));
  fireEvent.change(screen.getByLabelText("결제 확인 취소 사유"), { target: { value: "다른 안내 확인" } });
  fireEvent.click(screen.getByRole("button", { name: "결제 확인 취소하기" }));
  expect(screen.getByText("손님에게 정정 안내가 가요")).toBeTruthy();
  write = json(command.voided.value);
  fireEvent.click(screen.getByRole("dialog").querySelector("button:last-child") as HTMLButtonElement);
  await screen.findAllByText("결제 확인을 취소했어요. 주문을 결제 기다림으로 되돌리고 손님에게 정정 안내를 보냈어요");
  expect(calls[0]?.body).toEqual({ baseRevision: paid.revision, result: "void", voidReason: "다른 안내 확인" });
});
it.each(["production", "overpaid", "unavailable"])("확인 취소가 불가능하면 %s 이유 및 버튼 막음", async (type) => {
  const paid = command.confirmed.value;
  read = json(
    type === "overpaid"
      ? { ...paid.paymentRequest, arrivedAmount: paid.paymentRequest.amount + 1 }
      : paid.paymentRequest,
  );
  if (type === "production")
    order = json({
      ...paid.order,
      production: { ...paid.order.production, productionStartedAt: paid.paymentRequest.paidAt },
    });
  if (type === "unavailable") order = problem(500, "internal");
  open();
  expect(((await screen.findByRole("button", { name: "결제 확인 취소" })) as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByRole("button", { name: "들어옴(금액)" })).toBeTruthy();
});
it("닫힌 안내에서 새 금액을 더하는 명령과 현재 revision을 사용한다", async () => {
  const arrived = command.arrived.value.paymentRequest;
  read = json(arrived);
  open();
  expect(await screen.findByRole("button", { name: "들어옴(금액)" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "미입금" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "들어옴(금액)" }));
  fireEvent.change(screen.getByLabelText("들어온 금액"), { target: { value: "36000" } });
  fireEvent.click(screen.getByRole("button", { name: "들어온 입금 남기기" }));
  write = json(command.arrived_again.value);
  fireEvent.click(screen.getByRole("dialog").querySelector("button:last-child") as HTMLButtonElement);
  await screen.findAllByText("들어온 입금을 남겼어요. 환불을 정해 주세요");
  // 취소 전에 확인 요청된 입금: 취소 환불/별도 환불의 원인을 응답에서 구별할 수 없다.
  expect(screen.queryByRole("link", { name: "환불 결정" })).toBeNull();
  expect(screen.getByRole("link", { name: "주문 상세" })).toBeTruthy();
  expect(screen.getByText("72,000원")).toBeTruthy();
  expect(calls[0]?.body).toEqual({ baseRevision: arrived.revision, result: "arrived", arrivedAmount: 36000 });
});
it("차액 결제는 대조 완료와 변경 닫기를 제공한다", async () => {
  const fixture = { ...detail.mismatch.value, kind: "difference" };
  read = json(fixture);
  open();
  expect(await screen.findByRole("link", { name: "주문 상세" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "대조 완료" })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "변경 닫기" }));
  expect(await screen.findByRole("dialog")).toBeTruthy();
  expect(screen.getByText(/원래 주문대로/)).toBeTruthy();
});

it("새 금액 확인 전에도 차액을 입금됨으로 결정하고 반영된 변경 요청으로 이동할 수 있다", async () => {
  const fixture = structuredClone(
    examples("/owner/change-requests/{changeRequestId}").awaiting_difference.value.differencePayment,
  );
  read = json(fixture);
  write = json(command.difference_applied.value);
  open(`${path}/${fixture.paymentRequestId}`);
  fireEvent.click(await screen.findByRole("button", { name: "입금됨" }));
  const dialog = await screen.findByRole("dialog");
  expect(screen.getByText(/손님이 새 금액에 동의한 것으로 남아요/)).toBeTruthy();
  fireEvent.click(dialog.querySelector("button:last-child") as HTMLButtonElement);
  await screen.findAllByText("차액을 확인해 변경을 반영했어요");
  const link = screen.getByRole("link", { name: "변경 요청 보기" });
  expect(link.getAttribute("href")).toBe(
    `/owner/change-requests/${command.difference_applied.value.changeRequest.changeRequestId}`,
  );
  expect(calls[0]?.body).toEqual({ result: "received", baseRevision: fixture.revision });
});

it("차액 불일치는 금액에 맞는 대조 완료 사유만 선택하고 변경 닫기 뒤 환불 결정으로 연결한다", async () => {
  const result = structuredClone(command.change_closed.value);
  const fixture = { ...result.paymentRequest, status: "mismatch", arrivedAmount: 1000, mismatchAmount: 1000 };
  read = json(fixture);
  write = json(result);
  open(`${path}/${fixture.paymentRequestId}`);
  fireEvent.click(await screen.findByRole("button", { name: "대조 완료" }));
  const select = screen.getByLabelText("대조 완료 사유");
  expect((within(select).getByRole("option", { name: "더 들어온 금액을 반환함" }) as HTMLOptionElement).disabled).toBe(
    true,
  );
  expect(
    (within(select).getByRole("option", { name: "모자란 금액이 마저 들어옴" }) as HTMLOptionElement).disabled,
  ).toBe(false);
  fireEvent.click(screen.getByRole("button", { name: "변경 닫기" }));
  const dialog = await screen.findByRole("dialog");
  tasks = refundTask(fixture, "over_received");
  fireEvent.click(dialog.querySelector("button:last-child") as HTMLButtonElement);
  expect((await screen.findAllByText("변경을 닫았어요. 들어온 금액은 환불을 정해 주세요")).length).toBeGreaterThan(0);
  expect(screen.getByRole("link", { name: "환불 결정" }).getAttribute("href")).toContain(
    `cause=over_received&paymentRequestId=${fixture.paymentRequestId}`,
  );
  expect(calls[0]?.body.result).toBe("close_change");
});

it.each(["open", "claimed"] as const)("차액 %s에서 허용된 입금 대조와 잘못된 불일치 금액을 막는다", async (status) => {
  const fixture = { ...detail.claimed.value, kind: "difference", status };
  read = json(fixture);
  open();
  expect(await screen.findByRole("button", { name: "입금됨" })).toBeTruthy();
  expect(Boolean(screen.queryByRole("button", { name: "미입금" }))).toBe(status === "claimed");
  fireEvent.click(screen.getByRole("button", { name: "금액 불일치" }));
  for (const value of ["0", String(fixture.amount)]) {
    fireEvent.change(screen.getByLabelText("들어온 금액"), { target: { value } });
    fireEvent.click(screen.getByRole("button", { name: "금액 불일치로 남기기" }));
    expect(screen.getByLabelText("들어온 금액").getAttribute("aria-invalid")).toBe("true");
    expect(calls).toHaveLength(0);
  }
});

it("기한 지난 안내에서 실제 들어온 입금 대조 할 일이 있는지 확인해 미입금 또는 들어옴을 고른다", async () => {
  const fixture = detail.expired.value;
  tasks = json(examples("/owner/tasks").open_tasks.value);
  read = json(fixture);
  open(`${path}/${fixture.paymentRequestId}`);
  fireEvent.click(await screen.findByRole("button", { name: "미입금" }));
  expect(screen.getByRole("button", { name: "들어옴(금액)" })).toBeTruthy();
  write = json({
    ...command.arrived.value,
    paymentRequest: fixture,
    order: { ...command.arrived.value.order, orderId: fixture.order.orderId },
  });
  // 이 테스트에서는 명령 전송까지만 살핀다. 취소된 안내의 200 완료 계약은 개별 예시에서 검사한다.
  fireEvent.click(screen.getByRole("dialog").querySelector("button:last-child") as HTMLButtonElement);
  await waitFor(() => expect(calls[0]?.body).toEqual({ baseRevision: fixture.revision, result: "not_received" }));
});
it("들어옴을 다시 남길 때 다음 revision과 새 요청 키를 사용한다", async () => {
  const first = command.arrived.value;
  const second = command.arrived_again.value;
  read = json(first.paymentRequest);
  write = json(second);
  open();
  fireEvent.click(await screen.findByRole("button", { name: "들어옴(금액)" }));
  fireEvent.change(screen.getByLabelText("들어온 금액"), { target: { value: "36000" } });
  fireEvent.click(screen.getByRole("button", { name: "들어온 입금 남기기" }));
  fireEvent.click(screen.getByRole("dialog").querySelector("button:last-child") as HTMLButtonElement);
  await screen.findAllByText("들어온 입금을 남겼어요. 환불을 정해 주세요");
  read = json(second.paymentRequest);
  fireEvent.click(screen.getByRole("button", { name: "다시 대조하기" }));
  fireEvent.click(await screen.findByRole("button", { name: "들어옴(금액)" }));
  fireEvent.change(screen.getByLabelText("들어온 금액"), { target: { value: "1000" } });
  fireEvent.click(screen.getByRole("button", { name: "들어온 입금 남기기" }));
  write = json({ ...second, paymentRequest: { ...second.paymentRequest, arrivedAmount: 73000, revision: "next" } });
  fireEvent.click(screen.getByRole("dialog").querySelector("button:last-child") as HTMLButtonElement);
  await screen.findByText("73,000원");
  expect(calls[1]?.body).toEqual({
    baseRevision: second.paymentRequest.revision,
    result: "arrived",
    arrivedAmount: 1000,
  });
  expect(calls[0]?.key).not.toBe(calls[1]?.key);
});

it("취소와 경합한 입금됨 계약 응답은 주문 확정이 아니라 환불 결정 경로를 보인다", async () => {
  open();
  fireEvent.click(await screen.findByRole("button", { name: "입금됨" }));
  write = json(command.paid_after_cancel.value);
  tasks = refundTask(command.paid_after_cancel.value.paymentRequest, "paid_after_cancel");
  fireEvent.click(screen.getByRole("dialog").querySelector("button:last-child") as HTMLButtonElement);
  await screen.findAllByText("취소된 주문에 들어온 입금이에요. 환불을 정해 주세요");
  expect(screen.getByRole("link", { name: "환불 결정" }).getAttribute("href")).toBe(
    `/owner/orders/${claimed.order.orderId}/refund-decision?cause=paid_after_cancel&paymentRequestId=${claimed.paymentRequestId}`,
  );
  expect(screen.queryByText("입금됨을 남겼어요. 주문이 확정됐어요")).toBeNull();
});

it("기한 지난 차액 안내는 일반 결제 기한 연장 경로를 제공하지 않는다", async () => {
  const fixture = { ...detail.expired.value, kind: "difference" };
  read = json(fixture);
  open(`${path}/${fixture.paymentRequestId}`);
  expect(await screen.findByRole("link", { name: "주문 상세" })).toBeTruthy();
  expect(screen.queryByRole("link", { name: "결제 기한 지난 주문" })).toBeNull();
  expect(screen.queryByRole("button", { name: "입금됨" })).toBeNull();
});

it("확인된 입금의 더 들어온 금액이 새 환불 계산값이면 정확한 안내 ID로 연결", async () => {
  const paid = structuredClone(command.confirmed.value);
  paid.paymentRequest.arrivedAmount = paid.paymentRequest.amount + 1000;
  read = json(paid.paymentRequest);
  order = json(paid.order);
  preview = json(examples("/owner/orders/{orderId}/refund-preview").over_received.value);
  tasks = refundTask(paid.paymentRequest, "over_received");
  open(`${path}/${paid.paymentRequest.paymentRequestId}`);
  const link = await screen.findByRole("link", { name: "환불 결정" });
  expect(link.getAttribute("href")).toBe(
    `/owner/orders/${paid.order.orderId}/refund-decision?cause=over_received&paymentRequestId=${paid.paymentRequest.paymentRequestId}`,
  );
});
