import { useCallback, useEffect, useRef, useState } from "react";
import { type ApiFailure, CONNECTION_FAILED } from "./api";
import { InfoRows, time } from "./OwnerOrderParts";
import type { OwnerPaymentsProps } from "./OwnerPaymentsScreen";
import { changeRequestHref } from "./owner-change-request-api";
import { awaitingAmount, quoteText } from "./owner-order-detail-api";
import type { PaymentRequest, ReconciliationInput } from "./owner-order-types";
import { money, orderHref } from "./owner-orders-api";
import {
  fetchPayment,
  hasArrivalTask,
  overdueHref,
  PAYMENT_KINDS,
  PAYMENT_LIST,
  PAYMENT_STATES,
  paymentRefundTarget,
  paymentVoidBlock,
  type ReconciliationView,
  reconcilePayment,
  reconciliationText,
  refundHref,
} from "./owner-payments-api";
import type { RefundTarget } from "./owner-refund-path";
import { classify } from "./problems";
import {
  Banner,
  Button,
  CommandStatus,
  ConfirmDialog,
  Field,
  fieldErrorsFor,
  LoadFailure,
  OwnerLayout,
  Skeleton,
  TextField,
} from "./ui";
import { useCommand } from "./useCommand";
import "./owner-order-detail.css";
import "./owner-payments.css";

type Decision = ReconciliationInput["result"];
const labels: Record<Decision, string> = {
  received: "입금됨",
  not_received: "미입금",
  mismatch: "금액 불일치",
  resolved: "대조 완료",
  arrived: "들어옴(금액)",
  void: "결제 확인 취소",
  close_change: "변경 닫기",
};
const confirms: Record<Decision, string> = {
  received: "입금됨으로 남기기",
  not_received: "미입금으로 남기기",
  mismatch: "금액 불일치로 남기기",
  resolved: "대조 완료로 남기기",
  arrived: "들어온 입금 남기기",
  void: "결제 확인 취소하기",
  close_change: "변경 닫기",
};
const notification = (action: Decision, p: PaymentRequest) => {
  if (action === "close_change") return "변경은 반영하지 않고 원래 주문대로 가요. 들어온 돈은 환불을 정할 일로 남겨요";
  if (action === "received" && p.kind === "difference" && awaitingAmount(p))
    return "입금됨을 누르면 손님이 새 금액에 동의한 것으로 남아요. 손님에게 변경 반영 안내가 가요";
  if (action === "received" || action === "resolved")
    return p.kind === "difference" ? "손님에게 변경 반영 안내가 가요" : "손님에게 주문 확정 안내가 가요";
  if (action === "mismatch") return "손님에게 보내신 금액이 안내와 달라 사장님이 연락드린다는 말이 가요";
  if (action === "void") return "손님에게 정정 안내가 가요";
  return "손님에게 별도의 안내는 가지 않아요";
};
function DepositorName({ name }: { name: string | null }) {
  const value = name ?? "—";
  const chars = [...value];
  // 긴 입금자 이름도 원래 문자는 그대로 두고 두 줄로 읽을 수 있는 명시적 줄바꿈 위치만 둔다.
  if (chars.length > 15 && !/\s/u.test(value)) {
    return (
      <span className="payment-depositor">
        {chars.slice(0, 15).join("")}
        <wbr />
        {chars.slice(15).join("")}
      </span>
    );
  }
  return <span className="payment-depositor">{value}</span>;
}
interface Seen {
  p: PaymentRequest;
  voidReason: string | null;
  arrivalTask: boolean;
  refundTarget: RefundTarget | null;
}
const fields = ["/mismatchAmount", "/arrivedAmount", "/voidReason", "/resolution"];
export function OwnerPaymentScreen(props: OwnerPaymentsProps) {
  const id = props.paymentRequestId ?? "";
  const blocked = Boolean(props.sessionChecking || props.sessionFailed || props.logoutPending);
  const live = useRef({ blocked, props });
  live.current = { blocked, props };
  const active = useRef<AbortController | null>(null);
  const [seen, setSeen] = useState<Seen | null>(null);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [opening, setOpening] = useState<Decision | null>(null);
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [resolution, setResolution] = useState<ReconciliationInput["resolution"]>();
  const [local, setLocal] = useState<string | undefined>();
  const [notice, setNotice] = useState<ReconciliationInput | null>(null);
  const [sent, setSent] = useState<ReconciliationInput | null>(null);
  const [changed, setChanged] = useState(false);
  const focus = useRef<HTMLHeadingElement>(null);
  const viewedRevision = useRef<string | null>(null);
  const form = useRef<HTMLElement>(null);
  const read = useCallback(async () => {
    if (live.current.blocked) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    const stale = () => controller.signal.aborted || live.current.blocked;
    setLoading(true);
    setFailure(null);
    try {
      const result = await fetchPayment(id, props.shopId, controller.signal);
      if (stale()) return;
      if (!result.ok) {
        setSeen(null);
        setFailure(result);
        if (result.status === 401) live.current.props.onSessionExpired();
        return;
      }
      const p = result.data;
      let voidReason: string | null = "결제 확인을 취소할 수 있는 상태인지 확인해 주세요";
      let arrivalTask = false;
      if (p.status === "paid") {
        const eligibility = await paymentVoidBlock(p, props.shopId, controller.signal);
        if (stale()) return;
        if (!eligibility.ok && eligibility.status === 401) {
          setSeen(null);
          setFailure(eligibility);
          live.current.props.onSessionExpired();
          return;
        }
        voidReason = eligibility.ok ? eligibility.data : "제작 상태를 확인하지 못했어요. 다시 불러와 주세요";
      }
      if (p.status === "closed" || p.status === "expired") {
        const task = await hasArrivalTask(p, props.shopId, controller.signal);
        if (stale()) return;
        if (!task.ok && task.status === 401) {
          setSeen(null);
          setFailure(task);
          live.current.props.onSessionExpired();
          return;
        }
        arrivalTask = task.ok && task.data;
      }
      const refund = await paymentRefundTarget(p, props.shopId, controller.signal);
      if (stale()) return;
      if (!refund.ok && refund.status === 401) {
        setSeen(null);
        setFailure(refund);
        live.current.props.onSessionExpired();
        return;
      }
      if (viewedRevision.current !== null && viewedRevision.current !== p.revision) {
        setChanged(true);
        setNotice(null);
      }
      viewedRevision.current = p.revision;
      setSeen({ p, voidReason, arrivalTask, refundTarget: refund.ok ? refund.data : null });
    } catch {
      if (!stale()) {
        setSeen(null);
        setFailure(CONNECTION_FAILED);
      }
    } finally {
      if (active.current === controller) active.current = null;
      if (!stale()) setLoading(false);
    }
  }, [id, props.shopId]);
  useEffect(() => {
    if (!blocked) void read();
    else {
      setLoading(true);
      setNotice(null);
    }
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [read, blocked]);
  const command = useCommand<ReconciliationInput, ReconciliationView>((input, key) =>
    live.current.blocked ? Promise.resolve(CONNECTION_FAILED) : reconcilePayment(id, props.shopId, input, key),
  );
  const state = command.state;
  const commandFailure = state.kind === "failed" ? state.failure : null;
  const staleFailure = commandFailure?.state === "stale";
  const missing = commandFailure?.outcome === "not_found";
  const login = commandFailure?.outcome === "login";
  useEffect(() => {
    if (blocked) return;
    if (login) {
      setSeen(null);
      live.current.props.onSessionExpired();
    }
    if (missing) setSeen(null);
    if (staleFailure) {
      setChanged(true);
      void read();
    }
  }, [blocked, login, missing, staleFailure, read]);
  useEffect(() => {
    if (state.kind === "done" || state.kind === "failed" || state.kind === "submitting") focus.current?.focus();
    if (state.kind === "done") viewedRevision.current = state.data.paymentRequest.revision;
  }, [state]);
  useEffect(() => {
    if (opening && !loading && !blocked) form.current?.querySelector<HTMLElement>("input,textarea,select")?.focus();
  }, [opening, loading, blocked]);
  const done = state.kind === "done" ? state.data : null;
  const p = (changed ? seen?.p : done?.paymentRequest) ?? seen?.p;
  const refundTarget = changed || !done ? seen?.refundTarget : done.refundTarget;
  useEffect(() => {
    if (
      !blocked &&
      !loading &&
      sent?.result === "not_received" &&
      seen?.p.status === "claimed" &&
      done?.paymentRequest.status === "expired" &&
      done.paymentRequest.kind !== "difference"
    )
      live.current.props.onNavigate(overdueHref(done.paymentRequest));
  }, [blocked, loading, sent, done, seen]);
  const busy = blocked || loading || command.busy || command.blocked;
  const safeToEdit =
    !busy &&
    !notice &&
    !done &&
    !missing &&
    !login &&
    !changed &&
    (!commandFailure || commandFailure.outcome === "field");
  // PR 387은 일반 열림 안내의 미입금 및 자리가 이미 풀린 안내의 입금됨을 받지 않는다.
  const capacity = p ? p.amount * 10 - (p.arrivedAmount ?? 0) : 0;
  const allowed: Decision[] = !p
    ? []
    : p.kind === "difference"
      ? p.status === "open"
        ? ["received", "mismatch"]
        : p.status === "claimed"
          ? ["received", "not_received", "mismatch"]
          : p.status === "mismatch"
            ? ["resolved", "close_change"]
            : p.status === "paid" || p.status === "closed" || p.status === "expired"
              ? [
                  ...(capacity > 0 ? ["arrived" as const] : []),
                  ...(p.status !== "paid" && seen?.arrivalTask && p.arrivedAmount === null
                    ? ["not_received" as const]
                    : []),
                ]
              : []
      : p.status === "open"
        ? ["received", "mismatch"]
        : p.status === "claimed"
          ? p.expiredAt
            ? ["not_received"]
            : ["received", "not_received", "mismatch"]
          : p.status === "mismatch"
            ? ["resolved"]
            : p.status === "paid"
              ? [...(capacity > 0 ? ["arrived" as const] : []), ...(seen?.voidReason === null ? ["void" as const] : [])]
              : p.status === "closed" || (p.status === "expired" && (seen?.arrivalTask || p.arrivedAmount !== null))
                ? [
                    ...(capacity > 0 ? ["arrived" as const] : []),
                    ...(seen?.arrivalTask && p.arrivedAmount === null ? ["not_received" as const] : []),
                  ]
                : [];
  const byField = fieldErrorsFor(commandFailure?.fieldErrors ?? [], fields).byField;
  const numeric = /^\d+$/.test(amount) ? Number(amount) : NaN;
  const resolutionAmount = p?.kind === "difference" ? p.arrivedAmount : p?.mismatchAmount;
  const inputError = (action: Decision) => {
    if (!p) return "다시 불러와 주세요";
    if (action === "mismatch" || action === "arrived") {
      const max = Math.min(100000000, p.amount * 10) - (action === "arrived" ? (p.arrivedAmount ?? 0) : 0);
      if (!Number.isSafeInteger(numeric) || numeric < 1 || numeric > max) return `1원~${money(max)}으로 넣어 주세요`;
      if (action === "mismatch" && numeric === p.amount) return "안내 금액과 다른 금액을 넣어 주세요";
    }
    if (action === "void" && (!reason.trim() || [...reason].length > 200)) return "사유를 1~200자로 넣어 주세요";
    if (
      action === "resolved" &&
      (!resolution ||
        resolutionAmount == null ||
        (resolution === "shortfall_paid" ? resolutionAmount >= p.amount : resolutionAmount <= p.amount))
    )
      return "들어온 금액에 맞는 대조 완료 사유를 골라 주세요";
    return undefined;
  };
  function edit() {
    setLocal(undefined);
    if (commandFailure?.outcome === "field") command.reset();
  }
  function prepare(action: Decision) {
    if (!p || !safeToEdit || !allowed.includes(action)) return;
    const error = inputError(action);
    setLocal(error);
    if (error) return;
    const input: ReconciliationInput = {
      baseRevision: p.revision,
      result: action,
      ...(action === "mismatch"
        ? { mismatchAmount: numeric }
        : action === "arrived"
          ? { arrivedAmount: numeric }
          : action === "void"
            ? { voidReason: reason.trim() }
            : action === "resolved"
              ? { resolution: resolution as NonNullable<ReconciliationInput["resolution"]> }
              : {}),
    };
    setNotice(input);
  }
  function choose(action: Decision) {
    if (!safeToEdit) return;
    edit();
    if (action === "received" || action === "not_received" || action === "close_change") prepare(action);
    else {
      setOpening(action);
      setAmount("");
      setReason("");
      setResolution(undefined);
    }
  }
  function resetDecision() {
    command.reset();
    setSent(null);
    setNotice(null);
    setChanged(false);
    setLocal(undefined);
  }
  function link(href: string, label: string) {
    return (
      <a
        className="order-link"
        href={href}
        onClick={(e) => {
          e.preventDefault();
          if (!busy) props.onNavigate(href);
        }}
        aria-disabled={busy || undefined}
      >
        {label}
      </a>
    );
  }
  const show = !blocked && !loading && !failure && !missing && !login && p;
  const activeField =
    opening === "mismatch"
      ? "/mismatchAmount"
      : opening === "arrived"
        ? "/arrivedAmount"
        : opening === "void"
          ? "/voidReason"
          : "/resolution";
  return (
    <OwnerLayout
      screen="SCR-029"
      title="입금 대조"
      back={PAYMENT_LIST}
      shopName={blocked ? "" : props.shopName}
      busy={busy || Boolean(notice)}
      onNavigate={(href, e) => {
        e.preventDefault();
        if (!busy && !notice) props.onNavigate(href);
      }}
    >
      <section className="owner-payments owner-orders" aria-label="입금 대조">
        <h2 tabIndex={-1} ref={focus} className="payment-heading">
          {show ? `결제 안내 · 주문 ${p.order.orderNo}` : "결제 안내"}
        </h2>
        {blocked || loading ? <Skeleton label="결제 안내를 불러오고 있어요" /> : null}
        {!blocked && failure ? (
          <LoadFailure
            failure={classify(failure.status, failure.problem, failure.retryAfterSeconds)}
            onRetry={() => void read()}
            notFoundAction={link(PAYMENT_LIST, "입금 대조 목록으로")}
          />
        ) : null}
        {!blocked && !loading ? (
          <>
            <CommandStatus
              state={state}
              disabled={busy}
              fields={opening ? [activeField] : []}
              onRetry={() => {
                if (!busy) command.retry();
              }}
              onReload={() => void read()}
              notFoundAction={link(PAYMENT_LIST, "입금 대조 목록으로")}
              done={(result) => (sent ? reconciliationText(sent.result, result) : "")}
            />
            {changed && !staleFailure ? (
              <Banner tone="warning">그 사이 바뀌었어요. 지금 상태를 확인해 주세요</Banner>
            ) : null}
          </>
        ) : null}
        {show ? (
          <>
            {commandFailure?.code === "slot_released" ||
            (p.status === "expired" && !seen?.arrivalTask && p.arrivedAmount === null) ||
            (p.status === "claimed" && p.expiredAt) ? (
              <Banner
                tone="warning"
                actions={p.kind === "difference" ? undefined : link(overdueHref(p), "결제 기한 지난 주문")}
              >
                {p.status === "expired" || p.expiredAt
                  ? "결제 기한이 지나 자리가 풀린 안내예요"
                  : "결제 기한 연장으로 자리를 다시 잡아 주세요"}
              </Banner>
            ) : null}
            {awaitingAmount(p) ? (
              <Banner tone="warning">
                손님 확인 기다림
                {p.requestedQuote ? ` · 요청한 견적 ${quoteText(p.requestedQuote)} → ${money(p.amount)}` : ""}
              </Banner>
            ) : null}
            {p.status === "mismatch" ? <Banner tone="warning">맞추는 중 · 결제 기한을 멈췄어요</Banner> : null}
            <div className="payment-amount">
              <span>안내 금액</span>
              <strong>{money(p.amount)}</strong>
            </div>
            <section className="order-section payment-info">
              <InfoRows
                rows={[
                  ["종류", PAYMENT_KINDS[p.kind]],
                  ["상태", PAYMENT_STATES[p.status]],
                  ["입금자", <DepositorName key="depositor" name={p.depositorName} />],
                  ["요청한 견적", p.requestedQuote ? quoteText(p.requestedQuote) : "—"],
                  [
                    "전해진 시각",
                    awaitingAmount(p) ? "손님 확인 기다림" : p.deliveredAt ? time(p.deliveredAt) : "아직 못 전함",
                  ],
                  ["결제 기한", time(p.dueAt)],
                  ["결제 기한 상한", time(p.dueCapAt)],
                  ["확인 요청", time(p.claimedAt)],
                  ...(p.claimRejectedAt
                    ? [["확인 요청을 지운 시각", time(p.claimRejectedAt)] as [string, string]]
                    : []),
                  ...(p.amountConfirmedAt ? [["새 금액 확인", time(p.amountConfirmedAt)] as [string, string]] : []),
                  ...(p.amountDeclinedAt ? [["새 금액 받지 않음", time(p.amountDeclinedAt)] as [string, string]] : []),
                  ...(p.mismatchAmount !== null
                    ? ([
                        ["들어온 금액", money(p.mismatchAmount)],
                        ["차이", money(p.mismatchAmount - p.amount)],
                      ] as [string, string][])
                    : []),
                  ...(p.arrivedAmount !== null
                    ? ([
                        ["들어온 금액 합", money(p.arrivedAmount)],
                        ["마지막으로 남긴 시각", time(p.arrivedAt)],
                      ] as [string, string][])
                    : []),
                  ...(p.paidAt ? [["입금됨 시각", time(p.paidAt)] as [string, string]] : []),
                  ...(p.closeReason
                    ? [
                        [
                          "닫힌 사유",
                          { superseded: "새 안내로 바뀜", order_cancelled: "주문 취소", change_closed: "변경 닫힘" }[
                            p.closeReason
                          ],
                        ] as [string, string],
                      ]
                    : []),
                  ...(done?.payment?.voidedAt
                    ? ([
                        ["취소 사유", done.payment.voidReason ?? "—"],
                        ["취소 시각", time(done.payment.voidedAt)],
                      ] as [string, string][])
                    : []),
                ]}
              />
            </section>
            {done && sent ? (
              <div className="payment-actions">
                {refundTarget ? link(refundHref(p, refundTarget), "환불 결정") : null}
                {done.appliedChangeId ? link(changeRequestHref(done.appliedChangeId), "변경 요청 보기") : null}
                {link(orderHref(p.order), "주문 상세")}
                <Button
                  kind="secondary"
                  onClick={() => {
                    resetDecision();
                    setOpening(p.status === "mismatch" ? "resolved" : null);
                    setAmount("");
                    setReason("");
                    setResolution(undefined);
                    void read();
                  }}
                >
                  {p.status === "mismatch" ? "대조 완료" : "다시 대조하기"}
                </Button>
              </div>
            ) : (
              <>
                {p.status === "open" || p.status === "claimed" ? (
                  <p className="payment-help">은행 앱에서 이 금액이 들어왔는지 확인해 주세요</p>
                ) : null}
                {refundTarget ? link(refundHref(p, refundTarget), "환불 결정") : null}
                {p.kind === "difference" || p.status === "mismatch"
                  ? link(
                      orderHref(p.order),
                      p.status === "mismatch" && p.kind !== "difference" ? "가게 사정 취소" : "주문 상세",
                    )
                  : null}
                {p.status === "paid" && seen?.voidReason && p.kind !== "difference" ? (
                  <Banner
                    tone="warning"
                    actions={
                      <Button disabled kind="secondary">
                        결제 확인 취소
                      </Button>
                    }
                  >
                    {seen.voidReason}
                  </Banner>
                ) : null}
                {(p.status === "paid" || p.status === "closed") && capacity <= 0 ? (
                  <Banner tone="warning">들어온 금액의 한도에 도달했어요</Banner>
                ) : null}
                {changed ? (
                  <div>
                    {sent ? (
                      <p>
                        이전에 넣은 값:{" "}
                        {sent.mismatchAmount !== undefined
                          ? money(sent.mismatchAmount)
                          : sent.arrivedAmount !== undefined
                            ? money(sent.arrivedAmount)
                            : (sent.voidReason ?? labels[sent.result])}
                      </p>
                    ) : null}
                    <Button kind="secondary" disabled={busy} onClick={resetDecision}>
                      지금 상태에서 다시 결정하기
                    </Button>
                  </div>
                ) : null}
                <div className="payment-actions" inert={busy || Boolean(notice)}>
                  {allowed.map((action) => (
                    <Button
                      key={action}
                      kind={action === "received" || action === "resolved" ? "primary" : "secondary"}
                      disabled={!safeToEdit}
                      onClick={() => choose(action)}
                    >
                      {command.busy && sent?.result === action ? "처리하고 있어요" : labels[action]}
                    </Button>
                  ))}
                </div>
                {opening && (allowed.includes(opening) || changed) ? (
                  <section className="order-section" aria-label={labels[opening]} ref={form}>
                    {opening === "mismatch" || opening === "arrived" ? (
                      <TextField
                        pointer={activeField}
                        label="들어온 금액"
                        inputMode="numeric"
                        value={amount}
                        disabled={!safeToEdit}
                        note={local}
                        errors={byField.get(activeField)}
                        onChange={(e) => {
                          edit();
                          setAmount(e.target.value);
                        }}
                      />
                    ) : null}
                    {opening === "void" ? (
                      <Field
                        pointer="/voidReason"
                        label="결제 확인 취소 사유"
                        note={local}
                        errors={byField.get("/voidReason")}
                      >
                        {(ids) => (
                          <textarea
                            {...ids}
                            rows={3}
                            maxLength={200}
                            disabled={!safeToEdit}
                            value={reason}
                            onChange={(e) => {
                              edit();
                              setReason(e.target.value);
                            }}
                          />
                        )}
                      </Field>
                    ) : null}
                    {opening === "resolved" ? (
                      <Field
                        pointer="/resolution"
                        label="대조 완료 사유"
                        note={local}
                        errors={byField.get("/resolution")}
                      >
                        {(ids) => (
                          <select
                            {...ids}
                            disabled={!safeToEdit}
                            value={resolution ?? ""}
                            onChange={(e) => {
                              edit();
                              setResolution(
                                e.target.value === "shortfall_paid" || e.target.value === "excess_returned"
                                  ? e.target.value
                                  : undefined,
                              );
                            }}
                          >
                            <option value="">골라 주세요</option>
                            <option
                              value="shortfall_paid"
                              disabled={resolutionAmount == null || resolutionAmount >= p.amount}
                            >
                              모자란 금액이 마저 들어옴
                            </option>
                            <option
                              value="excess_returned"
                              disabled={resolutionAmount == null || resolutionAmount <= p.amount}
                            >
                              더 들어온 금액을 반환함
                            </option>
                          </select>
                        )}
                      </Field>
                    ) : null}
                    <Button disabled={!safeToEdit || !allowed.includes(opening)} onClick={() => prepare(opening)}>
                      {confirms[opening]}
                    </Button>
                  </section>
                ) : null}
                {command.busy ? <p role="status">처리하고 있어요. 잠시 뒤 다시 확인해 주세요</p> : null}
              </>
            )}
            <ConfirmDialog
              open={Boolean(notice) && !blocked && !loading}
              title={
                notice
                  ? notice.result === "void"
                    ? "결제 확인을 취소할까요?"
                    : notice.result === "arrived"
                      ? "들어온 입금을 남길까요?"
                      : notice.result === "resolved"
                        ? "대조 완료로 남길까요?"
                        : notice.result === "mismatch"
                          ? "금액 불일치로 남길까요?"
                          : `${labels[notice.result]}으로 남길까요?`
                  : "확인해 주세요"
              }
              confirmLabel={notice ? confirms[notice.result] : "남기기"}
              confirmDisabled={busy || changed}
              fallbackFocus={focus}
              onCancel={() => setNotice(null)}
              onConfirm={() => {
                if (
                  notice &&
                  !busy &&
                  !changed &&
                  p.revision === notice.baseRevision &&
                  allowed.includes(notice.result) &&
                  command.submit(notice)
                ) {
                  setSent(notice);
                  setNotice(null);
                }
              }}
            >
              {notice ? (
                <>
                  <p>{notification(notice.result, p)}</p>
                  {notice.mismatchAmount !== undefined || notice.arrivedAmount !== undefined ? (
                    <p>들어온 금액 {money(notice.mismatchAmount ?? notice.arrivedAmount ?? 0)}</p>
                  ) : null}
                  {notice.voidReason ? <p>취소 사유: {notice.voidReason}</p> : null}
                </>
              ) : null}
            </ConfirmDialog>
          </>
        ) : null}
        {props.logoutFailure ? <LoadFailure failure={props.logoutFailure} onRetry={props.onLogout} /> : null}
        <Button kind="secondary" disabled={busy || Boolean(notice)} onClick={props.onLogout}>
          로그아웃
        </Button>
      </section>
    </OwnerLayout>
  );
}
