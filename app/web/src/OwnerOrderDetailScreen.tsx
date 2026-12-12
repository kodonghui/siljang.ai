import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import { CONNECTION_FAILED } from "./api";
import { isCalendarDate } from "./calendar-date";
import { InfoRows, OrderContent, OrderPhotos, orderStatusText, QuoteSummary, time } from "./OwnerOrderParts";
import { changeRequestHref } from "./owner-change-request-api";
import { issueReportHref } from "./owner-issue-report-api";
import { awaitingAmount, cancelOrderByShop, fetchOwnerOrder, quoteText } from "./owner-order-detail-api";
import type { Order, ShopCancelInput, ShopCancelResult } from "./owner-order-types";
import { money, ORDER_KIND, orderHref, PAYMENT_STATUS } from "./owner-orders-api";
import { type RefundTarget, refundDecisionHref, refundSendHref } from "./owner-refund-path";
import { listOpenRefundTasks, openRefundTargets, readRefundCalculation } from "./owner-refunds-api";
import { PICKUP_PATH, PRODUCTION_PATH, workDayHref } from "./owner-work-day";
import { classify } from "./problems";
import { Button, CommandStatus, ConfirmDialog, Field, fieldErrorsFor, LoadFailure, OwnerLayout, Skeleton } from "./ui";
import { useCommand } from "./useCommand";
import { type OwnerOrderProps, useOwnerOrder } from "./useOwnerOrder";
import "./owner-order-detail.css";

const SECTIONS = ["주문 내용", "결제", "제작", "변경·신고·환불"] as const;
function useDesktop() {
  const [wide, setWide] = useState(
    () => typeof window.matchMedia === "function" && window.matchMedia("(min-width: 1260px)").matches,
  );
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(min-width: 1260px)");
    const change = () => setWide(media.matches);
    media.addEventListener("change", change);
    change();
    return () => media.removeEventListener("change", change);
  }, []);
  return wide;
}
function DetailSection({
  wide,
  selected,
  index,
  id,
  children,
}: {
  wide: boolean;
  selected: number;
  index: number;
  id: string;
  children: ReactNode;
}) {
  return wide ? (
    <section
      className="order-section"
      role="tabpanel"
      id={`${id}-panel-${index}`}
      aria-labelledby={`${id}-tab-${index}`}
      hidden={selected !== index}
    >
      <h2>{SECTIONS[index]}</h2>
      {children}
    </section>
  ) : (
    <details open className="order-section">
      <summary>{SECTIONS[index]}</summary>
      {children}
    </details>
  );
}

function DetailSections({
  order,
  at,
  read,
  go,
}: {
  order: Order;
  at: number;
  read: () => void;
  go: (href: string) => void;
}) {
  const [version, setVersion] = useState(order.version);
  const [history, setHistory] = useState(false);
  const [tab, setTab] = useState(0);
  const wide = useDesktop();
  const sectionId = useId();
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
      {wide ? (
        <div role="tablist" aria-label="주문 상세 구역" className="order-detail-tabs">
          {SECTIONS.map((name, index) => (
            <Button
              key={name}
              role="tab"
              id={`${sectionId}-tab-${index}`}
              aria-selected={tab === index}
              aria-controls={`${sectionId}-panel-${index}`}
              tabIndex={tab === index ? 0 : -1}
              onClick={() => setTab(index)}
              onKeyDown={(event) => {
                if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
                event.preventDefault();
                const next =
                  event.key === "Home"
                    ? 0
                    : event.key === "End"
                      ? SECTIONS.length - 1
                      : (index + (event.key === "ArrowLeft" ? -1 : 1) + SECTIONS.length) % SECTIONS.length;
                setTab(next);
                document.getElementById(`${sectionId}-tab-${next}`)?.focus();
              }}
            >
              {name}
            </Button>
          ))}
        </div>
      ) : null}
      <DetailSection wide={wide} selected={tab} index={0} id={sectionId}>
        <InfoRows
          rows={[
            ["요청 시각", time(order.requestedAt)],
            ["수락 시각", time(order.acceptedAt)],
            ["확정 시각", time(order.confirmedAt)],
            ...(order.rejectedAt ? [["거절 시각", time(order.rejectedAt)] as [string, string]] : []),
            ...(order.rejectReason ? [["거절 사유", order.rejectReason] as [string, string]] : []),
            ...(order.cancelledAt ? [["취소·닫힌 시각", time(order.cancelledAt)] as [string, string]] : []),
            ...(order.cancelReason ? [["취소 사유", order.cancelReason] as [string, string]] : []),
          ]}
        />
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
      </DetailSection>
      <DetailSection wide={wide} selected={tab} index={1} id={sectionId}>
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
              <a
                className="order-link"
                href={`/owner/payment-requests/${p.paymentRequestId}`}
                onClick={(e) => {
                  e.preventDefault();
                  go(`/owner/payment-requests/${p.paymentRequestId}`);
                }}
              >
                입금 대조
              </a>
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
      </DetailSection>
      <DetailSection wide={wide} selected={tab} index={2} id={sectionId}>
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
      </DetailSection>
      <DetailSection wide={wide} selected={tab} index={3} id={sectionId}>
        <h3>변경 요청</h3>
        {order.changeRequests.length ? (
          order.changeRequests.map((p) => (
            <InfoRows
              key={p.changeRequestId}
              rows={[
                ["상태", changes[p.status]],
                ["버전", p.baseVersion],
                ["요청 시각", time(p.createdAt)],
                ...(p.status === "requested" || p.status === "awaiting_difference"
                  ? [
                      [
                        "변경 요청",
                        <a
                          key={p.changeRequestId}
                          className="ui-button ui-button--secondary"
                          href={changeRequestHref(p.changeRequestId)}
                          onClick={(e) => {
                            e.preventDefault();
                            go(changeRequestHref(p.changeRequestId));
                          }}
                        >
                          변경 요청 보기
                        </a>,
                      ] as [string, ReactNode],
                    ]
                  : []),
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
                [
                  "상세",
                  <a
                    className="ui-button ui-button--secondary"
                    key={p.issueReportId}
                    href={issueReportHref(p.issueReportId)}
                    onClick={(event) => {
                      event.preventDefault();
                      go(issueReportHref(p.issueReportId));
                    }}
                  >
                    문제 신고 보기
                  </a>,
                ],
              ]}
            />
          ))
        ) : (
          <p>아직 없어요</p>
        )}
        <h3>환불</h3>
        {order.refunds.length ? (
          order.refunds.map((p) => (
            <div className="order-subrecord" key={p.refundId}>
              <InfoRows
                rows={[
                  ["결정", refund[p.decision]],
                  ["금액", money(p.amount)],
                  ["결정 시각", time(p.decidedAt)],
                  ["송금 시각", time(p.sentAt)],
                ]}
              />
              {p.amount > 0 ? (
                <a
                  className="order-link"
                  href={refundSendHref(p.refundId)}
                  onClick={(e) => {
                    e.preventDefault();
                    go(refundSendHref(p.refundId));
                  }}
                >
                  {p.sentAt ? "환불 송금 기록" : "환불 보내기"}
                </a>
              ) : null}
            </div>
          ))
        ) : (
          <p>아직 없어요</p>
        )}
      </DetailSection>
    </>
  );
}
export function OwnerOrderDetailScreen(props: OwnerOrderProps) {
  const location = useLocation();
  const id = props.orderId ?? location.pathname.split("/")[3] ?? "";
  const read = useOwnerOrder(props, id);
  const expired = useRef(props.onSessionExpired);
  expired.current = props.onSessionExpired;
  const paused = useRef(read.blocked);
  paused.current = read.blocked;
  const [reason, setReason] = useState("");
  const [confirmRevision, setConfirmRevision] = useState<string | null>(null);
  const [confirmedAmount, setConfirmedAmount] = useState<number | null>(null);
  const [refundLinks, setRefundLinks] = useState<{ revision: string; targets: RefundTarget[] } | null>(null);
  const statusFocus = useRef<HTMLElement>(null);
  const cancelTrigger = useRef<HTMLButtonElement>(null);
  const command = useCommand<ShopCancelInput, ShopCancelResult>((input, key) =>
    paused.current ? Promise.resolve(CONNECTION_FAILED) : cancelOrderByShop(id, props.shopId, input, key),
  );
  const state = command.state;
  const acceptOrder = read.acceptOrder;
  useLayoutEffect(() => {
    if (state.kind === "done") acceptOrder(state.data.order);
  }, [state, acceptOrder]);
  const failure = state.kind === "failed" ? state.failure : null;
  const done = state.kind === "done" && !read.blocked ? state.data : null;
  const busy = read.loading || command.busy || command.blocked;
  const o =
    read.blocked || read.loading || read.failure || failure?.outcome === "not_found" || failure?.outcome === "login"
      ? null
      : read.order;
  const eligible = Boolean(o && ["requested", "awaiting_payment", "payment_overdue", "confirmed"].includes(o.status));
  const orderRevision = useRef(read.order?.revision);
  orderRevision.current = read.order?.revision;
  const fieldErrors = fieldErrorsFor(failure?.fieldErrors ?? [], ["/reason"]).byField;
  const activeTargets = o && refundLinks?.revision === o.revision ? refundLinks.targets : [];
  const shopRefund = activeTargets.find((target) => target.cause === "shop_cancel");
  const bannerTarget = done?.outcome === "done" && done.refundPreview !== null ? shopRefund : null;
  const visibleConfirm = confirmRevision !== null && o?.revision === confirmRevision && !busy && eligible;
  const canConfirm = visibleConfirm && reason.trim().length > 0 && [...reason].length <= 200 && !reason.includes("\0");
  useEffect(() => {
    setRefundLinks(null);
    if (!o) return;
    const controller = new AbortController();
    void openRefundTargets(o.orderId, props.shopId, controller.signal)
      .then((r) => {
        if (controller.signal.aborted) return;
        if (r.ok) setRefundLinks({ revision: o.revision, targets: r.data });
        else if (r.status === 401) expired.current();
      })
      .catch(() => {});
    return () => controller.abort();
  }, [o, props.shopId]);
  useEffect(() => {
    setConfirmedAmount(null);
    if (!visibleConfirm || !o) return;
    const controller = new AbortController();
    void Promise.all([
      readRefundCalculation(o.orderId, props.shopId, { cause: "shop_cancel" }, controller.signal),
      listOpenRefundTasks(props.shopId, controller.signal),
      o.remakeOf ? fetchOwnerOrder(o.remakeOf.orderId, props.shopId, controller.signal) : Promise.resolve(null),
    ])
      .then(([r, tasks, root]) => {
        if (controller.signal.aborted) return;
        if (
          (!r.ok && r.status === 401) ||
          (!tasks.ok && tasks.status === 401) ||
          (root && !root.ok && root.status === 401)
        ) {
          expired.current();
          return;
        }
        const original = root === null ? o : root.ok ? root.data : null;
        if (!r.ok || !tasks.ok || !original || original.refunds.length !== 0) return;
        const related = new Set([o.orderId, original.orderId]);
        const otherRefundTask = tasks.data.some(
          (task) => related.has(task.order?.orderId ?? "") || related.has(task.subject?.id ?? ""),
        );
        if (
          !otherRefundTask &&
          r.data.revision === o.revision &&
          r.data.order.orderId === original.orderId &&
          r.data.refundedAmount === 0 &&
          r.data.basis.excludedAmount === 0 &&
          r.data.receivedAmount === r.data.calculatedAmount &&
          r.data.receivedAmount > 0
        )
          setConfirmedAmount(r.data.receivedAmount);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [visibleConfirm, o, props.shopId]);
  useEffect(() => {
    if (read.blocked) setConfirmRevision(null);
  }, [read.blocked]);
  useEffect(() => {
    if (!failure || read.blocked) return;
    if (failure.status === 401) expired.current();
    else if (failure.state === "stale") {
      setConfirmRevision(null);
      void read.read();
    } else if (failure.code === "validation_failed" && orderRevision.current) setConfirmRevision(orderRevision.current);
  }, [failure, read.blocked, read.read]); // 실패 뒤 다시 읽은 주문으로 재결정한다. 사유는 버리지 않는다.
  useEffect(() => {
    if (state.kind === "done") {
      setReason("");
      setConfirmRevision(null);
    }
    if (state.kind === "done" || state.kind === "failed" || state.kind === "submitting") statusFocus.current?.focus();
  }, [state.kind]);
  const go = (href: string) => props.onNavigate(href);
  return (
    <OwnerLayout
      screen="SCR-021"
      title="주문 상세"
      back="/owner/orders"
      shopName={read.blocked ? "" : props.shopName}
      busy={busy || visibleConfirm}
      onNavigate={(href, e) => {
        e.preventDefault();
        if (!busy && !visibleConfirm) go(href);
      }}
    >
      <section className="owner-orders owner-order-detail" aria-label="주문 상세">
        {!read.blocked && state.kind !== "idle" ? (
          <section className="shop-cancel-status" aria-label="취소 상태" ref={statusFocus} tabIndex={-1}>
            {command.busy ? <p role="status">처리하고 있어요. 잠시 뒤 다시 확인해 주세요</p> : null}
            <CommandStatus
              state={state}
              fields={["/reason"]}
              disabled={busy || visibleConfirm}
              onRetry={command.retry}
              onReload={() => void read.read()}
              notFoundAction={<Button onClick={() => go("/owner/orders")}>주문 목록으로</Button>}
              done={(result) =>
                result.outcome === "unchanged"
                  ? "이미 가게 사정으로 취소된 주문이에요"
                  : bannerTarget
                    ? "취소했어요. 받은 금액의 환불을 정해 주세요"
                    : "취소했어요. 손님에게 안내를 전할게요"
              }
              doneActions={
                bannerTarget ? (
                  <Button kind="primary" onClick={() => go(refundDecisionHref(id, bannerTarget))}>
                    환불 결정
                  </Button>
                ) : undefined
              }
            />
          </section>
        ) : null}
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
          <div className="owner-order-detail-content" inert={busy || visibleConfirm}>
            <div className="order-section order-detail-heading">
              <h2>{o.orderNo}</h2>
              <p>{ORDER_KIND[o.kind]}</p>
              <dl className="order-summary-grid">
                <div>
                  <dt>상태</dt>
                  <dd>
                    <span className="order-status">{orderStatusText(o)}</span>
                  </dd>
                </div>
                <div>
                  <dt>픽업 일시</dt>
                  <dd>{time(o.pickupAt)}</dd>
                </div>
                <div>
                  <dt>금액</dt>
                  <dd>{money(o.amount)}</dd>
                </div>
                <div>
                  <dt>버전</dt>
                  <dd>{o.version}</dd>
                </div>
              </dl>
              {isCalendarDate(o.pickupDay) &&
              (o.status === "confirmed" || o.status === "received" || o.status === "no_pickup") ? (
                <div className="ui-actions">
                  {(o.status === "confirmed"
                    ? ([PRODUCTION_PATH, PICKUP_PATH] as const)
                    : ([PICKUP_PATH] as const)
                  ).map((path) => {
                    const href = workDayHref(path, o.pickupDay);
                    return (
                      <a
                        key={path}
                        href={href}
                        className="ui-button ui-button--secondary"
                        onClick={(e) => {
                          e.preventDefault();
                          go(href);
                        }}
                      >
                        {path === PRODUCTION_PATH ? "제작 목록 보기" : "픽업 목록 보기"}
                      </a>
                    );
                  })}
                </div>
              ) : null}
              {o.cancelledAt ? <p>닫힌 시각 {time(o.cancelledAt)}</p> : null}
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
              {o.kind === "custom" && o.status === "requested" ? (
                <Button kind="primary" onClick={() => go(`${orderHref(o)}/custom-decision`)}>
                  맞춤 주문 검토
                </Button>
              ) : null}
              {o.status === "payment_overdue" ? (
                <Button kind="primary" onClick={() => go(`${orderHref(o)}/overdue-decision`)}>
                  결제 기한 지난 주문
                </Button>
              ) : null}
              {activeTargets
                .filter((target) => target !== bannerTarget)
                .map((target) => (
                  <Button key={target.cause} kind="primary" onClick={() => go(refundDecisionHref(id, target))}>
                    {activeTargets.length === 1
                      ? "환불 정하기"
                      : {
                          customer_cancel: "손님 취소 환불 정하기",
                          shop_cancel: "가게 사정 취소 환불 정하기",
                          change_reduced: "감액 변경 환불 정하기",
                          paid_after_cancel: "취소 뒤 입금 환불 정하기",
                          over_received: "더 들어온 금액 환불 정하기",
                        }[target.cause]}
                  </Button>
                ))}
              <Button onClick={() => go(`/owner/consultations/${o.consultationId}`)}>상담 대화 보기</Button>
            </div>
            <DetailSections key={o.revision} order={o} at={read.at} read={() => void read.read()} go={go} />
            {eligible ? (
              <Button
                kind="danger"
                disabled={busy || Boolean(failure && failure.retry !== "none" && failure.outcome !== "field")}
                onClick={(event) => {
                  cancelTrigger.current = event.currentTarget;
                  setConfirmRevision(o.revision);
                }}
              >
                {command.busy ? "처리하고 있어요" : "가게 사정 취소"}
              </Button>
            ) : null}
          </div>
        ) : null}
        {props.logoutFailure ? <LoadFailure failure={props.logoutFailure} onRetry={props.onLogout} /> : null}
        <Button disabled={busy || visibleConfirm} onClick={props.onLogout}>
          로그아웃
        </Button>
        <ConfirmDialog
          open={visibleConfirm}
          title="가게 사정으로 취소할까요?"
          confirmLabel="취소하기"
          confirmDisabled={!canConfirm}
          fallbackFocus={cancelTrigger}
          onCancel={() => setConfirmRevision(null)}
          onConfirm={() => {
            if (!canConfirm || !confirmRevision) return;
            if (command.submit({ baseRevision: confirmRevision, reason })) setConfirmRevision(null);
          }}
        >
          <p>취소는 되돌릴 수 없어요.</p>
          <p>손님에게 가게 사정으로 취소되었다는 안내가 가요.</p>
          {confirmedAmount !== null ? <p>받은 금액 {money(confirmedAmount)}은 전액 환불 계산값으로 잡혀요.</p> : null}
          <p>환불은 따로 정해 주세요.</p>
          {failure?.code === "validation_failed" ? <p role="alert">입력한 내용을 확인해 주세요</p> : null}
          <Field pointer="/reason" label="사유" errors={fieldErrors.get("/reason")} help="취소 사유 1~200자">
            {(ids) => (
              <textarea
                {...ids}
                className="shop-cancel-reason"
                autoComplete="off"
                value={reason}
                maxLength={200}
                onChange={(e) => setReason(e.target.value)}
              />
            )}
          </Field>
        </ConfirmDialog>
      </section>
    </OwnerLayout>
  );
}
