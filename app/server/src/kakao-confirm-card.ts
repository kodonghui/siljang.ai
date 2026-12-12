/** API-071. 카드 값과 업무 대상은 저장된 서버 자료에서만 읽습니다. */
import { completionPhotoSigner } from "./completion-photo-card";
import { type ConfirmCardAnswer, pressKakaoConfirmCardInTransaction, RETRY_NEEDED } from "./confirm-card-store";
import { CustomerNoticeTemporarilyUnavailable, customerNoticeContents } from "./customer-notice-content";
import { errorFields } from "./error-name";
import { FieldCryptoError } from "./field-crypto";
import { markDeferredKakaoMessages } from "./kakao-deferred";
import { kakaoMessageTemplate } from "./kakao-message-content";
import { kakaoConfirmAnswerMessage } from "./kakao-order-request-message";
import { kakaoReply } from "./kakao-reply";
import { type KakaoSkillPayload, kakaoReceiptKey } from "./kakao-skill-auth";
import { kakaoContactPhone } from "./kakao-skill-store";
import { fieldError } from "./problem";
import { MissingSettingError } from "./request-key";
import type { ShopRequest } from "./routes";
import { type ShopDb, withShopSavepoint } from "./shop-scope";

export interface KakaoCardPress {
  readonly cardKey: string;
  readonly choice: "confirm" | "decline";
}
export function parseKakaoCardPress(payload: KakaoSkillPayload): KakaoCardPress {
  const { cardKey, choice } = payload.action.clientExtra;
  if (typeof cardKey !== "string" || !/^[A-Za-z0-9_-]{16,64}$/.test(cardKey))
    throw fieldError("/action/clientExtra/cardKey", cardKey === undefined ? "required" : "bad_format");
  if (choice !== "confirm" && choice !== "decline")
    throw fieldError("/action/clientExtra/choice", choice === undefined ? "required" : "bad_format");
  return { cardKey, choice };
}
export function kakaoConfirmCardReply(r: Pick<ShopRequest, "json">, answer: ConfirmCardAnswer): Response {
  const body =
    answer.photoNotice === undefined
      ? kakaoConfirmAnswerMessage(answer)
      : { version: "2.0", template: kakaoMessageTemplate([answer.text, ...answer.photoNotice]) };
  return r.json(body, 200, {
    "Siljang-Outcome": answer.outcome,
    "Cache-Control": "no-store",
  });
}
/**
 * 카드 명령이 성공했을 때만 그 카드에 연결된 기본 주문의 미전달 안내를 꺼낸다.
 * 명령이 잠근 손님 아래에서 응답 생성과 안내/결제 시각 기록을 함께 커밋한다.
 * 계좌 복원/표시 준비 실패는 주문을 취소하지 않고 다음 응답까지 안내를 보존한다.
 */
async function orderPaymentReply(
  tx: ShopDb,
  r: ShopRequest,
  input: KakaoCardPress,
  answer: ConfirmCardAnswer,
  now: Date,
): Promise<Response> {
  if (answer.amountPaymentNoticeId !== undefined && answer.amountCustomerId !== undefined) {
    let contents = await customerNoticeContents(
      tx,
      {
        id: answer.amountPaymentNoticeId,
        customerId: answer.amountCustomerId,
        kind: "payment_request",
        body: "결제 안내를 확인해 주세요",
      },
      now,
      () => r.services.fieldCrypto(),
    );
    if (!contents?.length) throw new Error("amount confirmation response unavailable");
    if (
      answer.outcome === "amount_confirmed" &&
      !contents.some((c) => typeof c !== "string" && c.kind === "payment_notice" && c.view.state === "normal")
    )
      throw new Error("confirmed amount account display unavailable");
    if (answer.outcome === "card_stale" || answer.outcome === "card_expired") {
      const refresh = answer.outcome === "card_stale" ? "stale" : "expired";
      contents = contents.map((c) =>
        typeof c !== "string" && c.kind === "payment_notice" && c.view.state === "amount-confirm"
          ? { ...c, view: { ...c.view, refresh } }
          : c,
      );
    }

    const response = r.json({ version: "2.0", template: kakaoMessageTemplate(contents) }, 200, {
      "Siljang-Outcome": answer.outcome,
      "Cache-Control": "no-store",
    });
    // 확인 응답 자체가 결제 안내를 전달한다. 이미 전한 카드의 발신 시각은 보존한다.
    await tx.run(
      `UPDATE notifications SET status='delivered_on_reply',sent_at=$4,next_attempt_at=NULL,
      reply_claim_id=NULL,reply_claim_until=NULL WHERE shop_id=$1 AND id=$2 AND customer_id=$3
      AND kind='payment_request' AND sent_at IS NULL AND status<>'dropped'`,
      [answer.amountPaymentNoticeId, answer.amountCustomerId, now],
    );
    return response;
  }
  const request = r.kakaoSkill;
  const first = answer.outcome === "card_used" ? answer.firstResult : answer;
  if (!request || input.choice !== "confirm" || first?.outcome !== "order_requested")
    return kakaoConfirmCardReply(r, answer);
  const notice = (
    await tx.run<{ id: string; customer_id: string; body: string; template_key: string }>(
      `SELECT n.id,n.customer_id,n.body,n.template_key FROM confirm_cards c
       JOIN customers u ON u.shop_id=$1 AND u.id=c.customer_id AND u.kakao_channel_id=$3 AND u.kakao_user_key=$4
       JOIN orders o ON o.shop_id=$1 AND o.id=c.order_id AND o.customer_id=c.customer_id AND o.consultation_id=c.consultation_id
       JOIN payment_requests p ON p.shop_id=$1 AND p.order_id=o.id AND p.kind='first' AND p.delivered_at IS NULL
       JOIN notifications n ON n.shop_id=$1 AND n.order_id=o.id AND n.customer_id=u.id AND n.consultation_id=c.consultation_id
         AND n.event_key='notice:'||p.id::text||':payment_request'
       WHERE c.shop_id=$1 AND c.card_key=$2 AND c.kind='order_request' AND c.used_at IS NOT NULL AND c.outcome='done'
         AND c.payload->'result'->>'outcome'='order_requested'
         AND o.kind='standard' AND o.status='awaiting_payment' AND o.personal_data_purged_at IS NULL
         AND n.kind='payment_request' AND n.status='deferred' AND n.sent_at IS NULL
         AND (n.reply_claim_until IS NULL OR n.reply_claim_until<=$5)
         AND p.status='open' AND NOT p.needs_amount_confirm AND p.issued_at<=$5 AND p.due_cap_at>$5
       FOR UPDATE OF o,p,n`,
      [input.cardKey, request.channelId, request.payload.userId, now],
    )
  ).rows[0];
  if (!notice) return kakaoConfirmCardReply(r, answer);
  try {
    return await withShopSavepoint(tx, async (part) => {
      const contents = await customerNoticeContents(
        part,
        {
          id: notice.id,
          customerId: notice.customer_id,
          kind: "payment_request",
          body: notice.body,
          templateKey: notice.template_key,
        },
        now,
        () => r.services.fieldCrypto(),
      );
      if (
        !contents?.some(
          (content) =>
            typeof content !== "string" && content.kind === "payment_notice" && content.view.state === "normal",
        )
      )
        return kakaoConfirmCardReply(r, answer);
      const response = r.json({ version: "2.0", template: kakaoMessageTemplate([first.text, ...contents]) }, 200, {
        "Siljang-Outcome": answer.outcome,
        "Cache-Control": "no-store",
      });
      await markDeferredKakaoMessages(
        part,
        notice.customer_id,
        [{ id: notice.id, text: notice.body, source: "notification", contents }],
        now,
      );
      return response;
    });
  } catch (error) {
    if (
      !(
        error instanceof FieldCryptoError ||
        error instanceof MissingSettingError ||
        error instanceof CustomerNoticeTemporarilyUnavailable ||
        error instanceof RangeError
      )
    )
      throw error;
    r.log("warn", { event: "kakao_payment_notice_deferred", traceId: r.traceId, ...errorFields(error) });
    return kakaoConfirmCardReply(r, answer);
  }
}
export async function receiveKakaoConfirmCard(
  r: ShopRequest,
  input: KakaoCardPress,
  simulation = false,
): Promise<Response> {
  const request = r.kakaoSkill;
  if (request === undefined) throw new Error("authorized card request missing");
  try {
    const receiptKey = await kakaoReceiptKey(
      request.requestKeySecret,
      { ...request.payload, utterance: `${input.cardKey}:${input.choice}` },
      request.receivedAt,
      "card",
    );
    const response = await r.db.transaction(async (tx) => {
      const shop = await tx.run<{ booking_issued_at: Date | null }>(
        "SELECT booking_issued_at FROM shops WHERE id=$1 FOR SHARE",
      );
      if (shop.rows[0]?.booking_issued_at == null) return null;
      const now = r.services.now();
      const answer = await pressKakaoConfirmCardInTransaction(
        tx,
        {
          ...input,
          receiptKey,
          friend: { value: request.payload.isFriend, at: request.receivedAt },
          channelId: request.channelId,
          userId: request.payload.userId,
          blockId: request.payload.blockId,
          depositorName: request.payload.action.params.depositor_name,
          allergyAnswer: request.payload.action.params.allergy_answer,
          allergyConsentRequired: r.services.allergyConsentRequired,
          customerName: request.payload.action.params.customer_name,
          customerPhone: request.payload.action.params.customer_phone,
          now,
        },
        r.services.confirmCardCommand,
        completionPhotoSigner(r.services, r.services.publicAppOrigin ?? new URL(r.req.url).origin),
      );
      return answer === null ? null : orderPaymentReply(tx, r, input, answer, now);
    });
    return response === null
      ? kakaoReply(r, "not_accepting", { contactPhone: await kakaoContactPhone(r.db) })
      : response;
  } catch (error) {
    // 시연에서는 바깥 명령 트랜잭션과 요청 키도 함께 롤백해야 한다.
    if (simulation) throw error;
    r.log("error", { event: "kakao_card_command_failed", traceId: r.traceId, ...errorFields(error) });
    return kakaoConfirmCardReply(r, RETRY_NEEDED);
  }
}
