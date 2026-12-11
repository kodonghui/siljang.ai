/** SPEC-076: 서버가 전하는 결제 안내의 금액 카드만 실행한다. */
import { lockCalendarDay } from "./calendar";
import { cardExpiresAt, NOT_YOURS } from "./confirm-card";
import type { ConfirmCardAnswer } from "./confirm-card-store";
import { eventKeys, insertOnce } from "./event-keys";
import { isUuid, type ShopDb } from "./shop-scope";
import { releaseClosedChangeSlotInTransaction } from "./slot-holds";

export interface AmountCardRow {
  id: string;
  kind: "amount_confirm";
  card_key: string;
  customer_id: string;
  consultation_id: string;
  order_id: string;
  order_version: number;
  created_at: Date;
  expires_at: Date;
  used_at: Date | null;
  outcome: string | null;
  payload: {
    amountPrepared?: boolean;
    amountDeliveredAt?: string;
    paymentRequestId?: string;
    result?: { outcome: string; text: string };
  };
}
interface Target {
  id: string;
  order_id: string;
  consultation_id: string;
  card_id: string | null;
  card_block_id: string | null;
  notice_status: string;
  notice_sent_at: Date | null;
  reply_claim_until: Date | null;
  order_version: number;
}
interface LockedPayment {
  id: string;
  kind: string;
  status: string;
  amount: number;
  order_status: string;
  order_kind: string;
  order_version: number;
  change_request_id: string | null;
  change_status: string | null;
  amount_card_id: string | null;
  amount_confirmed_at: Date | null;
  amount_declined_at: Date | null;
  needs_amount_confirm: boolean;
  arrived_amount: number | null;
  issued_at: Date;
  due_cap_at: Date;
  payment_due_hours: number;
  notice_id: string;
}
async function lockPayment(
  db: ShopDb,
  orderId: string,
  paymentId: string,
  customerId: string,
  consultationId: string,
): Promise<LockedPayment | undefined> {
  const locked = await db.run(
    `SELECT id FROM orders WHERE shop_id=$1 AND id=$2 AND customer_id=$3 AND consultation_id=$4
      AND personal_data_purged_at IS NULL FOR UPDATE`,
    [orderId, customerId, consultationId],
  );
  if (locked.rowCount !== 1) return undefined;
  return (
    await db.run<LockedPayment>(
      `SELECT p.id,p.kind,p.status,p.amount,p.change_request_id,p.amount_card_id,p.amount_confirmed_at,p.amount_declined_at,
       p.needs_amount_confirm,p.arrived_amount,p.issued_at,p.due_cap_at,o.status AS order_status,o.kind AS order_kind,
       o.version AS order_version,r.payment_due_hours,cr.status AS change_status,n.id AS notice_id
       FROM payment_requests p JOIN orders o ON o.shop_id=$1 AND o.id=p.order_id
       JOIN operating_rules r ON r.shop_id=$1 AND r.id=o.operating_rules_id
       JOIN notifications n ON n.shop_id=$1 AND n.order_id=o.id AND n.customer_id=o.customer_id
         AND n.consultation_id=o.consultation_id AND n.event_key='notice:'||p.id::text||':payment_request'
         AND n.kind='payment_request' AND n.status<>'dropped'
       LEFT JOIN change_requests cr ON cr.shop_id=$1 AND cr.id=p.change_request_id AND cr.order_id=o.id
       WHERE p.shop_id=$1 AND p.id=$2 AND p.order_id=$3 FOR UPDATE OF p`,
      [paymentId, orderId],
    )
  ).rows[0];
}
function awaiting(p: LockedPayment, at: Date): boolean {
  return (
    p.status === "open" &&
    p.needs_amount_confirm &&
    p.amount_confirmed_at === null &&
    p.amount_declined_at === null &&
    p.arrived_amount === null &&
    p.issued_at <= at &&
    p.due_cap_at > at &&
    (p.kind === "difference"
      ? p.order_status === "confirmed" && p.change_status === "awaiting_difference"
      : ["first", "reissue"].includes(p.kind) && p.order_status === "awaiting_payment" && p.order_kind === "custom")
  );
}

/** 결제 확인 요청의 소스도 주문을 잡기 전에 새 금액 카드의 잠금 순서를 지킨다. */
export async function lockAmountCardBeforeOrder(
  db: ShopDb,
  input: { orderId: string; customerId: string; consultationId: string },
) {
  await db.run(
    `SELECT k.id FROM confirm_cards k JOIN payment_requests p ON p.shop_id=$1 AND p.amount_card_id=k.id AND p.order_id=k.order_id
    WHERE k.shop_id=$1 AND k.order_id=$2 AND k.customer_id=$3 AND k.consultation_id=$4 AND k.kind='amount_confirm'
      AND p.status='open' AND p.needs_amount_confirm AND p.amount_confirmed_at IS NULL ORDER BY k.id FOR UPDATE OF k`,
    [input.orderId, input.customerId, input.consultationId],
  );
}

/** 손님 → 기존 카드 → 주문 → 결제. 카드 수락 시점에는 만들지 않는다. */
export async function prepareAmountCardForNotice(
  db: ShopDb,
  noticeId: string,
  customerId: string,
  now: Date,
  preview = false,
  expected?: { orderVersion: number; amount: number },
  reuseAmountCardKeys: readonly string[] = [],
): Promise<{ card_key: string; card_block_id: string; expires_at: Date } | undefined> {
  if (
    !preview &&
    (await db.run("SELECT id FROM customers WHERE shop_id=$1 AND id=$2 FOR UPDATE", [customerId])).rowCount !== 1
  )
    return;
  const target = (
    await db.run<Target>(
      `SELECT p.id,p.order_id,p.amount_card_id AS card_id,o.consultation_id,o.version AS order_version,ch.card_block_id,n.status AS notice_status,n.sent_at AS notice_sent_at,n.reply_claim_until
       FROM notifications n JOIN orders o ON o.shop_id=$1 AND o.id=n.order_id AND o.customer_id=n.customer_id
       JOIN payment_requests p ON p.shop_id=$1 AND p.order_id=o.id AND n.event_key='notice:'||p.id::text||':payment_request'
       JOIN customers u ON u.shop_id=$1 AND u.id=o.customer_id
       JOIN kakao_channels ch ON ch.shop_id=$1 AND ch.id=u.kakao_channel_id AND ch.status='linked'
       WHERE n.shop_id=$1 AND n.id=$2 AND n.customer_id=$3 AND n.kind='payment_request' AND n.status<>'dropped'
         AND o.personal_data_purged_at IS NULL`,
      [noticeId, customerId],
    )
  ).rows[0];
  if (!target?.card_block_id) return;
  const previous =
    target.card_id === null
      ? undefined
      : (
          await db.run<AmountCardRow>(
            `SELECT * FROM confirm_cards WHERE shop_id=$1 AND id=$2 AND customer_id=$3 AND consultation_id=$4
      AND order_id=$5 AND kind='amount_confirm'${preview ? "" : " FOR UPDATE"}`,
            [target.card_id, customerId, target.consultation_id, target.order_id],
          )
        ).rows[0];
  // 같은 콜백에서 앞서 선택한 키만 예외로 재사용한다. 버전·유효 시간·현재 결제 안내는 아래에서 그대로 대조한다.
  const reusable =
    previous &&
    (reuseAmountCardKeys.includes(previous.card_key) ||
      !(
        previous.payload.amountPrepared &&
        !previous.payload.amountDeliveredAt &&
        target.notice_status === "deferred" &&
        target.notice_sent_at === null &&
        (target.reply_claim_until === null || target.reply_claim_until <= now) &&
        previous.created_at < now
      ));
  if (preview) {
    // 후보 계산용 키는 전송하지 않는다. 선택된 안내만 실제 카드 행을 만든다.
    if (
      reusable &&
      previous &&
      previous.order_version === target.order_version &&
      previous.used_at === null &&
      previous.created_at <= now &&
      previous.expires_at > now
    )
      return { card_key: previous.card_key, card_block_id: target.card_block_id, expires_at: previous.expires_at };
    return {
      card_key: `preview_${crypto.randomUUID().replaceAll("-", "")}`,
      card_block_id: target.card_block_id,
      expires_at: cardExpiresAt(now),
    };
  }
  const p = await lockPayment(db, target.order_id, target.id, customerId, target.consultation_id);
  if (
    !p ||
    !awaiting(p, now) ||
    p.notice_id !== noticeId ||
    p.amount_card_id !== target.card_id ||
    (expected !== undefined && (p.order_version !== expected.orderVersion || p.amount !== expected.amount))
  )
    return;
  if (
    reusable &&
    previous &&
    previous.order_version === p.order_version &&
    (previous.payload.paymentRequestId === undefined || previous.payload.paymentRequestId === p.id) &&
    previous.used_at === null &&
    previous.created_at <= now &&
    previous.expires_at > now
  )
    return { card_key: previous.card_key, card_block_id: target.card_block_id, expires_at: previous.expires_at };
  if (previous?.used_at === null) {
    await db.run("UPDATE confirm_cards SET used_at=$3,outcome=$4 WHERE shop_id=$1 AND id=$2 AND used_at IS NULL", [
      previous.id,
      now,
      previous.expires_at <= now ? "expired" : "stale",
    ]);
  }
  const cardKey = `ck_${crypto.randomUUID().replaceAll("-", "")}`;
  const expiry = cardExpiresAt(now);
  const card = await db.found<{ id: string }>(
    `INSERT INTO confirm_cards(shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at)
       VALUES($1,$2,$3,$4,'amount_confirm',$5,$6,$7::jsonb,$8,$9) RETURNING id`,
    [
      target.consultation_id,
      customerId,
      cardKey,
      target.order_id,
      p.order_version,
      JSON.stringify({ paymentRequestId: p.id, amountPrepared: true }),
      now,
      expiry,
    ],
  );
  const saved = await db.run("UPDATE payment_requests SET amount_card_id=$3 WHERE shop_id=$1 AND id=$2", [
    p.id,
    card.id,
  ]);
  if (saved.rowCount !== 1) throw new Error("amount card binding changed");
  return { card_key: cardKey, card_block_id: target.card_block_id, expires_at: expiry };
}

/** TASK-119도 같은 변경 닫힘·새 날짜 자리 해제·알림을 사용할 수 있다. */
export async function closeUnappliedDifferenceInTransaction(
  db: ShopDb,
  input: { orderId: string; changeId: string; paymentId: string; now: Date },
): Promise<void> {
  const closed = await db.run(
    `UPDATE change_requests SET status='closed_no_difference',closed_at=$4,lock_version=lock_version+1
      WHERE shop_id=$1 AND id=$2 AND order_id=$3 AND status='awaiting_difference'`,
    [input.changeId, input.orderId, input.now],
  );
  if (closed.rowCount !== 1) throw new Error("change closed after lock");
  const released = await releaseClosedChangeSlotInTransaction(db, {
    orderId: input.orderId,
    changeRequestId: input.changeId,
    paymentRequestId: input.paymentId,
    now: input.now,
  });
  if (released.kind === "stale" || released.kind === "not_applicable") throw new Error("difference hold changed");
  await insertOnce(
    db,
    "owner_alerts",
    `INSERT INTO owner_alerts (shop_id, event_key, kind, next_attempt_at, created_at)
      VALUES ($1, $2, 'change_not_applied',$3,$3) ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
    [eventKeys.alert("change_not_applied", input.changeId), input.now],
  );
}

const unavailable = (text: string): ConfirmCardAnswer => ({ outcome: "not_allowed_now", text });
function amountCurrentStatus(p: LockedPayment, now: Date): string {
  if (p.order_status === "cancelled") return "주문이 취소됐어요";
  if (p.kind === "difference" && p.change_status !== "awaiting_difference") return "변경 요청이 닫혔어요";
  if (p.status === "paid") return "이미 결제가 확인됐어요";
  if (p.due_cap_at <= now || p.status === "expired") return "결제 기한이 지나 사장님이 확인하고 있어요";
  if (p.amount_confirmed_at !== null) return "이미 새 금액을 확인했어요";
  return "지금은 이 결제 안내를 사용할 수 없어요";
}
export async function pressAmountCardInTransaction(
  db: ShopDb,
  initial: AmountCardRow,
  input: { customerId: string; consultationId: string; choice: "confirm" | "decline"; now: Date },
): Promise<ConfirmCardAnswer> {
  const card = await db.found<AmountCardRow>("SELECT * FROM confirm_cards WHERE shop_id=$1 AND id=$2 FOR UPDATE", [
    initial.id,
  ]);
  const paymentId =
    card.payload.paymentRequestId ??
    (
      await db.run<{ id: string }>(
        "SELECT id FROM payment_requests WHERE shop_id=$1 AND order_id=$2 AND amount_card_id=$3",
        [card.order_id, card.id],
      )
    ).rows[0]?.id;
  if (!isUuid(paymentId) || card.customer_id !== input.customerId || card.consultation_id !== input.consultationId)
    return NOT_YOURS;
  const p = await lockPayment(db, card.order_id, paymentId, input.customerId, input.consultationId);
  if (!p) return unavailable("지금은 이 결제 안내를 사용할 수 없어요");
  if (card.used_at !== null && card.outcome === "done" && card.payload.result) {
    // 첫 결과는 한 번만 보존한다. 계좌는 지금도 열린 확인된 안내에서만 다시 읽는다.
    return {
      outcome: "card_used",
      text:
        card.payload.result.outcome === "amount_declined"
          ? card.payload.result.text
          : amountCurrentStatus(p, input.now),
      firstResult: card.payload.result,
      ...(card.payload.result.outcome === "amount_confirmed" &&
      p.amount_card_id === card.id &&
      p.amount_confirmed_at !== null &&
      p.status === "open"
        ? { amountPaymentNoticeId: p.notice_id, amountCustomerId: input.customerId }
        : {}),
    };
  }
  if (!awaiting(p, input.now)) return unavailable(amountCurrentStatus(p, input.now));
  if (card.expires_at <= input.now || card.order_version !== p.order_version || p.amount_card_id !== card.id)
    return {
      outcome: card.expires_at <= input.now ? "card_expired" : "card_stale",
      text: "새 금액을 다시 확인해 주세요",
      amountPaymentNoticeId: p.notice_id,
      amountCustomerId: input.customerId,
    };
  const confirm = input.choice === "confirm";
  if (confirm) {
    const updated = await db.run(
      `UPDATE payment_requests SET amount_confirmed_at=$3,delivered_at=$3,
        due_at=LEAST($3::timestamptz+make_interval(hours=>$4),due_cap_at),version=version+1
        WHERE shop_id=$1 AND id=$2 AND status='open' AND amount_confirmed_at IS NULL`,
      [p.id, input.now, p.payment_due_hours],
    );
    if (updated.rowCount !== 1) throw new Error("amount confirmation changed");
  } else {
    const difference = p.kind === "difference";
    const updated = await db.run(
      `UPDATE payment_requests SET amount_declined_at=$3,closed_at=$3,close_reason=$4,status='closed',version=version+1
        WHERE shop_id=$1 AND id=$2 AND status='open' AND amount_confirmed_at IS NULL`,
      [p.id, input.now, difference ? "change_closed" : "order_cancelled"],
    );
    if (updated.rowCount !== 1) throw new Error("amount decline changed");
    if (difference) {
      if (p.change_request_id === null) throw new Error("missing difference change");
      await closeUnappliedDifferenceInTransaction(db, {
        orderId: card.order_id,
        changeId: p.change_request_id,
        paymentId: p.id,
        now: input.now,
      });
    } else {
      const slots = (
        await db.run<{ day: string; id: string }>(
          "SELECT id,day::text FROM slot_holds WHERE shop_id=$1 AND order_id=$2 AND payment_request_id=$3 AND status='held' ORDER BY day,id",
          [card.order_id, p.id],
        )
      ).rows;
      for (const hold of slots) {
        await lockCalendarDay(db, hold.day);
        const released = await db.run(
          "UPDATE slot_holds SET status='released',released_at=$3,release_reason='order_cancelled' WHERE shop_id=$1 AND id=$2 AND status='held'",
          [hold.id, input.now],
        );
        if (released.rowCount !== 1) throw new Error("amount slot changed");
      }
      const { allowed } = await db.found<{ allowed: boolean }>(
        "SELECT public.finish_declined_amount($1,$2,$3,$4) AS allowed FROM shops WHERE id=$1",
        [card.order_id, p.id, input.now],
      );
      if (!allowed) throw new Error("amount decline cancellation no longer valid");
      await insertOnce(
        db,
        "owner_alerts",
        `INSERT INTO owner_alerts (shop_id, event_key, kind, next_attempt_at, created_at)
          VALUES ($1, $2, 'order_cancelled',$3,$3) ON CONFLICT (shop_id, event_key) DO NOTHING RETURNING id`,
        [eventKeys.alert("order_cancelled", card.order_id), input.now],
      );
    }
  }
  if (!confirm) {
    await db.run(
      `UPDATE notifications SET status='delivered_on_reply',sent_at=$4,next_attempt_at=NULL,reply_claim_id=NULL,reply_claim_until=NULL
      WHERE shop_id=$1 AND id=$2 AND customer_id=$3 AND sent_at IS NULL AND status<>'dropped'`,
      [p.notice_id, input.customerId, input.now],
    );
  }
  const result = confirm
    ? { outcome: "amount_confirmed", text: "새 금액을 확인했어요" }
    : {
        outcome: "amount_declined",
        text: p.kind === "difference" ? "알겠어요. 바꾸지 않고 원래 주문대로 할게요" : "알겠어요. 주문을 취소했어요",
      };
  const used = await db.run(
    "UPDATE confirm_cards SET used_at=$3,outcome='done',payload=payload||$4::jsonb WHERE shop_id=$1 AND id=$2 AND used_at IS NULL",
    [card.id, input.now, JSON.stringify({ result })],
  );
  if (used.rowCount !== 1) throw new Error("amount card changed");
  return { ...result, ...(confirm ? { amountPaymentNoticeId: p.notice_id, amountCustomerId: input.customerId } : {}) };
}
