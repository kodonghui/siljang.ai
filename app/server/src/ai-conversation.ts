/** AI 입력은 이 상담의 마스킹 글·허용한 초안·유효 견적만 읽는다. 원래 값/알레르기/주문자 정보는 조회하지 않는다. */
import type { AiMessage } from "./ai-model";
import { handoffSourceMatch } from "./handoff-source";
import { containsHealthInformation, displayGreeting } from "./kakao-consultation-guard";
import { ingredientNames, recognizedIngredients } from "./kakao-consultation-ingredients";
import { maskMessageText } from "./message-masking";
import type { Services } from "./services";
import type { ShopDb } from "./shop-scope";

const MAX_TURNS = 20;
const inputText = (text: string) => [...text].slice(0, 1000).join("");

export function hasAiPlaceholders(text: string): boolean {
  return /\[(?:전화번호|계좌번호|카드번호|긴숫자)[0-9]{1,3}\]/.test(text);
}

/** 번호를 복원하지 않는다. 빈 답이 되면 호출자의 출력 검사에서 거절한다. */
export function stripAiPlaceholders(text: string): string {
  return text
    .replace(/\[(?:전화번호|계좌번호|카드번호|긴숫자)[0-9]{1,3}\]/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export async function readAiConversation(
  db: ShopDb,
  source: { readonly messageId: string; readonly consultationId: string; readonly customerId: string },
  services: Pick<Services, "fieldCrypto" | "now">,
): Promise<readonly AiMessage[]> {
  const anchor = await db.found<{ created_at: Date }>(
    `SELECT m.created_at FROM messages m JOIN consultations c ON c.shop_id=$1 AND c.id=m.consultation_id
      WHERE m.shop_id=$1 AND m.id=$2 AND m.consultation_id=$3 AND c.customer_id=$4 AND m.direction='inbound'`,
    [source.messageId, source.consultationId, source.customerId],
  );
  const requested = await db.found<{ at: Date | null }>(
    "SELECT max(requested_at) AS at FROM orders WHERE shop_id=$1 AND consultation_id=$2 AND requested_at<=$3",
    [source.consultationId, anchor.created_at],
  );
  const turns = await db.run<{ id: string; body_masked: string; created_at: Date }>(
    `SELECT m.id,m.body_masked,m.created_at FROM messages m WHERE m.shop_id=$1 AND m.consultation_id=$2
      AND m.direction='inbound' AND m.kind='text' AND m.body_masked IS NOT NULL
      AND (m.id=$3 OR m.created_at<$4 OR (m.created_at=$4 AND m.id<$3))
      AND ($5::timestamptz IS NULL OR m.created_at>$5)
      AND NOT EXISTS (SELECT h.id FROM handoffs h WHERE h.shop_id=$1 AND h.consultation_id=$2 AND ${handoffSourceMatch("m.id")})
      ORDER BY (m.id=$3) DESC,m.created_at DESC,m.id DESC LIMIT $6`,
    [source.consultationId, source.messageId, anchor.created_at, requested.at, MAX_TURNS],
  );
  const mask = async (text: string, storedMessage = false) =>
    inputText(await maskMessageText(db, () => services.fieldCrypto(), source.consultationId, text, { storedMessage }));
  const messages: AiMessage[] = [];
  const draft = await db.run<{
    id: string;
    revision: number;
    pickup_day: string | null;
    pickup_time: string | null;
    size_name: string | null;
    flavor_name: string | null;
    lettering: string | null;
    has_design_notes: boolean;
    design_name: string | null;
    design_option_name: string | null;
    extra_names: string[];
    excluded_ingredients: string | null;
    courier_pickup: boolean;
  }>(
    `SELECT d.id,d.revision,d.lettering,d.excluded_ingredients,d.courier_pickup,
          d.pickup_day::text,left(d.pickup_time::text,5) AS pickup_time,sz.name AS size_name,fl.name AS flavor_name,
          ds.name AS design_name,opt.name AS design_option_name,
          nullif(btrim(d.design_notes),'') IS NOT NULL AS has_design_notes,
          ARRAY(SELECT p.name FROM order_draft_extras e JOIN price_options p
            ON p.shop_id=$1 AND p.id=e.option_id AND p.price_list_id=e.price_list_id
            WHERE e.shop_id=$1 AND e.draft_id=d.id ORDER BY p.position,p.id) AS extra_names
        FROM order_drafts d
        LEFT JOIN price_options sz ON sz.shop_id=$1 AND sz.price_list_id=d.price_list_id AND sz.id=d.size_option_id
        LEFT JOIN price_options fl ON fl.shop_id=$1 AND fl.price_list_id=d.price_list_id AND fl.id=d.flavor_option_id
        LEFT JOIN designs ds ON ds.shop_id=$1 AND ds.price_list_id=d.price_list_id AND ds.id=d.design_id
        LEFT JOIN price_options opt ON opt.shop_id=$1 AND opt.price_list_id=d.price_list_id AND opt.id=d.design_option_id
        WHERE d.shop_id=$1 AND d.consultation_id=$2 AND d.status='active' ORDER BY d.created_at DESC,d.id DESC LIMIT 1`,
    [source.consultationId],
  );
  if (draft.rows[0]) {
    const fields = draft.rows[0];
    const safeText = (value: string | null) => (value === null ? null : mask(value));
    const excluded =
      fields.excluded_ingredients === null
        ? null
        : await recognizedIngredients(db, ingredientNames(fields.excluded_ingredients));
    const lettering = fields.lettering;
    const allowedLettering = lettering === null || !containsHealthInformation(lettering) || displayGreeting(lettering);
    const safe = {
      pickupDay: fields.pickup_day,
      pickupTime: fields.pickup_time,
      size: fields.size_name === null ? null : await mask(fields.size_name),
      flavor: fields.flavor_name === null ? null : await mask(fields.flavor_name),
      design: await safeText(fields.design_name),
      designOption: await safeText(fields.design_option_name),
      extras: await Promise.all(fields.extra_names.map((name) => mask(name))),
      lettering: allowedLettering ? await safeText(lettering) : null,
      designNotesPresent: fields.has_design_notes,
      excludedIngredients: excluded === null ? null : await Promise.all(excluded.map((name) => mask(name))),
      courierPickup: fields.courier_pickup,
    };
    messages.push({ role: "system", content: `서버가 고른 현재 초안: ${JSON.stringify(safe)}` });
    const quote = (
      await db.run<{
        amount: number;
        amount_max: number | null;
        display_kind: "fixed" | "from" | "range";
        order_kind: "standard" | "custom";
        valid_until: Date;
      }>(
        `SELECT q.amount,q.amount_max,q.display_kind,q.order_kind,q.valid_until FROM quotes q
       JOIN price_lists p ON p.shop_id=$1 AND p.id=q.price_list_id AND p.superseded_at IS NULL
       JOIN operating_rules r ON r.shop_id=$1 AND r.id=q.operating_rules_id AND r.superseded_at IS NULL
         WHERE q.shop_id=$1 AND q.draft_id=$2 AND q.draft_revision=$3
         AND q.quoted_at<=$4 AND q.valid_until>$4 ORDER BY q.quoted_at DESC,q.id DESC LIMIT 1`,
        [fields.id, fields.revision, services.now()],
      )
    ).rows[0];
    if (quote)
      messages.push({
        role: "system",
        content: `서버가 계산한 현재 견적: ${JSON.stringify({
          amount: quote.amount,
          amountMax: quote.amount_max,
          displayKind: quote.display_kind,
          orderKind: quote.order_kind,
          validUntil: quote.valid_until.toISOString(),
        })}`,
      });
  }
  const replies = await db.run<{ trace_id: string; body_masked: string }>(
    `SELECT DISTINCT ON (src.trace_id) src.trace_id,m.body_masked FROM messages m
      CROSS JOIN LATERAL (SELECT CASE WHEN m.author='system' THEN split_part(m.trace_id,':',2) ELSE m.trace_id END AS trace_id) src
      WHERE m.shop_id=$1 AND m.consultation_id=$2 AND m.direction='outbound' AND m.body_masked IS NOT NULL
      AND src.trace_id=ANY($3::text[]) AND m.delivery IN ('callback','delivered_later','skill_response')
      AND (m.author='ai' OR (m.author='system' AND m.kind='text' AND split_part(m.trace_id,':',1) IN ('consultation','quote','day-answer','day-closed')))
      ORDER BY src.trace_id,m.created_at,m.id`,
    [source.consultationId, turns.rows.filter((turn) => turn.id !== source.messageId).map((turn) => turn.id)],
  );
  const replyByTurn = new Map(replies.rows.map((row) => [row.trace_id, row.body_masked]));
  for (const turn of [...turns.rows].reverse()) {
    messages.push({ role: "user", content: await mask(turn.body_masked, true) });
    if (turn.id === source.messageId) continue;
    const reply = replyByTurn.get(turn.id);
    if (reply !== undefined) messages.push({ role: "assistant", content: await mask(reply, true) });
  }
  return messages;
}
