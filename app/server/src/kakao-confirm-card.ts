/** API-071. 카드 값과 업무 대상은 저장된 서버 자료에서만 읽습니다. */
import { type ConfirmCardAnswer, pressKakaoConfirmCardInTransaction, RETRY_NEEDED } from "./confirm-card-store";
import { errorFields } from "./error-name";
import { kakaoConfirmAnswerMessage } from "./kakao-order-request-message";
import { kakaoReply } from "./kakao-reply";
import { type KakaoSkillPayload, kakaoReceiptKey } from "./kakao-skill-auth";
import { kakaoContactPhone } from "./kakao-skill-store";
import { fieldError } from "./problem";
import type { ShopRequest } from "./routes";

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
  return r.json(kakaoConfirmAnswerMessage(answer), 200, {
    "Siljang-Outcome": answer.outcome,
    "Cache-Control": "no-store",
  });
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
    const answer = await r.db.transaction(async (tx) => {
      const shop = await tx.run<{ booking_issued_at: Date | null }>(
        "SELECT booking_issued_at FROM shops WHERE id=$1 FOR SHARE",
      );
      if (shop.rows[0]?.booking_issued_at == null) return null;
      return pressKakaoConfirmCardInTransaction(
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
          now: r.services.now(),
        },
        r.services.confirmCardCommand,
      );
    });
    return answer === null
      ? kakaoReply(r, "not_accepting", { contactPhone: await kakaoContactPhone(r.db) })
      : kakaoConfirmCardReply(r, answer);
  } catch (error) {
    // 시연에서는 바깥 명령 트랜잭션과 요청 키도 함께 롤백해야 한다.
    if (simulation) throw error;
    r.log("error", { event: "kakao_card_command_failed", traceId: r.traceId, ...errorFields(error) });
    return kakaoConfirmCardReply(r, RETRY_NEEDED);
  }
}
