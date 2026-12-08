import * as z from "zod";
import { assessPickup, datePattern, dateTime, demoReferenceDate, quoteSelection, shop, validDate } from "./rules.mjs";

const dateNote = "실제 달력 일자: YYYY-MM-DD (2000~2099년)";
const date = z.string().regex(datePattern).refine(validDate).describe(dateNote);
const asOf = date.optional().describe(`${dateNote}. 시연 기준일 기본값: ${demoReferenceDate}. 시각: 00:00 Asia/Seoul.`);
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
// v1.5와 같은 문자열/배열 메타데이터, 업무 검증에서는 정확한 가격표 키만 허용.
const catalogLabel = (catalog) => z.string().max(40).refine(value => Object.hasOwn(catalog, value));
const size = catalogLabel(shop.menu.sizes);
const flavor = catalogLabel(shop.menu.flavors);
const options = z.array(catalogLabel(shop.menu.options)).max(8);

export const specs = {
  get_shop_info: {
    description: "가게 정보 조회. 입력: 빈 객체. 반환: 가게명·메뉴·가격표·영업 캘린더·운영규정·시연 기준일.",
    schema: z.strictObject({}),
  },
  get_quote: {
    description: "견적 계산. 입력: 크기·맛·옵션·기준일. 반환: 금액·통화·유효기한·자리 차감 여부.",
    schema: z.strictObject({ size, flavor, options: options.optional(), as_of: asOf }),
  },
  check_date: {
    description: "픽업 가능 여부 조회. 입력: 날짜·시간·기준일. 반환: 가능 여부·상태·인접 가능일 최대 3개.",
    schema: z.strictObject({ date, time, as_of: asOf }),
  },
};

export const listedTools = Object.entries(specs).map(([name, { description, schema }]) => {
  const { $schema, ...inputSchema } = z.toJSONSchema(schema);
  return { name, description, inputSchema };
});

export function error(code, details = {}) {
  return { error: { code }, ...details };
}

const defaultNow = dateTime(demoReferenceDate, "00:00");
export function createTools() {
  const now = (asOf = demoReferenceDate) => asOf === demoReferenceDate ? defaultNow : dateTime(asOf, "00:00");
  return {
    get_shop_info() {
      return shop;
    },
    get_quote(input) {
      const selection = { size: input.size, flavor: input.flavor, options: input.options ?? [], lettering: null };
      const { amount, code } = quoteSelection(selection);
      if (code) return error(code);
      const validUntil = new Date(now(input.as_of).getTime() + shop.quote_valid_hours * 3_600_000);
      return { amount, currency: shop.currency, valid_until: validUntil.toISOString(), reserves_slot: false };
    },
    check_date(input) {
      return assessPickup(input, now(input.as_of));
    },
  };
}
