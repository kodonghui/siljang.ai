// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { OwnerArea } from "./OwnerArea";

const api = parse(readFileSync(resolve(process.cwd(), "../../api/openapi.yaml"), "utf8"));
const example = (path: string, name: string) =>
  structuredClone(api.paths[path].get.responses[200].content["application/json"].examples[name].value);
const reportPath = "/owner/issue-reports/{issueReportId}";
const handoffPath = "/owner/handoffs/{handoffId}";
const profile = example("/owner/me", "mvp");
const report = () => ({
  ...example(reportPath, "reported"),
  refundableAmount: 17000,
  originalOrder: null,
  firstReport: null,
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const problem = (code: string, status: number, extra = {}) => json({ code, status, ...extra }, status);
const button = (name: string) => screen.getByRole("button", { name });
function open(url: string, handler: (url: string, init?: RequestInit) => Response) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => (path === "/api/owner/me" ? json(profile) : handler(path, init))),
  );
  render(
    <MemoryRouter initialEntries={[url]}>
      <Routes>
        <Route path="/owner/login" element={<h1>로그인</h1>} />
        <Route path="/owner/*" element={<OwnerArea />} />
      </Routes>
    </MemoryRouter>,
  );
}
afterEach(() => {
  cleanup();
  for (const node of document.querySelectorAll("[data-announcer]")) node.remove();
  vi.unstubAllGlobals();
});

it("서버 환불 한도를 쓰고 확인 전에는 명령을 보내지 않으며 422 뒤 입력을 보존한다", async () => {
  const data = { ...report(), healthConcern: true, late: true };
  const post = vi.fn(() =>
    problem("validation_failed", 422, { errors: [{ field: "/refundAmount", code: "exceeds_received" }] }),
  );
  open(`/owner/issue-reports/${data.issueReportId}`, (path, init) =>
    init?.method === "POST" ? post() : path.includes("issue-reports") ? json(data) : problem("not_found", 404),
  );
  expect(await screen.findByText("손님이 몸이 불편하다고 했어요")).toBeTruthy();
  expect(screen.getByText("기한 뒤")).toBeTruthy();
  expect((button("보상 정하기") as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByRole("radio", { name: "이물" }));
  fireEvent.click(screen.getByRole("radio", { name: "일부 환불" }));
  expect(screen.getByText(/최대 17,000원/)).toBeTruthy();
  const amount = screen.getByLabelText("환불 금액(원)") as HTMLInputElement;
  fireEvent.change(amount, { target: { value: "12000" } });
  fireEvent.click(button("보상 정하기"));
  const confirm = within(await screen.findByRole("dialog"));
  expect(confirm.getByText("보상을 정하면 되돌릴 수 없어요.")).toBeTruthy();
  expect(post).not.toHaveBeenCalled();
  fireEvent.click(confirm.getByRole("button", { name: "보상 정하기" }));
  expect(await screen.findAllByText("입력한 내용을 확인해 주세요")).toBeTruthy();
  expect(amount.getAttribute("aria-invalid")).toBe("true");
  expect(amount.value).toBe("12000");
});

it("연결 신고는 첫 신고 링크를 보이고 보상 액션을 숨긴다", async () => {
  const id = "550e8400-e29b-41d4-a716-446655440023";
  const data = { ...report(), firstReport: { issueReportId: id, status: "reported" } };
  open(`/owner/issue-reports/${data.issueReportId}`, (path) =>
    path.includes("issue-reports") ? json(data) : problem("not_found", 404),
  );
  expect((await screen.findByRole("link", { name: "첫 신고 보기" })).getAttribute("href")).toBe(
    `/owner/issue-reports/${id}`,
  );
  expect(screen.queryByRole("button", { name: "보상 정하기" })).toBeNull();
});

it("받은 주문의 에스컬레이션 건에 설명을 고칠 확인 창을 열고 신고를 연결한다", async () => {
  const handoff = example(handoffPath, "other_user_reported");
  const order = example("/owner/orders/{orderId}", "confirmed");
  const data = {
    ...report(),
    order: handoff.order,
    reportedBy: "owner_from_handoff",
    handoff: { handoffId: handoff.handoffId, createdAt: handoff.createdAt },
  };
  const current = { ...handoff, status: "open", issueReport: null };
  const issueReport = {
    issueReportId: data.issueReportId,
    status: data.status,
    late: true,
    reportedAt: data.reportedAt,
  };
  const post = vi.fn((_init?: RequestInit) =>
    json({ outcome: "done", issueReport: { ...data, late: true }, handoff: { ...current, issueReport } }, 201),
  );
  open(`/owner/handoffs/${current.handoffId}`, (path, init) =>
    init?.method === "POST"
      ? post(init)
      : path.includes("handoffs")
        ? json(current)
        : json({ ...order, orderId: handoff.order.orderId, status: "received", paymentRequests: [] }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "이 주문의 문제 신고로 남기기" }));
  const dialog = within(await screen.findByRole("dialog"));
  const description = dialog.getByLabelText("신고 설명") as HTMLTextAreaElement;
  expect(description.value).toContain(current.customerLines[0].text);
  fireEvent.change(description, { target: { value: "선물로 받은 케이크에 이물이 있었어요" } });
  expect(post).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "문제 신고로 남기기" }));
  expect(await screen.findAllByText("문제 신고로 남겼어요")).toBeTruthy();
  expect((await screen.findByRole("link", { name: "문제 신고 보기" })).getAttribute("href")).toBe(
    `/owner/issue-reports/${data.issueReportId}`,
  );
  expect(screen.getByLabelText("답")).toBeTruthy();
});

it("인도 전 주문에는 문제 신고 전환을 표시하지 않는다", async () => {
  const handoff = example(handoffPath, "other_user_reported");
  const order = example("/owner/orders/{orderId}", "confirmed");
  open(`/owner/handoffs/${handoff.handoffId}`, (path) =>
    path.includes("handoffs")
      ? json({ ...handoff, issueReport: null })
      : json({ ...order, orderId: handoff.order.orderId, status: "confirmed", paymentRequests: [] }),
  );
  await screen.findByLabelText("답");
  expect(screen.queryByRole("button", { name: "이 주문의 문제 신고로 남기기" })).toBeNull();
});
