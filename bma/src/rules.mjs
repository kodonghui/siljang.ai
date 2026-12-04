import { calendarDate, isoWeekday, shiftDate } from "../../app/server/src/calendar-input.ts";
import { shopLocalToUtc, toShopLocal } from "../../app/server/src/time.ts";

const zone = "Asia/Seoul";
export const datePattern = /^20\d{2}-\d{2}-\d{2}$/;
export const demoReferenceDate = "2026-12-01";
export const shop = {
  shop_name: "온도 케이크",
  description: "시연용 주문 제작 케이크 가게입니다.",
  demo_reference_date: demoReferenceDate,
  demo_reference_weekday: ["월요일", "화요일", "수요일", "목요일", "금요일", "토요일", "일요일"][isoWeekday(demoReferenceDate) - 1],
  currency: "KRW",
  menu: {
    sizes: { 미니: 28000, "1호": 38000, "2호": 49000 },
    flavors: { 바닐라: 0, 초코: 2500, 말차: 3500 },
    options: { "딸기 추가": 5000, "초코 장식": 4000, "초 추가": 1000 },
    lettering: { amount: 3000, max_length: 30 },
    surcharges: [{ flavor: "초코", option: "딸기 추가", amount: 1000 }],
    exclusions: [{ flavor: "말차", option: "초코 장식" }],
  },
  calendar: {
    time_zone: zone,
    closed_weekdays: [1],
    manually_closed_dates: ["2026-12-05"],
    demo_full_dates: ["2026-12-06"],
    daily_capacity: 3,
    pickup_times: ["12:00", "15:00", "18:00"],
    cutoff_days: 1,
    cutoff_time: "18:00",
  },
  quote_valid_hours: 24,
  hold_minutes: 30,
  rules: [
    "견적 유효 시간은 시연 기준 24시간이며 자리를 잡지 않아요.",
    "월요일은 휴무이며 픽업 전날 18시까지 주문받아요.",
    "시연 가예약은 기준일 자정부터 30분으로 표시하며 실제 픽업 자리는 확보되지 않아요.",
    "가격표 밖 요청과 섭취 가능 여부, 법률 질문은 사장님 확인이 필요해요.",
  ],
};

export function validDate(date) {
  try {
    return calendarDate(date, "/date") === date;
  } catch {
    return false;
  }
}

export function dateTime(date, time) {
  return shopLocalToUtc(date, time, zone);
}

/** 본 앱 quotes.ts의 고정가 분기. 가격표에서 선택하고 중복을 제거한 뒤 조합 규칙을 적용합니다. */
export function quoteSelection(selection) {
  const { sizes, flavors, options, lettering, exclusions, surcharges } = shop.menu;
  const extras = [...new Set(selection.options)];
  if (!Object.hasOwn(sizes, selection.size) || !Object.hasOwn(flavors, selection.flavor) ||
      extras.some((option) => !Object.hasOwn(options, option))) return { code: "OUTSIDE_PRICE_LIST" };
  const applies = (rule) => rule.flavor === selection.flavor && extras.includes(rule.option);
  if (exclusions.some(applies)) return { code: "COMBINATION_EXCLUDED" };
  const base = sizes[selection.size] + flavors[selection.flavor] + (selection.lettering ? lettering.amount : 0);
  const extrasAmount = extras.reduce((sum, option) => sum + options[option], 0);
  const surcharge = surcharges.filter(applies).reduce((sum, rule) => sum + rule.amount, 0);
  return { amount: base + extrasAmount + surcharge };
}

const pickupMessages = {
  open: "해당 날짜와 시간에 주문을 요청할 수 있어요.",
  closed: "그날은 마감됐어요.",
  day_off: "그날은 휴무예요.",
  outside_window: "오늘부터 60일 안의 날짜를 골라 주세요.",
  outside_pickup_hours: "해당 시간은 픽업 시간대에 없어요.",
};

/** 본 앱 calendar.ts와 booking-capacity.ts의 날짜 판정에 합성 수용량과 픽업 시간대를 적용합니다. */
export function assessPickup({ date, time }, now) {
  const calendar = shop.calendar;
  const { date: today, time: localTime } = toShopLocal(now, zone);
  const last = shiftDate(today, 59);
  const statusOf = (day) => {
    if (day < today || day > last || !datePattern.test(day)) return "outside_window";
    if (calendar.closed_weekdays.includes(isoWeekday(day))) return "day_off";
    // 서울 날짜·분 단위 마감이므로 후보마다 UTC 변환을 반복하지 않습니다.
    const cutoffDay = shiftDate(day, -calendar.cutoff_days);
    const pastCutoff = today > cutoffDay || (today === cutoffDay && localTime >= calendar.cutoff_time);
    const held = calendar.demo_full_dates.includes(day) ? calendar.daily_capacity : 0;
    if (held >= calendar.daily_capacity || calendar.manually_closed_dates.includes(day) || pastCutoff)
      return "closed";
    return "open";
  };
  const dayStatus = statusOf(date);
  const status = dayStatus === "open" && !calendar.pickup_times.includes(time) ? "outside_pickup_hours" : dayStatus;
  const alternatives = [];
  const alternateTime = calendar.pickup_times.includes(time) ? time : calendar.pickup_times[0];
  if (status !== "open") {
    // 본 앱과 같이 앞뒤 14일을 거리순으로 조회합니다. 거리가 같으면 빠른 날짜를 먼저 반환합니다.
    const offsets = [0, ...Array.from({ length: 14 }, (_, i) => [-(i + 1), i + 1]).flat()];
    for (const offset of offsets) {
      const day = shiftDate(date, offset);
      if (statusOf(day) === "open") alternatives.push({ date: day, time: alternateTime });
      if (alternatives.length === 3) break;
    }
  }
  return { date, time, available: status === "open", status, alternatives, message: pickupMessages[status] };
}

// message-masking.ts의 단일 번호 검출 범위에 맞춥니다.
const hangulDigits = {
  공: "0", 영: "0", 일: "1", 이: "2", 삼: "3", 사: "4",
  오: "5", 육: "6", 륙: "6", 칠: "7", 팔: "8", 구: "9",
};
const decimalDigit = /^\p{Nd}$/u;
const singleNumber = /^[+＋]?[\p{Nd}공영일이삼사오육륙칠팔구](?:[\s\p{Cf}\-‐‑‒–—−－]*[\p{Nd}공영일이삼사오육륙칠팔구])*$/u;
const separator = /[-‐‑‒–—−－\s\p{Cf}]/u;
const hangulDigit = /[공영일이삼사오육륙칠팔구]/u;

function digitOf(char) {
  if (Object.hasOwn(hangulDigits, char)) return hangulDigits[char];
  if (!decimalDigit.test(char)) return "";
  const point = char.codePointAt(0);
  let first = point;
  while (decimalDigit.test(String.fromCodePoint(first - 1))) first -= 1;
  return String((point - first) % 10);
}

function isResidentNumber(digits) {
  if (!/^\d{6}[1-8]\d{6}$/.test(digits)) return false;
  const century = /[1256]/.test(digits[6]) ? "19" : "20";
  const date = `${century}${digits.slice(0, 2)}-${digits.slice(2, 4)}-${digits.slice(4, 6)}`;
  return validDate(date);
}

function isCardNumber(digits) {
  if (digits.length < 13 || digits.length > 19) return false;
  let sum = 0;
  for (let index = digits.length - 1, double = false; index >= 0; index -= 1, double = !double) {
    const digit = Number(digits[index]);
    sum += double ? (digit > 4 ? digit * 2 - 9 : digit * 2) : digit;
  }
  return sum % 10 === 0;
}

/** 본 앱의 번호 분류 가운데 연락처 단일 값에 해당하는 규칙입니다. */
export function normalizePhone(value) {
  const input = value.trim();
  if (!singleNumber.test(input)) return null;
  const digits = [...input].map(digitOf).join("");
  if (isResidentNumber(digits) || isCardNumber(digits)) return null;
  const local = /^82(?:1[016789]|2|[3-6][1-5]|70)/.test(digits) ? `0${digits.slice(2)}` : digits;
  if (/^(?:010\d{8}|01[16789]\d{7,8}|02\d{7,8}|0(?:[3-6][1-5]|70|80)\d{7,8}|050[2-8]\d{7,8})$/.test(local))
    return local;
  if (/^01[016789]\d{4,5}$/.test(local) && (separator.test(input) || hangulDigit.test(input))) return local;
  if (/^1[568]\d{6}$/.test(local) && separator.test(input)) return local;
  if (/^[+＋]/.test(input) && /^[1-9]\d{8,14}$/.test(digits)) return digits;
  return null;
}

export const maskedPhone = "[전화번호1]";
