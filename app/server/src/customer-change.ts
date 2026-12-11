/** SPEC-041: 동일 거래 잠금에서 다시 확인한 변경 카드만 실제 업무로 만든다. */
import type { ChangeCardSource } from "./change-card-presentation";
import { CHANGE_REQUESTED_TEXT } from "./kakao-change-request-message";
import { ownerWaitDue } from "./owner-wait";
import type { ShopDb } from "./shop-scope";

export async function submitCustomerChange(
  db: ShopDb,
  input: {
    readonly cardId: string;
    readonly customerId: string;
    readonly consultationId: string;
    readonly source: Extract<ChangeCardSource, { available: true }>;
    readonly now: Date;
  },
) {
  const saved = await db.found<{ outcome: string }>(
    "SELECT public.request_customer_change($1,$2,$3,$4,$5,$6,$7,$8) AS outcome FROM shops WHERE id=$1",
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
  if (saved.outcome === "open_request")
    return { outcome: "not_allowed_now", text: "지금은 할 수 없어요: 앞의 변경 요청을 사장님이 보고 있어요" } as const;
  if (saved.outcome !== "done") return { outcome: "retry_needed", text: "다시 눌러 주세요" } as const;
  return { outcome: "change_requested", text: CHANGE_REQUESTED_TEXT } as const;
}
