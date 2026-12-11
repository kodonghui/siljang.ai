import { useEffect, useRef, useState } from "react";
import { InfoRows } from "./OwnerOrderParts";
import { decideChangeRequest, fetchChangeRequest } from "./owner-change-request-api";
import { awaitingAmount } from "./owner-order-detail-api";
import type { ChangeDecisionInput, ChangeRequest, ChangeSet } from "./owner-order-types";
import { money, orderHref } from "./owner-orders-api";
import { paymentHref } from "./owner-payments-api";
import { refundDecisionHref } from "./owner-refund-path";
import { classify } from "./problems";
import type { ShopLicenseProps } from "./ShopLicense";
import {
  Banner,
  Button,
  CommandStatus,
  ConfirmDialog,
  ConfirmRequired,
  Field,
  fieldErrorsFor,
  LoadFailure,
  OwnerLayout,
  Skeleton,
  TextField,
} from "./ui";
import { useCommand } from "./useCommand";
import { useVersionedRead } from "./useVersionedRead";
import "./owner-order-detail.css";
import "./owner-custom-decision.css";
import "./owner-change-request.css";

type Props = ShopLicenseProps & { shopId: string; changeRequestId?: string };
type Direction = NonNullable<ChangeDecisionInput["amountDirection"]>;
const fields = ["/amountDirection", "/amountDifference", "/rejectReason"];
const noAnswer = "변경 마감까지 답이 없어 닫혔어요. 주문은 원래대로예요";
const directionLabels = { same: "그대로", up: "올라감", down: "내려감" } as const;
const labels: Record<keyof ChangeSet, string> = {
  size: "크기",
  flavor: "맛",
  design: "디자인",
  extras: "추가 옵션",
  designNotes: "도안 메모",
  lettering: "문구",
  colors: "색",
  pickupAt: "픽업 일시",
  courierPickup: "퀵",
};
// API-062가 가게 시간대의 ISO 8601로 전한다. 다른 시간대로 다시 변환하지 않는다.
function shopTime(iso: string) {
  const [date, clock] = iso.split("T");
  const [, month, day] = (date ?? "").split("-");
  return `${Number(month)}월 ${Number(day)}일 ${clock?.slice(0, 5) ?? ""}`;
}
function valueText(key: keyof ChangeSet, value: unknown) {
  if (value === null || value === undefined || value === "" || (Array.isArray(value) && !value.length)) return "없음";
  if (key === "pickupAt" && typeof value === "string") return shopTime(value);
  if (typeof value === "boolean") return value ? "이용함" : "이용 안 함";
  return Array.isArray(value) ? value.join(", ") : String(value);
}
function remaining(end: string, now: number) {
  const minutes = Math.max(0, Math.ceil((Date.parse(end) - now) / 60000));
  return `${Math.floor(minutes / 60)}시간 ${minutes % 60}분`;
}
function summary(change: ChangeRequest, direction: Direction, difference: number, now: number) {
  if (direction === "same") return "바로 반영해요";
  if (direction === "down") return `바로 반영하고 ${money(difference)}을 돌려줄 환불을 정할 일이 생겨요`;
  return `손님이 새 금액 ${money(change.orderAmount + difference)}(차액 ${money(difference)})을 확인한 뒤 차액 결제 안내가 가요. 변경 마감까지 ${remaining(change.changeDeadlineAt, now)}`;
}
function statusText(change: ChangeRequest) {
  switch (change.status) {
    case "applied":
      return `수락해 반영했어요(버전 ${change.appliedVersion})`;
    case "rejected":
      return "거절했어요. 손님에게 알렸어요";
    case "closed_by_cancel":
      return "그 사이 주문이 취소됐어요";
    case "closed_no_answer":
      return noAnswer;
    case "closed_no_difference":
      if (change.differencePayment?.amountDeclinedAt) return "손님이 새 금액을 받지 않아 닫혔어요. 주문은 원래대로예요";
      if (change.differencePayment?.closeReason === "change_closed") return "변경을 닫았어요";
      if (change.differencePayment?.expiredAt || change.differencePayment?.status === "expired")
        return "차액이 기한까지 오지 않아 닫혔어요";
      return "차액 없이 닫혔어요. 주문은 원래대로예요";
    default:
      return null;
  }
}
export function OwnerChangeRequestScreen(props: Props) {
  const id = props.changeRequestId ?? "";
  const blocked = Boolean(props.sessionChecking || props.sessionFailed || props.logoutPending);
  const [change, setChange] = useState<ChangeRequest | null>(null);
  const [direction, setDirection] = useState<Direction | "">("");
  const [difference, setDifference] = useState("");
  const [reason, setReason] = useState("");
  const [notice, setNotice] = useState<ChangeDecisionInput | null>(null);
  const [sent, setSent] = useState<ChangeDecisionInput | null>(null);
  const sentVersion = useRef<number | null>(null);
  const [stale, setStale] = useState<string | null>(null);
  const [acceptBlocked, setAcceptBlocked] = useState(false);
  const [now, setNow] = useState(Date.now);
  const expiredRead = useRef<string | null>(null);
  const command = useCommand<ChangeDecisionInput, ChangeRequest>((input, key) =>
    decideChangeRequest(id, props.shopId, change?.order.orderId ?? "", input, key),
  );
  const state = command.state;
  const read = useVersionedRead((signal) => fetchChangeRequest(id, props.shopId, signal), {
    sessionChecking: blocked,
    onSessionExpired: props.onSessionExpired,
    onRegisterShop: props.onRegisterShop,
    onLoaded: (_, data) => {
      if (state.kind === "done" || state.kind === "confirm") command.reset();
      if (change && (change.revision !== data.revision || change.orderVersion !== data.orderVersion)) {
        setStale((old) => old ?? "그 사이 바뀌었어요. 지금 상태를 확인해 주세요");
      }
      if (data.isRemake && direction !== "same") setDirection("");
      setChange(data);
      setNow(Date.now());
    },
  });
  const callbacks = useRef({
    read: read.read,
    defer: read.deferRead,
    session: props.onSessionExpired,
    reset: command.reset,
  });
  callbacks.current = { read: read.read, defer: read.deferRead, session: props.onSessionExpired, reset: command.reset };
  useEffect(() => {
    if (blocked) {
      setNotice(null);
      if (state.kind === "confirm") command.cancelConfirm();
      read.deferRead();
    }
  }, [blocked, state.kind, command.cancelConfirm, read.deferRead]);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const shown = state.kind === "done" ? state.data : change;
  const outdatedConfirm =
    state.kind === "confirm" &&
    (sent?.baseRevision !== change?.revision || sentVersion.current !== change?.orderVersion);
  useEffect(() => {
    if (outdatedConfirm) callbacks.current.reset();
  }, [outdatedConfirm]);
  const expired = shown?.status === "requested" && Date.parse(shown.changeDeadlineAt) <= now;
  useEffect(() => {
    if (!expired || !shown || blocked || command.busy || read.loading) return;
    const key = `${shown.revision}/${shown.changeDeadlineAt}`;
    if (expiredRead.current === key) return;
    expiredRead.current = key;
    setNotice(null);
    callbacks.current.reset();
    callbacks.current.read("stale");
  }, [expired, shown, blocked, command.busy, read.loading]);
  useEffect(() => {
    if (state.kind !== "failed") return;
    const failure = state.failure;
    if (failure.status === 401) callbacks.current.session();
    if (
      failure.status === 409 &&
      ["version_conflict", "already_decided", "order_cancelled", "invalid_state"].includes(failure.code ?? "")
    ) {
      setStale(failure.detail === "답 없어 닫혔어요" ? noAnswer : (failure.detail ?? failure.message));
      setAcceptBlocked(failure.code === "invalid_state");
      setNotice(null);
      callbacks.current.reset();
      callbacks.current.read("stale");
    }
    if (failure.fieldErrors.some((f) => f.field === "/amountDifference" && f.code === "not_allowed")) {
      setDifference("");
      setDirection("");
    }
  }, [state]);
  const failure = state.kind === "failed" ? state.failure : null;
  const fatal = failure?.status === 404 || failure?.status === 401 ? failure : null;
  const busy = blocked || read.loading || command.busy || command.blocked;
  const current = !busy && !read.failure && !fatal;
  const pending = command.busy || command.blocked || state.kind === "confirm" || notice !== null;
  const uncertain = state.kind === "failed" && failure?.outcome !== "field";
  const decisionVisible =
    shown?.status === "requested" && !expired && !fatal && !read.failure && !blocked && !read.loading;
  const disabled = !current || pending || uncertain;
  const num = /^\d+$/.test(difference) ? Number(difference) : NaN;
  const max = direction === "down" ? (shown?.orderAmount ?? 0) : 10000000 - (shown?.orderAmount ?? 0);
  const validDifference = Number.isSafeInteger(num) && num >= 1 && num <= max;
  const validAmount = direction === "same" || (direction !== "" && !shown?.isRemake && validDifference);
  const errors = fieldErrorsFor(failure?.fieldErrors ?? [], fields).byField;
  const amountFieldError = errors.has("/amountDirection") || errors.has("/amountDifference");
  const canAccept = validAmount && !acceptBlocked && shown?.baseVersion === shown?.orderVersion && !amountFieldError;
  const canReject = [...reason].length <= 200 && !errors.has("/rejectReason");
  const resultLine =
    shown && direction && validAmount && !amountFieldError ? summary(shown, direction, num, now) : null;
  function edit() {
    if (failure?.outcome === "field") command.reset();
  }
  function prepare(decision: "accept" | "reject") {
    if (
      !shown ||
      disabled ||
      Date.parse(shown.changeDeadlineAt) <= Date.now() ||
      (decision === "accept" && !canAccept) ||
      (decision === "reject" && !canReject)
    )
      return;
    command.reset();
    setNotice({
      baseRevision: shown.revision,
      decision,
      ...(decision === "reject"
        ? { rejectReason: reason }
        : {
            amountDirection: direction as Direction,
            ...(direction === "same" ? {} : { amountDifference: num }),
          }),
    });
  }
  const back = shown ? orderHref(shown.order) : "/owner/orders";
  const navigate = (href: string) => {
    if (!busy && !pending) props.onNavigate(href);
  };
  const link = (href: string, label: string) => (
    <a
      className="ui-button ui-button--secondary"
      href={href}
      onClick={(e) => {
        e.preventDefault();
        navigate(href);
      }}
    >
      {label}
    </a>
  );
  const result = shown ? statusText(shown) : null;
  const pay = shown?.differencePayment;
  const waiting = shown?.status === "awaiting_difference" && pay;
  const loadFailure = read.failure
    ? classify(read.failure.status, read.failure.problem, read.failure.retryAfterSeconds)
    : null;
  const screenFailure = loadFailure ?? fatal;
  return (
    <OwnerLayout
      screen="SCR-024"
      title="변경 요청"
      back={back}
      shopName={blocked ? "" : props.shopName}
      busy={busy || pending}
      onNavigate={(href, e) => {
        e.preventDefault();
        navigate(href);
      }}
    >
      <section className="owner-orders owner-custom-decision owner-change-request" aria-label="변경 요청">
        {blocked || read.loading ? (
          <>
            <section className="order-section">
              <h2>변경 요청</h2>
              <Skeleton label="변경 요청을 불러오고 있어요" />
            </section>
            <section className="order-section">
              <h2>바꾸려는 내용</h2>
              <Skeleton rows={6} />
            </section>
          </>
        ) : screenFailure ? (
          <LoadFailure
            failure={screenFailure}
            onRetry={read.retry}
            notFoundAction={link("/owner/orders", "주문 목록으로")}
          />
        ) : shown ? (
          <>
            {stale && stale !== result ? (
              <div role="status">
                <Banner tone="warning">{stale}</Banner>
              </div>
            ) : null}
            {expired && !result ? (
              <div role="status">
                <Banner tone="warning">{noAnswer}</Banner>
              </div>
            ) : null}
            {result ? (
              <div role="status">
                <Banner tone={shown.status === "applied" || shown.status === "rejected" ? "success" : "warning"}>
                  {result}
                </Banner>
              </div>
            ) : null}
            {state.kind === "done" && waiting ? (
              <div role="status">
                <Banner tone="success">
                  {awaitingAmount(waiting)
                    ? "수락했어요. 손님이 새 금액을 확인하면 차액 결제 안내가 가요"
                    : "수락했어요. 차액 결제를 기다리고 있어요"}
                </Banner>
              </div>
            ) : null}
            <section className="order-section">
              <h2>변경 요청 · 주문 {shown.order.orderNo}</h2>
              <InfoRows
                rows={[
                  ["기준", `버전 ${shown.baseVersion}`],
                  ["지금 버전", `버전 ${shown.orderVersion}`],
                  ["지금 금액", money(shown.orderAmount)],
                  ["변경 마감", `${shopTime(shown.changeDeadlineAt)}까지`],
                ]}
              />
              {decisionVisible ? (
                <p>변경 마감까지 {remaining(shown.changeDeadlineAt, now)} · 답하지 않으면 주문은 원래대로예요</p>
              ) : null}
            </section>
            <div className="change-columns">
              <section className="order-section">
                <h2>바꾸려는 내용</h2>
                <dl className="change-comparison">
                  {(Object.keys(labels) as (keyof ChangeSet)[])
                    .filter((key) => Object.hasOwn(shown.changes, key))
                    .map((key) => (
                      <div key={key}>
                        <dt>{labels[key]}</dt>
                        <dd>
                          <span>지금</span>
                          <p>{valueText(key, shown.baseDetails[key])}</p>
                        </dd>
                        <dd>
                          <span>바꾸려는 값</span>
                          <p>
                            {valueText(
                              key,
                              key === "pickupAt" ? (shown.newPickupAt ?? shown.changes[key]) : shown.changes[key],
                            )}
                          </p>
                        </dd>
                      </div>
                    ))}
                </dl>
                {shown.needsOwnerDay && shown.status === "requested" ? (
                  <Banner tone="warning">이날은 받을지 정해야 해요</Banner>
                ) : null}
              </section>
              {decisionVisible ? (
                <section className="order-section" inert={notice !== null || state.kind === "confirm"}>
                  <h2>결정</h2>
                  <Field
                    pointer="/amountDirection"
                    label="금액"
                    errors={errors.get("/amountDirection")}
                    messages={{
                      required: "금액을 그대로·올라감·내려감 가운데 하나로 골라 주세요",
                      not_allowed: "재제작 주문은 금액을 바꿀 수 없어요. 그대로로 수락하거나 거절해 주세요",
                    }}
                  >
                    {(ids) => (
                      <div
                        id={ids.id}
                        role="radiogroup"
                        aria-label="금액 방향"
                        aria-invalid={ids["aria-invalid"]}
                        aria-describedby={ids["aria-describedby"]}
                        className="change-directions"
                      >
                        {(shown.isRemake ? (["same"] as const) : (["same", "up", "down"] as const)).map((d) => (
                          <label key={d}>
                            <input
                              type="radio"
                              name="amount-direction"
                              checked={direction === d}
                              disabled={disabled}
                              onChange={() => {
                                edit();
                                setDirection(d);
                              }}
                            />
                            {directionLabels[d]}
                          </label>
                        ))}
                      </div>
                    )}
                  </Field>
                  {shown.isRemake ? <p>재제작 주문은 금액을 바꿀 수 없어요</p> : null}
                  {direction === "up" || direction === "down" ? (
                    <TextField
                      pointer="/amountDifference"
                      label="차이 금액(원)"
                      inputMode="numeric"
                      value={difference}
                      disabled={disabled}
                      errors={errors.get("/amountDifference")}
                      messages={{
                        required: "차이 금액을 넣어 주세요",
                        out_of_range:
                          direction === "down"
                            ? `지금 금액 ${money(shown.orderAmount)}보다 많이 내릴 수 없어요`
                            : "새 금액은 1,000만 원까지 정할 수 있어요",
                      }}
                      note={
                        difference && !validDifference
                          ? direction === "down" && num > max
                            ? `지금 금액 ${money(shown.orderAmount)}보다 많이 내릴 수 없어요`
                            : direction === "up" && num > max
                              ? "새 금액은 1,000만 원까지 정할 수 있어요"
                              : `1원~${money(max)}의 원 단위 정수를 넣어 주세요`
                          : undefined
                      }
                      onChange={(e) => {
                        edit();
                        setDifference(e.target.value);
                      }}
                    />
                  ) : null}
                  {resultLine ? (
                    <p className="custom-decision-preview">
                      {direction !== "up" && direction !== ""
                        ? `새 금액 ${money(shown.orderAmount - (direction === "down" ? num : 0))} · `
                        : ""}
                      {resultLine}
                    </p>
                  ) : null}
                  <Field
                    pointer="/rejectReason"
                    label="거절 사유(선택)"
                    errors={errors.get("/rejectReason")}
                    note={[...reason].length > 200 ? "사유는 200자까지 넣을 수 있어요" : undefined}
                  >
                    {(ids) => (
                      <textarea
                        {...ids}
                        rows={3}
                        value={reason}
                        disabled={disabled}
                        onChange={(e) => {
                          edit();
                          setReason(e.target.value);
                        }}
                      />
                    )}
                  </Field>
                </section>
              ) : waiting ? (
                <section className="order-section">
                  <h2>
                    {awaitingAmount(pay)
                      ? "손님이 새 금액을 확인하기를 기다리고 있어요"
                      : "차액 결제를 기다리고 있어요"}
                  </h2>
                  {pay.status === "mismatch" ? (
                    <Banner tone="warning">금액을 맞추는 중이에요. 결제 기한은 멈췄어요</Banner>
                  ) : null}
                  <InfoRows
                    rows={[
                      ["새 금액", money(shown.orderAmount + (shown.amountDelta ?? 0))],
                      ["차액", money(pay.amount)],
                      [
                        awaitingAmount(pay) ? "변경 마감" : "차액 결제 기한",
                        shopTime(
                          awaitingAmount(pay)
                            ? shown.changeDeadlineAt
                            : Date.parse(pay.dueAt) < Date.parse(shown.changeDeadlineAt)
                              ? pay.dueAt
                              : shown.changeDeadlineAt,
                        ),
                      ],
                    ]}
                  />
                  <p>
                    주문 내용과 버전, 원래 날짜의 확정된 자리는 그대로예요.{" "}
                    {shown.newPickupAt ? "새 날짜의 자리는 차액 결제 기한까지 잡아 둬요." : ""}
                  </p>
                  {link(paymentHref(pay), "입금 대조")}
                </section>
              ) : shown.status !== "requested" ? (
                <section className="order-section">
                  <h2>결정 결과</h2>
                  <InfoRows
                    rows={[
                      [
                        "정한 금액",
                        shown.amountDelta === null
                          ? "—"
                          : shown.amountDelta === 0
                            ? "그대로"
                            : `${shown.amountDelta > 0 ? "올라감" : "내려감"} ${money(Math.abs(shown.amountDelta))}`,
                      ],
                      ["거절 사유", shown.rejectReason || "없음"],
                      ["반영 버전", shown.appliedVersion ?? "—"],
                    ]}
                  />
                  {shown.status === "applied" && (shown.amountDelta ?? 0) < 0
                    ? link(
                        refundDecisionHref(shown.order.orderId, {
                          cause: "change_reduced",
                          changeRequestId: shown.changeRequestId,
                        }),
                        "환불 결정",
                      )
                    : null}
                  {pay ? link(paymentHref(pay), "입금 대조") : null}
                </section>
              ) : null}
            </div>
            {decisionVisible ? (
              <div className="change-actions">
                {state.kind === "failed" || command.busy ? (
                  <div className="change-feedback">
                    <CommandStatus
                      state={state}
                      fields={fields}
                      disabled={busy || Boolean(expired)}
                      onRetry={() => {
                        if (!busy && !expired) command.retry();
                      }}
                      notFoundAction={link("/owner/orders", "주문 목록으로")}
                    />
                    {command.busy ? <p role="status">처리하고 있어요. 잠시 뒤 다시 확인해 주세요</p> : null}
                  </div>
                ) : null}
                <Button
                  kind="primary"
                  disabled={
                    (disabled || !canAccept) &&
                    !(
                      notice?.decision === "accept" ||
                      ((command.busy || state.kind === "confirm") && sent?.decision === "accept")
                    )
                  }
                  busy={command.busy && sent?.decision === "accept"}
                  onClick={() => prepare("accept")}
                >
                  수락
                </Button>
                <Button
                  kind="danger"
                  disabled={
                    (disabled || !canReject) &&
                    !(
                      notice?.decision === "reject" ||
                      ((command.busy || state.kind === "confirm") && sent?.decision === "reject")
                    )
                  }
                  busy={command.busy && sent?.decision === "reject"}
                  onClick={() => prepare("reject")}
                >
                  거절
                </Button>
              </div>
            ) : null}
            {link(back, "주문 상세 보기")}
            <ConfirmDialog
              open={Boolean(notice) && !busy && !expired}
              title={notice?.decision === "reject" ? "거절할까요?" : "수락할까요?"}
              confirmLabel={notice?.decision === "reject" ? "거절하기" : "수락하기"}
              onCancel={() => setNotice(null)}
              onConfirm={() => {
                if (
                  notice &&
                  !busy &&
                  Date.parse(shown.changeDeadlineAt) > Date.now() &&
                  shown.revision === notice.baseRevision &&
                  command.submit(notice)
                ) {
                  setSent(notice);
                  sentVersion.current = shown.orderVersion;
                  setNotice(null);
                }
              }}
            >
              {notice?.decision === "reject" ? (
                <>손님에게 거절 안내가 가요. 주문은 그대로예요{reason ? <p>사유: {reason}</p> : null}</>
              ) : (
                <>
                  <p>{resultLine}</p>
                  <p>{direction === "up" ? "손님에게 새 금액 확인 카드가 가요" : "손님에게 변경 결과가 가요"}</p>
                </>
              )}
            </ConfirmDialog>
            <ConfirmRequired
              items={!busy && !expired && !outdatedConfirm && state.kind === "confirm" ? state.items : null}
              confirmLabel="추가로 받기"
              onCancel={command.cancelConfirm}
              onConfirm={() => {
                if (
                  !busy &&
                  !outdatedConfirm &&
                  Date.parse(shown.changeDeadlineAt) > Date.now() &&
                  sent?.baseRevision === shown.revision
                )
                  command.confirm();
              }}
            />
          </>
        ) : null}
        {props.logoutFailure ? <LoadFailure failure={props.logoutFailure} onRetry={props.onLogout} /> : null}
        <Button disabled={busy || pending} onClick={props.onLogout}>
          로그아웃
        </Button>
      </section>
    </OwnerLayout>
  );
}
