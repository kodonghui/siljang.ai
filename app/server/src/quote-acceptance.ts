import type { ShopDb } from "./shop-scope";

interface QuoteFingerprint {
  id: string;
  amount: number;
  amount_max: number | null;
  display_kind: "fixed" | "from" | "range";
  order_kind: "standard" | "custom";
  price_list_id: string;
  operating_rules_id: string;
  valid_until: Date;
  current_versions: boolean;
  time_zone: string;
}

/** 표시한 견적의 수락을 현재 견적에 적용할 수 있는 유일한 판정. 예약금은 현재 제품에서 쓰지 않는다. */
export async function requireShownQuoteIsCurrentAndAccepted(
  db: ShopDb,
  input: {
    draftId: string;
    shownId?: string | undefined;
    currentId?: string | undefined;
    accepted: boolean;
    now: Date;
  },
): Promise<{ accepted: boolean; current?: QuoteFingerprint | undefined }> {
  if (!input.currentId) return { accepted: false };
  const rows = await db.run<QuoteFingerprint>(
    `SELECT q.id,q.amount,q.amount_max,q.display_kind,q.order_kind,q.price_list_id,q.operating_rules_id,q.valid_until,
       (p.superseded_at IS NULL AND r.superseded_at IS NULL) AS current_versions,s.time_zone
     FROM quotes q JOIN shops s ON s.id=q.shop_id
     JOIN price_lists p ON p.shop_id=q.shop_id AND p.id=q.price_list_id
     JOIN operating_rules r ON r.shop_id=q.shop_id AND r.id=q.operating_rules_id
     WHERE q.shop_id=$1 AND q.draft_id=$2 AND q.id=ANY($3::uuid[])`,
    [input.draftId, [input.currentId, ...(input.shownId ? [input.shownId] : [])]],
  );
  const current = rows.rows.find((row) => row.id === input.currentId);
  const shown = rows.rows.find((row) => row.id === input.shownId);
  return {
    current,
    accepted: Boolean(
      input.accepted &&
        current &&
        shown &&
        current.current_versions &&
        current.valid_until > input.now &&
        shown.valid_until > input.now &&
        shown.amount === current.amount &&
        shown.amount_max === current.amount_max &&
        shown.display_kind === current.display_kind &&
        shown.order_kind === current.order_kind &&
        shown.price_list_id === current.price_list_id &&
        shown.operating_rules_id === current.operating_rules_id,
    ),
  };
}
