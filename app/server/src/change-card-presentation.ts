/** 서버에서 준비한 변경 제안을 현재 자기 주문의 표시 값에 연결한다. 변경 요청/자리/금액은 쓰지 않는다. */
import { hasAiPlaceholders } from "./ai-conversation";
import { calendarSlotStatusAfterLock } from "./calendar";
import { calendarBookingDate, calendarDate } from "./calendar-input";
import {
  CHANGE_CLARIFICATION_TEXT,
  type KakaoChangeDeadlineClause,
  type KakaoChangeRequestCard,
} from "./kakao-change-request-message";
import { containsHealthInformation } from "./kakao-consultation-guard";
import { normalizeLineBreaks } from "./line-breaks";
import { messageNumbers } from "./message-masking";
import { paymentChangeSummary } from "./payment-change-presentation";
import { choosePricedOptions, type Option, selectedOptionRules } from "./quotes";
import type { ShopDb } from "./shop-scope";
import { shopLocalToUtc, toShopLocal } from "./time";

export function changeDeadlineFor(pickup: Date, hours: number): Date {
  return new Date(pickup.getTime() - hours * 3600000);
}

export interface ChangeRequestStatus {
  readonly currentStatus: string;
  readonly clause?: string;
  readonly clauseDetails?: KakaoChangeDeadlineClause;
}
export type ChangeCardSource =
  | {
      readonly available: true;
      readonly proposal: Readonly<Record<string, unknown>>;
      readonly binding: string;
      readonly revision: number;
      readonly presentation: Omit<KakaoChangeRequestCard, "expiresAt">;
      readonly changeDeadline: Date;
    }
  | { readonly available: false; readonly text: string; readonly status: ChangeRequestStatus };
function unavailable(currentStatus: string, clauseDetails?: KakaoChangeDeadlineClause): ChangeCardSource {
  return {
    available: false,
    text: `지금은 할 수 없어요: ${currentStatus}`,
    status: {
      currentStatus,
      ...(clauseDetails === undefined
        ? {}
        : {
            clause: [clauseDetails.title, clauseDetails.conditionText, clauseDetails.effectText].join("\n"),
            clauseDetails,
          }),
    },
  };
}
// 날짜의 ISO 형식은 ChangeSet 검사와 달력 날짜 검사로 확인한다. 초 단위 값은 카드에 보이는 분에 맞춘다.
function pickupInstant(value: unknown): Date | null {
  if (
    typeof value !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:00(?:\.0+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ||
    paymentChangeSummary({ pickupAt: value }, "UTC") === null
  )
    return null;
  try {
    calendarDate(value.slice(0, 10), "/pickupAt");
    const date = new Date(value);
    if (!Number.isFinite(+date) || date.getUTCSeconds() !== 0 || date.getUTCMilliseconds() !== 0) return null;
    return date;
  } catch {
    return null;
  }
}
function safeChangeText(value: string): boolean {
  return (
    !hasAiPlaceholders(value) &&
    messageNumbers(value).length === 0 &&
    !containsHealthInformation(value) &&
    !/\b[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\b/i.test(value)
  );
}
interface CurrentSelection {
  price_list_id: string;
  size_name: string | null;
  flavor_name: string | null;
  design_option_name: string | null;
  design_name: string | null;
  extras: string[];
}
/** 현재 주문의 가격표에서 선택 이름/조합을 확인한다. 견적이나 초안을 만들지 않는다. */
async function validSelections(db: ShopDb, row: CurrentSelection, proposal: Record<string, unknown>) {
  if (!["size", "flavor", "design", "extras"].some((key) => Object.hasOwn(proposal, key))) return true;
  const options = (
    await db.run<Option>(
      "SELECT id,option_group,name,price_kind,amount,amount_max,in_standard FROM price_options WHERE shop_id=$1 AND price_list_id=$2",
      [row.price_list_id],
    )
  ).rows;
  let design = row.design_option_name ?? undefined;
  if (typeof proposal.design === "string") {
    const catalog = (
      await db.run<{ price_option_id: string | null }>(
        "SELECT price_option_id FROM designs WHERE shop_id=$1 AND price_list_id=$2 AND name=$3",
        [row.price_list_id, proposal.design],
      )
    ).rows;
    const priced = options.filter((o) => o.option_group === "design" && o.name === proposal.design);
    if (catalog.length + priced.length !== 1) return false;
    if (catalog.length === 1) {
      const id = catalog[0]?.price_option_id;
      design = id == null ? undefined : options.find((o) => o.id === id && o.option_group === "design")?.name;
      if (id != null && design === undefined) return false;
    } else design = proposal.design;
  }
  const extras = (proposal.extras as string[] | undefined) ?? row.extras;
  if (new Set(extras).size !== extras.length) return false;
  const chosen = choosePricedOptions(options, {
    size: (proposal.size as string | undefined) ?? row.size_name ?? undefined,
    flavor: (proposal.flavor as string | undefined) ?? row.flavor_name ?? undefined,
    design,
    extras,
  });
  return (
    chosen !== null &&
    !(await selectedOptionRules(db, row.price_list_id, chosen)).some((rule) => rule.rule_kind === "exclude")
  );
}

export async function readPreparedChangeCard(
  db: ShopDb,
  input: {
    readonly orderId: string;
    readonly customerId: string;
    readonly consultationId: string;
    readonly proposedChanges?: Readonly<Record<string, unknown>>;
    readonly changePickupParts?: readonly ("date" | "time")[];
    readonly now: Date;
  },
): Promise<ChangeCardSource> {
  const target = (
    await db.run<{ status: string; finished_at: Date | null }>(
      "SELECT status,finished_at FROM orders WHERE shop_id=$1 AND id=$2 AND customer_id=$3 AND consultation_id=$4 AND personal_data_purged_at IS NULL",
      [input.orderId, input.customerId, input.consultationId],
    )
  ).rows[0];
  if (!target) return unavailable("주문 내용을 다시 확인해 주세요");
  if (["requested", "awaiting_payment", "payment_overdue"].includes(target.status))
    return unavailable("결제 전 주문이에요. 주문 요청을 취소하고 다시 요청할 수 있어요");
  if (target.status !== "confirmed" || target.finished_at !== null)
    return unavailable(
      target.status === "received"
        ? "이미 받은 주문이에요"
        : target.status === "cancelled"
          ? "이미 취소된 주문이에요"
          : "지금 변경할 수 없는 주문이에요",
    );
  let pickup = pickupInstant(input.proposedChanges?.pickupAt);
  const { revision } = await db.found<{ revision: number | null }>(
    "SELECT public.lock_customer_change_source($1,$2,$3,$4,$5) AS revision FROM shops WHERE id=$1",
    [input.orderId, input.customerId, input.consultationId, pickup],
  );
  if (revision === null) return unavailable("지금 변경할 수 없는 주문이에요");
  const row = (
    await db.run<{
      order_no: string;
      version: number;
      status: string;
      pickup_at: Date;
      time_zone: string;
      operating_rules_id: string;
      change_deadline_hours: number;
      price_list_id: string;
      design_option_name: string | null;
      size_name: string | null;
      flavor_name: string | null;
      design_name: string | null;
      design_notes: string | null;
      lettering: string | null;
      colors: string | null;
      courier_pickup: boolean;
      extras: string[];
    }>(
      `SELECT o.order_no,o.version,o.status,o.pickup_at,s.time_zone,root.operating_rules_id,r.change_deadline_hours,d.price_list_id,
      sz.name AS size_name,fl.name AS flavor_name,coalesce(de.name,ds.name) AS design_name,coalesce(ds.name,dp.name) AS design_option_name,
      d.design_notes,d.lettering,d.colors,d.courier_pickup,
      ARRAY(SELECT p.name FROM order_detail_extras x JOIN price_options p ON p.shop_id=$1 AND p.price_list_id=x.price_list_id AND p.id=x.option_id
        WHERE x.shop_id=$1 AND x.order_detail_id=d.id ORDER BY p.position,p.id) AS extras
      FROM orders o JOIN order_details d ON d.shop_id=$1 AND d.order_id=o.id AND d.version=o.version AND d.price_list_id=o.price_list_id
      JOIN orders root ON root.shop_id=$1 AND root.id=coalesce(o.remake_of_order_id,o.id)
      JOIN shops s ON s.id=$1 JOIN operating_rules r ON r.shop_id=$1 AND r.id=root.operating_rules_id
      LEFT JOIN price_options sz ON sz.shop_id=$1 AND sz.price_list_id=d.price_list_id AND sz.id=d.size_option_id
      LEFT JOIN price_options fl ON fl.shop_id=$1 AND fl.price_list_id=d.price_list_id AND fl.id=d.flavor_option_id
      LEFT JOIN price_options ds ON ds.shop_id=$1 AND ds.price_list_id=d.price_list_id AND ds.id=d.design_option_id
      LEFT JOIN designs de ON de.shop_id=$1 AND de.price_list_id=d.price_list_id AND de.id=d.design_id
      LEFT JOIN price_options dp ON dp.shop_id=$1 AND dp.price_list_id=d.price_list_id AND dp.id=de.price_option_id
      WHERE o.shop_id=$1 AND o.id=$2 AND o.customer_id=$3 AND o.consultation_id=$4 AND o.personal_data_purged_at IS NULL`,
      [input.orderId, input.customerId, input.consultationId],
    )
  ).rows[0];
  if (!row) return unavailable("주문 내용을 다시 확인해 주세요");
  const deadline = changeDeadlineFor(row.pickup_at, row.change_deadline_hours);
  if (input.now.getTime() >= deadline.getTime()) {
    const clause = (
      await db.run<{ title: string; condition_text: string; effect_text: string }>(
        "SELECT title,condition_text,effect_text FROM rule_clauses WHERE shop_id=$1 AND operating_rules_id=$2 AND clause_key='change_deadline' ORDER BY position LIMIT 1",
        [row.operating_rules_id],
      )
    ).rows[0];
    return unavailable(
      "변경 마감이 지나 바꿀 수 없어요",
      clause
        ? { title: clause.title, conditionText: clause.condition_text, effectText: clause.effect_text }
        : undefined,
    );
  }
  const open = await db.run(
    "SELECT id FROM change_requests WHERE shop_id=$1 AND order_id=$2 AND status IN ('requested','awaiting_difference') LIMIT 1",
    [input.orderId],
  );
  if (open.rowCount) return unavailable("앞의 변경 요청을 사장님이 보고 있어요");
  const proposed = input.proposedChanges;
  if (!proposed || paymentChangeSummary(proposed, row.time_zone) === null)
    return unavailable(CHANGE_CLARIFICATION_TEXT.changes);
  if (Object.hasOwn(proposed, "pickupAt") && pickup === null) return unavailable(CHANGE_CLARIFICATION_TEXT.pickup);
  const proposal: Record<string, unknown> = {};
  const changes: { label: string; before: string; after: string }[] = [];
  for (const [key, label, before] of [
    ["size", "크기", row.size_name],
    ["flavor", "맛", row.flavor_name],
    ["design", "디자인", row.design_name],
    ["designNotes", "디자인 설명", row.design_notes],
    ["lettering", "문구", row.lettering],
    ["colors", "색", row.colors],
  ] as const) {
    const after = proposed[key];
    if (typeof after === "string") {
      const original = normalizeLineBreaks(before ?? ""),
        proposed = normalizeLineBreaks(after);
      if (original !== proposed) {
        if (!safeChangeText(original) || !safeChangeText(proposed))
          return unavailable(CHANGE_CLARIFICATION_TEXT.changes);
        changes.push({ label, before: original, after: proposed });
        proposal[key] = after;
      }
    }
  }
  if (Array.isArray(proposed.extras)) {
    const beforeNames = [...row.extras].sort(),
      afterNames = [...proposed.extras].sort();
    if (new Set(afterNames).size !== afterNames.length) return unavailable(CHANGE_CLARIFICATION_TEXT.extras);
    if (JSON.stringify(beforeNames) !== JSON.stringify(afterNames)) {
      if (![...beforeNames, ...afterNames].every(safeChangeText)) return unavailable(CHANGE_CLARIFICATION_TEXT.changes);
      changes.push({
        label: "더하는 옵션",
        before: normalizeLineBreaks(beforeNames.join(" · ")),
        after: normalizeLineBreaks(afterNames.join(" · ")),
      });
      proposal.extras = afterNames;
    }
  }
  if (typeof proposed.courierPickup === "boolean" && proposed.courierPickup !== row.courier_pickup) {
    proposal.courierPickup = proposed.courierPickup;
    changes.push({
      label: "픽업 방법",
      before: row.courier_pickup ? "손님이 부른 퀵" : "방문 픽업",
      after: proposed.courierPickup ? "손님이 부른 퀵" : "방문 픽업",
    });
  }
  let requiresOwnerApproval = false;
  if (pickup !== null && input.changePickupParts?.length === 1) {
    const current = toShopLocal(row.pickup_at, row.time_zone),
      requested = toShopLocal(pickup, row.time_zone);
    try {
      pickup = shopLocalToUtc(
        input.changePickupParts[0] === "date" ? requested.date : current.date,
        input.changePickupParts[0] === "time" ? requested.time : current.time,
        row.time_zone,
      );
    } catch {
      return unavailable(CHANGE_CLARIFICATION_TEXT.pickup);
    }
  }
  if (pickup !== null) {
    const before = toShopLocal(row.pickup_at, row.time_zone),
      after = toShopLocal(pickup, row.time_zone);
    try {
      calendarBookingDate(after.date, toShopLocal(input.now, row.time_zone).date, "/pickupAt");
      if (pickup <= input.now) return unavailable(CHANGE_CLARIFICATION_TEXT.pickup);
    } catch {
      return unavailable(CHANGE_CLARIFICATION_TEXT.pickup);
    }
    if (before.date !== after.date) {
      changes.push({ label: "픽업 날짜", before: before.date, after: after.date });
      const configured = await db.run("SELECT shop_id FROM business_calendars WHERE shop_id=$1");
      requiresOwnerApproval = configured.rowCount
        ? (await calendarSlotStatusAfterLock(db, after.date, input.now)).status !== "open"
        : true;
    }
    if (before.time !== after.time) changes.push({ label: "픽업 시간", before: before.time, after: after.time });
    if (before.date !== after.date || before.time !== after.time) proposal.pickupAt = pickup.toISOString();
  }
  if (!(await validSelections(db, row, proposal))) return unavailable(CHANGE_CLARIFICATION_TEXT.options);
  if (!changes.length) return unavailable("바꾸려는 내용이 지금 주문과 같아요");
  const presentation = {
    orderNo: row.order_no,
    currentVersion: row.version,
    changes,
    requiresOwnerApproval,
    timeZone: row.time_zone,
  };
  return {
    available: true,
    proposal,
    revision,
    changeDeadline: deadline,
    presentation,
    binding: JSON.stringify({
      proposal,
      needsOwnerDay: requiresOwnerApproval,
      presentation,
      deadline: deadline.toISOString(),
      rules: row.operating_rules_id,
      price: row.price_list_id,
    }),
  };
}
