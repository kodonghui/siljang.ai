import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router";
import { type ApiFailure, CONNECTION_FAILED } from "./api";
import { formatKoreanDateTime, formatSeoulTime } from "./format-date";
import { appendReviewRows } from "./operator-shops-query";
import { awaitingAmount, quoteText } from "./owner-order-detail-api";
import type { PaymentRequest, PaymentRequestList } from "./owner-order-types";
import { money } from "./owner-orders-api";
import {
  DEFAULT_PAYMENT_QUERY,
  fetchPaymentList,
  PAYMENT_KINDS,
  PAYMENT_LIST,
  PAYMENT_STATES,
  parsePaymentSearch,
  paymentHref,
  paymentListHref,
} from "./owner-payments-api";
import { classify } from "./problems";
import type { ShopLicenseProps } from "./ShopLicense";
import { Banner, Button, type ListColumn, ListView, LoadFailure, OwnerLayout, Skeleton } from "./ui";
import "./owner-payments.css";

export type OwnerPaymentsProps = ShopLicenseProps & { shopId: string; paymentRequestId?: string };
export function OwnerPaymentsScreen(props: OwnerPaymentsProps) {
  const { search } = useLocation();
  const query = useMemo(() => parsePaymentSearch(search), [search]);
  const [loaded, setLoaded] = useState<(PaymentRequestList & { key: string; at: number }) | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<{ result: ApiFailure; more: boolean } | null>(null);
  const [revision, setRevision] = useState(0);
  const [permission, setPermission] = useState(false);
  const blocked = Boolean(props.sessionChecking || props.sessionFailed || props.logoutPending);
  const key = `${props.shopId}/${search}`;
  const context = useRef({ key, blocked, props });
  context.current = { key, blocked, props };
  const active = useRef<AbortController | null>(null);
  const current = blocked || permission || loaded?.key !== key ? null : loaded;
  const read = useCallback(
    async (cursor: string | null, more: boolean) => {
      if (!query || active.current || context.current.blocked) return;
      const controller = new AbortController();
      active.current = controller;
      setLoading(true);
      setFailure(null);
      if (!more) setLoaded(null);
      const stale = () => controller.signal.aborted || context.current.key !== key || context.current.blocked;
      try {
        const result = await fetchPaymentList({ ...query, cursor }, props.shopId, controller.signal);
        if (stale()) return;
        if (result.ok) {
          setLoaded((old) => ({
            ...result.data,
            key,
            at: more && old?.key === key ? old.at : Date.now(),
            items:
              more && old?.key === key
                ? appendReviewRows(old.items, result.data.items, (p) => p.paymentRequestId)
                : result.data.items,
          }));
          setPermission(false);
        } else {
          setFailure({ result, more });
          if (result.status === 401 || (result.status === 404 && result.problem?.code === "shop_not_registered")) {
            setLoaded(null);
            setPermission(true);
            if (result.status === 401) context.current.props.onSessionExpired();
            else context.current.props.onRegisterShop();
          }
        }
      } catch {
        if (!stale()) setFailure({ result: CONNECTION_FAILED, more });
      } finally {
        if (active.current === controller) active.current = null;
        if (!stale()) setLoading(false);
      }
    },
    [query, key, props.shopId],
  );
  useEffect(() => {
    void revision;
    if (blocked) {
      setLoaded(null);
      setFailure(null);
      setLoading(true);
    } else if (query) void read(query.cursor, false);
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [blocked, query, read, revision]);
  const refresh = () => {
    if (query?.cursor) props.onNavigate(paymentListHref({ ...query, cursor: null }));
    else setRevision((n) => n + 1);
  };
  const first = () => {
    if (!search) refresh();
    else props.onNavigate(PAYMENT_LIST);
  };
  const busy = blocked || (query !== null && loading);
  const validation = !query || failure?.result.status === 422;
  const columns: ListColumn<PaymentRequest>[] = [
    {
      label: "주문번호",
      card: "title",
      cell: (p) => (
        <>
          {p.order.orderNo}
          <span className="ui-sr-only">
            {" "}
            · {PAYMENT_KINDS[p.kind]} · {formatKoreanDateTime(p.issuedAt)}
          </span>
        </>
      ),
    },
    { label: "종류", card: "meta", cell: (p) => PAYMENT_KINDS[p.kind] },
    { label: "금액", card: "foot", cell: (p) => money(p.amount) },
    { label: "입금자", card: "meta", cell: (p) => <span className="payment-name">{p.depositorName ?? "—"}</span> },
    {
      label: "결제 기한",
      card: "meta",
      cell: (p) => {
        const cap = p.status === "claimed" && Date.parse(p.dueAt) < (current?.at ?? 0);
        const remaining = Date.parse(cap ? p.dueCapAt : p.dueAt) - (current?.at ?? Date.now());
        return (
          <>
            {formatKoreanDateTime(p.dueAt)}
            {cap ? <span className="payment-cap">상한 {formatKoreanDateTime(p.dueCapAt)}</span> : null}
            {remaining > 0 && remaining <= 3600000 && ["open", "claimed"].includes(p.status) ? (
              <span className="payment-tag payment-tag--warning">곧 기한</span>
            ) : null}
          </>
        );
      },
    },
    { label: "상태", card: "tag", cell: (p) => <span className="payment-tag">{PAYMENT_STATES[p.status]}</span> },
    {
      label: "결제 안내",
      card: "body",
      cell: (p) => (
        <>
          {awaitingAmount(p) ? (
            <span className="payment-tag payment-tag--warning">손님 확인 기다림</span>
          ) : p.deliveredAt ? (
            formatKoreanDateTime(p.deliveredAt)
          ) : (
            "아직 못 전함"
          )}
          {p.requestedQuote ? <span> · 요청한 견적 {quoteText(p.requestedQuote)}</span> : null}
          {p.claimedAt ? <span> · 확인 요청 {formatKoreanDateTime(p.claimedAt)}</span> : null}
        </>
      ),
    },
  ];
  return (
    <OwnerLayout
      screen="SCR-028"
      title="입금 대조"
      shopName={blocked ? "" : props.shopName}
      busy={busy}
      onNavigate={(href, e) => {
        e.preventDefault();
        if (!busy) props.onNavigate(href);
      }}
    >
      <section className="owner-payments owner-orders" aria-label="입금 대조 목록">
        <nav className="payment-tabs" aria-label="결제 안내 상태">
          {(["claimed", "open", "mismatch", "expired", "all"] as const).map((status) => (
            <Button
              key={status}
              kind={query?.status === status ? "primary" : "secondary"}
              aria-pressed={query?.status === status}
              disabled={busy}
              onClick={() => props.onNavigate(paymentListHref({ ...DEFAULT_PAYMENT_QUERY, status }))}
            >
              {status === "all" ? "전체" : PAYMENT_STATES[status]}
            </Button>
          ))}
        </nav>
        {blocked || (loading && !current && query) ? <Skeleton label="결제 안내를 불러오고 있어요" /> : null}
        {permission && failure ? (
          <LoadFailure
            failure={classify(failure.result.status, failure.result.problem, failure.result.retryAfterSeconds)}
          />
        ) : null}
        {!blocked && !permission && current ? (
          <>
            <Banner
              tone="warning"
              actions={
                <Button kind="warn" disabled={busy} onClick={refresh}>
                  새로 고침
                </Button>
              }
            >
              {formatSeoulTime(current.at)} 기준이에요
            </Banner>
            <div inert={busy}>
              <ListView
                label="결제 안내 목록"
                rows={current.items}
                columns={columns}
                rowKey={(p) => p.paymentRequestId}
                href={paymentHref}
                onNavigate={(href, e) => {
                  e.preventDefault();
                  if (!busy) props.onNavigate(href);
                }}
                empty="대조할 결제 안내가 없어요"
              />
            </div>
            {current.nextCursor && !failure ? (
              <Button kind="secondary" disabled={busy} onClick={() => void read(current.nextCursor, true)}>
                {loading ? "불러오고 있어요" : "더 보기"}
              </Button>
            ) : null}
          </>
        ) : null}
        {!blocked && !permission && validation ? (
          <Banner
            tone="danger"
            actions={
              <Button kind="secondary" onClick={first}>
                처음부터 보기
              </Button>
            }
          >
            입력한 내용을 확인해 주세요
          </Banner>
        ) : !blocked && !permission && failure ? (
          <LoadFailure
            failure={classify(failure.result.status, failure.result.problem, failure.result.retryAfterSeconds)}
            onRetry={() =>
              void read(failure.more ? (current?.nextCursor ?? null) : (query?.cursor ?? null), failure.more)
            }
          />
        ) : null}
        {props.logoutFailure ? <LoadFailure failure={props.logoutFailure} onRetry={props.onLogout} /> : null}
        <Button kind="secondary" disabled={busy} onClick={props.onLogout}>
          로그아웃
        </Button>
      </section>
    </OwnerLayout>
  );
}
