/** TASK-092: 맞춤 주문의 단일 업무 트랜잭션(SPEC-031, A32). */
import { lockCalendarSettingsForRead } from "./calendar";
import { createPaymentRequestNotice } from "./customer-notice-store";
import { eventKeys, insertOnce } from "./event-keys";
import { orderCutoffAt, paymentDueCapAt } from "./order-payment-deadline";
import { ApiError, CUSTOM_ORDER_NO_ANSWER_DETAIL, fieldError } from "./problem";
import type { ShopDb } from "./shop-scope";
import { holdOrderSlotInTransaction } from "./slot-holds";

export interface CustomDecision {
  readonly baseRevision: string;
  readonly decision: "accept" | "accept_with_amount" | "reject";
  readonly amount?: number;
  readonly amountChangeReason?: string;
  readonly rejectReason?: string;
  readonly confirm: readonly ("overbooking" | "closed_day")[];
}
interface Order {
  id: string;
  kind: string;
  status: string;
  version: number;
  lock_version: number;
  accepted_at: Date | null;
  rejected_at: Date | null;
  cancel_kind: string | null;
  pickup_day: string;
  pickup_at: Date;
  requested_at: Date;
  time_zone: string;
  customer_id: string;
  consultation_id: string;
}
interface Quote {
  amount: number;
  amount_max: number | null;
  display_kind: "fixed" | "from" | "range";
}
const closed = () => new ApiError("invalid_state", { detail: CUSTOM_ORDER_NO_ANSWER_DETAIL });

/**
 * 기존 주문/결제의 잠금 순서(slot-holds·owner-wait-job): 주문 → 결제 → 날짜.
 * 주문 요청 때의 공통 캘린더 설정 공유 잠금으로 결제 상한과 자리 판정의 설정을 맞춘다.
 * 업무 변경·이벤트 키·할 일 종료는 호출자의 접속기록/요청 키 트랜잭션에서 모두 커밋 또는 롤백한다.
 */
export async function decideCustomOrderInTransaction(
  db: ShopDb,
  id: string,
  owner: string,
  input: CustomDecision,
  now: Date,
  sendEnabled = false,
): Promise<string | null> {
  if (db.scope.via.kind !== "owner" || db.scope.via.ownerId !== owner) throw new ApiError("not_found");
  const o = await db.found<Order>(
    `SELECT o.id,o.kind,o.status,o.version,o.lock_version,o.accepted_at,o.rejected_at,o.cancel_kind,o.pickup_day::text,o.pickup_at,o.requested_at,
      s.time_zone,o.customer_id,o.consultation_id FROM orders o JOIN shops s ON s.id=$1 AND s.owner_id=$3
      WHERE o.shop_id=$1 AND o.id=$2 AND o.personal_data_purged_at IS NULL AND (o.finished_at IS NULL OR o.finished_at>$4::timestamptz-interval '30 days')
      FOR UPDATE OF o`,
    [id, owner, now],
  );
  if (o.kind !== "custom") throw new ApiError("invalid_state");
  if (o.status === "cancelled") {
    if (o.cancel_kind === "no_answer") throw closed();
    throw new ApiError("order_cancelled");
  }
  if (o.accepted_at !== null || o.rejected_at !== null) throw new ApiError("already_decided");
  if (o.status !== "requested" || o.version !== 1) throw new ApiError("invalid_state");
  if (String(o.lock_version) !== input.baseRevision) throw new ApiError("version_conflict");

  await lockCalendarSettingsForRead(db);
  const cutoff = await orderCutoffAt(db, o.pickup_day, o.time_zone);
  // 이미 마감된 날의 추가 주문 요청은 owner-wait-subject와 같이 픽업 일시까지 답할 수 있다.
  if (now >= paymentDueCapAt(cutoff, o.pickup_at, o.requested_at) || now >= o.pickup_at) throw closed();
  const cap = paymentDueCapAt(cutoff, o.pickup_at, now);

  if (input.decision === "reject") {
    const rejected = await db.run(
      `UPDATE orders SET status='rejected',rejected_at=$3,reject_reason=$4,lock_version=lock_version+1,updated_at=$3
      WHERE shop_id=$1 AND id=$2 AND status='requested' AND lock_version=$5`,
      [id, now, input.rejectReason ?? null, o.lock_version],
    );
    if (rejected.rowCount !== 1) throw new Error("order changed after lock");
    const body = input.rejectReason?.trim()
      ? `사장님이 맞춤 주문을 받기 어렵다고 답했어요. 사유: ${input.rejectReason}`
      : "사장님이 맞춤 주문을 받기 어렵다고 답했어요";
    await insertOnce(
      db,
      "notifications",
      `INSERT INTO notifications (shop_id, event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
      VALUES ($1, $2,$3,$4,$5,'custom_rejected','custom_rejected:v1',$6,'deferred',$7)
      ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
      [eventKeys.notice(id, "custom_rejected"), o.customer_id, o.consultation_id, id, body, now],
    );
    await closeTask(db, id, now);
    return null;
  }

  const quote = await db.found<Quote>(
    `SELECT q.amount,q.amount_max,q.display_kind
    FROM order_details d JOIN quotes q ON q.shop_id=$1 AND q.id=d.quote_id
    WHERE d.shop_id=$1 AND d.order_id=$2 AND d.version=1 AND d.source='request' AND q.order_kind='custom'`,
    [id],
  );
  if (input.decision === "accept" && quote.display_kind !== "fixed") throw fieldError("/amount", "required");
  const amount = input.amount ?? quote.amount;
  if (amount < 1 || amount > 10000000) throw fieldError("/amount", "out_of_range");
  if (quote.display_kind !== "fixed" && amount < quote.amount) throw fieldError("/amount", "below_quote_min");
  const changed =
    input.decision === "accept_with_amount" && (quote.display_kind !== "fixed" || amount !== quote.amount);
  const needsAmountConfirm =
    changed && amount > (quote.display_kind === "range" ? (quote.amount_max ?? quote.amount) : quote.amount);
  const version = o.version + (changed ? 1 : 0);
  if (changed) {
    const detail = await db.found<{ id: string }>(
      `INSERT INTO order_details(shop_id,order_id,version,source,quote_id,price_list_id,pickup_at,courier_pickup,
      size_option_id,flavor_option_id,design_option_id,design_id,design_notes,lettering,colors,allergy_consent,allergy_consent_version,
      allergy_consent_at,allergy_answer,excluded_ingredients,customer_name,customer_phone,amount,amount_change_reason,created_at)
      SELECT $1,$2,$3,'owner_amount_change',d.quote_id,d.price_list_id,d.pickup_at,d.courier_pickup,d.size_option_id,
      d.flavor_option_id,d.design_option_id,d.design_id,d.design_notes,d.lettering,d.colors,d.allergy_consent,d.allergy_consent_version,
      d.allergy_consent_at,d.allergy_answer,d.excluded_ingredients,d.customer_name,d.customer_phone,$4,$5,$6
      FROM order_details d WHERE d.shop_id=$1 AND d.order_id=$2 AND d.version=$7 RETURNING id`,
      [id, version, amount, input.amountChangeReason, now, o.version],
    );
    await db.run(
      `INSERT INTO order_detail_extras(shop_id,order_detail_id,price_list_id,option_id)
      SELECT $1,$2,e.price_list_id,e.option_id FROM order_detail_extras e JOIN order_details prev ON prev.shop_id=$1 AND prev.id=e.order_detail_id
      WHERE e.shop_id=$1 AND prev.order_id=$3 AND prev.version=$4`,
      [detail.id, id, o.version],
    );
  }
  // 먼저 수락한 버전을 연결해야 결제 안내와 가예약의 업무 제약을 만족한다.
  const accepted = await db.run(
    `UPDATE orders SET status='awaiting_payment',accepted_at=$3,accepted_version=$4,version=$4,amount=$5,
    lock_version=lock_version+1,updated_at=$3 WHERE shop_id=$1 AND id=$2 AND status='requested' AND lock_version=$6`,
    [id, now, version, amount, o.lock_version],
  );
  if (accepted.rowCount !== 1) throw new Error("order changed after lock");
  const account = await db.found<{ id: string; card_payment_url: string | null }>(
    "SELECT id,card_payment_url FROM payment_accounts WHERE shop_id=$1 AND retired_at IS NULL FOR SHARE",
  );
  const payment = await db.found<{ id: string }>(
    `INSERT INTO payment_requests(shop_id,order_id,kind,event_key,amount,requested_amount,needs_amount_confirm,
    payment_account_id,card_payment_url,issued_at,due_at,due_cap_at)
    VALUES($1,$2,'first',$3,$4,$5,$6,$7,$8,$9,$10,$10) RETURNING id`,
    [
      id,
      eventKeys.pay(id, "first"),
      amount,
      changed ? quote.amount : null,
      needsAmountConfirm,
      account.id,
      account.card_payment_url,
      now,
      cap,
    ],
  );
  const hold = await holdOrderSlotInTransaction(db, {
    orderId: id,
    paymentRequestId: payment.id,
    now,
    expectedOrderRevision: o.lock_version + 1,
    ownerConfirmed: input.confirm.length > 0,
    ownerConfirmationKinds: input.confirm,
  });
  if (hold.kind === "confirmation_required" || hold.kind === "day_full")
    throw new ApiError("confirmation_required", {
      confirm: [{ kind: hold.reason === "day_off" ? "closed_day" : "overbooking", day: o.pickup_day }],
    });
  if (hold.kind !== "held") throw new Error("custom order slot unavailable");
  // 새 금액 확인이 필요하면 안내는 보류 상태로 기록된다. 카드 제작은 SPEC-076 후속 작업이다.
  if (!(await createPaymentRequestNotice(db, payment.id, now, { sendEnabled: sendEnabled && !needsAmountConfirm })))
    throw new Error("payment notice unavailable");
  await closeTask(db, id, now);
  return payment.id;
}
async function closeTask(db: ShopDb, id: string, now: Date) {
  const { allowed } = await db.found<{ allowed: boolean }>(
    "SELECT public.close_answered_custom_order_tasks($1,$2,$3) AS allowed FROM shops WHERE id=$1",
    [id, now],
  );
  if (!allowed) throw new Error("custom order task transition failed");
}
