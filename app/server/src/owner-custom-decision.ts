/** API-046: 명령 입력과 저장 결과의 응답 변환. */
import { requireJson } from "./body";
import { type CustomDecision, decideCustomOrderInTransaction } from "./custom-order-decision";
import { readOwnerOrder } from "./owner-order-detail";
import { ownerOrderScope } from "./owner-order-list";
import { ApiError, fieldError } from "./problem";
import type { AccessRequest } from "./routes";
import type { ShopDb } from "./shop-scope";

function reason(value: unknown, field: string, required = false): string | undefined {
  if (value === undefined) {
    if (required) throw fieldError(field, "required");
    return undefined;
  }
  if (typeof value !== "string" || value.includes("\0") || /[\uD800-\uDFFF]/u.test(value))
    throw fieldError(field, "bad_format");
  if (required && !value.trim()) throw fieldError(field, "too_short");
  if ([...value].length > 200) throw fieldError(field, "too_long");
  return value;
}
export function parseCustomDecision(raw: unknown): CustomDecision {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw fieldError("/", "bad_format");
  const body = raw as Record<string, unknown>;
  for (const key of Object.keys(body))
    if (!["baseRevision", "decision", "amount", "amountChangeReason", "rejectReason", "confirm"].includes(key))
      throw fieldError("/", "unknown_field");
  if (body.baseRevision === undefined) throw fieldError("/baseRevision", "required");
  if (typeof body.baseRevision !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(body.baseRevision))
    throw fieldError("/baseRevision", "bad_format");
  const decision = body.decision;
  if (decision === undefined) throw fieldError("/decision", "required");
  if (decision !== "accept" && decision !== "accept_with_amount" && decision !== "reject")
    throw fieldError("/decision", "not_allowed");
  const confirm = body.confirm === undefined ? [] : body.confirm;
  if (!Array.isArray(confirm) || confirm.some((x) => x !== "overbooking" && x !== "closed_day"))
    throw fieldError("/confirm", "not_allowed");
  if (confirm.length > 2) throw fieldError("/confirm", "too_many");
  if (new Set(confirm).size !== confirm.length) throw fieldError("/confirm", "duplicate");
  if (decision === "accept_with_amount") {
    if (body.amount === undefined) throw fieldError("/amount", "required");
    if (typeof body.amount !== "number" || !Number.isInteger(body.amount)) throw fieldError("/amount", "bad_format");
    if (body.amount < 1 || body.amount > 10000000) throw fieldError("/amount", "out_of_range");
    if (body.rejectReason !== undefined) throw fieldError("/rejectReason", "not_allowed");
    const amountChangeReason = reason(body.amountChangeReason, "/amountChangeReason", true);
    if (amountChangeReason === undefined) throw fieldError("/amountChangeReason", "required");
    return { baseRevision: body.baseRevision, decision, amount: body.amount, amountChangeReason, confirm };
  }
  if (body.amount !== undefined) throw fieldError("/amount", "not_allowed");
  if (body.amountChangeReason !== undefined) throw fieldError("/amountChangeReason", "not_allowed");
  if (decision === "accept" && body.rejectReason !== undefined) throw fieldError("/rejectReason", "not_allowed");
  const rejectReason = reason(body.rejectReason, "/rejectReason");
  return {
    baseRevision: body.baseRevision,
    decision,
    confirm,
    ...(rejectReason === undefined ? {} : { rejectReason }),
  };
}
export async function decideOwnerCustomOrder(r: AccessRequest): Promise<Response> {
  const owner = ownerOrderScope(r),
    id = r.pathId("orderId");
  requireJson(r.req.raw);
  const raw = await r.body(),
    input = parseCustomDecision(raw);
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
      const paymentId = await decideCustomOrderInTransaction(
        tx,
        id,
        owner,
        input,
        r.services.now(),
        r.services.customerNoticeSendEnabled,
      );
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
