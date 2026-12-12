import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import { type ApiFailure, type ApiResult, CONNECTION_FAILED } from "./api";
import { CopyValue } from "./CopyValue";
import { InfoRows, time } from "./OwnerOrderParts";
import { fetchOwnerOrder } from "./owner-order-detail-api";
import type {
  Refund,
  RefundBasis,
  RefundInput,
  RefundPreview,
  RefundResult,
  RefundSentInput,
} from "./owner-order-types";
import { money } from "./owner-orders-api";
import { parseRefundTarget, refundSendHref } from "./owner-refund-path";
import { decideRefund, markRefundSent, readRefund, readRefundPreview } from "./owner-refunds-api";
import { classify } from "./problems";
import type { ShopLicenseProps } from "./ShopLicense";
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
import "./owner-refunds.css";

type Props = ShopLicenseProps & { shopId: string; orderId?: string; refundId?: string };
type Method = RefundSentInput["method"];
const ordersHref = "/owner/orders";
const causes: Record<Refund["cause"], string> = {
  customer_cancel: "손님 취소",
  shop_cancel: "가게 사정 취소",
  change_reduced: "변경으로 금액 내려감",
  compensation: "보상",
  paid_after_cancel: "취소된 주문에 들어온 입금",
  over_received: "더 들어온 금액",
};
const methods: Record<Method, string> = { bank_transfer: "계좌 이체", card_cancel: "카드 결제 취소" };
const decisions: Record<Refund["decision"], string> = { full: "전액 환불", partial: "일부 환불", none: "환불 없음" };
const responsibility = "우리는 돈을 옮기지 않아요. 가게 계좌에서 보내 주세요";
const deferred = "손님이 채널 친구가 아니어서 안내는 다음 대화 때 전해요";
const decidedText = "환불을 정했어요. 가게 계좌에서 보낸 뒤 보냄을 눌러 주세요";
const staleText = "그 사이 바뀌었어요. 지금 상태를 확인해 주세요";
const decisionFields = ["/decision", "/amount", "/overrideReason"];
const accountFields = [
  "/method",
  "/refundAccount",
  "/refundAccount/bankName",
  "/refundAccount/accountNumber",
  "/refundAccount/holderName",
];

const blocked = (p: Props) => Boolean(p.sessionChecking || p.sessionFailed || p.logoutPending);
function useRead<T>(load: (signal: AbortSignal) => Promise<ApiResult<T>>, expired: () => void, paused: boolean) {
  const pausedRef = useRef(paused);
  pausedRef.current = paused;
  const active = useRef<AbortController | null>(null);
  const expiredRef = useRef(expired);
  expiredRef.current = expired;
  const [data, setData] = useState<T | null>(null);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const [loading, setLoading] = useState(true);
  const read = useCallback(async () => {
    if (pausedRef.current) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setLoading(true);
    setFailure(null);
    setData(null);
    try {
      const r = await load(controller.signal);
      if (controller.signal.aborted || pausedRef.current) return;
      if (r.ok) setData(r.data);
      else {
        setFailure(r);
        if (r.status === 401) expiredRef.current();
      }
    } catch {
      if (!controller.signal.aborted) setFailure(CONNECTION_FAILED);
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [load]);
  useEffect(() => {
    if (paused) {
      setData(null);
      setFailure(null);
      setLoading(true);
    } else void read();
    return () => active.current?.abort();
  }, [read, paused]);
  return { data: paused ? null : data, failure: paused ? null : failure, loading: paused || loading, read };
}
function Link({ href, props, children }: { href: string; props: Props; children: ReactNode }) {
  return (
    <a
      className="order-link"
      href={href}
      onClick={(e) => {
        e.preventDefault();
        props.onNavigate(href);
      }}
    >
      {children}
    </a>
  );
}
function Shell({
  props,
  send,
  busy,
  back,
  children,
}: {
  props: Props;
  send?: boolean;
  busy: boolean;
  back: string;
  children: ReactNode;
}) {
  const title = send ? "환불 송금" : "환불 결정";
  return (
    <OwnerLayout
      screen={send ? "SCR-026" : "SCR-025"}
      title={title}
      back={back}
      shopName={blocked(props) ? "" : props.shopName}
      busy={busy}
      onNavigate={(href, e) => {
        e.preventDefault();
        if (!busy) props.onNavigate(href);
      }}
    >
      <section className="owner-orders owner-refunds" aria-label={title}>
        {children}
      </section>
    </OwnerLayout>
  );
}
function Loading({ send = false }: { send?: boolean }) {
  return (
    <>
      <section className="order-section">
        <h2>{send ? "환불 금액" : "환불 계산값"}</h2>
        <Skeleton rows={1} label="환불을 불러오고 있어요" />
      </section>
      <section className="order-section">
        <h2>{send ? "손님 환불 계좌" : "계산 근거"}</h2>
        <Skeleton rows={5} />
      </section>
      <div className="refund-actions">
        <Button kind="primary" disabled>
          {send ? "보냄" : "환불 결정"}
        </Button>
      </div>
    </>
  );
}
function Basis({
  basis,
  cause,
  calculated,
  disabled = false,
}: {
  basis: RefundBasis;
  cause: Refund["cause"];
  calculated: number;
  disabled?: boolean;
}) {
  const titles = basis.clauseTitles;
  const pct = basis.tierRefundPct ?? basis.preProductionRefundPct;
  const base = Math.max(0, basis.receivedAmount - basis.excludedAmount);
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const clause = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const element = clause.current;
    if (!element || expanded) return;
    const measure = () => setOverflow(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null;
    observer?.observe(element);
    return () => observer?.disconnect();
  }, [expanded]);
  return (
    <section className="order-section refund-basis">
      <h2>계산 근거</h2>
      <InfoRows
        rows={[
          ["운영규정 버전", basis.operatingRulesVersion],
          [
            "조문",
            titles.length ? (
              <span key="clauses">
                <span ref={clause} className={!expanded ? "refund-clause-clamp" : undefined}>
                  {titles.join(", ")}
                </span>
                {expanded || overflow ? (
                  <Button disabled={disabled} aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
                    {expanded ? "접기" : "더 보기"}
                  </Button>
                ) : null}
              </span>
            ) : (
              "—"
            ),
          ],
          ["취소 시각", time(basis.cancelledAt)],
          ["맞춤 재료 주문 시각", time(basis.customMaterialOrderedAt)],
          ["제작 시작 시각", time(basis.productionStartedAt)],
          ["기준 픽업 일시", time(basis.pickupBasisAt)],
          ["단계별 환불 비율", basis.tierRefundPct === null ? "—" : `${basis.tierRefundPct}%`],
          ["제작 전 취소 비율", basis.preProductionRefundPct === null ? "—" : `${basis.preProductionRefundPct}%`],
          ["취소 수수료", money(basis.cancellationFeeKrw)],
          ["받은 금액", money(basis.receivedAmount)],
          ["바탕에서 뺀 금액", money(basis.excludedAmount)],
        ]}
      />
      {cause === "customer_cancel" && pct !== null ? (
        <p className="refund-formula">
          {basis.cancellationFeeKrw > base
            ? "수수료가 바탕보다 커서 0원"
            : `바탕 ${money(base)}에서 수수료 ${money(basis.cancellationFeeKrw)}을 먼저 빼고 × ${pct}% = ${money(calculated)}`}{" "}
          (원 미만 버림)
        </p>
      ) : null}
      {cause === "shop_cancel" ? <p>바탕 전액 {money(calculated)}</p> : null}
      {cause === "change_reduced" ? <p>내려간 금액 {money(calculated)}</p> : null}
      {cause === "over_received" || cause === "paid_after_cancel" ? (
        <p>
          그 결제 안내에서 결제로 확인하지 않은 몫 중 앞 환불이 셈한 {money(basis.excludedAmount)}을 빼고{" "}
          {money(calculated)}
        </p>
      ) : null}
    </section>
  );
}
function Amount({ preview }: { preview: RefundPreview }) {
  return (
    <section className="order-section">
      <h2>
        주문 {preview.order.orderNo} · {causes[preview.cause]}
      </h2>
      <strong className="refund-amount">환불 계산값 {money(preview.calculatedAmount)}</strong>
      {preview.basis.remakeOrder ? (
        <p>
          재제작 주문 {preview.basis.remakeOrder.orderNo}의 취소예요. 원래 주문 {preview.order.orderNo}의 받은 금액으로
          셈하고 원래 주문에 남아요
        </p>
      ) : null}
      <InfoRows
        rows={[
          ["받은 금액", money(preview.receivedAmount)],
          ["확인된 결제", money(preview.confirmedAmount)],
          ["그 밖의 들어온 금액", money(preview.unconfirmedAmount)],
          ["이미 정한 환불", money(preview.refundedAmount)],
          ["최소 금액", money(preview.minAmount)],
          ["최대 금액", money(preview.maxAmount)],
        ]}
      />
    </section>
  );
}
function loadFailure(failure: ApiFailure, props: Props, retry: () => void) {
  const f = classify(failure.status, failure.problem, failure.retryAfterSeconds);
  if (f.outcome === "field")
    return (
      <>
        <CommandStatus state={{ kind: "failed", failure: f, blockedUntil: null }} />
        {f.fieldErrors.some((e) => e.field === "/" && e.code === "out_of_range") ? (
          <p>금액이 커서 자동 계산할 수 없어요. 직접 처리해 주세요</p>
        ) : null}
      </>
    );
  return (
    <LoadFailure
      failure={f}
      onRetry={retry}
      onLogin={props.onSessionExpired}
      notFoundAction={
        <Link href={ordersHref} props={props}>
          주문 목록으로
        </Link>
      }
    />
  );
}
function Radio({
  name,
  value,
  checked,
  disabled,
  onChange,
  children,
}: {
  name: string;
  value: string;
  checked: boolean;
  disabled: boolean;
  onChange: () => void;
  children: ReactNode;
}) {
  return (
    <label className="refund-radio">
      <input type="radio" name={name} value={value} checked={checked} disabled={disabled} onChange={onChange} />
      <span>{children}</span>
    </label>
  );
}
export function OwnerRefundDecisionScreen(props: Props) {
  const paused = blocked(props);
  const livePaused = useRef(paused);
  livePaused.current = paused;
  const id = props.orderId ?? "";
  const search = useLocation().search;
  const load = useCallback(
    (signal: AbortSignal) => readRefundPreview(id, props.shopId, parseRefundTarget(search), signal),
    [id, props.shopId, search],
  );
  const r = useRead(load, props.onSessionExpired, paused);
  const view = r.data;
  const p = view?.preview ?? null;
  const orderHref = `${ordersHref}/${id}`;
  const [choice, setChoice] = useState<RefundInput["decision"] | null>(null);
  const [typedAmount, setTypedAmount] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [confirm, setConfirm] = useState<RefundInput | null>(null);
  const [stale, setStale] = useState<string | null>(null);
  const [existingId, setExistingId] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const existingRequest = useRef<AbortController | null>(null);
  const command = useCommand<RefundInput, RefundResult>((input, key) =>
    !livePaused.current && p ? decideRefund(id, props.shopId, input, key, p) : Promise.resolve(CONNECTION_FAILED),
  );
  const state = command.state;
  const failure = state.kind === "failed" ? state.failure : null;
  const done = state.kind === "done" ? state.data : null;
  const canRetry = failure && failure.retry !== "none" && failure.outcome !== "field";
  const busy = r.loading || command.busy || command.blocked;
  useEffect(() => () => existingRequest.current?.abort(), []);
  useEffect(() => {
    if (paused) {
      setConfirm(null);
      existingRequest.current?.abort();
      setExistingId(null);
    }
  }, [paused]);
  const viewedRevision = useRef<string | null>(null);
  useEffect(() => {
    if (!view?.stable) return;
    heading.current?.focus();
    if (viewedRevision.current !== null && viewedRevision.current !== view.revision)
      setStale((old) => (old === "already_decided" || old === "invalid_state" ? old : "version_conflict"));
    viewedRevision.current = view.revision;
  }, [view]);
  useEffect(() => {
    if (!failure || paused) return;
    if (failure.status === 401) props.onSessionExpired();
    else if (failure.state === "stale") {
      setStale(failure.code);
      if (failure.code === "already_decided") {
        const controller = new AbortController();
        existingRequest.current?.abort();
        existingRequest.current = controller;
        setExistingId(null);
        const duplicateId = failure.refundId;
        const rootId = p?.order.orderId;
        const target = view?.target;
        if (duplicateId && rootId && target)
          void (async () => {
            const root = await fetchOwnerOrder(rootId, props.shopId, controller.signal);
            if (controller.signal.aborted) return;
            if (root.ok) {
              const exact = root.data.refunds.filter(
                (f) =>
                  f.refundId === duplicateId &&
                  f.cause === target.cause &&
                  (target.cause === "customer_cancel" || target.cause === "shop_cancel"
                    ? f.cancelledOrderId === id
                    : true) &&
                  (!target.paymentRequestId || f.paymentRequestId === target.paymentRequestId) &&
                  (!target.changeRequestId || f.changeRequestId === target.changeRequestId),
              );
              if (exact.length === 1 && exact[0] && exact[0].amount > 0) setExistingId(duplicateId);
            } else if (root.status === 401) props.onSessionExpired();
          })().catch(() => {});
      } else void r.read();
      command.reset();
    }
  }, [failure, paused, props.onSessionExpired, props.shopId, id, r.read, command.reset, p, view]);
  useEffect(() => {
    if (state.kind === "done" || state.kind === "failed" || state.kind === "submitting") heading.current?.focus();
  }, [state.kind]);
  const navigate = useRef(props.onNavigate);
  navigate.current = props.onNavigate;
  useEffect(() => {
    if (paused || !done || done.refund.amount === 0) return;
    const timer = window.setTimeout(() => navigate.current(refundSendHref(done.refund.refundId)), 1500);
    return () => window.clearTimeout(timer);
  }, [done, paused]);
  const selected = choice ?? (p?.calculatedAmount === 0 ? "none" : "partial");
  const full = p && (p.cause === "paid_after_cancel" || p.cause === "over_received" ? p.calculatedAmount : p.maxAmount);
  const partial = typedAmount ?? String(p?.calculatedAmount ?? "");
  const amount =
    selected === "full" ? (full ?? 0) : selected === "none" ? 0 : /^\d+$/.test(partial) ? Number(partial) : NaN;
  const reasonRequired = Boolean(
    p && Number.isFinite(amount) && amount !== p.calculatedAmount && amount > p.calculatedAmount,
  );
  const validSelection =
    p &&
    ((selected === "none" && p.calculatedAmount === 0) ||
      (selected === "partial" && amount > 0) ||
      (selected === "full" && p.cause !== "change_reduced" && (full ?? 0) > 0));
  const valid = Boolean(
    view?.stable &&
      p &&
      p.receivedAmount > 0 &&
      validSelection &&
      Number.isInteger(amount) &&
      amount >= p.minAmount &&
      amount <= p.maxAmount &&
      (!reasonRequired || (reason.trim().length > 0 && [...reason.trim()].length <= 200)),
  );
  const editable =
    !busy &&
    !confirm &&
    !done &&
    !canRetry &&
    !["already_decided", "invalid_state"].includes(stale ?? "") &&
    view?.stable;
  const errors = fieldErrorsFor(failure?.fieldErrors ?? [], decisionFields).byField;
  const missing = failure?.status === 404 || failure?.status === 401;
  const terminal = stale === "already_decided" || stale === "invalid_state";
  function edit() {
    if (!command.busy) command.reset();
  }
  if (paused)
    return (
      <Shell props={props} busy back={ordersHref}>
        <Loading />
      </Shell>
    );
  const resultText = (d: RefundResult) =>
    d.refund.amount === 0
      ? "환불 없이 취소를 남겼어요"
      : decidedText + (d.customerNotice === "deferred" ? ` · ${deferred}` : "");
  return (
    <Shell props={props} busy={busy || !!confirm} back={orderHref}>
      <h2 className="refund-heading" ref={heading} tabIndex={-1}>
        환불 결정
      </h2>
      {stale ? (
        <Banner
          tone="warning"
          actions={
            terminal ? (
              <Link props={props} href={existingId ? refundSendHref(existingId) : orderHref}>
                {existingId ? "환불 송금" : "주문 상세"}
              </Link>
            ) : undefined
          }
        >
          {stale === "already_decided"
            ? "이미 처리됐어요"
            : stale === "invalid_state"
              ? "지금 상태에서는 할 수 없어요"
              : staleText}
        </Banner>
      ) : null}
      {!r.loading && view && !view.stable ? (
        <Banner tone="warning" actions={<Button onClick={() => void r.read()}>다시 불러오기</Button>}>
          {staleText}
        </Banner>
      ) : null}
      {r.loading ? <Loading /> : r.failure ? loadFailure(r.failure, props, () => void r.read()) : null}
      {command.busy ? <p role="status">처리하고 있어요. 잠시 뒤 다시 확인해 주세요</p> : null}
      <CommandStatus
        state={state}
        fields={decisionFields}
        done={resultText}
        onRetry={command.retry}
        doneActions={
          done ? (
            <Link props={props} href={done.refund.amount > 0 ? refundSendHref(done.refund.refundId) : orderHref}>
              {done.refund.amount > 0 ? "환불 송금" : "주문 상세"}
            </Link>
          ) : undefined
        }
        notFoundAction={
          <Link props={props} href={ordersHref}>
            주문 목록으로
          </Link>
        }
      />
      {!r.loading && !r.failure && !missing && !terminal && !done && !p ? (
        <Banner
          tone="warning"
          actions={
            <Link props={props} href={orderHref}>
              주문 상세
            </Link>
          }
        >
          지금 상태에서는 할 수 없어요
        </Banner>
      ) : null}
      {!r.loading && !r.failure && !missing && !done && p && (
        <>
          <Amount preview={p} />
          <Basis basis={p.basis} cause={p.cause} calculated={p.calculatedAmount} disabled={busy || !!confirm} />
          {!terminal && p.receivedAmount === 0 ? (
            <Banner
              tone="warning"
              actions={
                <Link props={props} href={orderHref}>
                  주문 상세
                </Link>
              }
            >
              지금 상태에서는 할 수 없어요
            </Banner>
          ) : null}
          {!terminal && p.receivedAmount > 0 ? (
            <>
              <section className="order-section">
                <h2>{p.cause === "change_reduced" ? "차액 돌려주기" : "환불 결정"}</h2>
                <fieldset className="refund-options" disabled={!editable}>
                  <legend className="ui-sr-only">환불 방법</legend>
                  {p.cause !== "change_reduced" && (full ?? 0) > 0 ? (
                    <Radio
                      name="decision"
                      value="full"
                      checked={selected === "full"}
                      disabled={!editable}
                      onChange={() => {
                        edit();
                        setChoice("full");
                      }}
                    >
                      전액 환불 · {money(full ?? 0)}
                    </Radio>
                  ) : null}
                  {p.maxAmount > 0 ? (
                    <Radio
                      name="decision"
                      value="partial"
                      checked={selected === "partial"}
                      disabled={!editable}
                      onChange={() => {
                        edit();
                        setChoice("partial");
                      }}
                    >
                      {p.cause === "change_reduced" ? "차액 돌려주기" : "일부 환불"}
                    </Radio>
                  ) : null}
                  {p.calculatedAmount === 0 ? (
                    <Radio
                      name="decision"
                      value="none"
                      checked={selected === "none"}
                      disabled={!editable}
                      onChange={() => {
                        edit();
                        setChoice("none");
                      }}
                    >
                      환불 없음
                    </Radio>
                  ) : null}
                </fieldset>
                {errors.get("/decision")?.length ? <p role="alert">입력한 내용을 확인해 주세요</p> : null}
                {selected === "partial" ? (
                  <TextField
                    pointer="/amount"
                    label={p.cause === "change_reduced" ? "차액 돌려주기 금액" : "일부 환불 금액"}
                    inputMode="numeric"
                    autoComplete="off"
                    maxLength={9}
                    value={partial}
                    errors={errors.get("/amount")}
                    note={
                      !Number.isInteger(amount) || amount <= 0 || amount < p.minAmount || amount > p.maxAmount
                        ? "입력한 내용을 확인해 주세요"
                        : undefined
                    }
                    help={`${money(p.minAmount)}부터 ${money(p.maxAmount)}까지`}
                    disabled={!editable}
                    onChange={(e) => {
                      edit();
                      setTypedAmount(e.target.value);
                    }}
                  />
                ) : null}
                {selected !== "partial" && errors.get("/amount")?.length ? (
                  <p role="alert">
                    입력한 내용을 확인해 주세요 · {money(p.minAmount)}부터 {money(p.maxAmount)}까지
                  </p>
                ) : null}
                {reasonRequired || reason.length > 0 ? (
                  <Field
                    pointer="/overrideReason"
                    label="사유"
                    errors={errors.get("/overrideReason")}
                    help="계산값과 다르게 정한 사유 1~200자"
                  >
                    {(ids) => (
                      <textarea
                        {...ids}
                        className="refund-textarea"
                        value={reason}
                        maxLength={200}
                        disabled={!editable}
                        autoComplete="off"
                        onChange={(e) => {
                          edit();
                          setReason(e.target.value);
                        }}
                      />
                    )}
                  </Field>
                ) : null}
                <p>{responsibility}</p>
              </section>
              <div className="refund-actions">
                <Button
                  kind="primary"
                  busy={command.busy}
                  disabled={!command.busy && (!editable || !valid)}
                  onClick={() => {
                    if (!valid || !editable || !view.target) return;
                    setConfirm({
                      ...view.target,
                      baseRevision: view.revision,
                      decision: selected,
                      amount,
                      ...(reasonRequired ? { overrideReason: reason.trim() } : {}),
                    });
                  }}
                >
                  환불 결정
                </Button>
              </div>
            </>
          ) : null}
        </>
      )}
      <ConfirmDialog
        open={!!confirm}
        title="환불 결정"
        confirmLabel="환불 결정"
        fallbackFocus={heading}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          if (!confirm || busy) return;
          command.submit(confirm);
          setConfirm(null);
        }}
      >
        <p>정한 금액 {money(confirm?.amount ?? 0)}</p>
        <p>손님에게 환불 금액 안내가 가요</p>
        <p>{responsibility}</p>
      </ConfirmDialog>
    </Shell>
  );
}
export function OwnerRefundSentScreen(props: Props) {
  const location = useLocation();
  // 같은 가게의 세션 확인 중엔 입력을 메모리에만 보존하고 표시하지 않는다.
  // OwnerArea는 가게·경로가 바뀌면 key를 바꾸므로 이전 화면의 메모리도 버린다.
  const paused = blocked(props);
  const livePaused = useRef(paused);
  livePaused.current = paused;
  const id = props.refundId ?? "";
  const load = useCallback((signal: AbortSignal) => readRefund(id, props.shopId, signal), [id, props.shopId]);
  const r = useRead(load, props.onSessionExpired, paused);
  const refund = r.data;
  const [method, setMethod] = useState<Method | null>(null);
  const [manual, setManual] = useState(false);
  const [bank, setBank] = useState("");
  const [account, setAccount] = useState("");
  const [holder, setHolder] = useState("");
  const [confirm, setConfirm] = useState<RefundSentInput | null>(null);
  const [stale, setStale] = useState<string | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const manualPanel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (manual && method === "bank_transfer" && !paused) manualPanel.current?.querySelector("input")?.focus();
  }, [manual, method, paused]);
  const command = useCommand<RefundSentInput, RefundResult>((input, key) =>
    !livePaused.current && refund
      ? markRefundSent(id, props.shopId, input, key, refund)
      : Promise.resolve(CONNECTION_FAILED),
  );
  const state = command.state;
  const failure = state.kind === "failed" ? state.failure : null;
  const done = state.kind === "done" ? state.data : null;
  const canRetry = failure && failure.retry !== "none" && failure.outcome !== "field";
  const busy = r.loading || command.busy || command.blocked;
  const viewedRevision = useRef<string | null>(null);
  useEffect(() => {
    if (paused) setConfirm(null);
  }, [paused]);
  useEffect(() => {
    if (!refund) return;
    heading.current?.focus();
    if (viewedRevision.current !== null && viewedRevision.current !== refund.revision)
      setStale((old) => (old === "invalid_state" ? old : "version_conflict"));
    viewedRevision.current = refund.revision;
  }, [refund]);
  useEffect(() => {
    if (paused) return;
    if (failure?.status === 401) props.onSessionExpired();
    else if (failure?.state === "stale") {
      setStale(failure.code);
      void r.read();
      command.reset();
    }
  }, [failure, paused, props.onSessionExpired, r.read, command.reset]);
  useEffect(() => {
    if (state.kind === "done" || state.kind === "failed" || state.kind === "submitting") heading.current?.focus();
    if (state.kind === "done") {
      setBank("");
      setAccount("");
      setHolder("");
      setManual(false);
    }
  }, [state.kind]);
  const data = done?.refund ?? refund;
  const accountPresent = Boolean(refund?.refundAccount?.accountNumber);
  const accountComplete = accountPresent && Boolean(refund?.refundAccount?.bankName && refund.refundAccount.holderName);
  const useManual = manual && method === "bank_transfer";
  const digits = account.replace(/-/g, "");
  const manualValid =
    bank.trim().length > 0 &&
    [...bank.trim()].length <= 30 &&
    holder.trim().length > 0 &&
    [...holder.trim()].length <= 30 &&
    /^[0-9-]+$/.test(account) &&
    digits.length >= 10 &&
    digits.length <= 16 &&
    account.length <= 40;
  const terminal = stale === "invalid_state";
  const editable = !busy && !confirm && !done && !canRetry && !terminal && !data?.sentAt;
  const valid = !!method && (method === "card_cancel" || (useManual ? manualValid : !!accountPresent));
  const errors = fieldErrorsFor(failure?.fieldErrors ?? [], accountFields).byField;
  const edit = () => command.reset();
  if (paused)
    return (
      <Shell props={props} busy send back={ordersHref}>
        <Loading send />
      </Shell>
    );
  const resultText = (d: RefundResult) =>
    d.outcome === "unchanged"
      ? "이미 보냄으로 남긴 환불이에요"
      : `보냄을 남겼어요. 손님에게 환불 안내를 보냈어요${d.customerNotice === "deferred" ? ` · ${deferred}` : ""}`;
  return (
    <Shell props={props} busy={busy || !!confirm} send back={data ? `${ordersHref}/${data.order.orderId}` : ordersHref}>
      <h2 className="refund-heading" ref={heading} tabIndex={-1}>
        환불 송금
      </h2>
      {location.state?.compensationRefundId === id && data?.cause === "compensation" ? (
        <div role="status">
          <Banner tone="success">{data.decision === "full" ? "전액 환불을 정했어요" : "일부 환불을 정했어요"}</Banner>
        </div>
      ) : null}
      {stale ? <Banner tone="warning">{terminal ? "지금 상태에서는 할 수 없어요" : staleText}</Banner> : null}
      {r.loading ? <Loading send /> : r.failure ? loadFailure(r.failure, props, () => void r.read()) : null}
      {command.busy ? <p role="status">처리하고 있어요. 잠시 뒤 다시 확인해 주세요</p> : null}
      <CommandStatus
        state={state}
        fields={accountFields}
        done={resultText}
        onRetry={command.retry}
        notFoundAction={
          <Link props={props} href={ordersHref}>
            주문 목록으로
          </Link>
        }
      />
      {!r.loading && !r.failure && failure?.status !== 404 && failure?.status !== 401 && data ? (
        <>
          <section className="order-section">
            <h2>
              주문 {data.order.orderNo} · {causes[data.cause]}
            </h2>
            <strong className="refund-amount">환불 금액 {money(data.amount)}</strong>
            <InfoRows
              rows={[
                ["결정", decisions[data.decision]],
                ["계산값", money(data.calculatedAmount)],
                ["정한 시각", time(data.decidedAt)],
                ...(refund?.overrideReason ? [["사유", refund.overrideReason] as [string, string]] : []),
                ...(data.sentAt
                  ? ([
                      ["보낸 시각", time(data.sentAt)],
                      ["보낸 방법", data.method ? methods[data.method] : "—"],
                    ] as [string, string][])
                  : []),
              ]}
            />
          </section>
          <details className="order-section refund-basis-details" inert={busy || !!confirm}>
            <summary>계산 근거</summary>
            <Basis
              basis={data.basis}
              cause={data.cause}
              calculated={data.calculatedAmount}
              disabled={busy || !!confirm}
            />
          </details>
          {data.sentAt || data.amount === 0 ? (
            <Link href={`${ordersHref}/${data.order.orderId}`} props={props}>
              주문 상세
            </Link>
          ) : !terminal ? (
            <>
              <section className="order-section">
                <h2>손님 환불 계좌</h2>
                {refund?.refundAccount ? (
                  <>
                    <InfoRows
                      rows={[
                        ["은행", refund.refundAccount.bankName],
                        ["예금주", refund.refundAccount.holderName],
                      ]}
                    />
                    <CopyValue
                      label="계좌번호"
                      value={refund.refundAccount.accountNumber}
                      disabled={!editable}
                      fallbackText="길게 눌러 복사해 주세요"
                    />
                  </>
                ) : (
                  <p>상담에서 계좌를 받는 중이에요</p>
                )}
                {!accountComplete || manual ? (
                  <Button
                    disabled={!editable}
                    onClick={() => {
                      edit();
                      setManual((v) => !v);
                      if (!manual) setMethod("bank_transfer");
                    }}
                  >
                    {manual ? "계좌 입력 닫기" : "내가 아는 계좌 넣기"}
                  </Button>
                ) : null}
                {manual && method === "bank_transfer" ? (
                  <div className="refund-manual" ref={manualPanel}>
                    <h3>내가 아는 계좌</h3>
                    <TextField
                      pointer="/refundAccount/bankName"
                      label="은행"
                      autoComplete="off"
                      value={bank}
                      maxLength={30}
                      disabled={!editable}
                      errors={errors.get("/refundAccount/bankName")}
                      onChange={(e) => {
                        edit();
                        setBank(e.target.value);
                      }}
                    />
                    <TextField
                      pointer="/refundAccount/accountNumber"
                      label="계좌번호"
                      autoComplete="off"
                      inputMode="numeric"
                      value={account}
                      maxLength={40}
                      disabled={!editable}
                      errors={errors.get("/refundAccount/accountNumber")}
                      note={
                        account && (!/^[0-9-]+$/.test(account) || digits.length < 10 || digits.length > 16)
                          ? "숫자만 10~16자리인지 확인해 주세요"
                          : undefined
                      }
                      help="숫자와 -, 숫자만 10~16자리"
                      onChange={(e) => {
                        edit();
                        setAccount(e.target.value);
                      }}
                    />
                    <TextField
                      pointer="/refundAccount/holderName"
                      label="예금주"
                      autoComplete="off"
                      value={holder}
                      maxLength={30}
                      disabled={!editable}
                      errors={errors.get("/refundAccount/holderName")}
                      onChange={(e) => {
                        edit();
                        setHolder(e.target.value);
                      }}
                    />
                  </div>
                ) : null}
                {errors.get("/refundAccount")?.length ? (
                  <p role="alert">입력한 내용을 확인해 주세요 · 환불 계좌를 확인해 주세요</p>
                ) : null}
              </section>
              <section className="order-section">
                <h2>보낸 방법</h2>
                <fieldset className="refund-options" disabled={!editable}>
                  <legend className="ui-sr-only">보낸 방법</legend>
                  {(["bank_transfer", "card_cancel"] as const).map((m) => (
                    <Radio
                      key={m}
                      name="method"
                      value={m}
                      checked={method === m}
                      disabled={!editable}
                      onChange={() => {
                        edit();
                        setMethod(m);
                      }}
                    >
                      {methods[m]}
                    </Radio>
                  ))}
                </fieldset>
                {errors.get("/method")?.length ? <p role="alert">입력한 내용을 확인해 주세요</p> : null}
                <p>{responsibility}</p>
              </section>
              <div className="refund-actions">
                <Button
                  kind="primary"
                  busy={command.busy}
                  disabled={!command.busy && (!valid || !editable)}
                  onClick={() => {
                    if (!valid || !editable || !method || !refund) return;
                    setConfirm({
                      baseRevision: refund.revision,
                      method,
                      ...(useManual
                        ? {
                            refundAccount: { bankName: bank.trim(), accountNumber: account, holderName: holder.trim() },
                          }
                        : {}),
                    });
                  }}
                >
                  보냄
                </Button>
              </div>
            </>
          ) : (
            <Link props={props} href={`${ordersHref}/${data.order.orderId}`}>
              주문 상세
            </Link>
          )}
        </>
      ) : null}
      <ConfirmDialog
        open={!!confirm}
        title="보냄"
        confirmLabel="보냄"
        fallbackFocus={heading}
        onCancel={() => setConfirm(null)}
        onConfirm={() => {
          if (!confirm || busy) return;
          command.submit(confirm);
          setConfirm(null);
        }}
      >
        <p>
          환불 금액 {money(refund?.amount ?? 0)} · {confirm ? methods[confirm.method] : ""}
        </p>
        <p>{responsibility}</p>
        {confirm?.method === "bank_transfer" ? (
          <p>{confirm.refundAccount ? "내가 아는 계좌" : "손님 환불 계좌"}</p>
        ) : null}
        <p>직접 돌려준 뒤 보냄을 남겨 주세요. 손님에게 환불 안내가 가요</p>
      </ConfirmDialog>
    </Shell>
  );
}
