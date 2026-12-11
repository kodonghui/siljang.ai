import { type ReactNode, useEffect, useState } from "react";
import { consultationPhotoExpiry } from "./ConsultationMessagesScreen";
import { formatKoreanDateTime } from "./format-date";
import { quoteText } from "./owner-order-detail-api";
import type { Order, OrderDetailsVersion, QuoteView } from "./owner-order-types";
import { money, ORDER_STATUS } from "./owner-orders-api";
import { Banner, Button } from "./ui";

export const orderStatusText = (o: Order) =>
  o.cancelKind === "no_answer"
    ? "답 없어 닫힘"
    : o.cancelKind === "no_payment"
      ? "결제 없어 취소됨"
      : o.cancelKind === "shop"
        ? "가게 사정으로 취소됨"
        : o.cancelKind === "customer"
          ? "손님이 취소함"
          : ORDER_STATUS[o.status];
export const time = (v: string | null) => (v ? formatKoreanDateTime(v) : "아직 없어요");
export function InfoRows({ rows }: { rows: readonly [string, ReactNode][] }) {
  return (
    <dl className="order-info">
      {rows.map(([label, value], index) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: 견적 항목 이름이 겹칠 수 있으며 순서대로 표시합니다.
        <div key={`${label}-${index}`}>
          <dt>{label}</dt>
          <dd>{value ?? "—"}</dd>
        </div>
      ))}
    </dl>
  );
}
export function OrderContent({
  detail,
  compare,
  privateContact = true,
}: {
  detail: OrderDetailsVersion;
  compare?: OrderDetailsVersion;
  privateContact?: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const values: [string, ReactNode, unknown, unknown][] = [
    ["픽업 일시", time(detail.pickupAt), detail.pickupAt, compare?.pickupAt],
    ["퀵", detail.courierPickup ? "퀵" : "방문 픽업", detail.courierPickup, compare?.courierPickup],
    ["크기", detail.size?.name, detail.size?.name, compare?.size?.name],
    ["맛", detail.flavor?.name, detail.flavor?.name, compare?.flavor?.name],
    [
      "디자인",
      [detail.designOption?.name, detail.design?.name].filter(Boolean).join(" · ") || null,
      [detail.designOption?.name, detail.design?.name].filter(Boolean).join(" · ") || null,
      [compare?.designOption?.name, compare?.design?.name].filter(Boolean).join(" · ") || null,
    ],
    [
      "추가 옵션",
      detail.extras.map((x) => x.name).join(", ") || "—",
      detail.extras.map((x) => x.name).join(","),
      compare?.extras.map((x) => x.name).join(","),
    ],
    ["문구", detail.lettering === null ? null : `“${detail.lettering}”`, detail.lettering, compare?.lettering],
    ["색", detail.colors, detail.colors, compare?.colors],
    [
      "알레르기",
      detail.allergyConsent === "declined" ? "동의 안 함(빼야 할 재료만 받음)" : (detail.allergyAnswer ?? "—"),
      detail.allergyConsent + detail.allergyAnswer,
      compare ? compare.allergyConsent + compare.allergyAnswer : undefined,
    ],
    ["뺄 재료", detail.excludedIngredients, detail.excludedIngredients, compare?.excludedIngredients],
    ["금액", money(detail.amount), detail.amount, compare?.amount],
    ["금액 변경 사유", detail.amountChangeReason, detail.amountChangeReason, compare?.amountChangeReason],
  ];
  if (privateContact)
    values.push(
      ["손님", detail.customerName, detail.customerName, compare?.customerName],
      ["연락처", detail.customerPhone, detail.customerPhone, compare?.customerPhone],
    );
  values.push([
    "도안 메모",
    detail.designNotes ? (
      <>
        <p className={expanded ? "" : "order-notes"}>{detail.designNotes}</p>
        {detail.designNotes.length > 40 || detail.designNotes.split("\n").length > 5 ? (
          <Button kind="secondary" onClick={() => setExpanded((v) => !v)}>
            {expanded ? "접기" : "더 보기"}
          </Button>
        ) : null}
      </>
    ) : null,
    detail.designNotes,
    compare?.designNotes,
  ]);
  return (
    <InfoRows
      rows={values.map(([label, value, a, b]) => [
        label,
        compare && a !== b ? <strong key={label}>{value ?? "—"}</strong> : value,
      ])}
    />
  );
}
export function QuoteSummary({ quote, day }: { quote: QuoteView | null; day: Order["day"] }) {
  return (
    <div className="order-quote">
      <h3>견적 계산값</h3>
      {quote ? (
        <>
          <strong>{quoteText(quote)}</strong>
          <InfoRows
            rows={[
              ...quote.basis.lines.map((x) => [x.name, money(x.amount)] as [string, string]),
              ...quote.basis.surcharges.map(
                (x) => [`${x.optionA} · ${x.optionB}`, money(x.amount)] as [string, string],
              ),
            ]}
          />
        </>
      ) : (
        <p>아직 없어요</p>
      )}
      {quote ? (
        <p>
          가격표 버전 {quote.priceListVersion} · {time(quote.validUntil)}까지 유효
        </p>
      ) : null}
      <h3>그날 자리</h3>
      <InfoRows
        rows={[
          ["하루 최대", day.capacity],
          ["잡힌 자리", day.held],
        ]}
      />
      <p>
        <strong>
          남은 자리 {day.remaining} / 하루 최대 {day.capacity}
        </strong>
      </p>
    </div>
  );
}
export function OrderPhotos({
  photos,
  at,
  onRefresh,
  label = "참고 사진",
}: {
  photos: readonly { url: string; consent?: string }[];
  at: number;
  onRefresh: () => void;
  label?: string;
}) {
  const [clock, setClock] = useState(Date.now);
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const expired = (url: string) => failed.has(url) || consultationPhotoExpiry(url, at) <= clock;
  const consent: Record<string, string> = { consented: "게시 동의", not_consented: "동의 안 함", withdrawn: "철회" };
  return (
    <div className="order-photos">
      <h3>{label}</h3>
      {photos.length ? (
        <>
          <div className="order-photo-grid">
            {photos.map((p, i) => (
              <figure key={p.url}>
                {expired(p.url) ? (
                  <div className="order-photo-placeholder">사진을 다시 불러와 주세요</div>
                ) : (
                  <img
                    src={p.url}
                    alt={`${label} ${i + 1}`}
                    referrerPolicy="no-referrer"
                    onError={() => setFailed((old) => new Set([...old, p.url]))}
                  />
                )}
                {p.consent ? <figcaption>{consent[p.consent]}</figcaption> : null}
              </figure>
            ))}
          </div>
          {photos.some((p) => expired(p.url)) ? (
            <Banner
              tone="warning"
              actions={
                <Button kind="warn" onClick={onRefresh}>
                  다시 불러오기
                </Button>
              }
            >
              사진 주소가 지났어요
            </Banner>
          ) : null}
        </>
      ) : (
        <p>{label} 없음</p>
      )}
    </div>
  );
}
