/** 완성 사진 안내와 확인 카드가 같은 사진 스냅샷을 사용합니다. */
import { completionPhotoMeaningSql } from "./completion-photo-notice";
import { cardExpiresAt } from "./confirm-card";
import type { ConfirmCardAnswer } from "./confirm-card-store";
import type { KakaoCustomerNoticeContent } from "./kakao-message-content";
import type { Services } from "./services";
import { isUuid, type ShopDb } from "./shop-scope";

export type CompletionPhotoSigner = (key: string, at: Date) => Promise<string>;
export function completionPhotoSigner(
  services: Services,
  origin = services.publicAppOrigin,
): CompletionPhotoSigner | undefined {
  return origin === null ? undefined : (key, at) => services.fileUrls().sign(key, origin, at);
}

const SAVED = {
  outcome: "photo_consent_saved",
  text: "알려 주셔서 고마워요. 사진 게시 동의는 언제든 철회할 수 있어요",
};
const GONE = { outcome: "not_allowed_now", text: "지금은 이 사진의 게시 동의를 받을 수 없어요" };
const ACTIVE = "c.status NOT IN ('ended','deleted','dropped')";

interface Binding {
  noticeId: string;
  photoIds: string[];
  delivery: "event" | "reply" | "replacement";
  eventAttempt?: number;
}
interface Card {
  id: string;
  card_key: string;
  consultation_id: string;
  order_id: string;
  order_version: number;
  used_at: Date | null;
  outcome: string | null;
  expires_at: Date;
  payload: { completionPhoto?: Binding };
}
interface Target {
  order_id: string;
  version: number;
  order_no: string;
  consultation_id: string;
  time_zone: string;
  card_block_id: string;
  completion_photo_ids: string[];
  fail_code: string | null;
  attempts: number;
}
async function readTarget(
  db: ShopDb,
  input: { noticeId: string; customerId: string; now: Date },
  mode: "event" | "reply" | "press",
  preview = false,
): Promise<Target | undefined> {
  return (
    await db.run<Target>(
      `SELECT o.id AS order_id,o.version,o.order_no,c.id AS consultation_id,s.time_zone,k.card_block_id,n.completion_photo_ids,n.fail_code,n.attempts
      FROM notifications n JOIN orders o ON o.shop_id=$1 AND o.id=n.order_id AND o.customer_id=n.customer_id
      JOIN shops s ON s.id=$1
      JOIN consultations c ON c.shop_id=$1 AND c.id=n.consultation_id AND c.id=o.consultation_id AND c.customer_id=n.customer_id
      JOIN customers u ON u.shop_id=$1 AND u.id=n.customer_id
      JOIN kakao_channels k ON k.shop_id=$1 AND k.id=u.kakao_channel_id AND k.status='linked'
      WHERE n.shop_id=$1 AND n.id=$2 AND n.customer_id=$3 AND n.kind='completion_photo'
        AND o.personal_data_purged_at IS NULL AND k.card_block_id IS NOT NULL AND ${ACTIVE}
        AND n.completion_photo_ids IS NOT NULL
        AND CASE WHEN $5='press' THEN o.status IN ('confirmed','received')
          WHEN $5='event' THEN n.status IN ('pending','retrying','confirming') AND n.attempts>0
          ELSE n.status='deferred' AND n.sent_at IS NULL END
        AND ($5='press' OR ${completionPhotoMeaningSql("$4")})
      ${preview || mode === "event" ? "" : mode === "press" ? "FOR UPDATE OF o" : "FOR UPDATE OF o,n SKIP LOCKED"}`,
      [input.noticeId, input.customerId, input.now, mode],
    )
  ).rows[0];
}

async function readPhotos(db: ShopDb, target: Target) {
  const { rows } = await db.run<{ id: string; storage_key: string }>(
    `SELECT cp.id,cp.storage_key FROM completion_photos cp
      JOIN productions p ON p.shop_id=$1 AND p.id=cp.production_id AND p.order_id=$2
      WHERE cp.shop_id=$1 AND cp.id=ANY($3::uuid[])
      ORDER BY array_position($3::uuid[],cp.id)`,
    [target.order_id, target.completion_photo_ids],
  );
  return rows.length === target.completion_photo_ids.length ? rows : null;
}

async function latestCard(db: ShopDb, customerId: string, noticeId: string): Promise<Card | undefined> {
  return (
    await db.run<Card>(
      `SELECT id,card_key,consultation_id,order_id,order_version,used_at,outcome,expires_at,payload FROM confirm_cards
      WHERE shop_id=$1 AND customer_id=$2 AND kind='photo_consent' AND payload->'completionPhoto'->>'noticeId'=$3
      ORDER BY (outcome IS NOT DISTINCT FROM 'done') DESC,(used_at IS NULL) DESC,created_at DESC,id DESC LIMIT 1`,
      [customerId, noticeId],
    )
  ).rows[0];
}

async function createCard(
  db: ShopDb,
  input: { noticeId: string; customerId: string; now: Date },
  target: Target,
  delivery: Binding["delivery"],
) {
  const key = `ck_${crypto.randomUUID().replaceAll("-", "")}`;
  const expires = cardExpiresAt(input.now);
  const binding: Binding = {
    noticeId: input.noticeId,
    photoIds: target.completion_photo_ids,
    delivery,
    ...(delivery === "event" ? { eventAttempt: target.attempts } : {}),
  };
  const row = await db.found<{ id: string }>(
    `INSERT INTO confirm_cards(shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at)
      VALUES($1,$2,$3,$4,'photo_consent',$5,$6,$7::jsonb,$8,$9) RETURNING id`,
    [
      target.consultation_id,
      input.customerId,
      key,
      target.order_id,
      target.version,
      JSON.stringify({ completionPhoto: binding }),
      input.now,
      expires,
    ],
  );
  return { id: row.id, card_key: key, expires_at: expires };
}

async function contents(
  target: Target,
  photos: readonly { storage_key: string }[],
  card: Pick<Card, "card_key" | "expires_at">,
  now: Date,
  sign: CompletionPhotoSigner,
  compact: boolean,
): Promise<readonly KakaoCustomerNoticeContent[]> {
  return [
    {
      kind: "customer_notice",
      view: {
        state: "photo-consent",
        mode: "ask",
        orderNo: target.order_no,
        photos: await Promise.all(
          photos.map(async (photo, i) => ({
            url: await sign(photo.storage_key, now),
            altText: `완성 사진 ${i + 1}`,
          })),
        ),
        cardKey: card.card_key,
        blockId: target.card_block_id,
        expiresAt: card.expires_at.toISOString(),
        timeZone: target.time_zone,
        ...(compact ? { compact: true } : {}),
      },
    },
  ];
}

export async function prepareCompletionPhotoNotice(
  db: ShopDb,
  input: { noticeId: string; customerId: string; now: Date; sign: CompletionPhotoSigner },
  mode: "event" | "reply",
  preview = false,
): Promise<readonly KakaoCustomerNoticeContent[] | null> {
  const target = await readTarget(db, input, mode, preview);
  if (target === undefined) return null;
  const photos = await readPhotos(db, target);
  if (photos === null) return null;
  const prior = await latestCard(db, input.customerId, input.noticeId);
  // 스킬이 이미 만들었던 안내를 그 전달 결과가 불확실한 채로 다음 대화에서 중복 표시하지 않는다.
  if (prior?.used_at) return null;
  if (
    mode === "reply" &&
    prior?.payload.completionPhoto?.delivery === "event" &&
    !["skill_error", "not_friend", "cannot_send", "event_setup", "wallet", "limit"].includes(target.fail_code ?? "")
  )
    return null;
  // 같은 발송 요청의 스킬 응답만 다시 만들 수 있다. 새 발송 시도로 카드나 사진을 보내지 않는다.
  if (
    mode === "event" &&
    prior !== undefined &&
    (prior.payload.completionPhoto?.eventAttempt !== target.attempts || prior.expires_at <= input.now)
  )
    return null;
  const card = preview
    ? { card_key: "preview_completion_photo", expires_at: cardExpiresAt(input.now) }
    : prior?.payload.completionPhoto?.delivery === mode && prior.expires_at > input.now
      ? prior
      : await createCard(db, input, target, mode);
  return contents(
    target,
    photos,
    card,
    input.now,
    preview ? async () => "https://preview.example/photo" : input.sign,
    mode === "reply",
  );
}

export async function pressCompletionPhotoCard(
  db: ShopDb,
  input: {
    customerId: string;
    cardKey: string;
    choice: "confirm" | "decline";
    now: Date;
    sign?: CompletionPhotoSigner;
  },
): Promise<ConfirmCardAnswer | undefined> {
  const card = (
    await db.run<Card>(
      `SELECT id,card_key,consultation_id,order_id,order_version,used_at,outcome,expires_at,payload FROM confirm_cards
      WHERE shop_id=$1 AND card_key=$2 AND customer_id=$3 AND kind='photo_consent'`,
      [input.cardKey, input.customerId],
    )
  ).rows[0];
  if (!card) return;
  await db.run("SELECT id FROM consultations WHERE shop_id=$1 AND id=$2 AND customer_id=$3 FOR UPDATE", [
    card.consultation_id,
    input.customerId,
  ]);
  if (card.used_at !== null && card.outcome === "done")
    return { outcome: "card_used", text: SAVED.text, firstResult: SAVED };
  const binding = card.payload.completionPhoto;
  if (!binding || !isUuid(binding.noticeId)) return GONE;
  const target = await readTarget(db, { ...input, noticeId: binding.noticeId }, "press");
  if (
    !target ||
    target.order_id !== card.order_id ||
    target.consultation_id !== card.consultation_id ||
    binding.photoIds?.length !== target.completion_photo_ids.length ||
    binding.photoIds.some((id, position) => id !== target.completion_photo_ids[position])
  )
    return GONE;
  const photos = await readPhotos(db, target);
  if (photos === null) return GONE;
  const latest = await latestCard(db, input.customerId, binding.noticeId);
  if (latest?.used_at && latest.outcome === "done")
    return { outcome: "card_used", text: SAVED.text, firstResult: SAVED };
  const expired = card.expires_at <= input.now;
  if (expired || card.order_version !== target.version || latest?.id !== card.id) {
    if (!input.sign) throw new Error("completion photo signer unavailable");
    const replacement =
      latest?.id !== card.id &&
      latest?.used_at === null &&
      latest.expires_at > input.now &&
      latest.order_version === target.version
        ? latest
        : await createCard(db, { ...input, noticeId: binding.noticeId }, target, "replacement");
    await db.run("UPDATE confirm_cards SET used_at=$3,outcome=$4 WHERE shop_id=$1 AND id=$2 AND used_at IS NULL", [
      card.id,
      input.now,
      expired ? "expired" : "stale",
    ]);
    return {
      outcome: expired ? "card_expired" : "card_stale",
      text: expired
        ? "누를 수 있는 시간이 지났어요. 새 카드에서 알려 주세요"
        : "주문 내용이 바뀌었어요. 새 카드에서 알려 주세요",
      photoNotice: await contents(target, photos, replacement, input.now, input.sign, true),
    };
  }
  const consent = input.choice === "confirm";
  // 이미 기록한 답과 철회는 행의 고유 제약으로도 보호한다.
  const prior = await db.run("SELECT id FROM photo_consents WHERE shop_id=$1 AND completion_photo_id=ANY($2::uuid[])", [
    binding.photoIds,
  ]);
  if (prior.rowCount !== 0) return { outcome: "card_used", text: SAVED.text, firstResult: SAVED };
  for (const id of binding.photoIds)
    await db.run(
      `INSERT INTO photo_consents(shop_id,order_id,scope,completion_photo_id,consented,decided_at,publishable)
       VALUES($1,$2,'completion_photo',$3,$4,$5,$4)`,
      [card.order_id, id, consent, input.now],
    );
  await db.run("UPDATE confirm_cards SET used_at=$3,outcome='done' WHERE shop_id=$1 AND id=$2 AND used_at IS NULL", [
    card.id,
    input.now,
  ]);
  return SAVED;
}
