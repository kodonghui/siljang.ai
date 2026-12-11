import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { parse } from "yaml";
import type { ReconciliationInput } from "./owner-order-types";
import { reconcilePayment, reconciliationText } from "./owner-payments-api";

const api = parse(readFileSync(resolve(process.cwd(), "../../api/openapi.yaml"), "utf8"));
const path = "/owner/payment-requests/{paymentRequestId}/reconciliation";
const examples = api.paths[path].post.responses[200].content["application/json"].examples;
const shop = api.paths["/owner/me"].get.responses[200].content["application/json"].examples.mvp.value.shop.shopId;
afterEach(() => vi.unstubAllGlobals());
it.each([
  ["confirmed", "received", "입금됨을 남겼어요. 주문이 확정됐어요"],
  ["mismatch", "mismatch", "금액 불일치를 남겼어요. 결제 기한을 멈추고 자리를 지켜요"],
  ["difference_applied", "resolved", "차액을 확인해 변경을 반영했어요"],
  ["paid_after_cancel", "received", "취소된 주문에 들어온 입금이에요. 환불을 정해 주세요"],
  ["arrived", "arrived", "들어온 입금을 남겼어요. 환불을 정해 주세요"],
  ["arrived_again", "arrived", "들어온 입금을 남겼어요. 환불을 정해 주세요"],
  ["voided", "void", "결제 확인을 취소했어요. 주문을 결제 기다림으로 되돌리고 손님에게 정정 안내를 보냈어요"],
  ["change_closed", "close_change", "변경을 닫았어요. 들어온 금액은 환불을 정해 주세요"],
  ["unchanged", "received", "이미 입금됨으로 남긴 안내예요"],
] as const)("계약의 200 예시 %s", async (name, result, label) => {
  const fixture = examples[name].value;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(JSON.stringify(fixture), { status: 200 })),
  );
  const r = await reconcilePayment(
    fixture.paymentRequest.paymentRequestId,
    shop,
    { result, baseRevision: "1" } satisfies ReconciliationInput,
    "synthetic-key-0001",
  );
  expect(r.ok).toBe(true);
  if (!r.ok) return;
  expect(reconciliationText(result, r.data)).toBe(label);
  expect(r.data).not.toHaveProperty("order");
  expect(r.data).not.toHaveProperty("changeRequest");
});
