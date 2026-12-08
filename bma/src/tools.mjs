import * as z from "zod";
import { assessPickup, datePattern, dateTime, demoReferenceDate, normalizePhone, quoteSelection, shop, validDate } from "./rules.mjs";
import { requestIdLength, requestIdPattern } from "./requests.mjs";
import { isSafeData, unsafeOutput } from "./output-data.mjs";

const dateNote = "실제 달력 일자: YYYY-MM-DD (2000~2099년)";
const date = z.string().length(10).regex(datePattern).refine(validDate).describe(dateNote);
const asOf = date.optional().describe(`${dateNote}. 시연 기준일 기본값: ${demoReferenceDate}. 시각: 00:00 Asia/Seoul.`);
const time = z.string().length(5).regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const label = z.string().max(40);
const options = z.array(label).max(8);
// 스키마 pattern은 ASCII 이스케이프로 노출하고 검증 문자 범위는 유지합니다.
const name = z.string().min(1).max(20).regex(/^[A-Za-z\uAC00-\uD7A3 ]+$/).refine(value => value.trim().length > 0 && !/[^A-Za-z\uAC00-\uD7A3 ]/.test(value));
const contact = z.string().min(7).max(20).regex(/^\+?[0-9][0-9 -]*$/).refine(value => !/[^0-9+ -]/.test(value)).describe("단일 전화번호. 국제번호: +국가번호.");
const lettering = z.string().max(shop.menu.lettering.max_length).regex(/^[A-Za-z0-9\uAC00-\uD7A3 !~.,\u2665]*$/).refine(value => !/[^A-Za-z0-9\uAC00-\uD7A3 !~.,\u2665]/.test(value)).nullable();
const ingredientCodes = new Set(shop.menu.ingredient_codes);
const excludedIngredients = z.array(z.string().max(20)).max(8).describe(`재료 코드: ${[...ingredientCodes].join("·")}`);
const requestId = z.string().length(requestIdLength).regex(requestIdPattern);
const reasonCodes = new Set(shop.rules.owner_confirmation_reasons);
const topicCodes = new Set(["allergy", "custom_design", "large_order", "other"]);
const code = (allowed, label) => z.string().max(24).refine(value => allowed.has(value)).describe(`${label}: ${[...allowed].join("·")}`);
const pickup = z.strictObject({ date, time, as_of: asOf });

export const signedToolNames = new Set(["hold_slot", "create_order_request", "escalate_to_owner", "get_request_status"]);

export const specs = {
  get_shop_info: {
    description: "가게 정보 조회. 입력: 빈 객체. 반환: 가게명·메뉴·가격표·영업 캘린더·운영규정·시연 기준일.",
    schema: z.strictObject({}),
  },
  get_quote: {
    description: "견적 계산. 입력: 크기·맛·옵션·레터링·기준일. 반환: 금액·통화·유효기한·자리 차감 여부.",
    schema: z.strictObject({ size: label, flavor: label, options: options.optional(), lettering: lettering.optional(), as_of: asOf }),
  },
  check_date: {
    description: "픽업 가능 여부 조회. 입력: 날짜·시간·기준일. 반환: 가능 여부·상태·인접 가능일 최대 3개.",
    schema: pickup,
  },
  hold_slot: {
    description: "시연 가예약. 입력: 날짜·시간·기준일. 반환: 요청 ID·상태·유효기한·자리 차감 여부.",
    schema: pickup,
  },
  create_order_request: {
    description: "시연 주문 요청. 입력: 가예약 ID·주문 정보·연락처·기준일. 반환: 요청 ID·상태·주문 요약 또는 누락 필드.",
    schema: z.strictObject({
      hold_id: requestId, name: name.optional(), contact: contact.optional(),
      size: label.optional(), flavor: label.optional(), options: options.optional(),
      lettering: lettering.optional(), excluded_ingredients: excludedIngredients.optional(), as_of: asOf,
    }),
  },
  escalate_to_owner: {
    description: "시연 문의 전달. 입력: 사유 코드·주제 코드. 반환: 요청 ID·상태·사유 코드·주제 코드.",
    schema: z.strictObject({ reason: code(reasonCodes, "사유 코드"), topic: code(topicCodes, "주제 코드").optional() }),
  },
  get_request_status: {
    description: "시연 요청 상태 조회. 입력: 요청 ID. 반환: 요청 ID·종류·상태·결정 코드·응답 코드.",
    schema: z.strictObject({ id: requestId }),
  },
};

export const listedTools = Object.entries(specs).map(([name, { description, schema }]) => {
  const { $schema, ...inputSchema } = z.toJSONSchema(schema);
  return { name, description, inputSchema };
});

export function error(code, details = {}) {
  return { error: { code }, ...details };
}

const required = ["name", "contact", "size", "flavor", "lettering", "excluded_ingredients"];
const empty = (value) => value === undefined || (typeof value === "string" && !value.trim());
const noneOrText = (value) => {
  const text = value?.trim();
  return !text || text === "없음" ? null : text;
};
const selectionOf = (input) => ({
  size: input.size.trim(),
  flavor: input.flavor.trim(),
  options: [...new Set((input.options ?? []).map(option => option.trim()))].sort(),
  lettering: noneOrText(input.lettering),
});
const letteringSummary = (selection) => ({
  lettering_length: selection.lettering?.length ?? 0,
  lettering_included: selection.lettering !== null,
});

const defaultNow = dateTime(demoReferenceDate, "00:00");
export function createTools(requests) {
  const now = (asOf = demoReferenceDate) => asOf === demoReferenceDate ? defaultNow : dateTime(asOf, "00:00");
  return {
    get_shop_info() {
      return shop;
    },
    get_quote(input) {
      const selection = selectionOf(input);
      if (!selection.size || !selection.flavor) return error("INVALID_INPUT");
      const { amount, code } = quoteSelection(selection);
      if (code) return error(code);
      const validUntil = new Date(now(input.as_of).getTime() + shop.quote_valid_hours * 3_600_000);
      return { amount, currency: shop.currency, valid_until: validUntil.toISOString(), reserves_slot: false, ...letteringSummary(selection) };
    },
    check_date(input) {
      return assessPickup(input, now(input.as_of));
    },
    hold_slot(input) {
      const issued = now(input.as_of);
      const slot = assessPickup(input, issued);
      if (!slot.available) return error("SLOT_UNAVAILABLE", { status: slot.status, alternatives: slot.alternatives });
      const { date, time } = slot;
      const as_of = input.as_of ?? demoReferenceDate;
      const data = { date, time, status: "held", expires_at: new Date(issued.getTime() + shop.hold_minutes * 60_000).toISOString(), simulation: true, reserves_slot: false };
      if (!isSafeData(data)) return unsafeOutput();
      const id = requests.issueHold({ date, time, as_of });
      return id ? { id, ...data } : error("REQUEST_LIMIT");
    },
    create_order_request(input) {
      const hold = requests.readHold(input.hold_id);
      if (!hold || hold.as_of !== (input.as_of ?? demoReferenceDate)) return error("INVALID_REQUEST_ID");
      const missing_fields = required.filter(field => input[field] === undefined || (field !== "lettering" && empty(input[field])));
      if (missing_fields.length) return { status: "missing_fields", missing_fields };
      if (!normalizePhone(input.contact)) return error("INVALID_CONTACT");
      if (input.excluded_ingredients.some(item => !ingredientCodes.has(item))) return error("INVALID_INGREDIENT", { reason: "edibility" });
      const selection = selectionOf(input);
      const { amount, code } = quoteSelection(selection);
      if (code) return error(code);
      // 가격표 검증을 통과한 선택·달력 형식·파생 숫자만 출력합니다. 이름/번호/레터링은 보관하지 않습니다.
      const data = {
        status: "pending_owner", date: hold.date, time: hold.time, amount, currency: shop.currency,
        size: Object.keys(shop.menu.sizes).find(value => value === selection.size),
        flavor: Object.keys(shop.menu.flavors).find(value => value === selection.flavor),
        options: Object.keys(shop.menu.options).filter(value => selection.options.includes(value)).sort(),
        selection_source: "server_catalog", ...letteringSummary(selection),
        excluded_ingredient_count: new Set(input.excluded_ingredients).size,
      };
      if (!isSafeData(data)) return unsafeOutput();
      const id = requests.issueOrder();
      return id ? { id, ...data } : error("REQUEST_LIMIT");
    },
    escalate_to_owner(input) {
      const reason = [...reasonCodes].find(value => value === input.reason);
      const topic = [...topicCodes].find(value => value === input.topic);
      if (!reason || (input.topic !== undefined && !topic)) return error("INVALID_INPUT");
      const data = { status: "pending_owner", reason, ...(topic !== undefined && { topic }) };
      if (!isSafeData(data)) return unsafeOutput();
      const id = requests.issueHandoff(reason);
      return id ? { id, ...data } : error("REQUEST_LIMIT");
    },
    get_request_status(input) {
      return requests.status(input.id) ?? error("INVALID_REQUEST_ID");
    },
  };
}
