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
  expect(screen.getByText(/56,000원/)).toBeTruthy();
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
it("지나간 변경 마감에는 결정할 수 없다", async () => {
  change.changeDeadlineAt = new Date(Date.now() - 1000).toISOString();
  open();
  await screen.findByText(/변경 마감까지 답이 없어/);
  expect(screen.queryByRole("button", { name: "수락" })).toBeNull();
});
