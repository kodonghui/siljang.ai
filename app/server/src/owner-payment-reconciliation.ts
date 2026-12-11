/** API-059: 검증과 요청 키, 공통 입금 대조 함수의 연결. */
import { requireJson } from "./body";
import { readOwnerChangeRequest } from "./owner-change-request";
import { camel, readOwnerOrder } from "./owner-order-detail";
import { ownerOrderScope } from "./owner-order-list";
import { readOwnerPaymentRequest } from "./owner-payment-requests";
import {
  parseReconciliation,
  type ReconciliationOutcome,
  reconcilePaymentInTransaction,
} from "./payment-reconciliation";
import { ApiError } from "./problem";
import type { AccessRequest } from "./routes";
import { isUuid, type ShopDb } from "./shop-scope";

export async function reconcileOwnerPaymentRequest(r: AccessRequest): Promise<Response> {
  const owner = ownerOrderScope(r),
    id = r.pathId("paymentRequestId");
  requireJson(r.req.raw);
  const raw = await r.body(),
    input = parseReconciliation(raw);
  async function display(tx: ShopDb, ref: ReconciliationOutcome) {
    const order = await readOwnerOrder(tx, ref.orderId, owner, r);
    const paymentRequest = await readOwnerPaymentRequest(tx, id, owner, r.services.now());
    if (paymentRequest.orderId !== ref.orderId) throw new ApiError("internal");
    let payment = null;
    if (ref.paymentId !== null) {
      const row = await tx.found<Record<string, unknown> & { time_zone: string }>(
        `SELECT p.id AS payment_id,p.payment_request_id,p.amount,p.resolution,p.confirmed_at,p.voided_at,p.void_reason,s.time_zone
        FROM payments p JOIN shops s ON s.id=$1 WHERE p.shop_id=$1 AND p.order_id=$2 AND p.payment_request_id=$3 AND p.id=$4`,
        [ref.orderId, id, ref.paymentId],
      );
      const { time_zone, ...other } = row;
      payment = camel(other, time_zone);
    }
    const changeRequest =
      ref.changeRequestId === undefined
        ? null
        : (await readOwnerChangeRequest(tx, ref.changeRequestId, owner, r.services.now())).body;
    return {
      body: {
        outcome: ref.outcome,
        paymentRequest: paymentRequest.body,
        payment,
        order: order.body,
        changeRequest,
      },
      subjects: order.subjects,
    };
  }
  return r.command({
    pathIds: [id],
    body: raw,
    async execute(tx) {
      const ref = await reconcilePaymentInTransaction(
        tx,
        id,
        owner,
        input,
        r.services.now(),
        r.services.customerNoticeSendEnabled,
      );
      const shown = await display(tx, ref);
      return {
        result: { status: 200, code: ref.outcome, ref: { ...ref, paymentRequestId: id }, body: shown.body },
        access: { action: ref.outcome === "done" ? "change" : "read", subjects: shown.subjects },
      };
    },
    async render(tx, stored) {
      const { orderId, paymentId, outcome, paymentRequestId, changeRequestId } = stored.ref;
      if (
        !isUuid(orderId) ||
        !(paymentId === null || isUuid(paymentId)) ||
        (outcome !== "done" && outcome !== "unchanged") ||
        paymentRequestId !== id ||
        (changeRequestId !== undefined && !isUuid(changeRequestId))
      )
        throw new ApiError("internal");
      const shown = await display(tx, {
        orderId,
        paymentId,
        outcome,
        ...(isUuid(changeRequestId) ? { changeRequestId } : {}),
      });
      return { body: shown.body, access: { action: "read", subjects: shown.subjects } };
    },
  });
}
