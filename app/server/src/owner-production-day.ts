/** API-051: 날짜별 제작 목록. 주문·현재 내용·사진·제작을 한 SELECT의 스냅샷에서 읽는다. */
import { calendarDate } from "./calendar-input";
import { ownerOrderScope } from "./owner-order-list";
import {
  ALLERGY_ANSWER_SQL,
  type ProductionRow,
  productionColumns,
  productionView,
  REFERENCE_PHOTO_LIMIT,
} from "./owner-production";
import { ApiError } from "./problem";
import type { AccessRequest } from "./routes";
import { toShopIso } from "./time";

const MAX_DAY_ITEMS = 100; // DEC-14, ProductionDay.items

interface DayRow extends Omit<ProductionRow, "production_id"> {
  readonly production_id: string | null;
  readonly order_id: string;
  readonly order_no: string;
  readonly customer_id: string;
  readonly status: "confirmed" | "received" | "no_pickup";
  readonly pickup_at: Date;
  readonly time_zone: string;
  readonly courier_pickup: boolean;
  readonly is_remake: boolean;
  readonly size: string | null;
  readonly flavor: string | null;
  readonly design_option: string | null;
  readonly design: string | null;
  readonly lettering: string | null;
  readonly colors: string | null;
  readonly design_notes: string | null;
  readonly extras: readonly string[];
  readonly allergy_answer: string | null;
  readonly allergy_consent: "agreed" | "declined" | "not_required";
  readonly excluded_ingredients: string | null;
  readonly reference_photo_count: number;
}

export async function getProductionDay(r: AccessRequest): Promise<Response> {
  const owner = ownerOrderScope(r);
  const day = calendarDate(r.req.param("day"), "path:day");
  const now = r.services.now();
  return r.read(async (db) => {
    const { rows } = await db.run<DayRow>(
      `SELECT o.id AS order_id,o.order_no,o.customer_id,o.status,o.pickup_at,s.time_zone,
        d.courier_pickup,(o.remake_of_order_id IS NOT NULL) AS is_remake,
        sz.name AS size,fl.name AS flavor,de.name AS design_option,cat.name AS design,
        d.lettering,d.colors,d.design_notes,
        coalesce((SELECT jsonb_agg(po.name ORDER BY po.position,po.id)
          FROM order_detail_extras ex JOIN price_options po ON po.shop_id=$1 AND po.id=ex.option_id AND po.price_list_id=ex.price_list_id
          WHERE ex.shop_id=$1 AND ex.order_detail_id=d.id),'[]'::jsonb) AS extras,
        ${ALLERGY_ANSWER_SQL} AS allergy_answer,d.allergy_consent,nullif(d.excluded_ingredients,'') AS excluded_ingredients,
        (SELECT least(count(rp.id),${REFERENCE_PHOTO_LIMIT})::int FROM reference_photos rp
          WHERE rp.shop_id=$1 AND rp.draft_id=coalesce(o.draft_id,root.draft_id)) AS reference_photo_count,
        ${productionColumns("$4")}
      FROM orders o JOIN shops s ON s.id=$1 AND s.owner_id=$2
      JOIN order_details d ON d.shop_id=$1 AND d.order_id=o.id AND d.version=o.version
      LEFT JOIN orders root ON root.shop_id=$1 AND root.id=o.remake_of_order_id AND root.personal_data_purged_at IS NULL
      LEFT JOIN price_options sz ON sz.shop_id=$1 AND sz.id=d.size_option_id AND sz.price_list_id=d.price_list_id
      LEFT JOIN price_options fl ON fl.shop_id=$1 AND fl.id=d.flavor_option_id AND fl.price_list_id=d.price_list_id
      LEFT JOIN price_options de ON de.shop_id=$1 AND de.id=d.design_option_id AND de.price_list_id=d.price_list_id
      LEFT JOIN designs cat ON cat.shop_id=$1 AND cat.id=d.design_id AND cat.price_list_id=d.price_list_id
      LEFT JOIN productions prod ON prod.shop_id=$1 AND prod.order_id=o.id
      WHERE o.shop_id=$1 AND o.status IN ('confirmed','received','no_pickup')
        AND o.personal_data_purged_at IS NULL AND (o.finished_at IS NULL OR o.finished_at>$4::timestamptz-interval '30 days')
        AND (o.pickup_at AT TIME ZONE s.time_zone)::date=$3::date
      ORDER BY o.pickup_at,o.order_no LIMIT $5`,
      [owner, day, now, MAX_DAY_ITEMS + 1],
    );
    // 필수 제작 행을 만들어 낸 것처럼 보이거나 주문을 조용히 누락하지 않는다.
    const complete = rows.map((row) => {
      if (row.production_id === null) {
        r.log("error", {
          event: "production_day_failed",
          traceId: r.traceId,
          code: "production_missing",
          itemId: row.order_id,
        });
        throw new ApiError("internal");
      }
      return { ...row, production_id: row.production_id };
    });
    if (complete.length > MAX_DAY_ITEMS) {
      // 한도를 넘는 날은 일부 주문만 성공으로 내보내지 않는다.
      r.log("error", { event: "production_day_failed", traceId: r.traceId, code: "production_day_over_limit" });
      throw new ApiError("internal");
    }
    const origin = new URL(r.req.url).origin;
    const sign = (key: string) => r.services.fileUrls().sign(key, origin, now);
    const items = await Promise.all(
      complete.map(async (row) => ({
        order: { orderId: row.order_id, orderNo: row.order_no },
        status: row.status,
        pickupAt: toShopIso(row.pickup_at, row.time_zone),
        courierPickup: row.courier_pickup,
        isRemake: row.is_remake,
        summary: {
          size: row.size,
          flavor: row.flavor,
          designOption: row.design_option,
          design: row.design,
          lettering: row.lettering,
          colors: row.colors,
          designNotes: row.design_notes,
          extras: row.extras,
          allergyAnswer: row.allergy_answer,
          allergyConsent: row.allergy_consent,
          excludedIngredients: row.excluded_ingredients,
          referencePhotoCount: row.reference_photo_count,
        },
        production: await productionView(row, row.time_zone, sign),
      })),
    );
    return { body: { day, items }, subjects: rows.map((row) => row.customer_id) };
  });
}
