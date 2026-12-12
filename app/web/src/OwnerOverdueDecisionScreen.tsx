import { useEffect, useRef, useState } from "react";
import { formatSeoulTime } from "./format-date";
import { InfoRows, orderStatusText, time } from "./OwnerOrderParts";
import { awaitingAmount, quoteText } from "./owner-order-detail-api";
import type { Order, OrderCommandResult } from "./owner-order-types";
import { money, orderHref } from "./owner-orders-api";
import { decideOverdueOrder, type OverdueDecisionInput, overdueChoices } from "./owner-overdue-decision-api";
import { PAYMENT_KINDS, PAYMENT_STATES } from "./owner-payments-api";
import { classify } from "./problems";
import {
  Banner,
  Button,
  CommandStatus,
  ConfirmDialog,
  ConfirmRequired,
  LoadFailure,
  OwnerLayout,
  Skeleton,
} from "./ui";
import { useCommand } from "./useCommand";
import { type OwnerOrderProps, useOwnerOrder } from "./useOwnerOrder";
import "./owner-order-detail.css";
import "./owner-overdue-decision.css";

type Decision = OverdueDecisionInput["decision"];
const labels = { wait: "결제 기한 연장", cancel: "주문 취소" } as const;
const doneText = (result: OrderCommandResult) =>
  result.paymentRequest === null
    ? "취소했어요. 손님에게 알렸어요"
    : awaitingAmount(result.paymentRequest)
      ? "결제 기한을 연장했어요. 손님이 새 금액을 확인하면 결제 안내가 가요"
      : "결제 기한을 연장했어요. 새 결제 안내를 보냈어요";
const dateText = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "long", day: "numeric" });
const expiryText = (v: string) => `${dateText.format(new Date(v))} ${formatSeoulTime(v)}`;

function Summary({ order, choices }: { order: Order; choices: ReturnType<typeof overdueChoices> }) {
  const p = choices.payment;
  const detail = order.details.find((d) => d.version === order.version);
  // 실행기의 실제 만료 기록 시각이 아니라 손님에게 적용됐던 기한을 보여 준다.
  const deadline = p && (choices.unresolved && !choices.lateClaim ? p.dueCapAt : p.dueAt);
  return (
    <>
      {p?.expiredAt && deadline ? (
        <Banner tone="warning">결제 기한 {expiryText(deadline)}에 지나 자리가 풀렸어요</Banner>
      ) : null}
      {choices.lateClaim ? (
        <Banner tone="warning">손님이 결제 기한 뒤에 입금했다고 알렸어요. 실제 입금 여부는 확인해야 해요</Banner>
      ) : choices.unresolved ? (
        <Banner tone="warning">손님이 입금했다고 알렸어요. 실제 입금 여부는 확인해야 해요</Banner>
      ) : null}
      <div className="overdue-columns">
        <section className="order-section">
          <h2>주문 {order.orderNo}</h2>
          <InfoRows
            rows={[
              ["픽업", time(order.pickupAt)],
              ["금액", money(order.amount)],
              ["손님", detail?.customerName],
            ]}
          />
        </section>
        <section className="order-section">
          <h2>그날 자리 · {dateText.format(new Date(order.pickupAt))}</h2>
          <strong>
            남은 자리 {order.day.remaining} / 하루 최대 {order.day.capacity}
          </strong>
          <InfoRows rows={[["잡힌 자리", order.day.held]]} />
        </section>
      </div>
      {p ? (
        <section className="order-section">
          <h2>결제 안내</h2>
          {choices.amountPending ? <Banner tone="warning">손님 확인 기다림</Banner> : null}
          <InfoRows
            rows={[
              ["종류", PAYMENT_KINDS[p.kind]],
              ["금액", money(p.amount)],
              ...(p.requestedQuote ? [["요청한 견적", quoteText(p.requestedQuote)] as [string, string]] : []),
              ["전해진 시각", p.deliveredAt ? time(p.deliveredAt) : "아직 못 전함"],
              ["결제 기한", time(p.dueAt)],
              ["결제 기한 상한", time(p.dueCapAt)],
              ["상태", PAYMENT_STATES[p.status]],
              ...(p.claimedAt ? [["확인 요청 시각", time(p.claimedAt)] as [string, string]] : []),
            ]}
          />
        </section>
      ) : null}
    </>
  );
}

export function OwnerOverdueDecisionScreen(props: OwnerOrderProps) {
  const id = props.orderId ?? "";
  const href = orderHref({ orderId: id });
  const read = useOwnerOrder(props, id, true);
  const order = read.order;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const choices = order ? overdueChoices(order, now) : null;
  const actions = useRef<HTMLDivElement>(null);
  const [notice, setNotice] = useState<OverdueDecisionInput | null>(null);
  const [sent, setSent] = useState<OverdueDecisionInput | null>(null);
  const [stale, setStale] = useState<{ code: string; message: string; sent: OverdueDecisionInput | null } | null>(null);
  const command = useCommand<OverdueDecisionInput, OrderCommandResult>((input, key) =>
    decideOverdueOrder(id, props.shopId, input, key),
  );
  const state = command.state;
  const failure = state.kind === "failed" ? state.failure : null;
  const fatal = failure?.status === 404 || failure?.status === 401 ? failure : null;
  const callbacks = useRef({ read: read.read, expired: props.onSessionExpired });
  callbacks.current = { read: read.read, expired: props.onSessionExpired };
  useEffect(() => {
    if (state.kind !== "failed") return;
    const f = state.failure;
    if (f.status === 401) callbacks.current.expired();
    else if (f.status === 409 && ["version_conflict", "already_decided", "invalid_state"].includes(f.code ?? "")) {
      setStale({ code: f.code ?? "", message: f.message, sent });
      void callbacks.current.read();
      command.reset();
    }
  }, [state, sent, command.reset]);

  const changed = sent !== null && order !== null && sent.baseRevision !== order.revision;
  const terminalStale = stale?.code === "already_decided";
  const staleText =
    order?.cancelKind === "no_payment" && stale?.code === "invalid_state"
      ? "이미 처리됐어요"
      : (stale?.message ?? (read.revisionChanged ? "그 사이 바뀌었어요. 지금 상태를 확인해 주세요" : null));
  const invalid =
    stale?.code === "invalid_state" && stale.sent?.baseRevision === order?.revision ? stale.sent?.decision : null;
  const waitAllowed = Boolean(choices?.wait && invalid !== "wait" && !terminalStale);
  const cancelAllowed = Boolean(choices?.cancel && invalid !== "cancel" && !terminalStale);
  const canDecide = (decision: Decision) => (decision === "wait" ? waitAllowed : cancelAllowed);
  // 재조회 뒤 바뀐 revision으로 옛 요청 본문을 다시 보내지 않는다.
  const obsolete = changed && state.kind !== "done" && state.kind !== "submitting" && state.kind !== "idle";
  useEffect(() => {
    if (obsolete) command.reset();
  }, [obsolete, command.reset]);
  const visibleNotice =
    notice && order && notice.baseRevision === order.revision && canDecide(notice.decision) ? notice : null;
  useEffect(() => {
    if (notice && !visibleNotice) setNotice(null);
  }, [notice, visibleNotice]);

  const pending = read.loading || command.busy || command.blocked || state.kind === "confirm";
  const done = state.kind === "done" && !read.loading && !read.failure && !fatal;
  const navigate = useRef(props.onNavigate);
  navigate.current = props.onNavigate;
  useEffect(() => {
    if (!done) return;
    const timer = setTimeout(() => navigate.current(href), 3000);
    return () => clearTimeout(timer);
  }, [done, href]);
  const loadFailure = read.failure
    ? classify(read.failure.status, read.failure.problem, read.failure.retryAfterSeconds)
    : fatal;
  const ready = order && choices && !loadFailure && !done;
  const retryPending = failure?.retry === "same" || failure?.retry === "new";
  const lock = pending || obsolete || Boolean(retryPending);
  const notification =
    visibleNotice?.decision === "cancel"
      ? `손님에게 주문 취소 안내가 가요. 취소한 주문은 되돌릴 수 없어요${choices?.unresolved ? ". 들어온 입금 대조는 남아요" : ""}`
      : choices?.amountPending
        ? "손님에게 새 금액 확인 카드가 먼저 가요. 확인하면 새 결제 안내가 가요"
        : choices?.unresolved
          ? "손님에게 새 결제 안내가 가요. 새 결제 안내로 확인 요청을 이어가요"
          : "손님에게 새 결제 안내가 가요";
  const serverConfirm = !read.loading && !obsolete && state.kind === "confirm" && waitAllowed ? state.items : null;
  // 확인하는 사이 픽업 시간이 지나거나 상태가 바뀌면 확인 창의 전송을 막는다.
  useEffect(() => {
    if (state.kind === "confirm" && !read.loading && !serverConfirm) command.cancelConfirm();
  }, [state.kind, read.loading, serverConfirm, command.cancelConfirm]);
  function prepare(decision: Decision) {
    if (order && !lock && canDecide(decision)) setNotice({ baseRevision: order.revision, decision });
  }
  function go(to: string) {
    if (!pending && !notice) props.onNavigate(to);
  }
  return (
    <OwnerLayout
      screen="SCR-023"
      title="결제 기한 지난 주문"
      back={href}
      shopName={read.blocked ? "" : props.shopName}
      busy={pending || Boolean(notice)}
      onNavigate={(to, e) => {
        e.preventDefault();
        go(to);
      }}
    >
      <section className="owner-orders owner-overdue-decision" aria-label="결제 기한 지난 주문">
        {read.loading ? (
          <>
            <Skeleton label="주문을 불러오고 있어요" rows={1} />
            <div className="overdue-columns">
              <section className="order-section">
                <h2>주문 요약</h2>
                <Skeleton rows={3} />
              </section>
              <section className="order-section">
                <h2>그날 자리</h2>
                <Skeleton rows={2} />
              </section>
            </div>
            <section className="order-section">
              <h2>결제 안내</h2>
              <Skeleton rows={6} />
            </section>
            <div className="overdue-actions">
              <Button kind="primary" disabled>
                결제 기한 연장
              </Button>
              <Button kind="danger" disabled>
                주문 취소
              </Button>
            </div>
          </>
        ) : loadFailure ? (
          <LoadFailure
            failure={loadFailure}
            onRetry={() => void read.read()}
            notFoundAction={
              <a
                className="order-link"
                href="/owner/orders"
                onClick={(e) => {
                  e.preventDefault();
                  go("/owner/orders");
                }}
              >
                주문 목록으로
              </a>
            }
          />
        ) : done ? (
          <CommandStatus
            state={state}
            done={doneText}
            doneActions={<Button onClick={() => props.onNavigate(href)}>주문 상세</Button>}
          />
        ) : ready ? (
          <>
            {staleText ? (
              <div role="status">
                <Banner tone="warning">{staleText}</Banner>
              </div>
            ) : null}
            {order.status !== "payment_overdue" || terminalStale ? (
              <section className="order-section">
                {!staleText ? (
                  <div role="status">
                    <Banner tone="warning">이미 처리됐어요</Banner>
                  </div>
                ) : null}
                <InfoRows
                  rows={[
                    ["주문번호", order.orderNo],
                    ["상태", orderStatusText(order)],
                    ["금액", money(order.amount)],
                  ]}
                />
                <a
                  className="order-link"
                  href={href}
                  onClick={(e) => {
                    e.preventDefault();
                    go(href);
                  }}
                >
                  주문 상세
                </a>
              </section>
            ) : (
              <>
                <Summary order={order} choices={choices} />
                {choices.pickupPassed ? <Banner tone="warning">연장할 수 없어요(픽업 일시 지남)</Banner> : null}
                {!waitAllowed && !cancelAllowed && !stale ? (
                  <Banner tone="warning">지금 상태에서는 할 수 없어요</Banner>
                ) : null}
                {!waitAllowed && !choices.pickupPassed && cancelAllowed && !stale ? (
                  <Banner tone="warning">지금 상태에서는 결제 기한을 연장할 수 없어요</Banner>
                ) : null}
                <div className="overdue-actions" ref={actions}>
                  {!obsolete && (command.busy || state.kind === "failed") ? (
                    <div className="overdue-feedback">
                      <CommandStatus state={state} disabled={pending} onRetry={command.retry} />
                      {command.busy ? <p role="status">처리하고 있어요. 잠시 뒤 다시 확인해 주세요</p> : null}
                    </div>
                  ) : null}
                  {waitAllowed ? (
                    <Button
                      data-decision="wait"
                      kind="primary"
                      disabled={lock && !(command.busy && sent?.decision === "wait")}
                      busy={command.busy && sent?.decision === "wait"}
                      onClick={() => prepare("wait")}
                    >
                      {labels.wait}
                    </Button>
                  ) : null}
                  {cancelAllowed ? (
                    <Button
                      kind="danger"
                      disabled={lock && !(command.busy && sent?.decision === "cancel")}
                      busy={command.busy && sent?.decision === "cancel"}
                      onClick={() => prepare("cancel")}
                    >
                      {labels.cancel}
                    </Button>
                  ) : null}
                  {!waitAllowed && !cancelAllowed ? <Button onClick={() => go(href)}>주문 상세</Button> : null}
                </div>
              </>
            )}
          </>
        ) : null}
        <ConfirmDialog
          open={visibleNotice !== null}
          title={visibleNotice?.decision === "cancel" ? "주문을 취소할까요?" : "결제 기한을 연장할까요?"}
          confirmLabel={visibleNotice?.decision === "cancel" ? "주문 취소하기" : "결제 기한 연장하기"}
          confirmDisabled={lock}
          onCancel={() => setNotice(null)}
          onConfirm={() => {
            if (visibleNotice && !lock) {
              setSent(visibleNotice);
              setStale(null);
              command.submit(visibleNotice);
              setNotice(null);
            }
          }}
        >
          {notification}
        </ConfirmDialog>
        <ConfirmRequired
          items={serverConfirm}
          confirmLabel={serverConfirm?.some((c) => c.kind === "overbooking") ? "추가로 받기" : "결제 기한 연장하기"}
          onConfirm={command.confirm}
          onCancel={() => {
            command.cancelConfirm();
            requestAnimationFrame(() =>
              actions.current?.querySelector<HTMLButtonElement>('button[data-decision="wait"]')?.focus(),
            );
          }}
        />
        {props.logoutFailure ? <LoadFailure failure={props.logoutFailure} onRetry={props.onLogout} /> : null}
        <Button disabled={pending || Boolean(notice)} onClick={props.onLogout}>
          로그아웃
        </Button>
      </section>
    </OwnerLayout>
  );
}
