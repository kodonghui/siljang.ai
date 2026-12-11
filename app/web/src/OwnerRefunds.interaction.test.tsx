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
  getOrder = () => json(order);
  getPreview = () => json(preview);
  getRefund = () => json(detail);
  post = () => json(decisions.deferred_notice.value, 201);
  vi.stubGlobal("fetch", vi.fn(async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/owner/me") return json(profile);
    if (init?.method === "POST") {
      posts.push({ body: JSON.parse(String(init.body)), key: new Headers(init.headers).get("Idempotency-Key") });
      return post();
    }
    if (url.startsWith("/api/owner/tasks?")) return json({ items: [{
      taskId: "11111111-1111-4111-8111-111111111111", kind: "refund_decision", waitStatus: "waiting",
      waitDueAt: null, order: preview.order, subject: {type: "order", id}, summary: "환불 결정",
      openedAt: "2026-11-13T03:00:00+09:00", closedAt: null,
    }], nextCursor: null, alertChannelFriend: false });
    if (url.includes("/refund-preview?")) return getPreview();
    if (url === `/api/owner/refunds/${refundId}`) return getRefund();
    if (url.startsWith("/api/owner/orders/")) { orderReads++; return getOrder(); }
    return error(404, "not_found");
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
function Location() {
  const l = useLocation();
  return <output>{l.pathname + l.search}</output>;
}
function Login() {
  const l = useLocation();
  return <><h1>로그인</h1><output>{l.state?.returnTo}</output></>;
}
function open(path = route) {
  return render(<MemoryRouter initialEntries={[path]}><Location /><Routes>
    <Route path="/owner/login" element={<Login />} />
    <Route path="/owner/*" element={<OwnerArea />} />
  </Routes></MemoryRouter>);
}
async function confirmDecision() {
  fireEvent.click(await screen.findByRole("button", { name: "환불 결정", exact: true }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText("손님에게 환불 금액 안내가 가요")).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", { name: "환불 결정" }));
}
async function confirmSent() {
  fireEvent.click(await screen.findByRole("button", {name:"보냄", exact:true}));
  fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", {name:"보냄", exact:true}));
}
it("정상 계산값·근거와 확인 창, 045→049→045 revision", async () => {
  open();
  await screen.findByText("환불 계산값 31,000원");
  expect(orderReads).toBe(2);
  expect(screen.getByText(/바탕 36,000원에서 수수료 5,000원/)).toBeTruthy();
  expect(screen.queryByLabelText("환불 없음")).toBeNull();
  await confirmDecision();
  await waitFor(() => expect(posts.length).toBe(1));
  expect(posts[0]?.body).toEqual({baseRevision:order.revision, cause:"customer_cancel", decision:"partial", amount:31000});
  await screen.findByText(refundRoute, {selector:"output"});
});
it("결정의 version_conflict는 새 계산값과 기존 입력을 보존", async () => {
  post = () => { order.revision = "new"; preview = {...preview, calculatedAmount: 32000, minAmount:32000}; return error(409,"version_conflict"); };
  open();
  fireEvent.change(await screen.findByLabelText("일부 환불 금액"), {target:{value:"35000"}});
  fireEvent.change(screen.getByLabelText("사유"), {target:{value:"직접 확인한 사유"}});
  await confirmDecision();
  await screen.findByText("그 사이 바뀌었어요. 지금 상태를 확인해 주세요");
  await screen.findByText("환불 계산값 32,000원");
  expect((screen.getByLabelText("일부 환불 금액") as HTMLInputElement).value).toBe("35000");
  expect((screen.getByLabelText("사유") as HTMLTextAreaElement).value).toBe("직접 확인한 사유");
});
it.each([[401,"unauthenticated","로그인"],[404,"not_found","찾을 수 없어요"],[422,"validation_failed","입력한 내용을 확인해 주세요"],[500,"internal","문제가 생겼어요. 다시 시도해 주세요"]] as const)("049 %s", async (status,code,label) => {
  getPreview = () => error(status,code);
  open();
  await screen.findByText(label);
});
it("060 계좌는 이 화면만, 보냄 확인 뒤 읽기 전용", async () => {
  post = () => {detail=structuredClone(details.sent.value); return json(sends.sent_deferred.value);};
  open(refundRoute);
  await screen.findByDisplayValue(detail.refundAccount.accountNumber);
  fireEvent.click(screen.getByLabelText("계좌 이체"));
  await confirmSent();
  await screen.findByText(/안내는 다음 대화 때 전해요/);
  expect(posts[0]?.body).toEqual({baseRevision:details.with_account.value.revision,method:"bank_transfer"});
  expect(screen.queryByRole("button", {name:"보냄", exact:true})).toBeNull();
});
it("060 계좌 없음: 카드 결제 취소는 계좌 없이 가능", async () => {
  detail=structuredClone(details.decided.value);
  post=()=>json({...sends.sent.value, refund:{...sends.sent.value.refund,method:"card_cancel",refundAccount:null}});
  open(refundRoute);
  await screen.findByText("상담에서 계좌를 받는 중이에요");
  fireEvent.click(screen.getByLabelText("카드 결제 취소"));
  await confirmSent();
  await screen.findByText("보냄을 남겼어요. 손님에게 환불 안내를 보냈어요");
  expect(posts[0]?.body).toEqual({baseRevision:detail.revision,method:"card_cancel"});
});
it("060 이미 보낸 환불은 다시 열어도 읽기 전용", async () => {
  detail=structuredClone(details.sent.value);
  open(refundRoute);
  await screen.findByText("보낸 시각");
  expect(screen.queryByRole("button",{name:"보냄", exact:true})).toBeNull();
});
