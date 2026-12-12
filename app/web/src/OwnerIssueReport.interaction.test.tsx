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

it("날짜 결정과 답을 확인한 뒤에만 보내고 기존 SLA와 생략한 질문 수를 보여 준다", async () => {
  const fixture = example(handoffPath, "closed_day");
  const handoff = {
    ...fixture,
    customerLines: [...fixture.customerLines, { ...fixture.customerLines[0], text: "오늘도 주문할 수 있을까요?" }],
    waitDueAt: "2030-01-01T12:00:00+09:00",
    waitStatus: "late",
    omittedQuestionCount: 3,
  };
  const post = vi.fn((init?: RequestInit) => {
    expect(JSON.parse(String(init?.body))).toEqual({
      baseRevision: handoff.revision,
      dayDecision: "accepted",
      text: "추가로 받을게요.",
    });
    return json({
      outcome: "done",
      delivery: "deferred",
      handoff: {
        ...handoff,
        status: "answered",
        answerText: "추가로 받을게요.",
        answeredAt: handoff.createdAt,
        dayDecision: "accepted",
        dayAcceptExpiresAt: "2030-01-02T12:00:00+09:00",
      },
    });
  });
  open(`/owner/handoffs/${handoff.handoffId}`, (_path, init) => (init?.method === "POST" ? post(init) : json(handoff)));
  await screen.findByText("지연");
  expect(screen.getByText("3개 질문은 생략됐어요")).toBeTruthy();
  expect(screen.getByText("2026년 11월 20일")).toBeTruthy();
  fireEvent.click(screen.getByRole("radio", { name: "추가 수락" }));
  fireEvent.change(screen.getByLabelText("답"), { target: { value: "추가로 받을게요." } });
  fireEvent.click(button("보내기"));
  let dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText("추가로 받을게요.")).toBeTruthy();
  expect(post).not.toHaveBeenCalled();
  fireEvent.click(dialog.getByRole("button", { name: "돌아가기" }));
  expect(post).not.toHaveBeenCalled();
  fireEvent.click(button("보내기"));
  dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: "보내기" }));
  expect(await within(screen.getByRole("main")).findByText("다음 대화 때 먼저 전해요")).toBeTruthy();
  expect(screen.getByText("추가 수락 기한")).toBeTruthy();
  expect(screen.queryByLabelText("답")).toBeNull();
  expect(post).toHaveBeenCalledTimes(1);
});

it("보상 저장 뒤 탭에 돌아오면 최신 사진과 연결 신고를 표시한다", async () => {
  const original = report();
  const closed = { ...original, status: "closed", compensation: "none", problemKind: "other" };
  const nextId = "550e8400-e29b-41d4-a716-446655440024";
  const newPhoto = `https://files.siljang.example/v1/new-photo?exp=2147483647&sig=${"a".repeat(64)}`;
  let latest = original;
  open(`/owner/issue-reports/${original.issueReportId}`, (path, init) => {
    if (init?.method === "POST") {
      latest = {
        ...closed,
        photos: [{ url: newPhoto }],
        followUps: [{ issueReportId: nextId, reportedAt: original.reportedAt }],
      };
      return json({ outcome: "done", issueReport: closed, remakeOrder: null, refund: null });
    }
    return path.includes("issue-reports") ? json(latest) : problem("not_found", 404);
  });
  fireEvent.click(await screen.findByRole("radio", { name: "그 밖" }));
  fireEvent.click(screen.getByRole("radio", { name: "보상 없음" }));
  fireEvent.click(button("보상 정하기"));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "보상 정하기" }));
  await screen.findByRole("heading", { name: "보상 없이 닫았어요" });
  expect(screen.queryByRole("heading", { name: "이어진 신고" })).toBeNull();
  fireEvent(document, new Event("visibilitychange"));
  expect(await screen.findByRole("heading", { name: "이어진 신고" })).toBeTruthy();
  expect(screen.getByRole("img", { name: "손님 사진 1" }).getAttribute("src")).toBe(newPhoto);
});

it("신고 전환 뒤 탭에 돌아오면 최신 에스컬레이션 건을 표시한다", async () => {
  const handoff = { ...example(handoffPath, "other_user_reported"), issueReport: null };
  const order = example("/owner/orders/{orderId}", "confirmed");
  const issued = { ...report(), order: handoff.order };
  const shown = {
    ...handoff,
    issueReport: {
      issueReportId: issued.issueReportId,
      status: issued.status,
      late: false,
      reportedAt: issued.reportedAt,
    },
  };
  let latest = handoff;
  open(`/owner/handoffs/${handoff.handoffId}`, (path, init) => {
    if (init?.method === "POST") {
      latest = {
        ...shown,
        status: "answered",
        answeredAt: issued.reportedAt,
        answerText: "다른 곳에서 답을 보냈어요.",
      };
      return json({ outcome: "done", issueReport: issued, handoff: shown }, 201);
    }
    return path.includes("handoffs")
      ? json(latest)
      : json({ ...order, orderId: handoff.order.orderId, status: "received", paymentRequests: [] });
  });
  fireEvent.click(await screen.findByRole("button", { name: "이 주문의 문제 신고로 남기기" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "문제 신고로 남기기" }));
  await screen.findByRole("link", { name: "문제 신고 보기" });
  expect(screen.getByLabelText("답")).toBeTruthy();
  fireEvent(document, new Event("visibilitychange"));
  expect(await screen.findByText("다른 곳에서 답을 보냈어요.")).toBeTruthy();
  expect(screen.queryByLabelText("답")).toBeNull();
});

it.each(["연결 오류", "5xx", "필드 오류"])("답 전송의 %s 뒤에도 저장한 신고와 그 버전을 유지한다", async (failure) => {
  const before = { ...example(handoffPath, "other_user_reported"), issueReport: null, revision: "before-issue" };
  const order = example("/owner/orders/{orderId}", "confirmed");
  const issued = { ...report(), order: before.order };
  const shown = {
    ...before,
    revision: "after-issue",
    issueReport: {
      issueReportId: issued.issueReportId,
      status: issued.status,
      late: true,
      reportedAt: issued.reportedAt,
    },
  };
  const requests: { baseRevision: string; text: string; key: string | null }[] = [];
  open(`/owner/handoffs/${before.handoffId}`, (path, init) => {
    if (path.endsWith("/issue-report")) return json({ outcome: "done", issueReport: issued, handoff: shown }, 201);
    if (path.endsWith("/answer")) {
      const { baseRevision, text } = JSON.parse(String(init?.body));
      requests.push({ baseRevision, text, key: new Headers(init?.headers).get("Idempotency-Key") });
      if (requests.length === 1) {
        if (failure === "연결 오류") throw new TypeError("합성 연결 오류");
        return failure === "5xx"
          ? problem("internal", 503)
          : problem("validation_failed", 422, { errors: [{ field: "/text", code: "too_long" }] });
      }
      return json({
        outcome: "done",
        delivery: "sent",
        handoff: {
          ...shown,
          status: "answered",
          answerText: text,
          answeredAt: issued.reportedAt,
          issueReport: { ...shown.issueReport, status: "closed" },
        },
      });
    }
    return path.includes("handoffs")
      ? json(before)
      : json({ ...order, orderId: before.order.orderId, status: "received", paymentRequests: [] });
  });
  fireEvent.click(await screen.findByRole("button", { name: "이 주문의 문제 신고로 남기기" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "문제 신고로 남기기" }));
  const reportLink = () => screen.getByRole("link", { name: "문제 신고 보기" });
  await screen.findByRole("link", { name: "문제 신고 보기" });
  const originalText = "문제 신고를 확인했어요.";
  const answer = screen.getByLabelText("답") as HTMLTextAreaElement;
  fireEvent.change(answer, { target: { value: originalText } });
  fireEvent.click(button("보내기"));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "보내기" }));
  if (failure === "필드 오류") {
    await screen.findAllByText("입력한 내용을 확인해 주세요");
    expect(answer.getAttribute("aria-invalid")).toBe("true");
  } else await screen.findByRole("button", { name: "다시 시도" });
  expect(reportLink().getAttribute("href")).toBe(`/owner/issue-reports/${issued.issueReportId}`);
  expect(screen.queryByRole("button", { name: "이 주문의 문제 신고로 남기기" })).toBeNull();
  expect(answer.value).toBe(originalText);
  if (failure === "필드 오류") {
    fireEvent.change(answer, { target: { value: "확인했어요." } });
    fireEvent.click(button("보내기"));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "보내기" }));
  } else fireEvent.click(button("다시 시도"));
  await screen.findAllByText("손님에게 전해요");
  expect(screen.queryByLabelText("답")).toBeNull();
  expect(reportLink().getAttribute("href")).toBe(`/owner/issue-reports/${issued.issueReportId}`);
  expect(screen.getByText(/^닫힘 ·/)).toBeTruthy();
  expect(requests.map(({ baseRevision }) => baseRevision)).toEqual(["after-issue", "after-issue"]);
  expect(requests[0]?.key).toBeTruthy();
  if (failure === "필드 오류") expect(requests[1]?.key).not.toBe(requests[0]?.key);
  else expect(requests[1]).toEqual(requests[0]);
});
