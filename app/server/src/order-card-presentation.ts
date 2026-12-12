/** 서버의 현재 초안/견적만으로 주문 카드의 표시를 준비한다. 값을 고치거나 주문을 실행하지 않는다. */
import {
  type KakaoOrderCardState,
  kakaoOrderDescription,
  ORDER_REQUEST_CARD_LIMIT,
  ORDER_REQUEST_TITLE,
} from "./kakao-order-request-content";
import type { ShopDb } from "./shop-scope";

export const ORDER_SUMMARY_TOO_LONG =
  "주문 내용이 길어 카드에 전부 담기 어려워요. 대화 내용 참고 후 채널에서 사장님께 주문 확인을 요청해 주세요.";

export interface OrderCardQuote {
  readonly amount: number;
  readonly amountMax: number | null;
  readonly displayKind: "fixed" | "from" | "range";
  readonly orderKind: "standard" | "custom";
  readonly priceListId: string;
}
interface SummaryRow {
  pickup_day: string | null;
  pickup_time: string | null;
  courier_pickup: boolean;
  size_name: string | null;
  flavor_name: string | null;
  design_name: string | null;
  design_notes: string | null;
  lettering: string | null;
  colors: string | null;
  customer_name: string | null;
  customer_phone: string | null;
  allergy_consent: string | null;
  allergy_answer: string | null;
  excluded_ingredients: string | null;
  order_kind: string | null;
  time_zone: string;
  has_photos: boolean;
}
export interface OrderCardSummary {
  readonly timeZone: string;
  fingerprintFor(cardKey: string): Promise<string>;
  textFor(expiresAt: Date, state?: KakaoOrderCardState, afterAllergyDeclined?: boolean): string | null;
}
export function orderCardDeadline(text: string, timeZone: string, expiresAt: Date): string {
  const time = new Intl.DateTimeFormat("ko-KR", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(expiresAt);
  return `${text}\n${time}까지 눌러 주세요`;
}
export async function readPreparedOrderSummary(
  db: ShopDb,
  input: {
    readonly draftId: string;
    readonly consultationId: string;
    readonly quote: OrderCardQuote;
  },
): Promise<OrderCardSummary | null> {
  const row = (
    await db.run<SummaryRow>(
      `SELECT d.pickup_day::text,d.pickup_time::text,d.courier_pickup,d.design_notes,d.lettering,d.colors,
      d.customer_name,d.customer_phone,d.allergy_consent,d.allergy_answer,d.excluded_ingredients,d.order_kind,
      d.allergy_consent_version,d.allergy_consent_at,
      ARRAY(SELECT e.option_id FROM order_draft_extras e WHERE e.shop_id=$1 AND e.draft_id=d.id ORDER BY e.option_id) AS extra_ids,
      sz.name AS size_name,fl.name AS flavor_name,coalesce(de.name,ds.name) AS design_name,s.time_zone,
      EXISTS(SELECT 1 FROM reference_photos ph WHERE ph.shop_id=$1 AND ph.draft_id=d.id) AS has_photos
      FROM order_drafts d JOIN shops s ON s.id=$1
      LEFT JOIN price_options sz ON sz.shop_id=$1 AND sz.price_list_id=d.price_list_id AND sz.id=d.size_option_id
      LEFT JOIN price_options fl ON fl.shop_id=$1 AND fl.price_list_id=d.price_list_id AND fl.id=d.flavor_option_id
      LEFT JOIN price_options ds ON ds.shop_id=$1 AND ds.price_list_id=d.price_list_id AND ds.id=d.design_option_id
      LEFT JOIN designs de ON de.shop_id=$1 AND de.price_list_id=d.price_list_id AND de.id=d.design_id
      WHERE d.shop_id=$1 AND d.id=$2 AND d.consultation_id=$3 AND d.price_list_id=$4 AND d.status='active'`,
      [input.draftId, input.consultationId, input.quote.priceListId],
    )
  ).rows[0];
  if (
    !row?.pickup_day ||
    !row.pickup_time ||
    !row.size_name ||
    !row.flavor_name ||
    row.lettering === null ||
    !row.customer_name?.trim() ||
    !row.customer_phone ||
    !/^[0-9-]{8,14}$/.test(row.customer_phone) ||
    row.order_kind !== input.quote.orderKind ||
    !["agreed", "declined", "not_required"].includes(row.allergy_consent ?? "") ||
    (row.allergy_consent !== "declined" && !row.allergy_answer?.trim())
  )
    return null;
  const q = input.quote;
  if (
    !Number.isInteger(q.amount) ||
    q.amount < 1 ||
    q.amount > 10000000 ||
    (q.displayKind === "range" && (q.amountMax === null || q.amountMax < q.amount))
  )
    return null;
  const money =
    q.displayKind === "from"
      ? `${q.amount.toLocaleString("ko-KR")}원부터`
      : q.displayKind === "range"
        ? `${q.amount.toLocaleString("ko-KR")}~${q.amountMax?.toLocaleString("ko-KR")}원`
        : `${q.amount.toLocaleString("ko-KR")}원`;
  const pickupTime = row.pickup_time;
  const makeLines = (compactDesign: boolean, compactGuidance: boolean) => [
    `픽업 ${row.pickup_day} ${pickupTime.slice(0, 5)}${row.courier_pickup ? " · 퀵" : ""}`,
    `크기 ${row.size_name} · 맛 ${row.flavor_name}`,
    ...(compactDesign && row.design_notes && !row.design_name
      ? []
      : [`디자인 ${row.design_name || row.design_notes || (row.has_photos ? "참고 사진" : "미지정")}`]),
    ...(row.design_notes && compactDesign
      ? ["디자인 설명은 대화 내용 참고"]
      : row.design_name && row.design_notes
        ? [`디자인 설명 ${row.design_notes}`]
        : []),
    `문구 ${row.lettering || "없음"}`,
    `색 ${row.colors === null ? "미지정" : row.colors || "없음"}`,
    `주문자 ${row.customer_name} · ${row.customer_phone}`,
    row.allergy_consent === "declined" ? "알레르기 정보 동의 안 함" : `알레르기 ${row.allergy_answer}`,
    ...(row.excluded_ingredients ? [`빼야 할 재료 ${row.excluded_ingredients}`] : []),
    `금액 ${money} · ${q.orderKind === "standard" ? "기본 디자인" : "맞춤 주문"}`,
    ...(q.orderKind === "custom"
      ? [
          compactGuidance
            ? "사장님 금액 결정·수락 뒤 결제 안내 · 견적보다 높으면 먼저 확인해요"
            : "사장님이 보고 금액을 정해 수락한 뒤 결제 안내가 가요. 보신 금액보다 높으면 먼저 확인을 받아요",
        ]
      : []),
  ];
  return {
    timeZone: row.time_zone,
    async fingerprintFor(cardKey) {
      // 원문을 카드 payload/로그에 복제하지 않고 해당 카드에 묶인 비교값만 저장한다.
      const value = new TextEncoder().encode(JSON.stringify([cardKey, row, q]));
      return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", value)), (b) =>
        b.toString(16).padStart(2, "0"),
      ).join("");
    },
    textFor(expiresAt, state, afterAllergyDeclined) {
      const reserved = [
        ...ORDER_REQUEST_TITLE,
        ...kakaoOrderDescription(orderCardDeadline("", row.time_zone, expiresAt), state, afterAllergyDeclined),
      ].length;
      const budget = ORDER_REQUEST_CARD_LIMIT - reserved;
      // 필수 주문 정보는 그대로 유지한다. 긴 설명만 대화 원문 참고로 바꾸고 안내 문장은 의미를 보존해 줄인다.
      for (const [compactDesign, compactGuidance] of [
        [false, false],
        [true, false],
        [false, true],
        [true, true],
      ] as const) {
        const summary = makeLines(compactDesign, compactGuidance).join("\n");
        if ([...summary].length <= budget) return summary;
      }
      return null;
    },
  };
}
