import { hasAiPlaceholders } from "./ai-conversation";
import type { AiTurnOutput } from "./ai-turn-output";
import {
  consultationIntent,
  containsHealthInformation,
  explicitDisplayLettering,
  explicitIngredientExclusion,
} from "./kakao-consultation-guard";
import { ingredientNames, recognizedIngredients } from "./kakao-consultation-ingredients";
import { messageNumbers } from "./message-masking";
import type { ShopDb } from "./shop-scope";
import { shopLocalToUtc, toShopLocal } from "./time";

interface Draft {
  id: string;
  price_list_id: string | null;
  pickup_day: string | null;
  pickup_time: string | null;
  size_option_id: string | null;
  flavor_option_id: string | null;
  design_option_id: string | null;
  design_id: string | null;
  lettering: string | null;
  colors: string | null;
  design_notes: string | null;
  excluded_ingredients: string | null;
  courier_pickup: boolean;
}
type Patch = NonNullable<AiTurnOutput["draft_patch"]>;
const selectionKeys = ["size", "flavor", "design_option", "design", "extras"] as const;
const selectionGroups = ["size", "flavor", "design", "catalog", "extra"] as const;
type Group = (typeof selectionGroups)[number];
interface Selection {
  id: string;
  option_group: Group;
  name: string;
  price_list_id: string;
}

export function safeDraftPatch(patch: Patch | undefined): boolean {
  return Object.values(patch ?? {})
    .flat()
    .every(
      (value) =>
        typeof value !== "string" ||
        (!hasAiPlaceholders(value) && !value.includes("\0") && messageNumbers(value).length === 0),
    );
}

function explicitlyNamesIngredient(text: string, ingredient: string): boolean {
  const literal = ingredient.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(
    `(?:^|[^\\p{L}\\p{N}])${literal}(?:은|는|을|를|도|만|이|가|과|와|랑)?(?=$|[^\\p{L}\\p{N}])`,
    "u",
  ).test(text);
}

export async function screenConsultationPatch(db: ShopDb, draftPatch: Patch | undefined, source: string) {
  const patch = { ...draftPatch };
  const intent = consultationIntent(source);
  const health = containsHealthInformation(intent);
  let healthBlocked = false;
  for (const field of ["lettering", "design_notes", "colors", "excluded_ingredients"] as const) {
    const value = patch[field];
    if (typeof value !== "string") continue;
    if (field === "lettering" && !value.trim()) {
      delete patch[field];
      continue;
    }
    const isCelebration = field === "lettering" && explicitDisplayLettering(source, value);
    if (!isCelebration && containsHealthInformation(value)) {
      delete patch[field];
      healthBlocked = true;
    } else if (field === "design_notes" && (!value.trim() || !source.includes(value))) {
      delete patch[field];
    }
  }
  const names = patch.excluded_ingredients;
  if (typeof names !== "string") return { patch, healthBlocked, unknownIngredient: false };

  if (!names.trim() || names.trim() === "없음") {
    if (!/없/u.test(intent)) delete patch.excluded_ingredients;
    return { patch, healthBlocked, unknownIngredient: false };
  }
  const proposed = [...new Set(ingredientNames(names))];
  const directAnswer = ingredientNames(intent.replace(/[.!?]+$/u, ""));
  const listedByCustomer =
    proposed.length > 0 &&
    proposed.every(
      (name) =>
        directAnswer.includes(name) || (explicitIngredientExclusion(intent) && explicitlyNamesIngredient(intent, name)),
    );
  const allowed = await recognizedIngredients(db, proposed);
  const canonical = proposed.join(", ");
  if (listedByCustomer && [...canonical].length <= 200 && allowed.length === proposed.length) {
    patch.excluded_ingredients = canonical;
    return { patch, healthBlocked, unknownIngredient: false };
  }
  delete patch.excluded_ingredients;
  return { patch, healthBlocked: healthBlocked || health, unknownIngredient: !health || listedByCustomer };
}

export async function readConsultationDraft(db: ShopDb, consultationId: string): Promise<Draft | undefined> {
  return (
    await db.run<Draft>(
      `SELECT id,price_list_id,pickup_day::text,left(pickup_time::text,5) AS pickup_time,
        size_option_id,flavor_option_id,design_option_id,design_id,lettering,colors,design_notes,excluded_ingredients,courier_pickup
        FROM order_drafts WHERE shop_id=$1 AND consultation_id=$2 AND status='active' FOR UPDATE`,
      [consultationId],
    )
  ).rows[0];
}

/** 검증된 제안만 저장한다. 현재 가격표에 존재하는 이름을 서버 ID로 바꾼다. */
export async function updateConsultationDraft(
  db: ShopDb,
  input: { consultationId: string; now: Date; timeZone: string },
  patch: Patch,
  rebase: boolean,
  openDraft = false,
): Promise<{ draft?: Draft; invalid?: "날짜" | "시간" | "옵션"; changed?: boolean }> {
  let draft = await readConsultationDraft(db, input.consultationId);
  if (!rebase && !openDraft && Object.keys(patch).length === 0) return draft === undefined ? {} : { draft };
  const day = (patch.pickup_day as string | undefined) ?? draft?.pickup_day ?? null;
  const time =
    (patch.pickup_time as string | undefined) ?? (day === draft?.pickup_day ? (draft?.pickup_time ?? null) : null);
  if (patch.pickup_day !== undefined && day !== null && day < toShopLocal(input.now, input.timeZone).date)
    return { invalid: "날짜" };
  if (patch.pickup_time !== undefined) {
    if (day === null || time === null) return { invalid: "날짜" };
    try {
      if (shopLocalToUtc(day, time, input.timeZone) <= input.now) return { invalid: "시간" };
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
      return { invalid: "시간" };
    }
  }
  if (draft === undefined && Object.keys(patch).length === 0 && !openDraft) return {};
  const hasSelection = selectionKeys.some((key) => patch[key] !== undefined);
  let priceId = draft?.price_list_id ?? null;
  let ids = [
    draft?.size_option_id ?? null,
    draft?.flavor_option_id ?? null,
    draft?.design_option_id ?? null,
    draft?.design_id ?? null,
  ];
  const oldExtras =
    draft === undefined
      ? []
      : (
          await db.run<{ option_id: string }>(
            "SELECT option_id FROM order_draft_extras WHERE shop_id=$1 AND draft_id=$2 ORDER BY option_id",
            [draft.id],
          )
        ).rows.map((row) => row.option_id);
  let extras = oldExtras;
  if (hasSelection || (rebase && priceId !== null)) {
    const price = (
      await db.run<{ id: string }>("SELECT id FROM price_lists WHERE shop_id=$1 AND superseded_at IS NULL FOR SHARE")
    ).rows[0];
    if (!price) return { invalid: "옵션" };
    const selections = (
      await db.run<Selection>(
        `SELECT id,option_group,name,price_list_id FROM price_options WHERE shop_id=$1 AND price_list_id = ANY($2::uuid[])
       UNION ALL SELECT id,'catalog',name,price_list_id FROM designs WHERE shop_id=$1 AND price_list_id = ANY($2::uuid[])`,
        [[price.id, priceId]],
      )
    ).rows;
    const choose = (group: Group, name: unknown) => {
      if (typeof name !== "string") return null;
      const matches = selections.filter(
        (row) => row.option_group === group && row.name === name && row.price_list_id === price.id,
      );
      return matches.length === 1 ? (matches[0]?.id ?? null) : null;
    };
    const previousName = (id: string | null) => selections.find((row) => row.id === id)?.name;
    const names = selectionKeys.slice(0, 4).map((key, i) => patch[key] ?? previousName(ids[i] ?? null));
    if (patch.design !== undefined && patch.design_option === undefined) names[2] = undefined;
    if (patch.design_option !== undefined && patch.design === undefined) names[3] = undefined;
    if (names[2] !== undefined && names[3] !== undefined) return { invalid: "옵션" };
    const groups = selectionGroups.slice(0, 4);
    ids = groups.map((group, i) => choose(group, names[i]));
    const extraNames = (patch.extras as readonly string[] | undefined) ?? oldExtras.map(previousName);
    const picked = extraNames.map((name) => choose("extra", name));
    if (names.some((name, i) => name !== undefined && ids[i] === null) || picked.some((id) => id === null))
      return { invalid: "옵션" };
    extras = picked.filter((id): id is string => id !== null).sort();
    priceId = price.id;
  }

  const previous = draft;
  const revisionIncrease = draft === undefined ? 0 : 1;
  if (draft === undefined) {
    await db.run("INSERT INTO order_drafts (shop_id,consultation_id,created_at,updated_at) VALUES ($1,$2,$3,$3)", [
      input.consultationId,
      input.now,
    ]);
    draft = await readConsultationDraft(db, input.consultationId);
  }
  if (draft === undefined) throw new Error("draft was not stored");
  const extrasChanged = priceId !== draft.price_list_id || JSON.stringify(oldExtras) !== JSON.stringify(extras);
  if (extrasChanged && oldExtras.length > 0)
    await db.run("DELETE FROM order_draft_extras WHERE shop_id=$1 AND draft_id=$2", [draft.id]);

  const optionalText = (value: unknown, previous: string | null) =>
    typeof value === "string" ? (value.trim() === "없음" ? "" : value) : previous;
  const values = [
    priceId,
    day,
    time,
    ...ids,
    optionalText(patch.lettering, draft.lettering),
    patch.colors ?? draft.colors,
    patch.design_notes ?? draft.design_notes,
    optionalText(patch.excluded_ingredients, draft.excluded_ingredients),
    patch.courier_pickup ?? draft.courier_pickup,
  ];
  await db.run(
    `UPDATE order_drafts SET price_list_id=$3,pickup_day=$4,pickup_time=$5,size_option_id=$6,flavor_option_id=$7,
       design_option_id=$8,design_id=$9,lettering=$10,colors=$11,design_notes=$12,excluded_ingredients=$13,
       courier_pickup=$14,revision=revision+$17::integer,updated_at=$15 WHERE shop_id=$1 AND id=$2
       AND ($16 OR (price_list_id,pickup_day,pickup_time,size_option_id,flavor_option_id,design_option_id,design_id,
       lettering,colors,design_notes,excluded_ingredients,courier_pickup) IS DISTINCT FROM
       ($3::uuid,$4::date,$5::time,$6::uuid,$7::uuid,$8::uuid,$9::uuid,$10::text,$11::text,$12::text,$13::text,$14::boolean))`,
    [draft.id, ...values, input.now, extrasChanged, revisionIncrease],
  );
  if (extrasChanged && extras.length > 0)
    await db.run(
      "INSERT INTO order_draft_extras (shop_id,draft_id,price_list_id,option_id) SELECT $1,$2,$3,x FROM unnest($4::uuid[]) x",
      [draft.id, priceId, extras],
    );
  const saved = await readConsultationDraft(db, input.consultationId);
  if (saved === undefined) return {};
  const content = (value: Draft | undefined) =>
    value === undefined
      ? [null, null, null, null, null, null, null, null, null, null, false]
      : [
          value.pickup_day,
          value.pickup_time,
          value.size_option_id,
          value.flavor_option_id,
          value.design_option_id,
          value.design_id,
          value.lettering,
          value.colors,
          value.design_notes,
          value.excluded_ingredients,
          value.courier_pickup,
        ];
  const changed =
    JSON.stringify(content(previous)) !== JSON.stringify(content(saved)) ||
    JSON.stringify(oldExtras) !== JSON.stringify(extras);
  return { draft: saved, changed };
}

export const ORDER_FIELD_LABELS = {
  pickup_day: "픽업 날짜",
  pickup_time: "픽업 시간",
  size: "크기",
  flavor: "맛",
  lettering: "문구(없으면 없음)",
  excluded_ingredients: "빼야 할 재료(없으면 없음)",
} as const;
export type OrderField = keyof typeof ORDER_FIELD_LABELS;

export function missingOrderFields(draft: Draft | undefined): OrderField[] {
  return [
    ...(draft?.pickup_day ? [] : (["pickup_day"] as const)),
    ...(draft?.pickup_time ? [] : (["pickup_time"] as const)),
    ...(draft?.size_option_id ? [] : (["size"] as const)),
    ...(draft?.flavor_option_id ? [] : (["flavor"] as const)),
    ...(draft?.lettering != null ? [] : (["lettering"] as const)),
    ...(draft?.excluded_ingredients != null ? [] : (["excluded_ingredients"] as const)),
  ];
}
