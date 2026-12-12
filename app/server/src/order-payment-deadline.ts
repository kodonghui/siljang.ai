/** 첫 결제 안내의 픽업일 주문 마감 및 결제 기한 상한(REQ-218). */
import { shiftDate } from "./calendar-input";
import type { ShopDb } from "./shop-scope";
import { shopLocalToUtc } from "./time";

export async function orderCutoffAt(db: ShopDb, day: string, zone: string): Promise<Date> {
  const calendar = await db.found<{ order_cutoff_days: number; order_cutoff_time: string }>(
    "SELECT order_cutoff_days,order_cutoff_time::text FROM business_calendars WHERE shop_id=$1",
  );
  return shopLocalToUtc(shiftDate(day, -calendar.order_cutoff_days), calendar.order_cutoff_time, zone);
}
/** 마감 후 추가 주문을 받았으면 픽업 일시가 상한이다. */
export function paymentDueCapAt(cutoff: Date, pickup: Date, at: Date): Date {
  return cutoff > at ? cutoff : pickup;
}
