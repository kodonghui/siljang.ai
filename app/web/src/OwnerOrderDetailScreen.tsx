import { useState } from "react";
import { useLocation } from "react-router";
import { InfoRows, OrderContent, OrderPhotos, orderStatusText, QuoteSummary, time } from "./OwnerOrderParts";
import { awaitingAmount, quoteText } from "./owner-order-detail-api";
import type { Order } from "./owner-order-types";
import { money, ORDER_KIND, orderHref, PAYMENT_STATUS } from "./owner-orders-api";
import { classify } from "./problems";
import { Button, LoadFailure, OwnerLayout, Skeleton } from "./ui";
import { type OwnerOrderProps, useOwnerOrder } from "./useOwnerOrder";
import "./owner-order-detail.css";

function DetailSections({ order, at, read }: { order: Order; at: number; read: () => void }) {
  const [version, setVersion] = useState(order.version);
  const [history, setHistory] = useState(false);
  const current = order.details.find((d) => d.version === order.version) ?? order.details[0];
  const selected = order.details.find((d) => d.version === version) ?? current;
  if (!current || !selected) return null;
  const paymentKinds = { first: "첫 결제", reissue: "결제 안내 다시 보냄", difference: "차액" };
  const changes = {
    requested: "요청",
    awaiting_difference: "차액 기다림",
    applied: "반영",
    rejected: "거절",
    closed_no_difference: "차액 없어 닫힘",
    closed_by_cancel: "취소되어 닫힘",
    closed_no_answer: "답 없어 닫힘",
  };
  const issue = { reported: "신고", decided: "결정", closed: "닫힘" };
  const refund = { full: "전액", partial: "일부", none: "환불 없음" };
  const production = order.production;
  return (
    <>
      <details open className="order-section">
        <summary>주문 내용</summary>
        {order.details.length > 1 ? <Button onClick={() => setHistory((v) => !v)}>이전 버전 보기</Button> : null}
        {history ? (
          <label className="order-version">
            주문 내용 버전
            <select
              aria-label="주문 내용 버전"
              value={selected.version}
              onChange={(e) => setVersion(Number(e.target.value))}
            >
              {order.details.map((d) => (
                <option key={d.version} value={d.version}>
                  {d.version} 버전 · {time(d.createdAt)}
                </option>
              ))}
            </select>
          </label>
        ) : null}
        <OrderContent
          key={selected.version}
          detail={selected}
          {...(selected.version !== current?.version ? { compare: current } : {})}
        />
        <OrderPhotos photos={order.referencePhotos} at={at} onRefresh={read} />
        <QuoteSummary quote={order.quote} day={order.day} />
      </details>
      <details open className="order-section">
        <summary>결제</summary>
        {!order.paymentRequests.length ? (
          <p>아직 없어요</p>
        ) : (
          order.paymentRequests.map((p) => (
            <div className="order-subrecord" key={p.paymentRequestId}>
              <InfoRows
                rows={[
                  ["종류", paymentKinds[p.kind]],
                  ["상태", PAYMENT_STATUS[p.status]],
                  ["금액", money(p.amount)],
                  ["요청한 견적", p.requestedQuote ? `${quoteText(p.requestedQuote)} → ${money(p.amount)}` : "—"],
                  [
                    "전해진 시각",
                    p.amountDeclinedAt
                      ? "손님이 취소함 · 새 금액을 받지 않음"
                      : awaitingAmount(p)
                        ? "손님 확인 기다림"
                        : p.deliveredAt
                          ? time(p.deliveredAt)
                          : "아직 못 전함",
                  ],
                  ["결제 기한", time(p.dueAt)],
                  ["결제 기한 상한", time(p.dueCapAt)],
                ]}
              />
            </div>
          ))
        )}
        <h3>확인된 결제</h3>
        {order.payments.length ? (
          order.payments.map((p) => (
            <InfoRows
              key={p.paymentId}
              rows={[
                ["금액", money(p.amount)],
                ["확인 시각", time(p.confirmedAt)],
                ["상태", p.voidedAt ? `무효 · ${time(p.voidedAt)}` : "확인됨"],
              ]}
            />
          ))
        ) : (
          <p>아직 없어요</p>
        )}
      </details>
      <details open className="order-section">
        <summary>제작</summary>
        {production ? (
          <>
            <InfoRows
              rows={[
                ["맞춤 재료 주문", time(production.customMaterialOrderedAt)],
                ["제작 시작", time(production.productionStartedAt)],
                ["완성", time(production.completedAt)],
                ["제작 뒤 변경", production.changedAfterStart ? "있음" : "없음"],
                ["전달", time(production.handedOverAt)],
              ]}
            />
            <OrderPhotos photos={production.completionPhotos} at={at} onRefresh={read} label="완성 사진" />
          </>
        ) : (
          <p>아직 없어요</p>
        )}
      </details>
      <details open className="order-section">
        <summary>변경·신고·환불</summary>
        <h3>변경 요청</h3>
        {order.changeRequests.length ? (
          order.changeRequests.map((p) => (
            <InfoRows
              key={p.changeRequestId}
              rows={[
                ["상태", changes[p.status]],
                ["버전", p.baseVersion],
                ["요청 시각", time(p.createdAt)],
              ]}
            />
          ))
        ) : (
          <p>아직 없어요</p>
        )}
        <h3>문제 신고</h3>
        {order.issueReports.length ? (
          order.issueReports.map((p) => (
            <InfoRows
              key={p.issueReportId}
              rows={[
                ["상태", issue[p.status]],
                ["신고 시각", time(p.reportedAt)],
                ["기한 경과", p.late ? "예" : "아니요"],
              ]}
            />
          ))
        ) : (
          <p>아직 없어요</p>
        )}
        <h3>환불</h3>
        {order.refunds.length ? (
          order.refunds.map((p) => (
            <InfoRows
              key={p.refundId}
              rows={[
                ["결정", refund[p.decision]],
                ["금액", money(p.amount)],
                ["결정 시각", time(p.decidedAt)],
                ["송금 시각", time(p.sentAt)],
              ]}
            />
          ))
        ) : (
          <p>아직 없어요</p>
        )}
      </details>
    </>
  );
}
export function OwnerOrderDetailScreen(props: OwnerOrderProps) {
  const location = useLocation();
  const id = props.orderId ?? location.pathname.split("/")[3] ?? "";
  const read = useOwnerOrder(props, id);
  const o = read.order;
  const go = (href: string) => props.onNavigate(href);
  return (
    <OwnerLayout
      screen="SCR-021"
      title="주문 상세"
      back="/owner/orders"
      shopName={read.blocked ? "" : props.shopName}
      busy={read.loading}
      onNavigate={(href, e) => {
        e.preventDefault();
        if (!read.loading) go(href);
      }}
    >
      <section className="owner-orders owner-order-detail" aria-label="주문 상세">
        {read.loading ? (
          <>
            <Skeleton rows={2} label="주문을 불러오고 있어요" />
            {["주문 내용", "결제", "제작", "변경·신고·환불"].map((title) => (
              <section key={title} className="order-section">
                <h2>{title}</h2>
                <Skeleton />
              </section>
            ))}
          </>
        ) : read.failure ? (
          <LoadFailure
            failure={classify(read.failure.status, read.failure.problem, read.failure.retryAfterSeconds)}
            onRetry={() => void read.read()}
            notFoundAction={<Button onClick={() => go("/owner/orders")}>주문 목록으로</Button>}
          />
        ) : o ? (
          <>
            <div className="order-section">
              <h2>{o.orderNo}</h2>
              <p>
                <span className="order-status">{orderStatusText(o)}</span> {ORDER_KIND[o.kind]}
              </p>
              <InfoRows
                rows={[
                  ["픽업 일시", time(o.pickupAt)],
                  ["금액", money(o.amount)],
                  ["버전", o.version],
                  ["요청 시각", time(o.requestedAt)],
                  ["수락 시각", time(o.acceptedAt)],
                  ["확정 시각", time(o.confirmedAt)],
                  ["거절 시각", time(o.rejectedAt)],
                  ["거절 사유", o.rejectReason],
                  ["취소·닫힌 시각", time(o.cancelledAt)],
                  ["취소 사유", o.cancelReason],
                ]}
              />
              {o.remakeOf ? (
                <p>
                  <strong>재제작</strong> ·{" "}
                  <a
                    className="order-link"
                    href={orderHref(o.remakeOf)}
                    onClick={(e) => {
                      e.preventDefault();
                      if (o.remakeOf) go(orderHref(o.remakeOf));
                    }}
                  >
                    원래 주문 {o.remakeOf.orderNo}
                  </a>
                </p>
              ) : null}
              <Button onClick={() => go(`/owner/consultations/${o.consultationId}`)}>상담 대화 보기</Button>
              {o.kind === "custom" && o.status === "requested" ? (
                <Button kind="primary" onClick={() => go(`${orderHref(o)}/custom-decision`)}>
                  맞춤 주문 검토
                </Button>
              ) : null}
            </div>
            <DetailSections key={o.revision} order={o} at={read.at} read={() => void read.read()} />
          </>
        ) : null}
        {props.logoutFailure ? <LoadFailure failure={props.logoutFailure} onRetry={props.onLogout} /> : null}
        <Button disabled={read.loading} onClick={props.onLogout}>
          로그아웃
        </Button>
      </section>
    </OwnerLayout>
  );
}
