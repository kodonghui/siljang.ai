import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router";
import { type ApiFailure, CONNECTION_FAILED } from "./api";
import { formatKoreanDateTime, formatSeoulTime } from "./format-date";
import { appendReviewRows } from "./operator-shops-query";
import {
  DEFAULT_ORDERS_QUERY,
  fetchOrders,
  money,
  ORDER_KIND,
  ORDER_STATUS,
  type OrderSummary,
  type OrdersPage,
  orderHref,
  ordersHref,
  parseOrdersSearch,
} from "./owner-orders-api";
import { classify } from "./problems";
import type { ShopLicenseProps } from "./ShopLicense";
import {
  Banner,
  Button,
  EmptyState,
  Field,
  fieldErrorsFor,
  type ListColumn,
  ListView,
  LoadFailure,
  OwnerLayout,
  Skeleton,
  TextField,
} from "./ui";
import "./owner-orders.css";

interface Props extends ShopLicenseProps {
  shopId: string;
}
export function OwnerOrdersScreen(props: Props) {
  const { search } = useLocation();
  const query = useMemo(() => parseOrdersSearch(search), [search]);
  const [draft, setDraft] = useState(query ?? DEFAULT_ORDERS_QUERY);
  const [filterOpen, setFilterOpen] = useState(false);
  const [loaded, setLoaded] = useState<(OrdersPage & { key: string; at: number }) | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<{ result: ApiFailure; more: boolean } | null>(null);
  const [revision, setRevision] = useState(0);
  const [expired, setExpired] = useState(false);
  const blocked = Boolean(props.sessionChecking || props.sessionFailed || props.logoutPending);
  const key = `${props.shopId}/${search}`;
  const identity = useRef({ key, blocked });
  identity.current = { key, blocked };
  const callbacks = useRef(props);
  callbacks.current = props;
  const request = useRef<AbortController | null>(null);
  const current = blocked || expired || loaded?.key !== key ? null : loaded;
  const read = useCallback(
    async (cursor: string | null, more: boolean) => {
      if (!query || request.current || identity.current.blocked) return;
      const controller = new AbortController();
      request.current = controller;
      setLoading(true);
      setFailure(null);
      if (!more) setLoaded(null);
      try {
        const result = await fetchOrders({ ...query, cursor }, props.shopId, controller.signal);
        if (controller.signal.aborted || identity.current.key !== key || identity.current.blocked) return;
        if (result.ok) {
          setLoaded((old) => ({
            ...result.data,
            key,
            at: more && old?.key === key ? old.at : Date.now(),
            items:
              more && old?.key === key
                ? appendReviewRows(old.items, result.data.items, (row) => row.orderId)
                : result.data.items,
          }));
          setExpired(false);
        } else if (result.status === 401 || (result.status === 404 && result.problem?.code === "shop_not_registered")) {
          setLoaded(null);
          setExpired(true);
          if (result.status === 401) callbacks.current.onSessionExpired();
          else callbacks.current.onRegisterShop();
        } else setFailure({ result, more });
      } catch {
        if (!controller.signal.aborted && identity.current.key === key && !identity.current.blocked)
          setFailure({ result: CONNECTION_FAILED, more });
      } finally {
        if (request.current === controller) request.current = null;
        if (!controller.signal.aborted && identity.current.key === key) setLoading(false);
      }
    },
    [query, key, props.shopId],
  );
  useEffect(() => {
    setDraft(query ?? DEFAULT_ORDERS_QUERY);
  }, [query]);
  useEffect(() => {
    void revision;
    if (blocked) {
      setLoaded(null);
      setFailure(null);
    } else if (query) void read(query.cursor, false);
    return () => {
      request.current?.abort();
      request.current = null;
    };
  }, [read, blocked, query, revision]);
  const busy = blocked || (query !== null && loading);
  const refresh = () => setRevision((n) => n + 1);
  const first = () => {
    const href = ordersHref({ ...(query?.cursor ? query : DEFAULT_ORDERS_QUERY), cursor: null });
    if (href === `/owner/orders${search}`) refresh();
    else props.onNavigate(href);
  };
  const validation = !query || failure?.result.status === 422;
  const errors = fieldErrorsFor(failure?.result.problem?.errors ?? [], [
    "query:status",
    "query:kind",
    "query:pickupFrom",
    "query:pickupTo",
  ]);
  const columns: ListColumn<OrderSummary>[] = [
    { label: "주문번호", card: "title", cell: (o) => o.orderNo },
    {
      label: "종류",
      card: "meta",
      cell: (o) => (
        <>
          {ORDER_KIND[o.kind]} {o.isRemake ? "· 재제작" : null}
        </>
      ),
    },
    { label: "상태", card: "tag", cell: (o) => <span className="order-status">{ORDER_STATUS[o.status]}</span> },
    {
      label: "픽업 일시",
      card: "meta",
      cell: (o) => (
        <>
          {formatKoreanDateTime(o.pickupAt)} {o.courierPickup ? "· 퀵" : null}
        </>
      ),
    },
    { label: "손님", card: "meta", cell: (o) => <span className="order-name">{o.customerName ?? "—"}</span> },
    { label: "금액", card: "foot", cell: (o) => money(o.amount) },
  ];
  if (current?.items.some((o) => o.status === "payment_overdue" || o.paymentNotice?.awaitingAmountConfirm))
    columns.push({
      label: "결제 안내",
      card: "body",
      cell: (o) =>
        o.paymentNotice && (o.status === "payment_overdue" || o.paymentNotice.awaitingAmountConfirm) ? (
          <>
            <span>
              {o.paymentNotice.awaitingAmountConfirm
                ? "손님 확인 기다림"
                : o.paymentNotice.deliveredAt
                  ? formatKoreanDateTime(o.paymentNotice.deliveredAt)
                  : "아직 못 전함"}
            </span>
            <br />
            결제 기한 {formatKoreanDateTime(o.paymentNotice.dueAt)}
          </>
        ) : null,
    });
  return (
    <OwnerLayout
      screen="SCR-020"
      title="주문 목록"
      shopName={blocked ? "" : props.shopName}
      busy={busy}
      onNavigate={(href, e) => {
        e.preventDefault();
        if (!busy) props.onNavigate(href);
      }}
    >
      <section className="owner-orders" aria-label="주문 목록">
        {expired ? (
          <Skeleton label="로그인과 가게 정보를 확인해 주세요" />
        ) : (
          <>
            <div className="order-filter-toggle">
              <Button
                kind="secondary"
                disabled={busy}
                aria-expanded={filterOpen}
                onClick={() => setFilterOpen((v) => !v)}
              >
                필터
              </Button>
            </div>
            <form
              className="order-filters"
              data-open={filterOpen || validation}
              onSubmit={(e) => {
                e.preventDefault();
                const href = ordersHref({ ...draft, cursor: null });
                if (href === `/owner/orders${search}`) refresh();
                else props.onNavigate(href);
              }}
            >
              <Field pointer="query:status" label="상태" errors={errors.byField.get("query:status")}>
                {(ids) => (
                  <select
                    {...ids}
                    disabled={busy}
                    value={draft.status}
                    onChange={(e) => setDraft({ ...draft, status: e.target.value })}
                  >
                    <option value="">전체</option>
                    {Object.entries(ORDER_STATUS).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <Field pointer="query:kind" label="종류" errors={errors.byField.get("query:kind")}>
                {(ids) => (
                  <select
                    {...ids}
                    disabled={busy}
                    value={draft.kind}
                    onChange={(e) => setDraft({ ...draft, kind: e.target.value })}
                  >
                    <option value="">전체</option>
                    {Object.entries(ORDER_KIND).map(([value, label]) => (
                      <option key={value} value={value}>
                        {label}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
              <TextField
                pointer="query:pickupFrom"
                label="픽업 날짜 시작"
                type="date"
                disabled={busy}
                value={draft.pickupFrom}
                errors={errors.byField.get("query:pickupFrom")}
                onChange={(e) => setDraft({ ...draft, pickupFrom: e.target.value })}
              />
              <TextField
                pointer="query:pickupTo"
                label="픽업 날짜 끝"
                type="date"
                disabled={busy}
                value={draft.pickupTo}
                errors={errors.byField.get("query:pickupTo")}
                onChange={(e) => setDraft({ ...draft, pickupTo: e.target.value })}
              />
              <Button type="submit" disabled={busy}>
                필터 적용
              </Button>
            </form>
            {current ? (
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
            ) : null}
            {current?.items.length ? (
              <div inert={busy}>
                <ListView
                  label="주문 목록"
                  rows={current.items}
                  columns={columns}
                  rowKey={(o) => o.orderId}
                  href={orderHref}
                  onNavigate={(href, e) => {
                    e.preventDefault();
                    if (!busy) props.onNavigate(href);
                  }}
                  empty="조건에 맞는 주문이 없어요"
                />
              </div>
            ) : current && !busy && !failure ? (
              <EmptyState
                actions={
                  <Button kind="secondary" onClick={() => (search ? props.onNavigate("/owner/orders") : refresh())}>
                    필터 지우기
                  </Button>
                }
              >
                조건에 맞는 주문이 없어요
              </EmptyState>
            ) : null}
            {busy ? <Skeleton label="주문을 불러오고 있어요" /> : null}
            {validation ? (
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
            ) : failure ? (
              <LoadFailure
                failure={classify(failure.result.status, failure.result.problem, failure.result.retryAfterSeconds)}
                disabled={busy}
                onRetry={() => (failure.more ? void read(current?.nextCursor ?? null, true) : refresh())}
              />
            ) : null}
            {current?.nextCursor && !failure ? (
              <Button kind="secondary" disabled={busy} onClick={() => void read(current.nextCursor, true)}>
                더 보기
              </Button>
            ) : null}
          </>
        )}
        {props.logoutFailure ? <LoadFailure failure={props.logoutFailure} onRetry={props.onLogout} /> : null}
        <Button kind="secondary" disabled={busy} onClick={props.onLogout}>
          로그아웃
        </Button>
      </section>
    </OwnerLayout>
  );
}
