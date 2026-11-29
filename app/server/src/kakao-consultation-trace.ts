import { recordClosedPickupDayInTransaction } from "./booking-capacity";
import type { KakaoPickupDayContent } from "./kakao-message-content";
import { isUuid, type ShopDb } from "./shop-scope";

/** 답을 다시 찾을 때도 서버가 만든 날짜/견적 추적 키를 같은 수신에 묶는다. */
export function consultationReplyTrace(param: "$3" | "$4"): string {
  return `(trace_id=${param} OR trace_id LIKE 'day-closed:' || ${param} || ':%'
    OR trace_id = 'consultation:' || ${param} OR trace_id LIKE 'day-answer:' || ${param} || ':%' OR trace_id LIKE 'quote:' || ${param} || ':%')`;
}

export function pickupDayNotice(trace: string | null, text: string): KakaoPickupDayContent | undefined {
  if (!trace?.startsWith("day-closed:") && !trace?.startsWith("day-answer:")) return undefined;
  const match = /^가까운 날짜: (\d{4}-\d{2}-\d{2}(?:, \d{4}-\d{2}-\d{2}){0,2})$/mu.exec(text);
  if (match?.[1] === undefined) return undefined;
  return { kind: "pickup_day_notice", text, suggestedDays: match[1].split(", ") };
}

export interface DeliveredConsultationText {
  id: string;
  consultation_id: string;
  trace_id: string | null;
}

/** 전달 표시와 같은 트랜잭션에서만 해당 수신의 마감 확인 건을 만든다. */
export async function settleClosedDayReply(db: ShopDb, reply: DeliveredConsultationText, now: Date): Promise<void> {
  const [kind, sourceMessageId, day] = reply.trace_id?.split(":") ?? [];
  if (kind !== "day-closed" || !isUuid(sourceMessageId) || day === undefined) return;
  const consultation = await db.run<{ status: string }>(
    "SELECT status FROM consultations WHERE shop_id=$1 AND id=$2 FOR UPDATE",
    [reply.consultation_id],
  );
  const status = consultation.rows[0]?.status;
  if (status === undefined || ["ended", "deleted", "dropped"].includes(status)) return;
  await recordClosedPickupDayInTransaction(db, {
    consultationId: reply.consultation_id,
    sourceMessageId,
    day,
    noticeMessageId: reply.id,
    insist: true,
    now,
  });
}
