import * as z from "zod";
import { containsHealthInformation, inferredHandoff } from "../../app/server/src/kakao-consultation-guard.ts";
import { assessPickup, datePattern, dateTime, demoReferenceDate, maskedPhone, normalizePhone, quoteSelection, shop, validDate } from "./rules.mjs";
import { tokenMaxLength } from "./tokens.mjs";

const dateNote = "YYYY-MM-DD(2000~2099년) 형식의 실제 달력 일자";
const relativeDateNote = `상대 날짜는 시연 기준일(${demoReferenceDate} ${shop.demo_reference_weekday})로 계산해 YYYY-MM-DD로 date에 넣습니다.`;
const date = z.string().regex(datePattern).refine(validDate).describe(dateNote);
const asOf = date.optional().describe(`${dateNote}. 생략 시 ${demoReferenceDate}, 지정 시 입력 날짜를 기준일로 정하며 서울 시각 00:00을 사용합니다. 시연에서는 생략합니다. 실제 오늘 날짜나 픽업 날짜를 넣지 않습니다.`);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const label = z.string().max(40);
const options = z.array(label).max(8);
const lettering = z.string().max(shop.menu.lettering.max_length).nullable();
const token = z.string().min(1).max(tokenMaxLength);
const pickup = z.strictObject({ date, time, as_of: asOf });

export const specs = {
  get_shop_info: {
    description: "온도 케이크의 메뉴와 가격표, 픽업 시간대, 운영규정과 시연 기준일·요일을 보여 줍니다.",
    schema: z.strictObject({}),
  },
  get_quote: {
    description: "크기·맛·옵션·레터링으로 견적을 계산합니다. 레터링이 없으면 '없음'을 넣으세요.",
    schema: z.strictObject({ size: label, flavor: label, options: options.optional(), lettering: lettering.optional(), as_of: asOf }),
  },
  check_date: {
    description: `픽업 날짜와 시각을 확인하고 불가능하면 가까운 가능일을 최대 3개 제안합니다. ${relativeDateNote}`,
    schema: pickup,
  },
  hold_slot: {
    description: `가능한 픽업 날짜와 시각에 시연 가예약 토큰을 발급합니다. 가예약 시간은 기준일 자정부터 30분으로 표시합니다. 토큰은 합성 가게 시연에서만 쓰이며 실제 자리를 확보하지 않아요. ${relativeDateNote}`,
    schema: pickup,
  },
  create_order_request: {
    description: "가예약과 필수 정보로 주문 요청을 만듭니다. 가예약과 같은 시연 기준일을 사용합니다. 레터링과 제외 재료가 없으면 각 필드에 '없음'을 넣으세요. 빠진 필드는 missing_fields로 돌려줍니다.",
    schema: z.strictObject({
      hold_token: token, name: z.string().max(60).optional(),
      contact: label.optional().describe("본 앱 전화번호 범위의 번호 한 개. 국제번호는 +로 시작하세요."),
      size: label.optional(), flavor: label.optional(), options: options.optional(),
      lettering: lettering.optional(), excluded_ingredients: z.string().max(100).nullable().optional(),
      as_of: asOf,
    }),
  },
  escalate_to_owner: {
    description: "건강·법률·가격표 밖 질문을 시연용 사장님 전달 토큰과 예시 답변으로 처리합니다.",
    schema: z.strictObject({ question: z.string().min(1).max(500).regex(/\S/), as_of: asOf }),
  },
  get_request_status: {
    description: "조회 결과는 제출한 토큰에 담긴 상태입니다. 시연 결정은 새 토큰에만 반영되며 요청 ID 전체의 상태는 바뀌지 않습니다.",
    schema: z.strictObject({ token, simulate_owner_decision: z.enum(["accept", "reject"]).optional() }),
  },
};

export const listedTools = Object.entries(specs).map(([name, { description, schema }]) => {
  const { $schema, ...inputSchema } = z.toJSONSchema(schema);
  return { name, description, inputSchema };
});

const errors = {
  INVALID_INPUT: "도구 입력 형식과 길이를 확인해 주세요.",
  INVALID_CONTACT: "연락처에 전화번호 한 개를 입력해 주세요.",
  OUTSIDE_PRICE_LIST: "가격표에서 선택할 수 없는 항목이 있어요. 사장님 확인을 요청할 수 있어요.",
  COMBINATION_EXCLUDED: "가격표에서 함께 고를 수 없는 조합이에요. 사장님 확인을 요청할 수 있어요.",
  SLOT_UNAVAILABLE: "해당 날짜와 시간에는 가예약할 수 없어요.",
  INVALID_TOKEN: "유효한 토큰과 시연 기준일을 확인해 주세요.",
  DECISION_FINAL: "제출한 토큰에 이미 결정이 담겨 있어요. 시연 결정은 이 토큰의 상태에만 적용돼요.",
  INTERNAL_ERROR: "요청을 처리하지 못했어요. 잠시 뒤 다시 시도해 주세요.",
};

export function error(code, details = {}) {
  return { code, message: errors[code], ...details };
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
const pendingMessage = {
  order: "주문 요청이 사장님 확인 대기 상태예요.",
  handoff: "사장님 확인이 필요한 질문이에요. 시연용 전달 요청을 만들었어요.",
};
const replies = {
  edibility: "사용 재료와 교차 접촉 가능성을 확인해 드릴게요. 섭취 가능 여부는 판단해 드리기 어려워요.",
  legal_medical: "가게의 운영규정과 사용 재료는 확인해 드릴게요. 법률이나 의료 판단은 해당 전문가에게 문의해 주세요.",
  outside_price_list: "요청하신 내용은 가격표 밖에 있어요. 제작 가능 여부와 금액을 별도로 확인해 드릴게요.",
};
const statusText = { accepted: "시연에서 사장님이 요청을 수락했어요.", rejected: "시연에서 사장님이 요청을 거절했어요." };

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
      return { amount, currency: shop.currency, valid_until: validUntil.toISOString(), message: "견적만 안내해요. 자리는 잡지 않아요." };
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
      const signed = await tokens.issue("hold", { date, time, issued_at: issuedAt, clock: "demo" });
      const message = "시연 기준일 자정부터 30분 동안 가예약했어요. 실제 픽업 자리는 확보되지 않아요.";
      const result = { ...signed, date, time, status: "held", expires_at: holdTime(issuedAt), message };
      if (useDefault) defaultHolds.set(cacheKey, result);
      return { ...result };
    },
    async create_order_request(input) {
      const hold = await tokens.read(input.hold_token, ["hold"]);
      const nowDate = now(input.as_of);
      if (!hold || hold.clock !== "demo" || nowDate.toISOString() !== hold.issued_at)
        return error("INVALID_TOKEN");
      const missing_fields = required.filter((field) => empty(input[field]));
      if (missing_fields.length) return { status: "missing_fields", missing_fields, message: "빠진 주문 정보를 알려 주세요." };
      const contact = normalizePhone(input.contact);
      if (!contact) return error("INVALID_CONTACT");
      const selection = selectionOf(input);
      const { amount, code } = quoteSelection(selection);
      if (code) return error(code);
      const { date, time } = hold;
      const data = {
        status: "pending_owner", date, time, amount, currency: shop.currency,
        size: selection.size, flavor: selection.flavor, options: selection.options,
        contact_masked: maskedPhone,
      };
      const signed = await tokens.issue("order", data, [
        hold.id, input.name.trim(), contact, selection.lettering, noneOrText(input.excluded_ingredients),
      ]);
      return { ...signed, ...data, message: pendingMessage.order };
    },
    async escalate_to_owner(input) {
      const question = input.question.trim();
      const reason = inferredHandoff(question) ?? (containsHealthInformation(question) ? "legal_medical" : "outside_price_list");
      const data = { status: "pending_owner", reason, requested_at: now(input.as_of).toISOString() };
      const signed = await tokens.issue("handoff", data, question);
      return { ...signed, ...data, message: pendingMessage.handoff, example_owner_reply: replies[reason] };
    },
    async get_request_status(input) {
      const claims = await tokens.read(input.token, ["order", "handoff"]);
      if (!claims) return error("INVALID_TOKEN");
      const { v, ...data } = claims;
      let status = claims.status;
      let token = input.token;
      if (input.simulate_owner_decision) {
        status = input.simulate_owner_decision === "accept" ? "accepted" : "rejected";
        if (claims.status !== "pending_owner" && claims.status !== status) return error("DECISION_FINAL");
        if (claims.status !== status) token = (await tokens.seal({ ...claims, status })).token;
      }
      return { token, ...data, status, message: statusText[status] ?? pendingMessage[claims.kind] };
    },
  };
}
