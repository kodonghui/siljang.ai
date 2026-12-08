import * as z from "zod";
import { containsHealthInformation, inferredHandoff } from "../../app/server/src/kakao-consultation-guard.ts";
import { assessPickup, datePattern, dateTime, demoReferenceDate, maskedPhone, normalizePhone, quoteSelection, shop, validDate } from "./rules.mjs";
import { tokenMaxLength } from "./tokens.mjs";
import { isSafeData, unsafeOutput } from "./output-data.mjs";

const dateNote = "실제 달력 일자: YYYY-MM-DD (2000~2099년)";
const date = z.string().regex(datePattern).refine(validDate).describe(dateNote);
const asOf = date.optional().describe(`${dateNote}. 시연 기준일 기본값: ${demoReferenceDate}. 시각: 00:00 Asia/Seoul.`);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const label = z.string().max(40);
const options = z.array(label).max(8);
const lettering = z.string().max(shop.menu.lettering.max_length).nullable();
const token = z.string().min(1).max(tokenMaxLength);
const pickup = z.strictObject({ date, time, as_of: asOf });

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
    description: "시연 가예약. 입력: 날짜·시간·기준일. 반환: 요청 ID·토큰·상태·유효기한·자리 차감 여부.",
    schema: pickup,
  },
  create_order_request: {
    description: "시연 주문 요청. 입력: 가예약 토큰·주문 정보·연락처·기준일. 반환: 요청 ID·토큰·상태·견적·주문 요약 또는 누락 필드.",
    schema: z.strictObject({
      hold_token: token, name: z.string().max(60).optional(),
      contact: label.optional().describe("단일 전화번호. 국제번호: +국가번호."),
      size: label.optional(), flavor: label.optional(), options: options.optional(),
      lettering: lettering.optional(), excluded_ingredients: z.string().max(100).nullable().optional(),
      as_of: asOf,
    }),
  },
  escalate_to_owner: {
    description: "시연 문의 전달. 입력: 건강·법률·미등록 가격 문의·기준일. 반환: 요청 ID·토큰·상태·사유·요청 시각.",
    schema: z.strictObject({ question: z.string().min(1).max(500).regex(/\S/), as_of: asOf }),
  },
  get_request_status: {
    description: "요청 상태 조회·시연 수락 또는 거절. 입력: 제출 토큰·결정 코드. 반환: 요청 ID·토큰·종류·상태·요약.",
    schema: z.strictObject({ token, simulate_owner_decision: z.enum(["accept", "reject"]).optional() }),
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
  options: [...new Set((input.options ?? []).map((option) => option.trim()))].sort(),
  lettering: noneOrText(input.lettering),
});
const holdTime = (issued) => new Date(Date.parse(issued) + shop.hold_minutes * 60_000).toISOString();

// 토큰의 모든 클레임을 결과로 펼치지 않고, 도구 계약의 공개 요약 필드만 선택합니다.
const orderSummary = ({ date, time, amount, currency, size, flavor, options, contact_masked }) => ({
  date, time, amount, currency, size, flavor, options, contact_masked, selection_source: "server_catalog",
});

const defaultNow = dateTime(demoReferenceDate, "00:00");
export function createTools(tokens) {
  const now = (asOf = demoReferenceDate) => asOf === demoReferenceDate ? defaultNow : dateTime(asOf, "00:00");
  // 기본 기준일의 성공 가예약은 고정된 60일 × 픽업 시간대 안에서만 반복됩니다.
  // 서명 키별로 재사용하며 다른 기준일이나 손님 입력이 담긴 결과는 보관하지 않습니다.
  const defaultHolds = new Map();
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
      return { amount, currency: shop.currency, valid_until: validUntil.toISOString(), reserves_slot: false };
    },
    check_date(input) {
      return assessPickup(input, now(input.as_of));
    },
    async hold_slot(input) {
      const useDefault = input.as_of === undefined || input.as_of === demoReferenceDate;
      const cacheKey = `${input.date} ${input.time}`;
      if (useDefault && defaultHolds.has(cacheKey)) return { ...defaultHolds.get(cacheKey) };
      const issued = now(input.as_of);
      const slot = assessPickup(input, issued);
      if (!slot.available) return error("SLOT_UNAVAILABLE", { status: slot.status, alternatives: slot.alternatives });
      const issuedAt = issued.toISOString();
      const { date, time } = slot;
      // 기존 시연 토큰의 서명과 ID를 유지하고 실제 시각으로 발급된 토큰과 구분합니다.
      const data = { date, time, issued_at: issuedAt, clock: "demo" };
      if (!isSafeData(data)) return unsafeOutput();
      const signed = await tokens.issue("hold", data);
      const result = { ...signed, date, time, status: "held", expires_at: holdTime(issuedAt), simulation: true, reserves_slot: false };
      if (useDefault) defaultHolds.set(cacheKey, result);
      return { ...result };
    },
    async create_order_request(input) {
      const hold = await tokens.read(input.hold_token, ["hold"]);
      const nowDate = now(input.as_of);
      if (!hold || hold.clock !== "demo" || nowDate.toISOString() !== hold.issued_at)
        return error("INVALID_TOKEN");
      if (!isSafeData(hold)) return unsafeOutput();
      const missing_fields = required.filter((field) => empty(input[field]));
      if (missing_fields.length) return { status: "missing_fields", missing_fields };
      const contact = normalizePhone(input.contact);
      if (!contact) return error("INVALID_CONTACT");
      const selection = selectionOf(input);
      const { amount, code } = quoteSelection(selection);
      if (code) return error(code);
      const { date, time } = hold;
      const data = {
        status: "pending_owner", date, time, amount, currency: shop.currency,
        // quoteSelection이 가격표 키와 정확히 일치하는 항목만 허용합니다.
        size: selection.size, flavor: selection.flavor, options: selection.options,
        contact_masked: maskedPhone,
      };
      if (!isSafeData(data)) return unsafeOutput();
      const signed = await tokens.issue("order", data, [
        hold.id, input.name.trim(), contact, selection.lettering, noneOrText(input.excluded_ingredients),
      ]);
      return { ...signed, status: data.status, ...orderSummary(data) };
    },
    async escalate_to_owner(input) {
      const question = input.question.trim();
      const reason = inferredHandoff(question) ?? (containsHealthInformation(question) ? "legal_medical" : "outside_price_list");
      const data = { status: "pending_owner", reason, requested_at: now(input.as_of).toISOString() };
      if (!isSafeData(data)) return unsafeOutput();
      const signed = await tokens.issue("handoff", data, question);
      return { ...signed, ...data };
    },
    async get_request_status(input) {
      const claims = await tokens.read(input.token, ["order", "handoff"]);
      if (!claims) return error("INVALID_TOKEN");
      if (!isSafeData(claims)) return unsafeOutput();
      let status = claims.status;
      let token = input.token;
      if (input.simulate_owner_decision) {
        status = input.simulate_owner_decision === "accept" ? "accepted" : "rejected";
        if (claims.status !== "pending_owner" && claims.status !== status) return error("DECISION_FINAL");
        if (claims.status !== status) token = (await tokens.seal({ ...claims, status })).token;
      }
      const summary = claims.kind === "order" ? orderSummary(claims) : { reason: claims.reason, requested_at: claims.requested_at };
      return { token, id: claims.id, kind: claims.kind, status, ...summary };
    },
  };
}
