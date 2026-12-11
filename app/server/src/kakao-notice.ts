/** API-073의 일반 안내 읽기. 스킬 응답 생성은 발송 결과 확인과 구분한다. */
import { completionPhotoSigner, prepareCompletionPhotoNotice } from "./completion-photo-card";
import {
  customerNoticeContents,
  LimitRetryCardNeedsQuote,
  READABLE_CUSTOMER_NOTICE_KINDS,
} from "./customer-notice-content";
import {
  currentConfirmationNoticeSql,
  scheduledNoticeMeaningSql,
  scheduledNoticeReadySql,
} from "./customer-notice-lifecycle";
import { kakaoConsultationMessage } from "./kakao-consultation-message";
import { kakaoReply } from "./kakao-reply";
import type { ShopRequest } from "./routes";
import { ForgedScopeError, isUuid } from "./shop-scope";

export async function receiveKakaoNotice(r: ShopRequest): Promise<Response> {
  const request = r.kakaoSkill;
  if (request === undefined || request.scope !== r.scope)
    throw new ForgedScopeError("missing authorized Kakao skill scope");
  const key = request.payload.params.noticeKey;
  if (request.status !== "linked" || !isUuid(key)) return kakaoReply(r, "notice_gone");
  const now = r.services.now();
  const row = (
    await r.db.run<{
      body: string;
      kind: string;
      template_key: string;
      customer_id: string;
      consultation_id: string;
      order_id: string | null;
    }>(
      `SELECT n.body,n.kind,n.template_key,n.customer_id,n.consultation_id,n.order_id FROM notifications n
      JOIN customers u ON u.shop_id=$1 AND u.id=n.customer_id AND u.kakao_channel_id=$3 AND u.kakao_user_key=$4
      JOIN consultations c ON c.shop_id=$1 AND c.id=n.consultation_id AND c.customer_id=u.id
      JOIN shops s ON s.id=$1
      LEFT JOIN orders o ON o.shop_id=$1 AND o.id=n.order_id
      WHERE n.shop_id=$1 AND n.id=$2 AND n.kind=ANY($5::text[]) AND n.status<>'dropped'
        AND c.status<>'deleted' AND o.personal_data_purged_at IS NULL
        AND (n.scheduled_for IS NULL OR n.scheduled_for<=$6)
        AND (n.order_id IS NULL OR o.customer_id=n.customer_id)
        AND ${currentConfirmationNoticeSql}
        AND ${scheduledNoticeMeaningSql(6)} AND ${scheduledNoticeReadySql(6)}`,
      [key, request.channelId, request.payload.userId, READABLE_CUSTOMER_NOTICE_KINDS, now],
    )
  ).rows[0];
  if (!row?.body.trim()) return kakaoReply(r, "notice_gone");
  return r.db.transaction(async (tx) => {
    if (row.kind === "completion_photo") {
      // 이월 응답과 같은 손님 잠금을 잡고 현재 안내를 다시 확인한다.
      const recipient = await tx.run(
        `SELECT id FROM customers WHERE shop_id=$1 AND id=$2
          AND kakao_channel_id=$3 AND kakao_user_key=$4 FOR UPDATE`,
        [row.customer_id, request.channelId, request.payload.userId],
      );
      if (recipient.rowCount !== 1 || row.order_id === null) return kakaoReply(r, "notice_gone");
      // 버튼 처리와 같은 순서로 기다린 뒤 새 스냅샷에서 안내를 검증한다.
      const consultation = await tx.run(
        "SELECT id FROM consultations WHERE shop_id=$1 AND id=$2 AND customer_id=$3 FOR UPDATE",
        [row.consultation_id, row.customer_id],
      );
      if (consultation.rowCount !== 1) return kakaoReply(r, "notice_gone");
      const order = await tx.run(
        "SELECT id FROM orders WHERE shop_id=$1 AND id=$2 AND customer_id=$3 AND consultation_id=$4 FOR UPDATE",
        [row.order_id, row.customer_id, row.consultation_id],
      );
      if (order.rowCount !== 1) return kakaoReply(r, "notice_gone");
      const notice = await tx.run(
        "SELECT id FROM notifications WHERE shop_id=$1 AND id=$2 AND customer_id=$3 AND consultation_id=$4 AND order_id=$5 FOR UPDATE",
        [key, row.customer_id, row.consultation_id, row.order_id],
      );
      if (notice.rowCount !== 1) return kakaoReply(r, "notice_gone");
      const sign = completionPhotoSigner(r.services, r.services.publicAppOrigin ?? new URL(r.req.url).origin);
      if (sign === undefined) throw new Error("completion photo signer unavailable");
      const contents = await prepareCompletionPhotoNotice(
        tx,
        { noticeId: key, customerId: row.customer_id, now: r.services.now(), sign },
        "event",
      );
      if (!contents?.length) return kakaoReply(r, "notice_gone");
      return r.json(kakaoConsultationMessage({ state: "normal", contents }), 200, {
        "Siljang-Outcome": "notice_shown",
        "Cache-Control": "no-store",
      });
    }
    let contents: Awaited<ReturnType<typeof customerNoticeContents>>;
    try {
      contents = await customerNoticeContents(
        tx,
        { id: key, customerId: row.customer_id, kind: row.kind, body: row.body, templateKey: row.template_key },
        now,
        () => r.services.fieldCrypto(),
      );
    } catch (error) {
      if (!(error instanceof LimitRetryCardNeedsQuote)) throw error;
      // 먼저 보내는 안내에서 견적 만료가 확인돼도 새 카드까지 발신된 것으로 기록하지 않는다.
      // 실행기는 이미 이월된 상태에 과거 Event API 결과를 덮어쓰지 않는다.
      await tx.run(
        `UPDATE notifications SET status='deferred',next_attempt_at=NULL
          WHERE shop_id=$1 AND id=$2 AND customer_id=$3 AND kind='owner_reply' AND template_key=$4
            AND status IN ('pending','retrying','confirming') AND sent_at IS NULL`,
        [key, row.customer_id, row.template_key],
      );
      contents = [error.text];
    }
    if (!contents?.length) return kakaoReply(r, "notice_gone");
    return r.json(kakaoConsultationMessage({ state: "normal", contents }), 200, {
      "Siljang-Outcome": "notice_shown",
      "Cache-Control": "no-store",
    });
  });
}
