/** API-047: 사장님이 결제 기한 지난 주문을 고른다. */
import { requireJson } from "./body";
import { readOwnerOrder } from "./owner-order-detail";
import { ownerOrderScope } from "./owner-order-list";
import { cancelOverdueOrderInTransaction, type OverdueDecision } from "./payment-overdue";
import { ApiError, fieldError } from "./problem";
import { readRequestKey } from "./request-key";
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
  if (input.decision === "wait") {
    // TASK-099 전에는 임시 409를 요청 키의 최종 결과로 기록하지 않는다.
    readRequestKey(r.req.raw.headers);
    return r.read(async (tx) => {
      await cancelOverdueOrderInTransaction(tx, id, r.services.now(), { ownerId: owner, input });
      throw new ApiError("invalid_state");
    });
  }
  const display = async (db: ShopDb) => {
    const result = await readOwnerOrder(db, id, owner, r);
    return { body: { outcome: "done", order: result.body, paymentRequest: null }, subjects: result.subjects };
  };
  return r.command({
    pathIds: [id],
    body: raw,
    async execute(tx) {
      await cancelOverdueOrderInTransaction(tx, id, r.services.now(), { ownerId: owner, input });
      const result = await display(tx);
      return {
        result: { status: 200, code: "done", ref: { orderId: id, paymentRequestId: null }, body: result.body },
        access: { action: "change", subjects: result.subjects },
      };
    },
    async render(tx, stored) {
      if (stored.ref.orderId !== id || stored.ref.paymentRequestId !== null) throw new ApiError("internal");
      const result = await display(tx);
      return { body: result.body, access: { action: "read", subjects: result.subjects } };
    },
  });
}
