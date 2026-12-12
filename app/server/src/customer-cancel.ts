/** SPEC-046: 확인 카드의 저장된 대상과 잠금 아래 다시 만든 근거로만 취소한다. */
import type { CancelCardSource } from "./cancel-card-presentation";
import { ownerWaitDue } from "./owner-wait";
import type { ShopDb } from "./shop-scope";

export async function submitCustomerCancellation(
  db: ShopDb,
  input: {
    readonly cardId: string;
    readonly customerId: string;
    readonly consultationId: string;
    readonly source: Extract<CancelCardSource, { available: true }>;
    readonly now: Date;
  },
) {
  const saved = await db.found<{ outcome: string }>(
    "SELECT public.cancel_order_by_customer($1,$2,$3,$4,$5,$6,$7,$8) AS outcome FROM shops WHERE id=$1",
    [
      input.cardId,
      input.customerId,
      input.consultationId,
      input.source.revision,
      input.source.binding,
      input.now,
      await ownerWaitDue(db, input.now),
    ],
  );
  if (saved.outcome !== "done") return { outcome: "retry_needed", text: "다시 눌러 주세요" } as const;
  return {
    outcome: "order_cancelled",
    text: input.source.needsRefundDecision
      ? "주문을 취소했어요. 환불은 사장님이 정한 뒤 알려 드려요"
      : "주문을 취소했어요",
  } as const;
}
