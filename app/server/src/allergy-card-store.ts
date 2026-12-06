/** SPEC-075. 알레르기 답 원문은 인증된 전용 입력에서 초안으로만 옮긴다. */

import { cardExpiresAt } from "./confirm-card";
import type { ConfirmCardAnswer, ConfirmCardView, PressConfirmCard } from "./confirm-card-store";
import { kakaoChannelIdentifierError } from "./kakao-channel-input";
import { ALLERGY_DECLINED, ORDERER_INFO_CONTINUE } from "./kakao-order-request-content";
import type { ShopDb } from "./shop-scope";

export const ALLERGY_CONSENT_VERSION = "allergy-v1";
export const ALLERGY_ANSWER_PROMPT = "알레르기가 있는 재료를 200자까지 알려 주세요(없으면 없음)";
const SAVED = "알레르기 정보를 받았어요";
const EXPIRED = "시간이 지나 새 카드를 보내 드려요";
const CONTINUE = "주문을 이어가려면 채널 대화에서 주문 내용을 다시 말씀해 주세요";

type Consent = "agreed" | "declined" | "not_required";
type Result = { readonly outcome: "allergy_saved" | "allergy_declined"; readonly text: string };
export interface AllergyCardRow {
  readonly kind: "allergy_info";
  readonly id: string;
  readonly card_key: string;
  readonly draft_id: string;
  readonly created_at: Date;
  readonly expires_at: Date;
  readonly used_at: Date | null;
  readonly payload: {
    readonly sourceMessageId: string;
    readonly consentVersion: string | null;
    readonly quoteId?: string;
    readonly acceptedQuoteId?: string;
    readonly issuedInReply?: true;
    readonly replacedBy?: { readonly cardKey: string };
    readonly result?: Result;
    readonly nextCardKey?: string;
  };
}
interface Target {
  readonly customerId: string;
  readonly consultationId: string;
  readonly draftId: string;
  readonly now: Date;
}
interface Source {
  readonly revision: number;
  readonly allergy_consent: Consent | null;
  readonly answered: boolean;
  readonly orderer_ready: boolean;
  readonly card_block_id: string;
  readonly allergy_block_id: string;
}

async function readSource(db: ShopDb, target: Target, includeClosed = false): Promise<Source | null> {
  const row = (
    await db.run<Source>(
      `SELECT d.revision,d.allergy_consent,d.allergy_answer IS NOT NULL AS answered,
       coalesce(nullif(btrim(d.customer_name),'') IS NOT NULL AND d.customer_phone ~ '^[0-9-]{8,14}$',false) AS orderer_ready,
       k.card_block_id,k.allergy_block_id
       FROM order_drafts d JOIN consultations c ON c.shop_id=$1 AND d.consultation_id=c.id
       JOIN customers u ON u.shop_id=$1 AND u.id=c.customer_id
       JOIN kakao_channels k ON k.shop_id=$1 AND k.id=u.kakao_channel_id AND k.status='linked'
       WHERE d.shop_id=$1 AND d.id=$2 AND d.consultation_id=$3 AND c.customer_id=$4 AND (d.status='active' OR $5::boolean)
       FOR UPDATE OF d`,
      [target.draftId, target.consultationId, target.customerId, includeClosed],
    )
  ).rows[0];
  return row &&
    row.allergy_block_id !== row.card_block_id &&
    kakaoChannelIdentifierError(row.allergy_block_id, 100) === null &&
    kakaoChannelIdentifierError(row.card_block_id, 100) === null
    ? row
    : null;
}

function view(
  source: Source,
  cardKey: string,
  mode: NonNullable<ConfirmCardView["allergyInput"]>["mode"],
): ConfirmCardView {
  return {
    cardKey,
    title: "알레르기 정보",
    description: "알레르기 정보",
    confirmLabel: "알레르기 알려 주기",
    blockId: source.card_block_id,
    allergyInput: { mode, answerBlockId: source.allergy_block_id },
  };
}

async function issue(
  db: ShopDb,
  target: Target & {
    readonly sourceMessageId: string;
    readonly quoteId?: string;
    readonly acceptedQuoteId?: string;
    readonly issuedInReply?: true;
  },
  source: Source,
  consentVersion: string | null,
) {
  if (consentVersion === null && source.allergy_consent !== "not_required")
    await db.run(
      `UPDATE order_drafts SET allergy_consent='not_required',allergy_consent_at=$3,allergy_consent_version=NULL
       WHERE shop_id=$1 AND id=$2`,
      [target.draftId, target.now],
    );
  if (consentVersion !== null && source.allergy_consent === "not_required" && !source.answered)
    await db.run(
      `UPDATE order_drafts SET allergy_consent=NULL,allergy_consent_at=NULL,allergy_consent_version=NULL
       WHERE shop_id=$1 AND id=$2`,
      [target.draftId],
    );
  const cardKey = `ck_${crypto.randomUUID().replaceAll("-", "")}`;
  await db.run(
    `INSERT INTO confirm_cards (shop_id,consultation_id,customer_id,card_key,kind,draft_id,draft_revision,payload,created_at,expires_at)
     VALUES ($1,$2,$3,$4,'allergy_info',$5,$6,$7::jsonb,$8,$9)`,
    [
      target.consultationId,
      target.customerId,
      cardKey,
      target.draftId,
      source.revision,
      JSON.stringify({
        sourceMessageId: target.sourceMessageId,
        consentVersion,
        quoteId: target.quoteId,
        acceptedQuoteId: target.acceptedQuoteId,
        issuedInReply: target.issuedInReply,
      }),
      target.now,
      cardExpiresAt(target.now),
    ],
  );
  return view(source, cardKey, consentVersion === null ? "answer" : "consent");
}

export async function prepareAllergyCard(
  db: ShopDb,
  target: Target & { readonly sourceMessageId: string; readonly quoteId?: string; readonly acceptedQuoteId?: string },
  consentRequired: boolean,
) {
  const source = await readSource(db, target);
  return source === null || source.answered || source.allergy_consent === "declined"
    ? null
    : issue(db, target, source, consentRequired ? ALLERGY_CONSENT_VERSION : null);
}

async function deliveredAllergyAt(db: ShopDb, target: Target, card: AllergyCardRow): Promise<Date | null> {
  const row = (
    await db.run<{ sent_at: Date }>(
      `SELECT sent_at FROM messages WHERE shop_id=$1 AND consultation_id=$2 AND trace_id=$3
       AND direction='outbound' AND author='system' AND kind='card'
       AND delivery IN ('callback','delivered_later','skill_response') AND sent_at IS NOT NULL
       ORDER BY sent_at,id LIMIT 1`,
      [target.consultationId, card.payload.sourceMessageId],
    )
  ).rows[0];
  return row?.sent_at ?? null;
}
function validUntil(card: AllergyCardRow, deliveredAt: Date | null): Date {
  return card.payload.issuedInReply !== true && deliveredAt !== null && deliveredAt > card.created_at
    ? cardExpiresAt(deliveredAt)
    : card.expires_at;
}

async function refresh(
  db: ShopDb,
  target: Target,
  source: Source,
  card: AllergyCardRow,
  consentVersion: string | null,
  deliveredAt: Date | null,
  issuedInReply = true,
) {
  // 여러 카드를 받은 경우와 이전 만료 버튼 재시도도 같은 원본 초안에만 묶는다.
  const current = await db.found<AllergyCardRow>(
    `SELECT * FROM confirm_cards WHERE shop_id=$1 AND consultation_id=$2 AND customer_id=$3 AND draft_id=$4
     AND kind='allergy_info' AND payload->>'sourceMessageId'=$5 AND NOT (payload ? 'replacedBy') FOR UPDATE`,
    [target.consultationId, target.customerId, target.draftId, card.payload.sourceMessageId],
  );
  if (current.used_at !== null || current.created_at > target.now) throw new Error("allergy replacement unavailable");
  const expired = validUntil(current, deliveredAt) <= target.now;
  // 이전 버튼을 다시 누르면 교체 응답의 수신 여부를 알 수 없다. 이번 응답 시각으로 새 키를 낸다.
  const retried = current.id !== card.id && current.created_at < target.now;
  if (!expired && !retried && current.payload.consentVersion === consentVersion)
    return view(source, current.card_key, consentVersion === null ? "answer" : "consent");
  const next = await issue(
    db,
    {
      ...target,
      sourceMessageId: current.payload.sourceMessageId,
      ...(issuedInReply ? { issuedInReply: true as const } : {}),
      ...(current.payload.quoteId === undefined ? {} : { quoteId: current.payload.quoteId }),
      ...(current.payload.acceptedQuoteId === undefined ? {} : { acceptedQuoteId: current.payload.acceptedQuoteId }),
    },
    source,
    consentVersion,
  );
  await db.run(
    `UPDATE confirm_cards SET used_at=$3,outcome=$4,
       payload=jsonb_set(payload,'{replacedBy}',$5::jsonb) WHERE shop_id=$1 AND id=$2`,
    [current.id, target.now, expired ? "expired" : "stale", JSON.stringify({ cardKey: next.cardKey })],
  );
  return next;
}

export async function readAllergyCardDelivery(
  db: ShopDb,
  recipient: Pick<Target, "customerId" | "consultationId" | "now">,
  card: AllergyCardRow,
  consentRequired: boolean,
) {
  const target = { ...recipient, draftId: card.draft_id };
  const source = await readSource(db, target);
  if (source === null || source.answered || source.allergy_consent === "declined")
    return { text: card.payload.result?.text ?? CONTINUE };
  if (card.created_at > recipient.now) return { text: CONTINUE };
  const consentVersion = consentRequired ? ALLERGY_CONSENT_VERSION : null;
  // 이전 카드의 동의 글 버전을 바꾸지 않는다. 다른 설정으로 전달할 때는 새 키를 발급한다.
  const current =
    card.payload.consentVersion !== consentVersion
      ? await refresh(db, target, source, card, consentVersion, null, false)
      : view(source, card.card_key, consentVersion === null ? "answer" : "consent");
  return { text: current.title, card: current };
}

interface AllergyInput {
  readonly blockId: string;
  readonly answer: unknown;
  readonly consentRequired: boolean;
}
type NextCard = (
  target: Target,
  declined: boolean,
  ordererReady: boolean,
  binding: Pick<AllergyCardRow["payload"], "sourceMessageId" | "quoteId" | "acceptedQuoteId">,
  previousKey?: string,
) => Promise<(Pick<ConfirmCardAnswer, "card"> & { readonly text?: string }) | undefined>;

export async function pressAllergyCard(
  db: ShopDb,
  input: PressConfirmCard,
  card: AllergyCardRow,
  submission: AllergyInput,
  nextCard: NextCard,
): Promise<ConfirmCardAnswer> {
  const target = { ...input, draftId: card.draft_id };
  const source = await readSource(db, target, card.payload.result !== undefined);
  if (source === null) return { outcome: "not_allowed_now", text: CONTINUE };
  const consentVersion = card.payload.consentVersion;
  if (
    (input.choice === "confirm" && submission.blockId !== source.allergy_block_id) ||
    (input.choice === "decline" && (submission.blockId !== source.card_block_id || consentVersion === null))
  )
    return { outcome: "card_not_yours", text: "이 버튼은 카드를 받은 분만 누를 수 있어요" };
  const done =
    card.payload.result === undefined && (source.answered || source.allergy_consent === "declined")
      ? (
          await db.run<AllergyCardRow>(
            `SELECT * FROM confirm_cards WHERE shop_id=$1 AND consultation_id=$2 AND customer_id=$3 AND draft_id=$4
           AND kind='allergy_info' AND outcome='done' ORDER BY used_at,id LIMIT 1`,
            [input.consultationId, input.customerId, target.draftId],
          )
        ).rows[0]
      : card;
  if (done?.payload.result !== undefined) {
    const first = done.payload.result;
    const next =
      done.payload.nextCardKey === undefined
        ? undefined
        : await nextCard(
            target,
            first.outcome === "allergy_declined",
            source.orderer_ready,
            done.payload,
            done.payload.nextCardKey,
          );
    // 교체된 후속 카드 키만 갱신한다. 첫 동의·답과 저장 결과는 바꾸지 않는다.
    if (next?.card !== undefined && next.card.cardKey !== done.payload.nextCardKey)
      await db.run(
        "UPDATE confirm_cards SET payload=jsonb_set(payload,'{nextCardKey}',to_jsonb($3::text)) WHERE shop_id=$1 AND id=$2",
        [done.id, next.card.cardKey],
      );
    const recoveryText =
      next?.card === undefined && done.payload.nextCardKey !== undefined && !source.orderer_ready
        ? (next?.text ?? CONTINUE)
        : undefined;
    return {
      ...first,
      outcome: "card_used",
      text: recoveryText === undefined ? first.text : `${first.text}\n${recoveryText}`,
      firstResult: first,
      ...(next?.card === undefined ? {} : { card: next.card }),
    };
  }
  if (source.answered || source.allergy_consent === "declined")
    return { outcome: "card_used", text: source.allergy_consent === "declined" ? ALLERGY_DECLINED : SAVED };
  const currentVersion = submission.consentRequired ? ALLERGY_CONSENT_VERSION : null;
  const deliveredAt = card.payload.issuedInReply === true ? null : await deliveredAllergyAt(db, target, card);
  const expired = validUntil(card, deliveredAt) <= input.now;
  if (card.used_at !== null || expired || consentVersion !== currentVersion) {
    return {
      outcome: card.payload.replacedBy !== undefined ? "card_used" : expired ? "card_expired" : "card_stale",
      text: expired ? EXPIRED : "내용이 바뀌었어요. 새 카드를 확인해 주세요",
      card: await refresh(db, target, source, card, currentVersion, deliveredAt),
    };
  }
  const declined = input.choice === "decline";
  const value = submission.answer;
  if (!declined && (typeof value !== "string" || !value.trim() || [...value].length > 200 || value.includes("\0")))
    return {
      outcome: "input_invalid",
      text: ALLERGY_ANSWER_PROMPT,
      card: view(source, card.card_key, consentVersion === null ? "invalid" : "invalid_consent"),
    };

  const consent = declined ? "declined" : consentVersion === null ? "not_required" : "agreed";
  await db.run(
    `UPDATE order_drafts SET allergy_consent=$3,allergy_consent_version=$4,
      allergy_consent_at=CASE WHEN $3='not_required' THEN allergy_consent_at ELSE $5 END,allergy_answer=$6,updated_at=$5
     WHERE shop_id=$1 AND id=$2`,
    [target.draftId, consent, consentVersion, input.now, declined ? null : value],
  );
  const next = await nextCard(target, declined, source.orderer_ready, card.payload);
  const summary = declined ? ALLERGY_DECLINED : SAVED;
  const result: Result = {
    outcome: declined ? "allergy_declined" : "allergy_saved",
    text:
      next?.card !== undefined
        ? summary
        : `${summary}\n${next?.text ?? (source.orderer_ready ? CONTINUE : ORDERER_INFO_CONTINUE)}`,
  };
  await db.run(
    `UPDATE confirm_cards SET used_at=$3,outcome='done',payload=payload || $4::jsonb WHERE shop_id=$1 AND id=$2`,
    [card.id, input.now, JSON.stringify({ result, nextCardKey: next?.card?.cardKey })],
  );
  return { ...result, ...(next?.card === undefined ? {} : { card: next.card }) };
}
