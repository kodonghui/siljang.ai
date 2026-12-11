// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import { OwnerArea } from "./OwnerArea";

const api = parse(readFileSync(resolve(process.cwd(), "../../api/openapi.yaml"), "utf8"));
const example = (path: string, name: string, method = "get") =>
  api.paths[path][method].responses[200].content["application/json"].examples[name].value;
const profile = example("/owner/me", "mvp");
const shop = example("/owner/shop", "verified");
const day = "2026-11-20";
const responseDate = "Fri, 20 Nov 2026 06:02:00 GMT";
const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { Date: responseDate } });
const problem = (code: string, status = 409, extra = {}) =>
  json({ code, status, traceId: "0123456789abcdef0123456789abcdef", ...extra }, status);
const firstItem = () => structuredClone(example("/owner/production-days/{day}", "day").items[0]);
let item: ReturnType<typeof firstItem>;
let write: (url: string, init: RequestInit) => Response;
let calls: { url: string; body: Record<string, unknown>; key: string | null }[];

beforeEach(() => {
  item = firstItem();
  item.status = "confirmed";
  item.pickupAt = `${day}T14:00:00+09:00`;
  item.summary.lettering = "<b>문구</b>";
  item.summary.allergyConsent = "declined";
  item.summary.allergyAnswer = "숨겨야 하는 답";
  item.production = {
    ...item.production,
    needsCustomMaterial: true,
    customMaterialOrderedAt: null,
    productionStartedAt: null,
    completedAt: null,
    undoableUntil: null,
    completionPhotos: [],
    handedOverAt: null,
    noPickupAt: null,
    discardedAt: null,
  };
  calls = [];
  write = () => problem("internal", 500);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/owner/me") return json(profile);
      if (url === "/api/owner/shop") return json(shop);
      if (url.startsWith("/api/owner/production-days/")) {
        const selected = url.split("/").at(-1);
        return json({ day: selected, items: selected === day ? [item] : [] });
      }
      if (url === "/api/owner/orders?status=no_pickup") {
        const orders = structuredClone(example("/owner/orders", "orders"));
        return json({ nextCursor: null, items: [{ ...orders.items[0], status: "no_pickup" }] });
      }
      if (init?.method === "POST") {
        calls.push({ url, body: JSON.parse(String(init.body)), key: new Headers(init.headers).get("Idempotency-Key") });
        return write(url, init);
      }
      throw new Error(`예상하지 않은 조회 ${url}`);
    }),
  );
});

afterEach(() => {
  cleanup();
  for (const node of document.querySelectorAll("[data-announcer]")) node.remove();
  vi.unstubAllGlobals();
});

function open(page: "production" | "pickups", selected = day) {
  render(
    <MemoryRouter initialEntries={[`/owner/${page}?day=${selected}`]}>
      <Routes>
        <Route path="/owner/login" element={<h1>로그인</h1>} />
        <Route path="/owner/*" element={<OwnerArea />} />
      </Routes>
    </MemoryRouter>,
  );
}

it("제작에서 알레르기 비동의와 문구를 행에 표시하고 다른 날짜를 읽는다", async () => {
  open("production");
  expect(await screen.findByText("<b>문구</b>", { exact: false })).toBeTruthy();
  expect(screen.getByText(/동의 안 함\(빼야 할 재료만 받음\)/)).toBeTruthy();
  expect(screen.queryByText("숨겨야 하는 답")).toBeNull();
  fireEvent.change(screen.getByLabelText("날짜 선택"), { target: { value: "2026-11-21" } });
  expect(await screen.findByText("이날 만들 주문이 없어요")).toBeTruthy();
});

it("기기 시계와 상관없이 서버가 준 실행 취소 기한을 표시하고 기록한다", async () => {
  item.production.productionStartedAt = `${day}T15:00:00+09:00`;
  item.production.undoableUntil = `${day}T15:05:00+09:00`;
  write = () => {
    item.production.productionStartedAt = null;
    item.production.undoableUntil = null;
    return json({ outcome: "done", production: item.production, completionPhotoNotice: null });
  };
  open("production");
  fireEvent.click(await screen.findByRole("button", { name: /제작 시작 실행 취소/ }));
  await screen.findByText("실행 취소했어요");
  expect(calls[0]?.url).toMatch(/production-marks\/undo$/);
  expect(calls[0]?.body).toEqual({ baseRevision: item.production.revision, mark: "production_started" });
});

it("픽업 인도는 먼저 확인하고 조기 인도는 새 키로 확인한다", async () => {
  write = () => problem("confirmation_required", 409, { confirm: [{ kind: "not_pickup_day", day }] });
  open("pickups");
  fireEvent.click(await screen.findByRole("button", { name: "퀵으로 보냄" }));
  expect(calls).toHaveLength(0);
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "퀵으로 보냄" }));
  fireEvent.click(await screen.findByRole("button", { name: "인도 기록하기" }));
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[0]?.body).toEqual({ baseRevision: item.production.revision, kind: "courier" });
  expect(calls[1]?.body).toMatchObject({ kind: "courier", confirm: ["not_pickup_day"] });
  expect(calls[1]?.key).not.toEqual(calls[0]?.key);
});

it("픽업에서 지난 미수령 주문 필터를 열고 실제 주문 조회에 적용한다", async () => {
  open("pickups");
  fireEvent.click(await screen.findByRole("link", { name: "지난 미수령 주문 찾기" }));
  expect((await screen.findAllByText("미수령")).length).toBeGreaterThan(0);
  expect((await screen.findAllByText("K7Q3M9")).length).toBeGreaterThan(0);
  expect(vi.mocked(fetch).mock.calls.some(([url]) => url === "/api/owner/orders?status=no_pickup")).toBe(true);
});
