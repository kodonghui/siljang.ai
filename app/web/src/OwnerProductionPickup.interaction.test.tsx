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
let read: (selected: string) => Response;
let upload: (data: FormData) => Response;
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
  read = (selected) => json({ day: selected, items: selected === day ? [item] : [] });
  upload = () => problem("internal", 500);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url === "/api/owner/me") return json(profile);
      if (url === "/api/owner/shop") return json(shop);
      if (url.startsWith("/api/owner/production-days/")) {
        const selected = url.split("/").at(-1);
        return read(selected ?? "");
      }
      if (url === "/api/owner/orders?status=no_pickup") {
        const orders = structuredClone(example("/owner/orders", "orders"));
        return json({ nextCursor: null, items: [{ ...orders.items[0], status: "no_pickup" }] });
      }
      if (url === "/api/owner/uploads" && init?.body instanceof FormData) return upload(init.body);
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
        <Route path="/owner/shop/new" element={<h1>가게 등록</h1>} />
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

const productionPath = "/owner/orders/{orderId}/production-marks";
const orderPath = "/owner/orders/{orderId}";
const endpoints: Record<string, { path: string; label: string; dialog?: string }> = {
  "052": { path: productionPath, label: "제작 시작" },
  "053": { path: `${productionPath}/undo`, label: "제작 시작 실행 취소" },
  "054": { path: `${orderPath}/handover`, label: "픽업 완료", dialog: "픽업 완료" },
  "055": { path: `${orderPath}/no-pickup`, label: "미수령" },
  "056": { path: `${orderPath}/discard`, label: "폐기", dialog: "폐기" },
};

function startAt() {
  item.production.productionStartedAt = `${day}T15:00:00+09:00`;
  item.production.undoableUntil = `${day}T15:05:00+09:00`;
}

async function choosePhoto() {
  fireEvent.click(await screen.findByRole("button", { name: "완성" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: "사진 추가" }));
  fireEvent.change(dialog.getByLabelText("완성 사진 1"), {
    target: { files: [new File(["synthetic"], "photo.png", { type: "image/png" })] },
  });
  return dialog;
}

const uploadResult = {
  uploadId: "upl_012345678901c0123456789012345678901",
  purpose: "completion_photo",
  expiresAt: `${day}T16:00:00+09:00`,
};

const expected: Record<string, string> = {
  unauthenticated: "로그인",
  shop_not_registered: "가게 등록",
  validation_failed: "입력한 내용을 확인해 주세요",
  internal: "문제가 생겼어요. 다시 시도해 주세요",
  not_found: "찾을 수 없어요",
  version_conflict: "그 사이 바뀌었어요. 지금 상태를 확인해 주세요",
  invalid_state: "지금 상태에서는 할 수 없어요",
  request_in_progress: "잠시 뒤 다시 눌러 주세요",
  idempotency_key_reused: "다시 시도해 주세요",
  undo_window_passed: "5분이 지나 되돌릴 수 없어요",
  already_decided: "이미 인도한 주문이에요",
  confirmation_required: "11월 20일: 오늘이 픽업 날이 아니에요. 그래도 인도를 기록할까요?",
  received: "인도를 남겼어요",
  no_pickup: "미수령을 남겼어요",
  discarded: "폐기를 남겼어요",
  started: "제작 시작을 남겼어요",
  completed_sent: "완성을 남기고 사진을 손님에게 보냈어요",
  undone: "실행 취소했어요",
  completion_photo: "올렸어요. 1시간 안에 완성을 눌러 주세요",
  license_photo: "문제가 생겼어요. 다시 시도해 주세요",
  file_too_large: "사진이 너무 커요. 완성 사진은 20MB까지 올릴 수 있어요",
  rate_limited: "잠시 뒤 다시 시도해 주세요",
  storage_unavailable: "사진을 저장하지 못했어요. 다시 올려 주세요",
};

const rows = (screenId: string, count: number) => {
  const [, table] = readFileSync(resolve(process.cwd(), `../../docs/08-screens/${screenId}.md`), "utf8").split(
    "## 응답과 상태",
  );
  const responses = Array.from(table?.matchAll(/^\| API-(\d+)#(\d+|default):(\w+) \|/gm) ?? [], (m) => ({
    apiId: m[1] ?? "",
    status: m[2] === "default" ? 500 : Number(m[2]),
    code: m[3] ?? "",
  }));
  if (responses.length !== count) throw new Error(`${screenId} 응답 행 수 ${responses.length}`);
  return responses;
};

for (const [page, screenId, count] of [
  ["production", "SCR-030", 35],
  ["pickups", "SCR-031", 37],
] as const) {
  it.each(rows(screenId, count))(`${screenId} API-$apiId $status $code`, async ({ apiId, status, code }) => {
    let message = expected[code] ?? "";
    const extra =
      code === "confirmation_required"
        ? { confirm: [{ kind: "not_pickup_day", day }] }
        : code === "rate_limited"
          ? { retryAfterSeconds: 10 }
          : code === "validation_failed" && apiId === "007"
            ? { errors: [{ field: "/file", code: "not_allowed" }] }
            : {};
    if (apiId === "051") {
      if (status !== 200) read = () => problem(code, status, extra);
      else if (code === "empty") {
        read = () => json({ day, items: [] });
        message = page === "production" ? "이날 만들 주문이 없어요" : "이날 픽업할 주문이 없어요";
      } else message = item.order.orderNo;
      open(page);
    } else if (apiId === "007") {
      upload = () => (status !== 201 ? problem(code, status, extra) : json({ ...uploadResult, purpose: code }, 201));
      open(page);
      await choosePhoto();
    } else {
      const endpoint = endpoints[apiId];
      if (!endpoint) throw new Error(`API-${apiId} 시험 경로 없음`);
      if (apiId === "053") startAt();
      if (apiId === "056") {
        item.status = "no_pickup";
        item.production.noPickupAt = `${day}T15:00:00+09:00`;
      }
      if (code === "unchanged")
        message =
          apiId === "052"
            ? "이미 남긴 표시예요"
            : apiId === "054"
              ? "이미 인도한 주문이에요"
              : "이미 미수령으로 남긴 주문이에요";
      if (code === "invalid_state" && (apiId === "054" || apiId === "055"))
        message = "먼저 변경 요청(또는 입금 대조)을 끝내 주세요";
      write = () => {
        if (status !== 200) return problem(code, status, extra);
        const data = structuredClone(example(endpoint.path, code, "post"));
        if (data.order) {
          data.order.orderId = item.order.orderId;
          data.order.pickupAt = item.pickupAt;
          data.order.paymentRequests = [];
        }
        return json(data);
      };
      open(page);
      const completing = code === "completed_sent";
      fireEvent.click(await screen.findByRole("button", { name: completing ? "완성" : endpoint.label }));
      if (endpoint.dialog || completing)
        fireEvent.click(
          within(await screen.findByRole("dialog")).getByRole("button", {
            name: endpoint.dialog ?? "완성",
          }),
        );
    }
    expect((await screen.findAllByText(message)).length).toBeGreaterThan(0);
  });
}

it("요청 중 응답과 연결 실패에는 정확히 같은 키를 재사용한다", async () => {
  let attempt = 0;
  write = () => {
    attempt++;
    if (attempt === 1) return problem("request_in_progress");
    if (attempt === 2) throw new TypeError("connection lost");
    return json({ outcome: "unchanged", production: item.production, completionPhotoNotice: null });
  };
  open("production");
  fireEvent.click(await screen.findByRole("button", { name: "제작 시작" }));
  await screen.findByText("잠시 뒤 다시 눌러 주세요");
  expect(calls).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
  await screen.findByText("문제가 생겼어요. 다시 시도해 주세요");
  fireEvent.click(screen.getByRole("button", { name: "다시 시도" }));
  await screen.findByText("이미 남긴 표시예요");
  expect(calls).toHaveLength(3);
  expect(new Set(calls.map(({ key }) => key)).size).toBe(1);
});

it("충돌 뒤 최신 값을 읽고 고른 인도 방법을 새 버전으로 다시 확인한다", async () => {
  write = () => {
    item.production.revision = "99.2";
    return problem("version_conflict");
  };
  open("pickups");
  fireEvent.click(await screen.findByRole("button", { name: "퀵으로 보냄" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "퀵으로 보냄" }));
  fireEvent.click(await screen.findByRole("button", { name: "퀵으로 보냄 다시 확인" }));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "퀵으로 보냄" }));
  await waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]?.body).toEqual({ kind: "courier", baseRevision: "99.2" });
  expect(calls[1]?.key).not.toEqual(calls[0]?.key);
});

it.each([
  ["deferred", "완성을 남겼어요. 다음 대화 때 사진을 보낼 예정이에요"],
  ["not_sent", "완성을 남겼어요. 사진을 보내지 않았어요"],
])("사진 업로드 후에만 완성하고 %s 안내와 되돌리기 제한을 보인다", async (notice, message) => {
  upload = (data) => {
    expect(data.get("purpose")).toBe("completion_photo");
    return json(uploadResult, 201);
  };
  write = () => {
    item.production.completedAt = `${day}T15:01:00+09:00`;
    item.production.undoableUntil = `${day}T15:06:00+09:00`;
    item.production.completionPhotos = [{ url: "https://example.test/file", consent: "not_consented" }];
    return json({ outcome: "done", production: item.production, completionPhotoNotice: notice });
  };
  open("production");
  fireEvent.click(await screen.findByRole("button", { name: "완성" }));
  const dialog = within(await screen.findByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: "사진 추가" }));
  expect(dialog.getByText("사진을 붙여 완성하면 되돌릴 수 없어요")).toBeTruthy();
  const complete = dialog.getByRole("button", { name: "완성" }) as HTMLButtonElement;
  expect(complete.disabled).toBe(true);
  fireEvent.change(dialog.getByLabelText("완성 사진 1"), {
    target: { files: [new File(["synthetic"], "photo.png", { type: "image/png" })] },
  });
  await waitFor(() => expect(complete.disabled).toBe(false));
  fireEvent.click(complete);
  expect(await screen.findByText(message)).toBeTruthy();
  expect(calls[0]?.body.photoUploadIds).toEqual([uploadResult.uploadId]);
  expect(screen.queryByRole("button", { name: "완성 실행 취소" })).toBeNull();
});

it("화면을 보고 있는 동안 실행 취소가 만료된다", async () => {
  item.production.productionStartedAt = `${day}T14:57:01+09:00`;
  item.production.undoableUntil = `${day}T15:02:01+09:00`;
  open("production");
  await screen.findByRole("button", { name: "제작 시작 실행 취소" });
  await waitFor(() => expect(screen.queryByRole("button", { name: "제작 시작 실행 취소" })).toBeNull(), {
    timeout: 2800,
  });
});
