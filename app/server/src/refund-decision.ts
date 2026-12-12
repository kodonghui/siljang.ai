/** SPEC-047: 환불 금액 결정, 계좌 읽기, 실제 반환 뒤 보냄 표시. 돈을 옮기지 않는다. */
import { isAccountNumber, openAccountNumber, sealAccountNumber } from "./account-number";
import { requireJson } from "./body";
import { ownerOrderScope } from "./owner-order-list";
import { ApiError, fieldError } from "./problem";
import { paymentRefundCause, readRefundPaymentFacts } from "./refund-ledger-store";
import {
  calculateRefundPreview,
  type DecisionCause,
  lockRefundOrders,
  refundBasisView,
  refundCauses,
} from "./refund-preview";
import type { AccessRequest } from "./routes";
import { isUuid, type ShopDb } from "./shop-scope";
import { toShopIso } from "./time";

type Decision = "full" | "partial" | "none";
type Method = "bank_transfer" | "card_cancel";
type Account = { bankName: string; accountNumber: string; holderName: string };

function object(value: unknown, fields: readonly string[], field = "/") {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw fieldError(field, "bad_format");
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => !fields.includes(key))) throw fieldError(field, "unknown_field");
  return body;
}
function requiredText(value: unknown, field: string, max: number) {
  if (value === undefined) throw fieldError(field, "required");
  if (typeof value !== "string" || value.includes("\0")) throw fieldError(field, "bad_format");
  if (!value.trim()) throw fieldError(field, "too_short");
  if ([...value].length > max) throw fieldError(field, "too_long");
  return value;
}
function revision(value: unknown) {
  const text = requiredText(value, "/baseRevision", 64);
  if (!/^[A-Za-z0-9._-]+$/.test(text)) throw fieldError("/baseRevision", "bad_format");
  return text;
}
function optionalId(value: unknown, field: string, required: boolean) {
  if (value === undefined && !required) return undefined;
  if (!isUuid(value)) throw fieldError(field, "reference_not_found");
  return value.toLowerCase();
}
function cancel(cause: DecisionCause) {
  return cause === "customer_cancel" || cause === "shop_cancel";
}
function arrival(cause: DecisionCause) {
  return cause === "paid_after_cancel" || cause === "over_received";
}
function parseDecision(raw: unknown) {
  const x = object(raw, [
    "baseRevision",
    "cause",
    "decision",
    "amount",
    "changeRequestId",
    "paymentRequestId",
    "overrideReason",
  ]);
  const baseRevision = revision(x.baseRevision);
  if (x.cause === undefined) throw fieldError("/cause", "required");
  if (!refundCauses.includes(x.cause as DecisionCause)) throw fieldError("/cause", "not_allowed");
  const cause = x.cause as DecisionCause;
  if (x.decision === undefined) throw fieldError("/decision", "required");
  if (!["full", "partial", "none"].includes(x.decision as string)) throw fieldError("/decision", "not_allowed");
  const decision = x.decision as Decision;
  if (x.amount === undefined) throw fieldError("/amount", "required");
  if (typeof x.amount !== "number" || !Number.isInteger(x.amount)) throw fieldError("/amount", "bad_format");
  if (x.amount < 0 || x.amount > 100_000_000) throw fieldError("/amount", "out_of_range");
  if (x.changeRequestId !== undefined && cause !== "change_reduced")
    throw fieldError("/changeRequestId", "not_allowed");
  if (x.paymentRequestId !== undefined && !(cancel(cause) || arrival(cause)))
    throw fieldError("/paymentRequestId", "not_allowed");
  if (decision === "full" && cause === "change_reduced") throw fieldError("/decision", "not_allowed");
  if ((decision === "none") !== (x.amount === 0)) throw fieldError("/amount", "not_allowed");
  return {
    baseRevision,
    cause,
    decision,
    amount: x.amount,
    changeId: optionalId(x.changeRequestId, "/changeRequestId", cause === "change_reduced"),
    paymentId: optionalId(x.paymentRequestId, "/paymentRequestId", arrival(cause)),
    reason: x.overrideReason === undefined ? null : requiredText(x.overrideReason, "/overrideReason", 200),
  };
}
function parseSent(raw: unknown) {
  const x = object(raw, ["baseRevision", "method", "refundAccount"]);
  const baseRevision = revision(x.baseRevision);
  if (x.method === undefined) throw fieldError("/method", "required");
  if (x.method !== "bank_transfer" && x.method !== "card_cancel") throw fieldError("/method", "not_allowed");
  let account: Account | null = null;
  if (x.refundAccount !== undefined && x.refundAccount !== null) {
    if (x.method !== "bank_transfer") throw fieldError("/refundAccount", "not_allowed");
    const a = object(x.refundAccount, ["bankName", "accountNumber", "holderName"], "/refundAccount");
    if (a.accountNumber === undefined) throw fieldError("/refundAccount/accountNumber", "required");
    if (!isAccountNumber(a.accountNumber)) throw fieldError("/refundAccount/accountNumber", "bad_format");
    account = {
      bankName: requiredText(a.bankName, "/refundAccount/bankName", 30),
      accountNumber: a.accountNumber,
      holderName: requiredText(a.holderName, "/refundAccount/holderName", 30),
    };
  }
  return { baseRevision, method: x.method as Method, account };
}

/** 손님 스킬·입금 대조와 같은 순서로 안내의 외래 키 잠금을 얻는다. */
async function lockRecipient(db: ShopDb, orderId: string) {
  const rec = await db.found<{ customer_id: string; consultation_id: string }>(
    "SELECT customer_id,consultation_id FROM orders WHERE shop_id=$1 AND id=$2 AND personal_data_purged_at IS NULL",
    [orderId],
  );
  await db.found("SELECT id FROM customers WHERE shop_id=$1 AND id=$2 FOR KEY SHARE", [rec.customer_id]);
  await db.found("SELECT id FROM consultations WHERE shop_id=$1 AND id=$2 AND customer_id=$3 FOR KEY SHARE", [
    rec.consultation_id,
    rec.customer_id,
  ]);
}
async function refundOrderId(db: ShopDb, id: string) {
  const row = await db.found<{ order_id: string; cancelled_order_id: string | null }>(
    "SELECT order_id,cancelled_order_id FROM refunds WHERE shop_id=$1 AND id=$2",
    [id],
  );
  return row.cancelled_order_id ?? row.order_id;
}
export async function readRefund(db: ShopDb, id: string, r: AccessRequest, withAccount = false) {
  const orders = await lockRefundOrders(db, await refundOrderId(db, id));
  for (const o of [orders.requested, orders.root])
    if (o.finished_at !== null && +o.finished_at <= +r.services.now() - 30 * 86400000) throw new ApiError("not_found");
  const row = await db.found<{
    id: string;
    cause: string;
    decision: string;
    amount: number;
    calculated_amount: number;
    calc_basis: unknown;
    override_reason: string | null;
    method: Method | null;
    decided_at: Date;
    sent_at: Date | null;
    revision: string;
  }>(
    `SELECT id,cause,decision,amount,calculated_amount,calc_basis,override_reason,method,decided_at,sent_at,revision
     FROM public.read_order_refund($1,$2) WHERE shop_id=$1 AND order_id=$3`,
    [id, orders.root.id],
  );
  let refundAccount = null;
  if (withAccount) {
    const a = await db.found<{ bank_name: string | null; account_enc: string | null; holder_name: string | null }>(
      "SELECT bank_name,account_enc,holder_name FROM public.read_order_refund_account($1,$2) WHERE shop_id=$1",
      [id],
    );
    if (a.account_enc !== null)
      refundAccount = {
        bankName: a.bank_name,
        accountNumber: await openAccountNumber(
          r.services.fieldCrypto(),
          a.account_enc,
          "refunds.refund_account",
          db.scope.shopId,
        ),
        holderName: a.holder_name,
      };
  }
  return {
    body: {
      refundId: row.id,
      order: { orderId: orders.root.id, orderNo: orders.root.order_no },
      cause: row.cause,
      decision: row.decision,
      amount: row.amount,
      calculatedAmount: row.calculated_amount,
      basis: refundBasisView(row.calc_basis, orders.root.time_zone),
      overrideReason: row.override_reason,
      method: row.method,
      refundAccount,
      decidedAt: toShopIso(row.decided_at, orders.root.time_zone),
      sentAt: row.sent_at === null ? null : toShopIso(row.sent_at, orders.root.time_zone),
      revision: row.revision,
    },
    subjects: [orders.root.customer_id],
  };
}

export async function getRefund(r: AccessRequest) {
  ownerOrderScope(r);
  const id = r.pathId("refundId");
  return r.read((db) => readRefund(db, id, r, true));
}

export async function decideRefund(r: AccessRequest) {
  ownerOrderScope(r);
  const id = r.pathId("orderId");
  requireJson(r.req.raw);
  const raw = await r.body(),
    input = parseDecision(raw);
  const { cause, changeId, amount, decision, reason } = input;
  return r.command({
    pathIds: [id],
    body: raw,
    async execute(db) {
      await lockRecipient(db, id);
      const orders = await lockRefundOrders(db, id),
        { requested, root } = orders;
      const now = r.services.now();
      for (const o of [requested, root])
        if (o.finished_at !== null && +o.finished_at <= +now - 30 * 86400000) throw new ApiError("not_found");
      if (requested.id !== root.id && !cancel(cause)) throw new ApiError("invalid_state");
      const facts = await readRefundPaymentFacts(db, root.id);
      let paymentId = input.paymentId;
      let payment = facts.find((p) => p.id === paymentId);
      if (paymentId !== undefined && !payment) throw fieldError("/paymentRequestId", "reference_not_found");
      if (
        changeId !== undefined &&
        !(
          await db.run(
            "SELECT id FROM change_requests WHERE shop_id=$1 AND id=$2 AND order_id=$3 AND status='applied' AND amount_delta<0",
            [changeId, root.id],
          )
        ).rowCount
      )
        throw fieldError("/changeRequestId", "reference_not_found");
      const duplicate = await db.run<{ id: string }>(
        `SELECT id FROM refunds WHERE shop_id=$1 AND order_id=$2 AND
         (cancelled_order_id=$3 OR change_request_id=$4 OR (payment_request_id=$5 AND counted_arrived_amount=$6))`,
        [
          root.id,
          cancel(cause) ? id : null,
          changeId ?? null,
          arrival(cause) ? paymentId : null,
          payment?.arrived ?? null,
        ],
      );
      if (duplicate.rowCount) {
        const row = duplicate.rows.length === 1 ? duplicate.rows[0] : undefined;
        throw new ApiError("already_decided", row ? { refundId: row.id } : {});
      }
      if (String(requested.lock_version) !== input.baseRevision) throw new ApiError("version_conflict");
      if (requested.finished_at !== null || root.finished_at !== null) throw new ApiError("invalid_state");
      if (
        cancel(cause) &&
        (requested.status !== "cancelled" ||
          requested.cancel_kind !== (cause === "customer_cancel" ? "customer" : "shop"))
      )
        throw new ApiError("invalid_state");
      if (
        arrival(cause) &&
        (!payment ||
          paymentRefundCause(payment) !== cause ||
          payment.arrived <= Math.max(payment.confirmed, payment.counted))
      )
        throw new ApiError("invalid_state");
      const tasks = (
        await db.run<{ id: string; payment_request_id: string | null }>(
          `SELECT id,payment_request_id FROM owner_tasks WHERE shop_id=$1 AND order_id=$2 AND kind='refund_decision'
        AND closed_at IS NULL AND detail->>'cause'=$3 AND change_request_id IS NOT DISTINCT FROM $4::uuid
        AND ($5::uuid IS NULL OR payment_request_id=$5)
        ORDER BY id`,
          [id, cause, changeId ?? null, paymentId ?? null],
        )
      ).rows;
      if (tasks.length !== 1 || !tasks[0]) throw new ApiError("invalid_state");
      const task = tasks[0];
      if (task.payment_request_id !== null && paymentId === undefined) {
        paymentId = task.payment_request_id;
        payment = facts.find((p) => p.id === paymentId);
        if (!payment || !cancel(cause) || paymentRefundCause(payment) !== cause) throw new ApiError("invalid_state");
      }
      if (cancel(cause) && payment !== undefined && (paymentRefundCause(payment) !== cause || payment.counted !== 0))
        throw new ApiError("invalid_state");
      const preview = await calculateRefundPreview(db, orders, cause, changeId, paymentId, now, "/");
      if (amount > preview.maxAmount) throw fieldError("/amount", "exceeds_received");
      if (amount < preview.calculatedAmount) throw fieldError("/amount", "below_calculated");
      if (decision === "full" && amount !== (arrival(cause) ? preview.calculatedAmount : preview.maxAmount))
        throw fieldError("/amount", "not_allowed");
      if (amount !== preview.calculatedAmount && reason === null) throw fieldError("/overrideReason", "required");
      if (amount === preview.calculatedAmount && reason !== null) throw fieldError("/overrideReason", "not_allowed");
      const saved = await db.found<{ id: string | null }>(
        "SELECT public.decide_order_refund($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) AS id FROM shops WHERE id=$1",
        [
          id,
          root.id,
          task.id,
          paymentId ?? null,
          changeId ?? null,
          cause,
          decision,
          amount,
          preview.calculatedAmount,
          JSON.stringify(preview.basis),
          reason,
          requested.lock_version,
          payment?.arrived ?? null,
          now,
        ],
      );
      if (!saved.id) throw new ApiError("invalid_state");
      const shown = await readRefund(db, saved.id, r);
      return {
        result: {
          status: 201,
          code: "done",
          ref: { refundId: saved.id, orderId: id, customerNotice: amount > 0 ? "deferred" : "none" },
          body: { outcome: "done", refund: shown.body, customerNotice: amount > 0 ? "deferred" : "none" },
        },
        access: { action: "change", subjects: shown.subjects },
      };
    },
    async render(db, stored) {
      const { refundId, orderId, customerNotice } = stored.ref;
      if (!isUuid(refundId) || orderId !== id || !["deferred", "none"].includes(customerNotice as string))
        throw new ApiError("internal");
      const shown = await readRefund(db, refundId, r);
      return {
        body: { outcome: "done", refund: shown.body, customerNotice },
        access: { action: "read", subjects: shown.subjects },
      };
    },
  });
}

export async function markRefundSent(r: AccessRequest) {
  ownerOrderScope(r);
  const id = r.pathId("refundId");
  requireJson(r.req.raw);
  const raw = await r.body(),
    input = parseSent(raw);
  return r.command({
    pathIds: [id],
    body: raw,
    async execute(db) {
      const orderId = await refundOrderId(db, id);
      await lockRecipient(db, orderId);
      const current = await readRefund(db, id, r);
      let outcome = "unchanged";
      if (current.body.sentAt === null) {
        if (current.body.amount === 0) throw new ApiError("invalid_state");
        if (current.body.revision !== input.baseRevision) throw new ApiError("version_conflict");
        const sealed =
          input.account === null
            ? null
            : await sealAccountNumber(
                r.services.fieldCrypto(),
                input.account.accountNumber,
                "refunds.refund_account",
                db.scope.shopId,
              );
        const result = await db.found<{ result: string }>(
          "SELECT public.mark_order_refund_sent($1,$2,$3,$4,$5,$6,$7,$8,$9) AS result FROM shops WHERE id=$1",
          [
            id,
            input.baseRevision,
            input.method,
            input.account?.bankName ?? null,
            sealed?.enc ?? null,
            sealed?.last4 ?? null,
            input.account?.holderName ?? null,
            r.services.now(),
          ],
        );
        if (result.result === "account_required") throw fieldError("/refundAccount", "required");
        if (result.result !== "done" && result.result !== "unchanged") throw new ApiError("invalid_state");
        outcome = result.result;
      }
      const shown = outcome === "done" ? await readRefund(db, id, r) : current;
      return {
        result: {
          status: 200,
          code: outcome,
          ref: { refundId: id, outcome },
          body: { outcome, refund: shown.body, customerNotice: outcome === "done" ? "deferred" : "none" },
        },
        access: { action: outcome === "done" ? "change" : "read", subjects: shown.subjects },
      };
    },
    async render(db, stored) {
      const { refundId, outcome } = stored.ref;
      if (refundId !== id || (outcome !== "done" && outcome !== "unchanged")) throw new ApiError("internal");
      const shown = await readRefund(db, id, r);
      return {
        body: { outcome, refund: shown.body, customerNotice: outcome === "done" ? "deferred" : "none" },
        access: { action: "read", subjects: shown.subjects },
      };
    },
  });
}
