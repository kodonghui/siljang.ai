/** SPEC-053: 주문당 안내 하나와 수신 가능한 상태를 기존 안내 대기열에서 관리합니다. */
import { sqlStateOf } from "./db";
import { eventKeys } from "./event-keys";
import { ApiError } from "./problem";
import type { ShopDb } from "./shop-scope";

type NoticeTime = "$3" | "$4" | "$5" | "$6";

/** n/o/s/c 별칭은 기존 안내 조회가 사용한다. */
export function completionPhotoMeaningSql(at: NoticeTime): string {
  return `(n.kind<>'completion_photo' OR (
    s.completion_photo_enabled AND c.status NOT IN ('ended','deleted','dropped')
    AND o.status='confirmed' AND o.finished_at IS NULL AND o.pickup_at>${at}::timestamptz
    AND n.completion_photo_ids IS NOT NULL
    AND EXISTS (SELECT 1 FROM productions completion_prod WHERE completion_prod.shop_id=$1
      AND completion_prod.order_id=o.id AND completion_prod.completed_at IS NOT NULL
      AND completion_prod.handed_over_at IS NULL AND completion_prod.no_pickup_at IS NULL
      AND completion_prod.discarded_at IS NULL
      AND cardinality(n.completion_photo_ids)=(
        SELECT count(*) FROM completion_photos attached WHERE attached.shop_id=$1
          AND attached.production_id=completion_prod.id AND attached.id=ANY(n.completion_photo_ids)))
  ))`;
}

export async function createCompletionPhotoNotice(
  db: ShopDb,
  orderId: string,
  ids: readonly string[],
  now: Date,
  sendEnabled: boolean,
): Promise<void> {
  try {
    // 안내 FK가 손님·상담 잠금을 기다리면 주문을 기다리는 차액 수락과 서로 막을 수 있다.
    await db.run(
      `INSERT INTO notifications(shop_id,customer_id,consultation_id,order_id,kind,event_key,template_key,body,status,
       next_attempt_at,created_at,completion_photo_ids)
    SELECT $1,o.customer_id,o.consultation_id,o.id,'completion_photo',$3,'completion_photo:v1','완성 사진을 확인해 주세요',
      CASE WHEN $6 AND u.channel_friend AND k.status='linked' AND k.event_status='ready' THEN 'pending' ELSE 'deferred' END,
      CASE WHEN $6 AND u.channel_friend AND k.status='linked' AND k.event_status='ready' THEN $5::timestamptz END,$5,$4::uuid[]
    FROM orders o JOIN shops s ON s.id=$1
    JOIN consultations c ON c.shop_id=$1 AND c.id=o.consultation_id AND c.customer_id=o.customer_id
    JOIN customers u ON u.shop_id=$1 AND u.id=o.customer_id
    JOIN kakao_channels k ON k.shop_id=$1 AND k.id=u.kakao_channel_id
    WHERE o.shop_id=$1 AND o.id=$2 AND o.status='confirmed' AND o.pickup_at>$5 AND s.completion_photo_enabled
      AND c.status NOT IN ('ended','deleted','dropped')
    FOR KEY SHARE OF u,c NOWAIT
    ON CONFLICT(shop_id,event_key) DO NOTHING`,
      [orderId, eventKeys.notice(orderId, "completion_photo"), ids, now, sendEnabled],
    );
  } catch (error) {
    if (sqlStateOf(error) === "55P03") throw new ApiError("request_in_progress");
    throw error;
  }
}

export async function completionPhotoNoticeResult(db: ShopDb, orderId: string, now: Date) {
  const row = (
    await db.run<{ status: string; current: boolean }>(
      `SELECT n.status,${completionPhotoMeaningSql("$3")} AS current FROM notifications n
      JOIN orders o ON o.shop_id=$1 AND o.id=n.order_id AND o.customer_id=n.customer_id
      JOIN shops s ON s.id=$1
      JOIN consultations c ON c.shop_id=$1 AND c.id=n.consultation_id AND c.customer_id=n.customer_id
      WHERE n.shop_id=$1 AND n.event_key=$2 AND n.kind='completion_photo'`,
      [eventKeys.notice(orderId, "completion_photo"), now],
    )
  ).rows[0];
  if (row?.status === "sent" || row?.status === "delivered_on_reply") return "sent";
  return row?.current && row.status !== "dropped" ? "deferred" : "not_sent";
}
