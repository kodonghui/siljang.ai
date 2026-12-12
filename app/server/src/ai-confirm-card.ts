/** AI는 종류와 주문번호, 변경 차례에는 손님이 말한 변경값만 제안합니다. 카드의 대상·표시·버전은 현재 서버 기록으로 정합니다. */
import { hasAiPlaceholders } from "./ai-conversation";
import type { AiTurnOutput } from "./ai-turn-output";
import { shiftDate } from "./calendar-input";
import {
  CUSTOMER_COMMAND_KINDS,
  type CustomerCommandKind,
  identityAvailable,
  prepareConfirmCardInTransaction,
  type UnavailableConfirmCard,
} from "./confirm-card-store";
import { CHANGE_CLARIFICATION_TEXT } from "./kakao-change-request-message";
import { containsHealthInformation } from "./kakao-consultation-guard";
import type { KakaoOrderReference } from "./kakao-order-reference";
import { normalizeLineBreaks } from "./line-breaks";
import type { ShopDb } from "./shop-scope";
import { toShopLocal } from "./time";

export function supportedCardProposal(card: AiTurnOutput["card"]): boolean {
  return (
    card !== undefined &&
    card.kind !== "orderer_info" &&
    CUSTOMER_COMMAND_KINDS.includes(card.kind as CustomerCommandKind) &&
    (card.changes === undefined || card.kind === "change_request") &&
    (card.order_no === undefined || /^[0-9A-Z]{6,12}$/.test(card.order_no)) &&
    (card.kind !== "order_request" || card.order_no === undefined)
  );
}

/** 현재 발화에서 말한 시각과 일치하는지 본다. 정확히 알 수 없는 표현은 다시 묻는다. */
function mentionedTime(source: string, time: string): boolean {
  const [h, m] = time.split(":").map(Number);
  const numeric = [...source.matchAll(/(?<!\d)(?:(오전|오후)\s*)?(\d{1,2}):(\d{2})(?!\d)/gu)];
  if (
    numeric.some(([, meridiem, hour, minute]) => {
      const value = Number(hour);
      if (Number(minute) !== m) return false;
      if (meridiem === undefined) return value === h;
      return value >= 1 && value <= 12 && (value % 12) + (meridiem === "오후" ? 12 : 0) === h;
    })
  )
    return true;
  const words = ["", "한", "두", "세", "네", "다섯", "여섯", "일곱", "여덟", "아홉", "열", "열한", "열두"];
  const hours = [
    ...source.matchAll(
      /(?:(오전|오후)\s*)?(\d{1,2}|열한|열두|열|아홉|여덟|일곱|여섯|다섯|네|세|두|한)\s*시(?:\s*(?:(\d{1,2})\s*분|(반)))?/gu,
    ),
  ];
  return (
    hours.some((match) => {
      const value = /^\d+$/u.test(match[2] ?? "") ? Number(match[2]) : words.indexOf(match[2] ?? "");
      const minute = match[4] === "반" ? 30 : Number(match[3] ?? 0);
      if (value < 0 || value > 23 || minute > 59 || minute !== m) return false;
      if (match[1]) return value >= 1 && value <= 12 && (value % 12) + (match[1] === "오후" ? 12 : 0) === h;
      return value === h || (value >= 1 && value < 12 && value + 12 === h);
    }) ||
    (/정오/u.test(source) && time === "12:00")
  );
}

function pickupDateText(source: string): string | undefined {
  const dates = [
    ...source.matchAll(
      /(?<!\d)(?:\d{4}-\d{2}-\d{2}(?!\d)|(?:(?:\d{4}년\s*)?\d{1,2}\s*월\s*)?\d{1,2}\s*일|\d{1,2}\/\d{1,2}(?!\d))|내일모레|모레|내일|오늘|[일월화수목금토]요일/gu,
    ),
  ];
  const [first, target] = dates;
  if (first === undefined || dates.length === 1) return first?.[0];
  if (dates.length !== 2 || target === undefined) return undefined;
  const between = source.slice(first.index + first[0].length, target.index);
  if (/^\d/u.test(first[0]) && /^\s*\(?\s*$/u.test(between) && /요일$/u.test(target[0])) return first[0];
  if (!/^[」』”’"']?\s*(?:에서|부터|말고|대신|을|를)/u.test(between)) return undefined;
  if (!/^[」』”’"']?\s*으?로/u.test(source.slice(target.index + target[0].length))) return undefined;
  return target[0];
}

/** 모델의 추측으로 필드를 추가하지 않는다. 값은 현재 발화에서 확인하고 날짜/시간의 미지정 부분은 유지해야 한다. */
function changesGrounded(
  changes: Readonly<Record<string, unknown>>,
  sourceText: string,
  pickupAt: Date,
  timeZone: string,
  now: Date,
  previousExtras: readonly string[],
): boolean {
  const source = normalizeLineBreaks(sourceText).normalize("NFKC");
  if (containsHealthInformation(source) || hasAiPlaceholders(source)) return false;
  // 의도 분류는 인용문을 지운 글을 쓰지만 값 확인은 실제 인용된 글까지 본다.
  const literal = (value: string) => {
    const normalized = normalizeLineBreaks(value).normalize("NFKC");
    const at = source.indexOf(normalized);
    return (
      at >= 0 &&
      !/^[」』”’"']?\s*(?:은|는|이|가|을|를)?\s*(?:말고|아니|제외|대신|빼고|없이)/u.test(
        source.slice(at + normalized.length),
      )
    );
  };
  for (const [key, value] of Object.entries(changes)) {
    if (key === "pickupAt") {
      if (typeof value !== "string" || !Number.isFinite(Date.parse(value))) return false;
      const before = toShopLocal(pickupAt, timeZone),
        after = toShopLocal(new Date(value), timeZone);
      if (before.date !== after.date) {
        const dateText = pickupDateText(source);
        if (dateText === undefined) return false;
        const today = toShopLocal(now, timeZone).date;
        const relative = /모레/u.test(dateText)
          ? 2
          : /내일/u.test(dateText)
            ? 1
            : /오늘/u.test(dateText)
              ? 0
              : undefined;
        const md = /(?:(\d{4})년\s*)?(\d{1,2})\s*월\s*(\d{1,2})\s*일/u.exec(dateText);
        const slash = /(\d{1,2})\/(\d{1,2})/u.exec(dateText);
        const day = /(\d{1,2})\s*일/u.exec(dateText);
        const weekday = ["일", "월", "화", "수", "목", "금", "토"][new Date(`${after.date}T12:00:00Z`).getUTCDay()];
        if (
          relative !== undefined
            ? after.date !== shiftDate(today, relative)
            : md
              ? (md[1] !== undefined && Number(after.date.slice(0, 4)) !== Number(md[1])) ||
                Number(after.date.slice(5, 7)) !== Number(md[2]) ||
                Number(after.date.slice(8)) !== Number(md[3])
              : slash
                ? Number(after.date.slice(5, 7)) !== Number(slash[1]) ||
                  Number(after.date.slice(8)) !== Number(slash[2])
                : day
                  ? Number(after.date.slice(8)) !== Number(day[1])
                  : dateText !== after.date && dateText !== `${weekday}요일`
        )
          return false;
      }
      if (before.time !== after.time && !mentionedTime(source, after.time)) return false;
    } else if (key === "courierPickup") {
      if (value === true ? !/퀵/u.test(source) : !/방문|직접/u.test(source)) return false;
    } else if (key === "extras") {
      if (!Array.isArray(value) || !value.every((v) => typeof v === "string")) return false;
      const added = value.filter((v) => !previousExtras.includes(v));
      const removed = previousExtras.filter((v) => !value.includes(v));
      if (!added.every(literal)) return false;
      if (
        removed.length &&
        !(/옵션|추가/u.test(source) && /전부|모두|다\s*빼|없음|없게|없이/u.test(source)) &&
        (!/빼|제외|삭제|없/u.test(source) || !removed.every((v) => source.includes(v.normalize("NFKC"))))
      )
        return false;
    } else if (typeof value !== "string") return false;
    else if (value === "") {
      const label = key === "lettering" ? /문구|레터링|글씨/u : key === "designNotes" ? /디자인|설명/u : /색/u;
      if (!label.test(source) || !/없|빼|제외|삭제|지워/u.test(source)) return false;
    } else if (!literal(value)) return false;
  }
  return true;
}

export async function prepareAiConfirmCard(
  db: ShopDb,
  card: NonNullable<AiTurnOutput["card"]>,
  input: {
    readonly customerId: string;
    readonly consultationId: string;
    readonly sourceMessageId: string;
    readonly now: Date;
    readonly acceptedQuoteId?: string;
  },
  reference?: KakaoOrderReference,
) {
  if (!supportedCardProposal(card)) return null;
  const kind = card.kind as CustomerCommandKind;
  if (kind === "order_request") {
    const drafts = await db.run<{ id: string }>(
      "SELECT id FROM order_drafts WHERE shop_id=$1 AND consultation_id=$2 AND status='active' LIMIT 2",
      [input.consultationId],
    );
    const draft = drafts.rows[0];
    return drafts.rows.length === 1 && draft !== undefined
      ? prepareConfirmCardInTransaction(db, { ...input, kind, draftId: draft.id })
      : null;
  }
  if (reference === undefined) return null;
  const clarifyOrder: UnavailableConfirmCard = {
    unavailable: true,
    text: `지금은 할 수 없어요: ${CHANGE_CLARIFICATION_TEXT.order}`,
  };
  if (reference.kind === "ambiguous") return kind === "change_request" ? clarifyOrder : null;
  if (reference.kind === "explicit" && card.order_no !== undefined && card.order_no !== reference.orderNo) return null;
  const orderNo = reference.kind === "explicit" ? reference.orderNo : undefined;
  if (kind === "change_request" && !(await identityAvailable(db, input))) return null;
  const orders = await db.run<{ id: string; order_no: string }>(
    `SELECT o.id,o.order_no FROM orders o WHERE o.shop_id=$1 AND o.customer_id=$2
      AND (o.consultation_id=$3 OR $4::boolean) AND o.personal_data_purged_at IS NULL
      AND ($5::text IS NULL OR o.order_no=$5) ORDER BY o.id LIMIT 2`,
    [input.customerId, input.consultationId, ["issue_report", "consent_withdrawal"].includes(kind), orderNo ?? null],
  );
  if (kind === "change_request" && orderNo === undefined && orders.rows.length > 1) return clarifyOrder;
  const order = orders.rows[0];
  // 다른 주문을 알아내지 않고, 해당 수신 메시지에 명시되지 않은 제안은 버린다.
  let proposedChanges: Readonly<Record<string, unknown>> | undefined;
  if (
    kind === "change_request" &&
    card.changes !== undefined &&
    order !== undefined &&
    orders.rows.length === 1 &&
    (card.order_no === undefined || card.order_no === order.order_no)
  ) {
    const current = (
      await db.run<{ pickup_at: Date; time_zone: string; extras: string[] }>(
        `SELECT o.pickup_at,s.time_zone,ARRAY(SELECT p.name FROM order_details d
        JOIN order_detail_extras x ON x.shop_id=$1 AND x.order_detail_id=d.id
        JOIN price_options p ON p.shop_id=$1 AND p.price_list_id=x.price_list_id AND p.id=x.option_id
        WHERE d.shop_id=$1 AND d.order_id=o.id AND d.version=o.version ORDER BY p.id) AS extras
       FROM orders o JOIN shops s ON s.id=$1 WHERE o.shop_id=$1 AND o.id=$2 AND o.customer_id=$3 AND o.consultation_id=$4
       AND o.personal_data_purged_at IS NULL FOR UPDATE OF o`,
        [order.id, input.customerId, input.consultationId],
      )
    ).rows[0];
    const source = (
      await db.run<{ body_masked: string | null }>(
        "SELECT body_masked FROM messages WHERE shop_id=$1 AND id=$2 AND consultation_id=$3 AND direction='inbound'",
        [input.sourceMessageId, input.consultationId],
      )
    ).rows[0]?.body_masked;
    if (
      source &&
      current &&
      changesGrounded(card.changes, source, current.pickup_at, current.time_zone, input.now, current.extras)
    )
      proposedChanges = card.changes;
  }
  return orders.rows.length === 1 &&
    order !== undefined &&
    (card.order_no === undefined || card.order_no === order.order_no)
    ? prepareConfirmCardInTransaction(
        db,
        {
          ...input,
          kind,
          orderId: order.id,
          ...(proposedChanges === undefined ? {} : { proposedChanges }),
        },
        { deferUnreadablePaymentClaim: kind === "payment_claim" },
      )
    : orderNo === undefined
      ? null
      : { unavailable: true as const, text: "찾을 수 없는 주문이에요" };
}
