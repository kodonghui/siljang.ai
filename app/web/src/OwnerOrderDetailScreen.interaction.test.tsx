// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { OwnerArea } from "./OwnerArea";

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
