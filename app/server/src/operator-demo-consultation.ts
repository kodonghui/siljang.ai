/** 운영자 시연에서만 합성 손님·카드·인계의 현재 상태를 관찰한다. */
import { prepareConfirmCardInTransaction } from "./confirm-card-store";
import { customerNoticeContents } from "./customer-notice-content";
import { DEMO_CHANNEL_ID, DEMO_OWNER_ID, DEMO_SHOP_ID } from "./demo-config";
import { eventKeys } from "./event-keys";
import { deferredKakaoBatch, deferredKakaoTexts, markDeferredKakaoMessages } from "./kakao-deferred";
import { type KakaoMessageOutput, kakaoMessageOutputs } from "./kakao-message-content";
import { messageNumbers } from "./message-masking";
import { answerHandoffInTransaction, answerInput } from "./owner-handoff-answer";
import { ownerHandoffDetails } from "./owner-handoff-detail";
import { ApiError, fieldError } from "./problem";
import type { AccessRequest } from "./routes";
import type { Services } from "./services";
import { isUuid, type ShopDb } from "./shop-scope";
import { toShopLocal } from "./time";

export const DEMO_GUEST_KEYS = [0, 1, 2, 3].map((guest) => `siljang-demo-guest-${guest}`);
export function guestKey(guest: number) {
  const key = DEMO_GUEST_KEYS[guest];
  if (key === undefined) throw new ApiError("not_found");
  return key;
}
function assertDemo(db: ShopDb) {
  if (db.scope.shopId !== DEMO_SHOP_ID || db.scope.via.kind !== "operator") throw new ApiError("not_found");
}
export function demoGuestNumber(value: unknown, field = "/guest"): number {
  if (typeof value !== "number" || ![0, 1, 2, 3].includes(value)) throw fieldError(field, "not_allowed");
  return value;
}

export async function demoGuest(db: ShopDb, guest: number) {
  assertDemo(db);
  const row = (
    await db.run<{ id: string; channel_friend: boolean; consultation_id: string | null }>(
      `SELECT u.id,u.channel_friend,(SELECT c.id FROM consultations c WHERE c.shop_id=$1 AND c.customer_id=u.id
       AND c.status NOT IN ('ended','deleted','dropped') ORDER BY c.opened_at DESC,c.id DESC LIMIT 1) AS consultation_id
       FROM customers u WHERE u.shop_id=$1 AND u.kakao_channel_id=$2 AND u.kakao_user_key=$3`,
      [DEMO_CHANNEL_ID, guestKey(guest)],
    )
  ).rows[0];
  if (!row) throw new ApiError("not_found");
  return row;
}

/** 합성 손님의 친구 여부 변경은 가게·채널·손님을 확인한 범위에서만 수행한다. */
export async function setDemoFriend(db: ShopDb, guest: number, isFriend: boolean) {
  const customer = await demoGuest(db, guest);
  await db.run("UPDATE customers SET channel_friend=$3 WHERE shop_id=$1 AND id=$2", [customer.id, isFriend]);
}

/** 응답용 마스킹만 수행한다. 전용 입력의 원문을 상담/요청 키에 새로 저장하지 않는다. */
export function demoMaskedText(text: string): string {
  // 결제 표시의 계좌번호 줄은 일반 숫자 판정과 별도로 전부 가린다.
  let result = text.replace(/^계좌번호 [^\r\n]*$/gm, "계좌번호 [MASKED]");
  for (const number of [...messageNumbers(result)].reverse()) {
    result =
      result.slice(0, number.start) +
      (number.kind === "phone" ? `[PHONE:***${number.digits.slice(-4)}]` : "[MASKED]") +
      result.slice(number.end);
  }
  return result;
}

/** 실제 카카오 카드 키 대신 시연 전용 카드 행 참조만 사용한다. */
const DEMO_CARD_REF = /^demo_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
interface CardObservation {
  id: string;
  card_key: string;
  allergy_consent: string | null;
  allergy_answer: string | null;
  excluded_ingredients: string | null;
  pickup_day: string | null;
  pickup_time: string | null;
  courier_pickup: boolean | null;
}
function maskOrderSummary(description: string, source: CardObservation | undefined): string {
  // 답은 줄바꿈도 포함할 수 있다. 실제 초안 값 전체를 지우고, 불일치하면
  // 알레르기부터 마지막 금액 줄까지를 보수적으로 가린다.
  const start = description.indexOf("\n알레르기 ");
  const end = description.lastIndexOf("\n금액 ");
  if (start < 0 || end <= start) return "[MASKED]";
  const block = description.slice(start + 1, end);
  const allergy =
    source?.allergy_consent === "declined"
      ? "알레르기 정보 동의 안 함"
      : source?.allergy_answer != null
        ? `알레르기 ${source.allergy_answer}`
        : null;
  const excluded = source?.excluded_ingredients ? `\n빼야 할 재료 ${source.excluded_ingredients}` : "";
  const matched = allergy !== null && block === allergy + excluded;
  const safe =
    matched && source?.allergy_consent === "declined" ? block : `알레르기 [MASKED]${matched ? excluded : ""}`;
  return description.slice(0, start + 1) + safe + description.slice(end);
}

/** 날짜·시각을 합친 픽업 줄은 일반 번호 검사에서 긴 번호처럼 보인다.
 * 저장된 카드의 초안과 정확히 같은 서버 표시 한 줄만 보존하고, 나머지는 기존 마스킹을 유지한다. */
function maskOrderSummaryObservation(description: string, source: CardObservation | undefined): string {
  const redacted = maskOrderSummary(description, source);
  const pickup = /^픽업 [^\n]*$/m.exec(redacted);
  if (!source?.pickup_day || !source.pickup_time || !pickup) return demoMaskedText(redacted);
  const trusted = `픽업 ${source.pickup_day} ${source.pickup_time}${source.courier_pickup ? " · 퀵" : ""}`;
  if (pickup[0] !== trusted) return demoMaskedText(redacted);
  return (
    demoMaskedText(redacted.slice(0, pickup.index)) +
    trusted +
    demoMaskedText(redacted.slice(pickup.index + trusted.length))
  );
}

/** 첫 결제 안내에서 저장된 시각과 일치하는 마지막 기한 줄만 보존한다.
 * 계좌 줄과 사유 등은 계속 마스킹하며 안내 금액·계좌 평문을 새로 조회하지 않는다. */
async function maskPaymentNoticeObservation(db: ShopDb, text: string): Promise<string> {
  const orderNo = /^(?:새 금액을 확인했어요\n)?결제 안내 · 주문번호 ([0-9A-Z]{6,8})\n/.exec(text)?.[1];
  if (!orderNo) return demoMaskedText(text);
  const payment = (
    await db.run<{ due_at: Date; due_cap_at: Date; time_zone: string; payment_due_hours: number }>(
      `SELECT p.due_at,p.due_cap_at,s.time_zone,r.payment_due_hours
       FROM orders o JOIN payment_requests p ON p.shop_id=$1 AND p.order_id=o.id AND p.kind='first'
       JOIN customers u ON u.shop_id=$1 AND u.id=o.customer_id
       JOIN operating_rules r ON r.shop_id=$1 AND r.id=o.operating_rules_id JOIN shops s ON s.id=$1
       WHERE o.shop_id=$1 AND o.order_no=$2 AND u.kakao_channel_id=$3 AND u.kakao_user_key=ANY($4::text[])
         AND o.personal_data_purged_at IS NULL`,
      [orderNo, DEMO_CHANNEL_ID, DEMO_GUEST_KEYS],
    )
  ).rows[0];
  if (!payment) return demoMaskedText(text);
  const cap = toShopLocal(payment.due_cap_at, payment.time_zone);
  const due = toShopLocal(payment.due_at, payment.time_zone);
  const trusted = [
    `\n이 안내가 전달된 때부터 ${payment.payment_due_hours}시간 안(상한 ${cap.date} ${cap.time})`,
    `\n${due.date} ${due.time}까지 보내 주세요`,
  ].find((line) => text.endsWith(line));
  return trusted ? demoMaskedText(text.slice(0, -trusted.length)) + trusted : demoMaskedText(text);
}

export interface DemoOutboundItem {
  readonly kind: string;
  readonly title: string | null;
  readonly body: string;
  readonly buttons: readonly string[];
  readonly cardKey: string | null;
  readonly channelAdd: boolean;
}

/** 합성 가게의 반환용 표시만 만든다. 원본 스킬 버튼의 extra·URL·블록 ID를 내보내지 않는다. */
export async function demoPresentation(db: ShopDb, outputs: readonly KakaoMessageOutput[]) {
  const scope = db.scope;
  if (
    scope.shopId !== DEMO_SHOP_ID ||
    !(scope.via.kind === "operator" || (scope.via.kind === "customer" && scope.via.channelId === DEMO_CHANNEL_ID))
  )
    throw new ApiError("not_found");
  const keys = [
    ...new Set(
      outputs.flatMap((output) =>
        "textCard" in output
          ? output.textCard.buttons.flatMap((button) =>
              "extra" in button && button.extra && "cardKey" in button.extra ? [button.extra.cardKey] : [],
            )
          : [],
      ),
    ),
  ];
  const cards =
    keys.length === 0
      ? []
      : (
          await db.run<CardObservation>(
            `SELECT c.id,c.card_key,d.allergy_consent,d.allergy_answer,d.excluded_ingredients,
       d.pickup_day::text,left(d.pickup_time::text,5) AS pickup_time,d.courier_pickup FROM confirm_cards c
     JOIN customers u ON u.shop_id=$1 AND u.id=c.customer_id
     LEFT JOIN order_drafts d ON d.shop_id=$1 AND d.id=c.draft_id AND c.kind='order_request'
     WHERE c.shop_id=$1 AND c.card_key=ANY($2::text[]) AND u.kakao_channel_id=$3 AND u.kakao_user_key=ANY($4::text[])`,
            [keys, DEMO_CHANNEL_ID, DEMO_GUEST_KEYS],
          )
        ).rows;
  const byKey = new Map(cards.map((card) => [card.card_key, card]));
  const outbound: DemoOutboundItem[] = [];
  const masked: unknown[] = [];
  for (const output of outputs) {
    if ("simpleText" in output) {
      const body = await maskPaymentNoticeObservation(db, output.simpleText.text);
      masked.push({ simpleText: { text: body } });
      outbound.push({
        kind: "text",
        title: null,
        body,
        buttons: [],
        cardKey: null,
        channelAdd: body.includes("채널을 추가"),
      });
      continue;
    }
    if (!("textCard" in output)) continue;
    const card = output.textCard;
    const kind =
      card.title === "알레르기 정보"
        ? "allergy_info"
        : card.title === "주문자 정보"
          ? "orderer_info"
          : card.title === "주문 요청 확인"
            ? "order_request"
            : card.title === "결제 확인 요청" || card.title === "입금자 이름"
              ? "payment_claim"
              : "card";
    const key = card.buttons.flatMap((button) =>
      "extra" in button && button.extra && "cardKey" in button.extra ? [button.extra.cardKey] : [],
    )[0];
    const source = key === undefined ? undefined : byKey.get(key);
    const title = demoMaskedText(card.title);
    const body =
      kind === "order_request"
        ? maskOrderSummaryObservation(card.description, source)
        : kind === "payment_claim"
          ? demoMaskedText(
              card.description.replace(/\n입금자 [\s\S]*\(주문자 이름\)(?=\n)/, "\n입금자 [MASKED](주문자 이름)"),
            )
          : demoMaskedText(card.description);
    const buttons = card.buttons.map((button) => ({ label: demoMaskedText(button.label), action: button.action }));
    masked.push({ textCard: { title, description: body, buttons } });
    outbound.push({
      kind,
      title,
      body,
      buttons: buttons.map((button) => button.label),
      cardKey: source ? `demo_${source.id}` : null,
      channelAdd: body.includes("채널을 추가"),
    });
  }
  return { outbound, outputs: masked };
}

export async function demoOutbound(db: ShopDb, outputs: readonly KakaoMessageOutput[]) {
  return (await demoPresentation(db, outputs)).outbound;
}

export async function demoGuestState(db: ShopDb, guest: number) {
  const customer = await demoGuest(db, guest);
  const draft =
    customer.consultation_id === null
      ? undefined
      : (
          await db.run<{
            allergy_consent: string | null;
            allergy_consent_at: Date | null;
            allergy_answer: string | null;
            customer_name: string | null;
            customer_phone: string | null;
          }>(
            `SELECT allergy_consent,allergy_consent_at,allergy_answer,customer_name,customer_phone FROM order_drafts
       WHERE shop_id=$1 AND consultation_id=$2 AND status='active' ORDER BY created_at DESC,id DESC LIMIT 1`,
            [customer.consultation_id],
          )
        ).rows[0];
  return {
    guest,
    consultationId: customer.consultation_id,
    isFriend: customer.channel_friend,
    draft: draft
      ? {
          allergyConsent: draft.allergy_consent,
          // DB CHECK는 agreed/declined와 버전의 존재를 동치로 강제한다.
          allergyConsentVersionPresent: ["agreed", "declined"].includes(draft.allergy_consent ?? ""),
          allergyConsentAt: draft.allergy_consent_at?.toISOString() ?? null,
          allergyAnswerPresent: draft.allergy_answer !== null,
          ordererName: draft.customer_name === null ? null : demoMaskedText(draft.customer_name),
          ordererPhone: draft.customer_phone === null ? null : demoMaskedText(draft.customer_phone),
        }
      : null,
  };
}

const ACTIONS = [
  "quote_accept",
  "allergy_accept",
  "allergy_decline",
  "allergy_answer",
  "orderer_submit",
  "order_confirm",
  "order_cancel",
  "amount_confirm_show",
  "amount_confirm_confirm",
  "amount_confirm_decline",
  "payment_claim_show",
  "payment_claim_confirm",
  "payment_claim_depositor",
  "payment_claim_decline",
] as const;
type CardAction = (typeof ACTIONS)[number];
export interface DemoCardInput {
  readonly kind: "card-action";
  readonly guest: number;
  readonly action: CardAction;
  readonly cardKey?: string;
  readonly latest?: true;
  readonly fields?: {
    readonly allergyAnswer?: string;
    readonly customerName?: string;
    readonly customerPhone?: string;
    readonly depositorName?: string;
  };
  readonly allergyConsentRequired?: boolean;
  readonly limitFixture?: true;
}

export function demoCardInput(body: Record<string, unknown>): DemoCardInput {
  const { guest, cardKey, latest, action, fields, allergyConsentRequired, limitFixture } = body;
  if (
    Object.keys(body).some(
      (k) => !["guest", "cardKey", "latest", "action", "fields", "allergyConsentRequired", "limitFixture"].includes(k),
    )
  )
    throw fieldError("/", "not_allowed");
  const n = demoGuestNumber(guest);
  if (!ACTIONS.includes(action as CardAction)) throw fieldError("/action", "not_allowed");
  if (
    !(typeof cardKey === "string" && DEMO_CARD_REF.test(cardKey) && latest === undefined) &&
    !(latest === true && cardKey === undefined)
  )
    throw fieldError("/cardKey", "bad_format");
  if (
    (action === "quote_accept" || action === "payment_claim_show" || action === "amount_confirm_show") &&
    latest !== true
  )
    throw fieldError("/latest", "required");
  if (allergyConsentRequired !== undefined && typeof allergyConsentRequired !== "boolean")
    throw fieldError("/allergyConsentRequired", "bad_format");
  if (limitFixture !== undefined && (limitFixture !== true || action !== "order_confirm"))
    throw fieldError("/limitFixture", "not_allowed");
  const result: Record<string, string> = {};
  if (fields !== undefined) {
    if (!fields || typeof fields !== "object" || Array.isArray(fields)) throw fieldError("/fields", "bad_format");
    const allowed =
      action === "allergy_accept" || action === "allergy_answer"
        ? ["allergyAnswer"]
        : action === "orderer_submit"
          ? ["customerName", "customerPhone"]
          : action === "payment_claim_depositor"
            ? ["depositorName"]
            : [];
    for (const [k, v] of Object.entries(fields)) {
      if (!allowed.includes(k) || typeof v !== "string" || [...v].length > 210 || v.includes("\0"))
        throw fieldError("/fields", "not_allowed");
      // 잘못된 짧은 번호도 전용 처리기에서 시험한다. 실제 전화번호는 받지 않는다.
      if (k === "customerPhone" && !/^(?:1234|010-0000-000[0-9]|0100000000[0-9])$/.test(v))
        throw fieldError("/fields/customerPhone", "not_allowed");
      result[k] = v;
    }
  }
  return {
    kind: "card-action",
    guest: n,
    action: action as CardAction,
    ...(latest === true ? { latest } : { cardKey: cardKey as string }),
    ...(fields === undefined ? {} : { fields: result }),
    ...(allergyConsentRequired === undefined ? {} : { allergyConsentRequired }),
    ...(limitFixture === true ? { limitFixture } : {}),
  };
}

/** 모델 없이 합성 손님의 현재 상담에 주문 하나가 있을 때만 실제 표시 모듈을 실행한다. */
export async function demoShowPaymentClaim(db: ShopDb, input: DemoCardInput, now: Date) {
  const guest = await demoGuest(db, input.guest);
  if (guest.consultation_id === null) throw new ApiError("not_found");
  const orders = await db.run<{ id: string }>(
    `SELECT id FROM orders WHERE shop_id=$1 AND customer_id=$2 AND consultation_id=$3
      AND personal_data_purged_at IS NULL ORDER BY id LIMIT 2`,
    [guest.id, guest.consultation_id],
  );
  const order = orders.rows[0];
  if (orders.rows.length !== 1 || !order) throw new ApiError("not_found");
  const prepared = await prepareConfirmCardInTransaction(db, {
    kind: "payment_claim",
    customerId: guest.id,
    consultationId: guest.consultation_id,
    orderId: order.id,
    now,
  });
  const outputs = kakaoMessageOutputs(["unavailable" in prepared ? prepared.text : prepared]);
  return {
    outcome: "unavailable" in prepared ? "not_allowed_now" : "card_shown",
    outbound: (await demoPresentation(db, outputs)).outbound,
  };
}

/** 실제 금액 카드 표시 모듈로 합성 주문의 결제 안내를 전한다. */
export async function demoShowAmountConfirmation(db: ShopDb, input: DemoCardInput, now: Date) {
  const guest = await demoGuest(db, input.guest);
  const notices = await db.run<{ id: string; body: string; status: string }>(
    `SELECT n.id,n.body,n.status FROM notifications n JOIN orders o ON o.shop_id=$1 AND o.id=n.order_id
      JOIN payment_requests p ON p.shop_id=$1 AND p.order_id=o.id AND n.event_key='notice:'||p.id::text||':payment_request'
      WHERE n.shop_id=$1 AND n.customer_id=$2 AND n.consultation_id=$3 AND o.customer_id=$2
      AND n.kind='payment_request' AND n.status<>'dropped' AND o.personal_data_purged_at IS NULL
      AND p.status='open' AND p.needs_amount_confirm AND p.amount_confirmed_at IS NULL
      AND p.issued_at<=$4 AND p.due_cap_at>$4 ORDER BY n.id LIMIT 2`,
    [guest.id, guest.consultation_id, now],
  );
  const notice = notices.rows[0];
  if (notices.rows.length !== 1 || !notice) throw new ApiError("not_found");
  const contents = await customerNoticeContents(
    db,
    { id: notice.id, customerId: guest.id, kind: "payment_request", body: notice.body },
    now,
  );
  if (!contents?.some((c) => typeof c !== "string" && c.kind === "payment_notice" && c.view.state === "amount-confirm"))
    throw new ApiError("invalid_state");
  const outputs = kakaoMessageOutputs(contents);
  if (notice.status === "deferred")
    await markDeferredKakaoMessages(
      db,
      guest.id,
      [{ id: notice.id, text: notice.body, source: "notification", contents }],
      now,
    );
  return { outcome: "card_shown", outbound: (await demoPresentation(db, outputs)).outbound };
}

/** 다른 합성 손님의 카드도 명시 키로 전용 처리기에 보낼 수 있다. 외부 가게/손님 키는 선택하지 않는다. */
export async function demoCardPayload(db: ShopDb, input: DemoCardInput) {
  const guest = await demoGuest(db, input.guest);
  const kind = input.action.startsWith("allergy_")
    ? "allergy_info"
    : input.action === "orderer_submit"
      ? "orderer_info"
      : input.action.startsWith("amount_confirm_")
        ? "amount_confirm"
        : input.action.startsWith("payment_claim_")
          ? "payment_claim"
          : "order_request";
  const row = (
    await db.run<{ card_key: string }>(
      `SELECT c.card_key FROM confirm_cards c JOIN customers u ON u.shop_id=$1 AND u.id=c.customer_id
       WHERE c.shop_id=$1 AND c.kind=$2 AND u.kakao_channel_id=$3 AND u.kakao_user_key=ANY($4::text[])
       AND (($5::uuid IS NOT NULL AND c.id=$5) OR ($5::uuid IS NULL AND c.customer_id=$6 AND c.consultation_id=$7 AND c.used_at IS NULL))
       ORDER BY c.created_at DESC,c.id DESC LIMIT 1`,
      [kind, DEMO_CHANNEL_ID, DEMO_GUEST_KEYS, input.cardKey?.slice(5) ?? null, guest.id, guest.consultation_id],
    )
  ).rows[0];
  if (!row) throw new ApiError("not_found");
  const channel = await db.found<{
    card_block_id: string;
    allergy_block_id: string;
    orderer_block_id: string;
    depositor_block_id: string;
  }>(
    "SELECT card_block_id,allergy_block_id,orderer_block_id,depositor_block_id FROM kakao_channels WHERE shop_id=$1 AND id=$2 AND status='linked'",
    [DEMO_CHANNEL_ID],
  );
  const blockId =
    input.action === "allergy_accept" || input.action === "allergy_answer"
      ? channel.allergy_block_id
      : input.action === "orderer_submit"
        ? channel.orderer_block_id
        : input.action === "payment_claim_depositor"
          ? channel.depositor_block_id
          : channel.card_block_id;
  return {
    blockId,
    cardKey: row.card_key,
    choice: input.action.endsWith("decline") || input.action === "order_cancel" ? "decline" : "confirm",
    params: {
      ...(input.fields?.allergyAnswer === undefined ? {} : { allergy_answer: input.fields.allergyAnswer }),
      ...(input.fields?.customerName === undefined ? {} : { customer_name: input.fields.customerName }),
      ...(input.fields?.customerPhone === undefined ? {} : { customer_phone: input.fields.customerPhone }),
      ...(input.fields?.depositorName === undefined ? {} : { depositor_name: input.fields.depositorName }),
    },
    customerId: guest.id,
    isFriend: guest.channel_friend,
  };
}

/** 기존 결제 기다림 주문으로만 한도를 재현한다. 가게 설정은 같은 트랜잭션에서 되돌린다. */
export async function withDemoLimitFixture<T>(db: ShopDb, customerId: string, run: () => Promise<T>): Promise<T> {
  assertDemo(db);
  const shop = await db.found<{ awaiting_payment_limit: number }>(
    "SELECT awaiting_payment_limit FROM shops WHERE id=$1 FOR UPDATE",
  );
  const { count } = await db.found<{ count: number }>(
    "SELECT count(*)::int AS count FROM orders WHERE shop_id=$1 AND customer_id=$2 AND status='awaiting_payment'",
    [customerId],
  );
  if (count < 1 || count > 10)
    throw new ApiError("invalid_state", { detail: "한도 시험에 쓸 합성 결제 기다림 주문이 없어요." });
  await db.run("UPDATE shops SET awaiting_payment_limit=$2 WHERE id=$1", [count]);
  const result = await run();
  await db.run("UPDATE shops SET awaiting_payment_limit=$2 WHERE id=$1", [shop.awaiting_payment_limit]);
  return result;
}

export interface DemoAnswerInput {
  readonly kind: "owner-answer";
  readonly handoffId?: string;
  readonly latestForGuest?: number;
  readonly answer?: string;
  readonly accept?: boolean;
}
export function demoAnswerInput(body: Record<string, unknown>): DemoAnswerInput {
  const { handoffId, latestForGuest, answer, accept } = body;
  if (Object.keys(body).some((k) => !["handoffId", "latestForGuest", "answer", "accept"].includes(k)))
    throw fieldError("/", "not_allowed");
  if (
    !(isUuid(handoffId) && latestForGuest === undefined) &&
    !(handoffId === undefined && typeof latestForGuest === "number" && [0, 1, 2, 3].includes(latestForGuest))
  )
    throw fieldError("/handoffId", "bad_format");
  if (accept !== undefined && typeof accept !== "boolean") throw fieldError("/accept", "bad_format");
  if (
    answer !== undefined &&
    (typeof answer !== "string" || !answer.trim() || [...answer].length > 1000 || answer.includes("\0"))
  )
    throw fieldError("/answer", "bad_format");
  if (answer === undefined && accept === undefined) throw fieldError("/answer", "required");
  return {
    kind: "owner-answer",
    ...(isUuid(handoffId) ? { handoffId } : { latestForGuest: demoGuestNumber(latestForGuest, "/latestForGuest") }),
    ...(answer === undefined ? {} : { answer }),
    ...(accept === undefined ? {} : { accept }),
  };
}

type DetailContext = Pick<AccessRequest, "scope" | "req" | "services">;
export async function demoHandoffDetail(db: ShopDb, r: DetailContext, id: string) {
  assertDemo(db);
  const target = await db.run(
    `SELECT h.id FROM handoffs h JOIN consultations c ON c.shop_id=$1 AND c.id=h.consultation_id
     JOIN customers u ON u.shop_id=$1 AND u.id=c.customer_id
     WHERE h.shop_id=$1 AND h.id=$2 AND u.kakao_channel_id=$3 AND u.kakao_user_key=ANY($4::text[])`,
    [id, DEMO_CHANNEL_ID, DEMO_GUEST_KEYS],
  );
  if (target.rowCount !== 1) throw new ApiError("not_found");
  const detail = await ownerHandoffDetails(r, id, DEMO_OWNER_ID, true)(db);
  // ownerHandoffDetails는 실제 사장님 API와 같은 상세를 만들고, 시연에서는 원문 복원 및 파일 URL을 생략한다.
  const body = detail.body as Awaited<ReturnType<ReturnType<typeof ownerHandoffDetails>>>["body"] &
    Record<string, unknown>;
  const tasks = (
    await db.run<{ id: string; kind: string; closed_at: Date | null }>(
      "SELECT id,kind,closed_at FROM owner_tasks WHERE shop_id=$1 AND handoff_id=$2 ORDER BY id",
      [id],
    )
  ).rows.map((row) => ({ id: row.id, kind: row.kind, closedAt: row.closed_at?.toISOString() ?? null }));
  const alerts = (
    await db.run<{ id: string; kind: string; status: string }>(
      `SELECT a.id,a.kind,a.status FROM owner_alerts a JOIN owner_tasks t ON t.shop_id=$1 AND t.id=a.owner_task_id
       WHERE a.shop_id=$1 AND t.handoff_id=$2 ORDER BY a.id`,
      [id],
    )
  ).rows;
  return {
    body: {
      ...body,
      answerText: typeof body.answerText === "string" ? demoMaskedText(body.answerText) : null,
      tasks,
      alerts,
    },
    subjects: detail.subjects,
  };
}

export async function demoHandoffs(db: ShopDb, r: DetailContext, guest: number) {
  const customer = await demoGuest(db, guest);
  const rows = (
    await db.run<{ id: string }>(
      `SELECT h.id FROM handoffs h JOIN consultations c ON c.shop_id=$1 AND c.id=h.consultation_id
       WHERE h.shop_id=$1 AND c.id=$2 AND c.customer_id=$3 ORDER BY h.created_at DESC,h.id DESC LIMIT 30`,
      [customer.consultation_id, customer.id],
    )
  ).rows;
  const details = [];
  const subjects = new Set([customer.id]);
  for (const { id } of rows) {
    const detail = await demoHandoffDetail(db, r, id);
    details.push(detail.body);
    for (const subject of detail.subjects) subjects.add(subject);
  }
  return { body: { guest, handoffs: details }, subjects: [...subjects] };
}

export async function demoAnswer(db: ShopDb, r: DetailContext, input: DemoAnswerInput) {
  assertDemo(db);
  const guest = input.latestForGuest === undefined ? null : await demoGuest(db, input.latestForGuest);
  const row = (
    await db.run<{ id: string; channel_friend: boolean }>(
      `SELECT h.id,u.channel_friend FROM handoffs h JOIN consultations c ON c.shop_id=$1 AND c.id=h.consultation_id
       JOIN customers u ON u.shop_id=$1 AND u.id=c.customer_id
       WHERE h.shop_id=$1 AND u.kakao_channel_id=$2 AND u.kakao_user_key=ANY($3::text[])
       AND (($4::uuid IS NOT NULL AND h.id=$4) OR ($4::uuid IS NULL AND c.id=$5 AND h.status='open'))
       ORDER BY h.created_at DESC,h.id DESC LIMIT 1`,
      [DEMO_CHANNEL_ID, DEMO_GUEST_KEYS, input.handoffId ?? null, guest?.consultation_id ?? null],
    )
  ).rows[0];
  if (!row) throw new ApiError("not_found");
  const detail = await demoHandoffDetail(db, r, row.id);
  const { reason, revision } = detail.body as Record<string, unknown>;
  const decision = input.accept === undefined ? undefined : input.accept ? "accepted" : "declined";
  const parsed = answerInput({
    baseRevision: revision,
    ...(input.answer === undefined ? {} : { text: input.answer }),
    ...(decision === undefined
      ? {}
      : reason === "closed_day"
        ? { dayDecision: decision }
        : { limitDecision: decision }),
  });
  const now = r.services.now();
  // 실제 발신은 항상 끈다. 친구의 답은 공유 대기 안내 처리기를 사용하여 시연 응답으로만 전한다.
  const answered = await answerHandoffInTransaction(db, row.id, DEMO_OWNER_ID, parsed, now, false);
  const outbound = row.channel_friend ? await deliverDemoNotices(db, answered.customerId, r.services) : [];
  const delivery = await db.found<{ status: string }>(
    "SELECT status FROM notifications WHERE shop_id=$1 AND customer_id=$2 AND event_key=$3",
    [answered.customerId, eventKeys.notice(row.id, "owner_reply")],
  );
  const updated = await demoHandoffDetail(db, r, row.id);
  return {
    handoffId: row.id,
    handoff: updated.body,
    subjects: updated.subjects,
    outbound,
    delivery: delivery.status === "delivered_on_reply" ? "sent" : "deferred",
    simulated: true,
  } as const;
}

async function deliverDemoNotices(db: ShopDb, customerId: string, services: Services) {
  const outputs: KakaoMessageOutput[] = [];
  for (let i = 0; i < 3; i++) {
    const now = services.now();
    const batch = await deferredKakaoBatch(db, customerId, {
      now,
      allowFullOrderCard: true,
      fields: () => services.fieldCrypto(),
      allergyConsentRequired: services.allergyConsentRequired,
    });
    if (!batch.messages.length) break;
    outputs.push(...kakaoMessageOutputs(deferredKakaoTexts(batch.messages)));
    await markDeferredKakaoMessages(db, customerId, batch.messages, now);
  }
  return demoOutbound(db, outputs);
}
