// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { OwnerArea } from "./OwnerArea";

const api = parse(readFileSync(resolve(process.cwd(), "../../api/openapi.yaml"), "utf8"));
const path = "/owner/change-requests/{changeRequestId}";
const readExamples = api.paths[path].get.responses[200].content["application/json"].examples;
const writes = api.paths[`${path}/decision`].post.responses[200].content["application/json"].examples;
const profile = api.paths["/owner/me"].get.responses[200].content["application/json"].examples.mvp.value;
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const error = (status: number, code: string, extra = {}) =>
  json({ status, code, traceId: "0123456789abcdef0123456789abcdef", ...extra }, status);
const fixture = () => ({
  ...structuredClone(readExamples.requested.value),
  changeDeadlineAt: new Date(Date.now() + 3600000).toISOString(),
  baseDetails: {
    size: "1호",
    flavor: "생크림",
    design: null,
    extras: [],
    designNotes: null,
    lettering: "생일 축하해",
    colors: null,
    pickupAt: "2027-01-12T14:00:00+09:00",
    courierPickup: false,
  },
  changes: { lettering: "<b>새 문구</b>", colors: "" },
  isRemake: false,
});
let change = fixture();
let get: () => Response;
let post: () => Response;
let calls: { body: Record<string, unknown>; key: string | null }[];
beforeEach(() => {
  change = fixture();
  get = () => json(change);
  post = () => json(writes.applied.value);
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/owner/me") return json(profile);
      if (init?.method === "POST") {
        calls.push({ body: JSON.parse(String(init.body)), key: new Headers(init.headers).get("Idempotency-Key") });
        return post();
      }
      return get();
    }),
  );
});
afterEach(() => {
  cleanup();
  for (const node of document.querySelectorAll("[data-announcer]")) node.remove();
  vi.unstubAllGlobals();
});
function open() {
  render(
    <MemoryRouter initialEntries={[`/owner/change-requests/${change.changeRequestId}`]}>
      <Routes>
        <Route path="/owner/login" element={<h1>로그인</h1>} />
        <Route path="/owner/*" element={<OwnerArea />} />
      </Routes>
    </MemoryRouter>,
  );
}
async function accept() {
  fireEvent.click(await screen.findByRole("radio", { name: "그대로" }));
  fireEvent.click(screen.getByRole("button", { name: "수락" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "수락하기" }));
}
it("본 버전의 변경 항목만 원문으로 비교하고 방향을 선택하기 전 수락 금지", async () => {
  open();
  const button = await screen.findByRole("button", { name: "수락" });
  expect((button as HTMLButtonElement).disabled).toBe(true);
  expect(screen.getByText("<b>새 문구</b>")).toBeTruthy();
  expect(screen.getByText("생일 축하해")).toBeTruthy();
  expect(screen.queryByText("생크림")).toBeNull();
  expect(vi.mocked(fetch).mock.calls.some(([url]) => String(url).includes("/owner/orders/"))).toBe(false);
  fireEvent.click(screen.getByRole("radio", { name: "올라감" }));
  const input = screen.getByLabelText("차이 금액(원)");
  fireEvent.change(input, { target: { value: "-20000" } });
  expect((button as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(input, { target: { value: "20000" } });
  expect(screen.getAllByText(/56,000원/).length).toBeGreaterThan(0);
});
it("재제작은 그대로만 선택할 수 있다", async () => {
  change.isRemake = true;
  open();
  expect(await screen.findByRole("radio", { name: "그대로" })).toBeTruthy();
  expect(screen.queryByRole("radio", { name: "올라감" })).toBeNull();
});
it("두 확인을 한 창에서 확인하고 새 키로 보낸다", async () => {
  post = () =>
    calls.length === 1
      ? error(409, "confirmation_required", {
          confirm: [
            { kind: "overbooking", day: "2027-01-12" },
            { kind: "closed_day", day: "2027-01-12" },
          ],
        })
      : json(writes.applied.value);
  open();
  await accept();
  const dialog = await screen.findByRole("dialog");
  await within(dialog).findByText(/남은 자리/);
  expect(within(dialog).getByText(/휴무일/)).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "추가로 받기" }));
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]?.body.confirm).toEqual(["overbooking", "closed_day"]);
  expect(calls[1]?.key).not.toEqual(calls[0]?.key);
});
it("내부 오류 다시 시도는 같은 본문과 키를 유지", async () => {
  post = () => (calls.length === 1 ? error(500, "internal") : json(writes.applied.value));
  open();
  await accept();
  fireEvent.click(await screen.findByRole("button", { name: "다시 시도" }));
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]).toEqual(calls[0]);
});
it("차액 수락 답을 못 받은 뒤 이미 반영된 같은 키 응답은 최신 결과로 표시", async () => {
  change.changeRequestId = writes.awaiting_difference.value.changeRequest.changeRequestId;
  const result = structuredClone(writes.awaiting_difference.value);
  result.changeRequest = {
    ...result.changeRequest,
    status: "applied",
    appliedVersion: 2,
    orderVersion: 2,
    orderAmount: 56000,
    appliedAt: "2026-11-15T11:00:00+09:00",
    differencePayment: { ...result.changeRequest.differencePayment, status: "paid" },
  };
  post = () =>
    calls.length === 1
      ? error(500, "internal")
      : new Response(JSON.stringify(result), { status: 200, headers: { "Idempotency-Replayed": "true" } });
  open();
  fireEvent.click(await screen.findByRole("radio", { name: "올라감" }));
  fireEvent.change(screen.getByLabelText("차이 금액(원)"), { target: { value: "20000" } });
  fireEvent.click(screen.getByRole("button", { name: "수락" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "수락하기" }));
  fireEvent.click(await screen.findByRole("button", { name: "다시 시도" }));
  expect(await screen.findByText("수락해 반영했어요(버전 2)")).toBeTruthy();
  expect(calls[0]).toEqual(calls[1]);
  expect(screen.queryByRole("button", { name: "수락" })).toBeNull();
});
it("지나간 변경 마감에는 결정할 수 없다", async () => {
  change.changeDeadlineAt = new Date(Date.now() - 1000).toISOString();
  open();
  await screen.findByText(/변경 마감까지 답이 없어/);
  expect(screen.queryByRole("button", { name: "수락" })).toBeNull();
});
it.each([
  ["awaiting_difference", "손님이 새 금액을 확인하기를 기다리고 있어요"],
  ["closed_no_difference", "손님이 새 금액을 받지 않아 닫혔어요. 주문은 원래대로예요"],
  ["closed_no_answer", "변경 마감까지 답이 없어 닫혔어요. 주문은 원래대로예요"],
])("API-062 200 %s", async (example, label) => {
  change = structuredClone(readExamples[example].value);
  open();
  expect((await screen.findAllByText(label)).length).toBeGreaterThan(0);
  expect(screen.queryByRole("button", { name: "수락" })).toBeNull();
  if (example === "awaiting_difference")
    expect(
      within(screen.getByRole("region", { name: "변경 요청" })).getByRole("link", { name: "입금 대조" }),
    ).toBeTruthy();
});
it.each([
  [401, "unauthenticated", "로그인"],
  [404, "not_found", "찾을 수 없어요"],
  [500, "internal", "문제가 생겼어요. 다시 시도해 주세요"],
] as const)("API-062 %s %s", async (status, code, label) => {
  get = () => error(status, code);
  open();
  expect((await screen.findAllByText(label)).length).toBeGreaterThan(0);
  expect(screen.queryByRole("button", { name: "수락" })).toBeNull();
});
it.each([
  ["applied", "수락해 반영했어요(버전 2)"],
  ["awaiting_difference", "수락했어요. 손님이 새 금액을 확인하면 차액 결제 안내가 가요"],
  ["rejected", "거절했어요. 손님에게 알렸어요"],
] as const)("API-063 200 %s", async (example, label) => {
  const result = structuredClone(writes[example].value);
  change.changeRequestId = result.changeRequest.changeRequestId;
  post = () => json(result);
  open();
  if (example === "rejected") {
    fireEvent.change(await screen.findByLabelText("거절 사유(선택)"), { target: { value: "합성 사유" } });
    fireEvent.click(screen.getByRole("button", { name: "거절" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "거절하기" }));
    await waitFor(() =>
      expect(calls[0]?.body).toEqual({ baseRevision: change.revision, decision: "reject", rejectReason: "합성 사유" }),
    );
  } else if (example === "awaiting_difference") {
    fireEvent.click(await screen.findByRole("radio", { name: "올라감" }));
    fireEvent.change(screen.getByLabelText("차이 금액(원)"), { target: { value: "20000" } });
    fireEvent.click(screen.getByRole("button", { name: "수락" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "수락하기" }));
  } else await accept();
  expect((await screen.findAllByText(label)).length).toBeGreaterThan(0);
  expect(screen.queryByRole("button", { name: "수락" })).toBeNull();
});
it.each([
  [401, "unauthenticated", "로그인"],
  [404, "not_found", "찾을 수 없어요"],
] as const)("API-063 %s %s", async (status, code, label) => {
  post = () => error(status, code);
  open();
  await accept();
  expect((await screen.findAllByText(label)).length).toBeGreaterThan(0);
  expect(screen.queryByRole("button", { name: "수락" })).toBeNull();
});
it.each([
  ["version_conflict", "그 사이 바뀌었어요. 지금 상태를 확인해 주세요", "requested"],
  ["already_decided", "이미 처리됐어요", "rejected"],
  ["order_cancelled", "그 사이 주문이 취소됐어요", "closed_by_cancel"],
  ["invalid_state", "새 픽업 일시가 지났거나 예약 가능 기간 밖이에요", "requested"],
] as const)("API-063 409 %s는 다시 읽고 입력 보존 또는 결정 감춤", async (code, label, status) => {
  post = () => {
    change = { ...change, revision: "fresh", status };
    return error(409, code, code === "invalid_state" ? { detail: label } : {});
  };
  open();
  fireEvent.click(await screen.findByRole("radio", { name: "내려감" }));
  fireEvent.change(screen.getByLabelText("차이 금액(원)"), { target: { value: "3000" } });
  fireEvent.change(screen.getByLabelText("거절 사유(선택)"), { target: { value: "합성 사유" } });
  fireEvent.click(screen.getByRole("button", { name: "수락" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "수락하기" }));
  expect((await screen.findAllByText(label)).length).toBeGreaterThan(0);
  if (status === "requested") {
    expect((screen.getByLabelText("차이 금액(원)") as HTMLInputElement).value).toBe("3000");
    expect((screen.getByLabelText("거절 사유(선택)") as HTMLTextAreaElement).value).toBe("합성 사유");
    expect((screen.getByRole("button", { name: "거절" }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: "수락" }) as HTMLButtonElement).disabled).toBe(code === "invalid_state");
  } else expect(screen.queryByRole("button", { name: "수락" })).toBeNull();
});
it("API-063 409 request_in_progress은 1초 뒤 같은 키·본문", async () => {
  post = () => (calls.length === 1 ? error(409, "request_in_progress") : json(writes.applied.value));
  open();
  await accept();
  expect(await screen.findByRole("button", { name: "처리하고 있어요" })).toBeTruthy();
  await waitFor(() => expect(calls).toHaveLength(2), { timeout: 2500 });
  expect(calls[0]).toEqual(calls[1]);
});
it("API-063 422 validation_failed는 필드에 표시하고 입력 유지", async () => {
  post = () => error(422, "validation_failed", { errors: [{ field: "/amountDifference", code: "out_of_range" }] });
  open();
  fireEvent.click(await screen.findByRole("radio", { name: "내려감" }));
  fireEvent.change(screen.getByLabelText("차이 금액(원)"), { target: { value: "3000" } });
  fireEvent.click(screen.getByRole("button", { name: "수락" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "수락하기" }));
  expect(await screen.findByText("지금 금액 36,000원보다 많이 내릴 수 없어요")).toBeTruthy();
  expect((screen.getByLabelText("차이 금액(원)") as HTMLInputElement).value).toBe("3000");
  expect((screen.getByRole("button", { name: "수락" }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.change(screen.getByLabelText("차이 금액(원)"), { target: { value: "2000" } });
  expect((screen.getByRole("button", { name: "수락" }) as HTMLButtonElement).disabled).toBe(false);
});
it("마감으로 invalid_state가 돌아오면 일반 사유 대신 마감 안내를 표시", async () => {
  post = () => {
    change = { ...change, status: "closed_no_answer", revision: "closed" };
    return error(409, "invalid_state", { detail: "답 없어 닫혔어요" });
  };
  open();
  await accept();
  await screen.findByText("변경 마감까지 답이 없어 닫혔어요. 주문은 원래대로예요");
  expect(screen.queryByRole("button", { name: "수락" })).toBeNull();
});
it("API-063 422 idempotency_key_reused에서는 새 키", async () => {
  const logger = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    post = () => (calls.length === 1 ? error(422, "idempotency_key_reused") : json(writes.applied.value));
    open();
    await accept();
    fireEvent.click(await screen.findByRole("button", { name: "다시 시도" }));
    await waitFor(() => expect(calls).toHaveLength(2));
    expect(calls[0]?.body).toEqual(calls[1]?.body);
    expect(calls[0]?.key).not.toEqual(calls[1]?.key);
  } finally {
    logger.mockRestore();
  }
});

it("화면에서 마감 시각이 지나면 다시 읽고 열린 확인 창을 닫는다", async () => {
  change.changeDeadlineAt = new Date(Date.now() + 1800).toISOString();
  open();
  fireEvent.click(await screen.findByRole("radio", { name: "그대로" }));
  fireEvent.click(screen.getByRole("button", { name: "수락" }));
  expect(await screen.findByRole("dialog")).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 3500 });
  expect(screen.queryByRole("button", { name: "수락" })).toBeNull();
  expect(
    vi.mocked(fetch).mock.calls.filter(([url]) => String(url).endsWith(change.changeRequestId)).length,
  ).toBeGreaterThan(1);
  expect(calls).toHaveLength(0);
});
it("본 내용이 새로 바뀌면 이전에 확인한 휴무·남은 자리 확인을 다시 사용하지 않는다", async () => {
  post = () => {
    if (calls.length === 1)
      return error(409, "confirmation_required", { confirm: [{ kind: "closed_day", day: "2027-01-12" }] });
    if (calls.length === 2) {
      change = { ...change, revision: "changed" };
      return error(409, "version_conflict");
    }
    return json(writes.applied.value);
  };
  open();
  await accept();
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "추가로 받기" }));
  await screen.findByText("그 사이 바뀌었어요. 지금 상태를 확인해 주세요");
  await accept();
  await waitFor(() => expect(calls).toHaveLength(3));
  expect(calls[1]?.body.confirm).toEqual(["closed_day"]);
  expect(calls[2]?.body).toEqual({ baseRevision: "changed", decision: "accept", amountDirection: "same" });
  expect(calls[2]?.key).not.toEqual(calls[1]?.key);
});
it("픽업 시각의 변경 값은 서버의 가게 시간대로 표시하고 긴 문구 원문을 보존", async () => {
  change.changes = { pickupAt: "2027-01-12T05:00:00Z", designNotes: `<태그>${"긴메모".repeat(160)}` };
  change.newPickupAt = "2027-01-12T14:00:00+09:00";
  open();
  expect((await screen.findAllByText("1월 12일 14:00")).length).toBe(2);
  expect(screen.getByText(change.changes.designNotes)).toBeTruthy();
  expect(document.querySelector("태그")).toBeNull();
  expect(JSON.stringify(window.localStorage)).not.toContain("긴메모");
  expect(JSON.stringify(window.sessionStorage)).not.toContain("긴메모");
});
it.each([
  [
    "기한",
    {
      status: "expired",
      expiredAt: "2026-11-18T14:00:00+09:00",
      amountDeclinedAt: null,
      closedAt: null,
      closeReason: null,
    },
    "차액이 기한까지 오지 않아 닫혔어요",
  ],
  ["변경 닫기", { status: "closed", amountDeclinedAt: null, closeReason: "change_closed" }, "변경을 닫았어요"],
])("차액 닫힌 이유 %s를 구별", async (_, patch, label) => {
  change = structuredClone(readExamples.closed_no_difference.value);
  change.differencePayment = { ...change.differencePayment, ...patch };
  open();
  expect(await screen.findByText(String(label))).toBeTruthy();
  expect(screen.queryByRole("button", { name: "수락" })).toBeNull();
});
it("확인한 차액 안내는 결제 기한을 보이고 감액 반영은 정확한 환불 경로를 보인다", async () => {
  change = structuredClone(readExamples.awaiting_difference.value);
  change.differencePayment.amountConfirmedAt = "2026-11-15T10:20:00+09:00";
  open();
  expect(await screen.findByText("차액 결제를 기다리고 있어요")).toBeTruthy();
  expect(screen.getByText("차액 결제 기한")).toBeTruthy();
  cleanup();
  change = { ...structuredClone(writes.applied.value.changeRequest), amountDelta: -3000, orderAmount: 33000 };
  open();
  expect((await screen.findByRole("link", { name: "환불 결정" })).getAttribute("href")).toBe(
    `/owner/orders/${change.order.orderId}/refund-decision?cause=change_reduced&changeRequestId=${change.changeRequestId}`,
  );
});
