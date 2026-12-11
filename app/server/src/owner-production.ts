/** API-045·051과 제작 표시 명령에서 함께 쓰는 제작 응답 계산. */
import { toShopIso } from "./time";

export const REFERENCE_PHOTO_LIMIT = 10;
export const ALLERGY_ANSWER_SQL = "CASE WHEN d.allergy_consent='declined' THEN NULL ELSE d.allergy_answer END";

interface CompletionPhotoRow {
  readonly storage_key: string;
  readonly consent: "consented" | "not_consented" | "withdrawn";
}

export interface ProductionRow {
  readonly production_id: string;
  readonly needs_custom_material: boolean;
  readonly custom_material_ordered_at: Date | null;
  readonly production_started_at: Date | null;
  readonly completed_at: Date | null;
  readonly changed_after_start: boolean;
  readonly handed_over_at: Date | null;
  readonly handover_kind: "pickup" | "courier" | null;
  readonly no_pickup_at: Date | null;
  readonly discarded_at: Date | null;
  readonly undoable_until: Date | null;
  readonly revision: string;
  readonly photo_rows: readonly CompletionPhotoRow[];
}

/**
 * 남아 있는 맞춤 재료·제작 시작·완성 표시 중 가장 늦은 기한. 정확히 5분에는 표시하지 않는다
 * (API-045 기존 규칙, production_undos의 <= 제약과는 다름). 취소·받음·미수령에는 표시 없음.
 * now는 바인딩 자리표만 받으며, 별칭 prod(제작)·o(주문)를 쓰는 읽기/명령 SQL에서 함께 사용한다.
 */
export function productionUndoableUntilSql(now: "$3" | "$4"): string {
  return `CASE WHEN o.status='confirmed' AND greatest(prod.custom_material_ordered_at,prod.production_started_at,prod.completed_at)+interval '5 minutes'>${now}
      THEN greatest(prod.custom_material_ordered_at,prod.production_started_at,prod.completed_at)+interval '5 minutes' ELSE NULL END`;
}

/** 제작 행이 쓰이거나 주문 내용이 바뀌면 revision이 달라진다. 주문 상태는 따로 확인한다. */
export function productionColumns(now: "$3" | "$4"): string {
  return `prod.id AS production_id,prod.needs_custom_material,prod.custom_material_ordered_at,prod.production_started_at,
    prod.completed_at,prod.changed_after_start,prod.handed_over_at,prod.handover_kind,prod.no_pickup_at,prod.discarded_at,
    public.production_revision(prod.xmin,o.version) AS revision,${productionUndoableUntilSql(now)} AS undoable_until,
    coalesce((SELECT jsonb_agg(jsonb_build_object('storage_key',cp.storage_key,'consent',
      CASE WHEN pc.withdrawn_at IS NOT NULL THEN 'withdrawn' WHEN pc.consented THEN 'consented' ELSE 'not_consented' END)
      ORDER BY cp.position,cp.id)
      FROM completion_photos cp LEFT JOIN photo_consents pc ON pc.shop_id=$1 AND pc.completion_photo_id=cp.id
      WHERE cp.shop_id=$1 AND cp.production_id=prod.id),'[]'::jsonb) AS photo_rows`;
}

/** 저장 위치는 내보내지 않는다. 서명에는 데이터베이스 호출이 없으며 각 사진을 계약 모양으로만 옮긴다. */
export async function productionView(row: ProductionRow, zone: string, sign: (key: string) => Promise<string>) {
  const iso = (at: Date | null) => (at === null ? null : toShopIso(at, zone));
  return {
    productionId: row.production_id,
    needsCustomMaterial: row.needs_custom_material,
    customMaterialOrderedAt: iso(row.custom_material_ordered_at),
    productionStartedAt: iso(row.production_started_at),
    completedAt: iso(row.completed_at),
    completionPhotos: await Promise.all(
      row.photo_rows.map(async (photo) => ({ url: await sign(photo.storage_key), consent: photo.consent })),
    ),
    changedAfterStart: row.changed_after_start,
    handedOverAt: iso(row.handed_over_at),
    handoverKind: row.handover_kind,
    noPickupAt: iso(row.no_pickup_at),
    discardedAt: iso(row.discarded_at),
    undoableUntil: iso(row.undoable_until),
    revision: row.revision,
  };
}
