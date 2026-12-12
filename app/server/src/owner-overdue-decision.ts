/** API-047: 사장님이 결제 기한 지난 주문을 고른다. */
import { requireJson } from "./body";
import { readOwnerOrder } from "./owner-order-detail";
import { ownerOrderScope } from "./owner-order-list";
import {
  cancelOverdueOrderInTransaction,
  type OverdueDecision,
  reissueOverdueOrderInTransaction,
} from "./payment-overdue";
import { ApiError, fieldError } from "./problem";
import type { AccessRequest } from "./routes";
import type { ShopDb } from "./shop-scope";

export function parseOverdueDecision(raw: unknown): OverdueDecision {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw fieldError("/", "bad_format");
  const body = raw as Record<string, unknown>;
  for (const key of Object.keys(body))
    if (!["baseRevision", "decision", "confirm"].includes(key)) throw fieldError("/", "unknown_field");
  if (body.baseRevision === undefined) throw fieldError("/baseRevision", "required");
  if (typeof body.baseRevision !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(body.baseRevision))
    throw fieldError("/baseRevision", "bad_format");
  const decision = body.decision;
  if (decision === undefined) throw fieldError("/decision", "required");
  if (decision !== "wait" && decision !== "cancel") throw fieldError("/decision", "not_allowed");
  const confirm = body.confirm === undefined ? [] : body.confirm;
  if (!Array.isArray(confirm) || confirm.some((x) => x !== "overbooking" && x !== "closed_day" && x !== "past_cutoff"))
    throw fieldError("/confirm", "not_allowed");
  if (confirm.length > 3) throw fieldError("/confirm", "too_many");
  if (new Set(confirm).size !== confirm.length) throw fieldError("/confirm", "duplicate");
  return { baseRevision: body.baseRevision, decision, confirm };
}

export async function decideOwnerOverdueOrder(r: AccessRequest): Promise<Response> {
  const owner = ownerOrderScope(r),
    id = r.pathId("orderId");
  requireJson(r.req.raw);
  const raw = await r.body(),
    input = parseOverdueDecision(raw);
  const display = async (db: ShopDb, paymentId: string | null) => {
    const result = await readOwnerOrder(db, id, owner, r);
    const paymentRequest =
      paymentId === null
        ? null
        : result.body.paymentRequests.find((x) => (x as Record<string, unknown>).paymentRequestId === paymentId);
    if (paymentRequest === undefined) throw new ApiError("internal");
    return { body: { outcome: "done", order: result.body, paymentRequest }, subjects: result.subjects };
  };
  return r.command({
    pathIds: [id],
    body: raw,
    async execute(tx) {
      const choice = { ownerId: owner, input };
      let paymentId: string | null = null;
      if (input.decision === "wait")
        paymentId = await reissueOverdueOrderInTransaction(
          tx,
          id,
          r.services.now(),
          choice,
          r.services.customerNoticeSendEnabled,
        );
      else await cancelOverdueOrderInTransaction(tx, id, r.services.now(), choice);
      const result = await display(tx, paymentId);
      return {
        result: { status: 200, code: "done", ref: { orderId: id, paymentRequestId: paymentId }, body: result.body },
        access: { action: "change", subjects: result.subjects },
      };
    },
    async render(tx, stored) {
      if (
        stored.ref.orderId !== id ||
        (stored.ref.paymentRequestId !== null && typeof stored.ref.paymentRequestId !== "string")
      )
        throw new ApiError("internal");
      const result = await display(tx, stored.ref.paymentRequestId);
      return { body: result.body, access: { action: "read", subjects: result.subjects } };
    },
  });
}
