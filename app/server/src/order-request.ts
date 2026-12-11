/** TASK-083/084: 저장된 확인 카드에서 주문·첫 내용 버전·가예약을 만드는 업무 트랜잭션. */
import { readPickupAvailability } from "./booking-capacity";
import { lockedCalendarSlotStatus } from "./calendar";
import { shiftDate } from "./calendar-input";
import { createPaymentRequestNotice } from "./customer-notice-store";
import { eventKeys } from "./event-keys";
import { formatHandoffText, recordKakaoHandoff, recordOrderLimitHandoff } from "./kakao-handoff";
import { createCustomOrderTaskInTransaction } from "./order-output";
import { type ShopDb, withShopSavepoint } from "./shop-scope";
import { holdOrderSlotInTransaction } from "./slot-holds";
import { shopLocalToUtc } from "./time";

export type OrderRequestResult =
  | { kind: "order_requested"; orderNo: string; orderKind: "standard" | "custom"; isFriend: boolean }
  | { kind: "day_full" | "day_closed"; alternatives: readonly string[] }
  | { kind: "order_limit_reached" | "zero_amount"; isFriend: boolean }
  | { kind: "retry_needed" | "content_changed" | "need_orderer" | "need_allergy" };

export interface OrderRequestInput {
  readonly cardId: string;
  readonly customerId: string;
  readonly consultationId: string;
  readonly draftId: string;
  readonly draftRevision: number;
  readonly quoteId: string;
  readonly policyVersion: number;
  readonly sourceMessageId?: string;
  readonly now: Date;
}
interface Draft {
  revision: number;
  price_list_id: string | null;
  pickup_day: string | null;
  pickup_time: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  allergy_consent: string | null;
  allergy_consent_at: Date | null;
  allergy_consent_version: string | null;
  allergy_answer: string | null;
  order_kind: string | null;
}
interface Quote {
  id: string;
  price_list_id: string;
  operating_rules_id: string;
  version: number;
  order_kind: "standard" | "custom";
  display_kind: string;
  amount: number;
}
class DayUnavailable extends Error {}
const ALPHABET = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ";
function orderNumber() {
  // 252 is a multiple of 36: discard the tail instead of biasing the alphabet.
  let no = "";
  while (no.length < 8) {
    for (const byte of crypto.getRandomValues(new Uint8Array(8))) {
      if (byte < 252 && no.length < 8) no += ALPHABET[byte % 36];
    }
  }
  return no;
}

async function handoffSource(db: ShopDb, input: OrderRequestInput): Promise<string> {
  if (!input.sourceMessageId) throw new Error("order request source missing");
  const source = await db.found<{ id: string }>(
    "SELECT id FROM messages WHERE shop_id=$1 AND consultation_id=$2 AND id=$3 AND direction='inbound'",
    [input.consultationId, input.sourceMessageId],
  );
  return source.id;
}

/**
 * 잠금 순서: API-071은 가게·채널 공유 → 손님 → 상담 → 초안 → 카드.
 * API-042도 손님 → 상담 → 인계 건이며, 같은 상담은 앞의 손님 잠금으로 직렬화된다.
 * 이 함수는 검증된 카드 잠금 아래 새 주문/결제 → 날짜 예외 → 날짜(자리 처리기) 순서를 잇는다.
 * 기존 자리 전이와 owner-wait는 기존 주문/결제 (역순이면 SKIP LOCKED) → 날짜 순서이며
 * 새 주문의 잠금과는 겹치지 않는다. 한도 예외는 손님 잠금 아래 먼저 선택한다.
 */
export async function requestOrderInTransaction(db: ShopDb, input: OrderRequestInput): Promise<OrderRequestResult> {
  const customer = await db.found<{ channel_friend: boolean }>(
    "SELECT channel_friend FROM customers WHERE shop_id=$1 AND id=$2 FOR UPDATE",
    [input.customerId],
  );
  const consultation = await db.run(
    "SELECT id FROM consultations WHERE shop_id=$1 AND id=$2 AND customer_id=$3 AND status NOT IN ('ended','deleted','dropped') FOR UPDATE",
    [input.consultationId, input.customerId],
  );
  if (!consultation.rowCount) return { kind: "content_changed" };
  const draft = (
    await db.run<Draft>(
      `SELECT revision,price_list_id,pickup_day::text,pickup_time::text,customer_name,customer_phone,
      allergy_consent,allergy_consent_at,allergy_consent_version,allergy_answer,order_kind
      FROM order_drafts WHERE shop_id=$1 AND id=$2 AND consultation_id=$3 AND status='active' FOR UPDATE`,
      [input.draftId, input.consultationId],
    )
  ).rows[0];
  if (!draft) return { kind: "content_changed" };
  const card = await db.run(
    `SELECT id FROM confirm_cards WHERE shop_id=$1 AND id=$2 AND customer_id=$3 AND consultation_id=$4
      AND kind='order_request' AND draft_id=$5 AND draft_revision=$6 AND used_at IS NULL
      AND created_at<=$7 AND expires_at>$7
      AND payload->'presentation'->'orderRequest'->>'quoteId'=$8
      AND payload->'presentation'->'orderRequest'->'policy'->>'version'=$9 FOR UPDATE`,
    [
      input.cardId,
      input.customerId,
      input.consultationId,
      input.draftId,
      input.draftRevision,
      input.now,
      input.quoteId,
      String(input.policyVersion),
    ],
  );
  if (!card.rowCount) return { kind: "content_changed" };
  if (!draft.customer_name?.trim() || !draft.customer_phone || !/^[0-9-]{8,14}$/.test(draft.customer_phone))
    return { kind: "need_orderer" };
  if (
    !draft.allergy_consent_at ||
    !["agreed", "declined", "not_required"].includes(draft.allergy_consent ?? "") ||
    (draft.allergy_consent !== "not_required" && !draft.allergy_consent_version) ||
    (draft.allergy_consent !== "declined" && !draft.allergy_answer?.trim())
  )
    return { kind: "need_allergy" };
  if (draft.revision !== input.draftRevision || !draft.pickup_day || !draft.pickup_time)
    return { kind: "content_changed" };
  const quote = (
    await db.run<Quote>(
      `SELECT q.id,q.price_list_id,q.operating_rules_id,r.version,q.order_kind,q.display_kind,q.amount
     FROM quotes q JOIN price_lists p ON p.shop_id=$1 AND p.id=q.price_list_id AND p.superseded_at IS NULL
     JOIN operating_rules r ON r.shop_id=$1 AND r.id=q.operating_rules_id AND r.superseded_at IS NULL
     WHERE q.shop_id=$1 AND q.draft_id=$2 AND q.draft_revision=$3 AND q.quoted_at<=$4 AND q.valid_until>$4
     ORDER BY q.quoted_at DESC,q.id DESC LIMIT 1 FOR SHARE OF p,r`,
      [input.draftId, draft.revision, input.now],
    )
  ).rows[0];
  if (
    !quote ||
    quote.id !== input.quoteId ||
    quote.version !== input.policyVersion ||
    quote.price_list_id !== draft.price_list_id ||
    quote.order_kind !== draft.order_kind ||
    (quote.order_kind === "standard" && quote.display_kind !== "fixed")
  )
    return { kind: "content_changed" };
  if (quote.amount === 0) {
    await recordKakaoHandoff(db, input.consultationId, await handoffSource(db, input), "cannot_answer", input.now);
    return { kind: "zero_amount", isFriend: customer.channel_friend };
  }
  if (quote.amount < 1) return { kind: "retry_needed" };
  const shop = await db.found<{ awaiting_payment_limit: number; time_zone: string }>(
    "SELECT awaiting_payment_limit,time_zone FROM shops WHERE id=$1 FOR SHARE",
  );
  let exceptionId: string | undefined;
  if (quote.order_kind === "standard" && shop.awaiting_payment_limit > 0) {
    const { count } = await db.found<{ count: number }>(
      "SELECT count(*)::int AS count FROM orders WHERE shop_id=$1 AND customer_id=$2 AND status='awaiting_payment'",
      [input.customerId],
    );
    if (count >= shop.awaiting_payment_limit) {
      exceptionId = (
        await db.run<{ id: string }>(
          `SELECT id FROM handoffs WHERE shop_id=$1 AND consultation_id=$2 AND reason='order_limit'
        AND status='answered' AND limit_decision='accepted' AND limit_accept_expires_at>$3 AND limit_used_order_id IS NULL
        ORDER BY answered_at DESC,id LIMIT 1 FOR UPDATE`,
          [input.consultationId, input.now],
        )
      ).rows[0]?.id;
      if (!exceptionId) {
        await recordOrderLimitHandoff(db, input.consultationId, await handoffSource(db, input), input.now);
        return { kind: "order_limit_reached", isFriend: customer.channel_friend };
      }
    }
  }
  // 달력 설정 공유 잠금을 먼저 확보해 결제 기한 계산과 자리 판정의 설정을 일치시킨다.
  const availability = await readPickupAvailability(db, draft.pickup_day, input.now);
  const pickup = shopLocalToUtc(draft.pickup_day, draft.pickup_time, shop.time_zone);
  if (availability.status === "day_off" || availability.status === "outside_window" || pickup <= input.now)
    return { kind: "day_closed", alternatives: availability.alternatives };
  const day = draft.pickup_day;
  try {
    return await withShopSavepoint(db, async (tx) => {
      if (quote.order_kind === "custom" && (await lockedCalendarSlotStatus(tx, day, input.now)).status === "day_off")
        throw new DayUnavailable();
      let order: { id: string; order_no: string } | undefined;
      for (let attempt = 0; attempt < 8 && !order; attempt++) {
        order = (
          await tx.run<{ id: string; order_no: string }>(
            `INSERT INTO orders(shop_id,order_no,customer_id,consultation_id,draft_id,kind,status,price_list_id,
            operating_rules_id,details_confirmed_at,terms_consented_at,pickup_at,pickup_day,amount,requested_at,updated_at)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10,$11,$12,$13,$10,$10)
          ON CONFLICT(shop_id,order_no) DO NOTHING RETURNING id,order_no`,
            [
              orderNumber(),
              input.customerId,
              input.consultationId,
              input.draftId,
              quote.order_kind,
              quote.order_kind === "standard" ? "awaiting_payment" : "requested",
              quote.price_list_id,
              quote.operating_rules_id,
              input.now,
              pickup,
              day,
              quote.amount,
            ],
          )
        ).rows[0];
      }
      if (!order) throw new Error("order number unavailable");
      const detail = await tx.found<{ id: string }>(
        `INSERT INTO order_details(shop_id,order_id,version,source,quote_id,price_list_id,pickup_at,
          courier_pickup,size_option_id,flavor_option_id,design_option_id,design_id,design_notes,lettering,colors,
          allergy_consent,allergy_consent_version,allergy_consent_at,allergy_answer,excluded_ingredients,customer_name,customer_phone,amount,created_at)
          SELECT $1,$2,1,'request',$3,d.price_list_id,$4,d.courier_pickup,d.size_option_id,d.flavor_option_id,d.design_option_id,d.design_id,
          d.design_notes,d.lettering,d.colors,d.allergy_consent,d.allergy_consent_version,d.allergy_consent_at,d.allergy_answer,
          d.excluded_ingredients,d.customer_name,d.customer_phone,$5,$6 FROM order_drafts d WHERE d.shop_id=$1 AND d.id=$7 RETURNING id`,
        [order.id, quote.id, pickup, quote.amount, input.now, input.draftId],
      );
      await tx.run(
        `INSERT INTO order_detail_extras(shop_id,order_detail_id,price_list_id,option_id)
          SELECT $1,$2,e.price_list_id,e.option_id FROM order_draft_extras e WHERE e.shop_id=$1 AND e.draft_id=$3`,
        [detail.id, input.draftId],
      );
      if (quote.order_kind === "standard") {
        const calendar = await tx.found<{ order_cutoff_days: number; order_cutoff_time: string }>(
          "SELECT order_cutoff_days,order_cutoff_time::text FROM business_calendars WHERE shop_id=$1",
        );
        const cutoff = shopLocalToUtc(
          shiftDate(day, -calendar.order_cutoff_days),
          calendar.order_cutoff_time,
          shop.time_zone,
        );
        const cap = cutoff > input.now ? cutoff : pickup;
        const account = await tx.found<{ id: string; card_payment_url: string | null }>(
          "SELECT id,card_payment_url FROM payment_accounts WHERE shop_id=$1 AND retired_at IS NULL FOR SHARE",
        );
        const payment = await tx.found<{ id: string }>(
          `INSERT INTO payment_requests(shop_id,order_id,kind,event_key,amount,payment_account_id,card_payment_url,issued_at,due_at,due_cap_at)
            VALUES($1,$2,'first',$3,$4,$5,$6,$7,$8,$8) RETURNING id`,
          [
            order.id,
            eventKeys.pay(order.id, "first"),
            quote.amount,
            account.id,
            account.card_payment_url,
            input.now,
            cap,
          ],
        );
        const hold = await holdOrderSlotInTransaction(tx, {
          orderId: order.id,
          paymentRequestId: payment.id,
          now: input.now,
        });
        if (hold.kind === "day_full") throw new DayUnavailable();
        if (hold.kind !== "held") throw new Error("order slot unavailable");
        if (!(await createPaymentRequestNotice(tx, payment.id, input.now)))
          throw new Error("payment waiting unavailable");
      } else {
        // 맞춤은 사장님 수락 때 자리를 잡고 결제 안내를 만든다.
        await createCustomOrderTaskInTransaction(tx, order.id, input.now);
      }
      if (
        exceptionId &&
        (
          await tx.run(
            "UPDATE handoffs SET limit_used_order_id=$3 WHERE shop_id=$1 AND id=$2 AND limit_used_order_id IS NULL",
            [exceptionId, order.id],
          )
        ).rowCount !== 1
      )
        throw new Error("order limit exception changed after lock");
      if (
        (
          await tx.run(
            "UPDATE order_drafts SET status='submitted',updated_at=$3 WHERE shop_id=$1 AND id=$2 AND status='active'",
            [input.draftId, input.now],
          )
        ).rowCount !== 1
      )
        throw new Error("draft changed after lock");
      if (
        (
          await tx.run(
            "UPDATE confirm_cards SET order_id=$3,order_version=1 WHERE shop_id=$1 AND id=$2 AND kind='order_request' AND order_id IS NULL AND used_at IS NULL",
            [input.cardId, order.id],
          )
        ).rowCount !== 1
      )
        throw new Error("card changed after lock");
      await tx.run(
        `UPDATE consultations SET status=CASE WHEN EXISTS(SELECT 1 FROM handoffs h WHERE h.shop_id=$1 AND h.consultation_id=$2 AND h.status='open')
        THEN 'awaiting_owner' ELSE 'ordered' END,last_customer_message_at=greatest(last_customer_message_at,$3::timestamptz)
        WHERE shop_id=$1 AND id=$2`,
        [input.consultationId, input.now],
      );
      return {
        kind: "order_requested",
        orderNo: order.order_no,
        orderKind: quote.order_kind,
        isFriend: customer.channel_friend,
      };
    });
  } catch (error) {
    if (!(error instanceof DayUnavailable)) throw error;
    const latest = await readPickupAvailability(db, day, input.now);
    if (latest.status !== "day_off" && quote.order_kind === "standard")
      await db.run(
        "INSERT INTO ops_events(shop_id,kind,count,created_at) VALUES($1,'order_request_dropped_full',1,$2)",
        [input.now],
      );
    return { kind: latest.status === "day_off" ? "day_closed" : "day_full", alternatives: latest.alternatives };
  }
}

export function orderRequestResultText(result: OrderRequestResult): string {
  switch (result.kind) {
    case "order_requested":
      return `주문을 요청했어요(주문번호 ${result.orderNo}). ${result.orderKind === "custom" ? "사장님이 확인한 뒤 알려 드릴게요. " : ""}결제가 확인되면 확정돼요${result.isFriend ? "" : ". 채널을 추가하시면 답을 바로 받아 보실 수 있어요"}`;
    case "order_limit_reached":
    case "zero_amount":
      return formatHandoffText("사장님이 확인한 뒤 알려 드릴게요", result.isFriend);
    case "day_full":
    case "day_closed":
      return `${result.kind === "day_full" ? "그 사이 그날이 다 찼어요." : "그날은 주문을 받을 수 없어요."} ${result.alternatives.length ? result.alternatives.join(" · ") : result.kind === "day_full" ? "가까운 날에 자리가 없어요. 사장님께 확인을 요청할 수 있어요." : "다른 날짜를 말씀해 주세요."}`;
    case "need_orderer":
      return "주문자 이름과 연락처를 넣어 주세요";
    case "need_allergy":
      return "알레르기 정보 단계를 다시 확인해 주세요";
    case "content_changed":
      return "내용이 바뀌었어요. 다시 확인해 주세요";
    case "retry_needed":
      return "다시 눌러 주세요";
  }
}
