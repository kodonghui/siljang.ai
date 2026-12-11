import { isCalendarDate } from "./calendar-date";

export const PRODUCTION_PATH = "/owner/production";
export const PICKUP_PATH = "/owner/pickups";
export type WorkListPath = typeof PRODUCTION_PATH | typeof PICKUP_PATH;

export function isWorkListPath(path: string): path is WorkListPath {
  return path === PRODUCTION_PATH || path === PICKUP_PATH;
}

/** null은 기본 날짜, undefined는 잘못된 주소. */
export function parseWorkDay(search: string): string | null | undefined {
  if (!search) return null;
  const entries = [...new URLSearchParams(search)];
  const entry = entries[0];
  return entries.length === 1 && entry?.[0] === "day" && isCalendarDate(entry[1]) ? entry[1] : undefined;
}

export function workDayHref(path: WorkListPath, day: string) {
  return `${path}?day=${day}`;
}

export function shopDate(now: number, timeZone: string) {
  return new Intl.DateTimeFormat("sv-SE", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
}

export function moveWorkDay(day: string, offset: number) {
  const date = new Date(`${day}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + offset);
  const moved = date.toISOString().slice(0, 10);
  return isCalendarDate(moved) ? moved : day;
}
