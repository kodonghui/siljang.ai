import { type ReactNode, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { CONNECTION_FAILED } from "./api";
import { withConfirm } from "./command";
import { IssueLoading, IssuePhotos, IssueTextField, OwnerIssueLink } from "./OwnerIssueParts";
import { InfoRows, OrderContent, time } from "./OwnerOrderParts";
import { issuePickupAt } from "./owner-issue-pickup";
import {
  decideIssueReport,
  fetchIssueReport,
  handoffHref,
  ISSUE_STATUS,
  issueReportHref,
} from "./owner-issue-report-api";
import { fetchOwnerOrder } from "./owner-order-detail-api";
import type { CompensationInput, IssueReport } from "./owner-order-types";
import { money, orderHref } from "./owner-orders-api";
import { refundSendHref } from "./owner-refund-path";
import { fetchWorkTimeZone } from "./owner-work-day-api";
import { CONFIRMATIONS, type ConfirmationNeeded, classify } from "./problems";
import {
  Banner,
  Button,
  CommandStatus,
  ConfirmDialog,
  fieldErrorsFor,
  LoadFailure,
  OwnerLayout,
  Skeleton,
  TextField,
} from "./ui";
import { useCommand } from "./useCommand";
import type { OwnerOrderProps } from "./useOwnerOrder";
import { useVersionedRead } from "./useVersionedRead";
import "./owner-issue-report.css";

const PROBLEMS = { spoiled: "상함·변질", foreign_matter: "이물", other: "그 밖" };
const COMPENSATIONS = {
  remake: "재제작",
  partial_refund: "일부 환불",
  full_refund: "전액 환불",
  other_compensation: "그 밖의 보상",
  none: "보상 없음",
};
const DONE = {
  remake: "재제작 주문을 만들었어요",
  partial_refund: "일부 환불을 정했어요",
  full_refund: "전액 환불을 정했어요",
  other_compensation: "그 밖의 보상을 남겼어요",
  none: "보상 없이 닫았어요",
};
const STALE = {
  version_conflict: "다른 곳에서 바뀌었어요. 새로 불러올게요",
  already_decided: "이미 처리됐어요",
  invalid_state: "지금 상태에서는 할 수 없어요",
};
const MAX_OTHER_AMOUNT = 100_000_000;
const CONFIRM_COPY = {
  ...CONFIRMATIONS,
  overbooking: "주문이 마감됐거나 남은 자리가 없어요. 추가로 받을까요?",
  past_cutoff: "주문 마감이 지났어요. 추가로 받을까요?",
};

type Props = Omit<OwnerOrderProps, "orderId"> & { issueReportId?: string };
type Review = { input: CompensationInput; confirm: readonly ConfirmationNeeded[] };

function IssueDescription({ description }: { description: string | null }) {
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const text = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    const p = text.current;
    if (!p || expanded) return;
    const measure = () => setOverflow(p.scrollHeight > p.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(p);
    return () => observer.disconnect();
  }, [expanded]);
  return (
    <>
      <p ref={text} className={expanded ? "issue-description" : "issue-description issue-description--collapsed"}>
        {description ?? "설명 없음"}
      </p>
      {overflow || expanded ? (
        <Button kind="secondary" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
          {expanded ? "접기" : "더 보기"}
        </Button>
      ) : null}
    </>
  );
}
function Choice<T extends string>({
  label,
  name,
  choices,
  value,
  error,
  onChange,
}: {
  label: string;
  name: string;
  choices: Record<T, string>;
  value: T | "";
  error?: string | undefined;
  onChange: (key: T) => void;
}) {
  return (
    <fieldset className="issue-choices" aria-describedby={error ? `${name}-error` : undefined}>
      <legend>{label}</legend>
      <div>
        {(Object.keys(choices) as T[]).map((key) => (
          <label key={key}>
            <input type="radio" name={name} value={key} checked={value === key} onChange={() => onChange(key)} />
            {choices[key]}
          </label>
        ))}
      </div>
      {error ? (
        <p id={`${name}-error`} className="ui-field__error">
          {error}
        </p>
      ) : null}
    </fieldset>
  );
}

function ReportContent({
  report,
  props,
  locked,
  refresh,
}: {
  report: IssueReport;
  props: Props;
  locked: boolean;
  refresh: () => void;
}) {
  const read = useVersionedRead((signal) => fetchOwnerOrder(report.order.orderId, props.shopId, signal), {
    onSessionExpired: props.onSessionExpired,
    onRegisterShop: props.onRegisterShop,
  });
  const order = read.result?.response;
  const detail = order?.ok ? order.data.details.find(({ version }) => version === report.orderVersion) : null;
  return (
    <>
      {report.healthConcern ? <Banner tone="danger">손님이 몸이 불편하다고 했어요</Banner> : null}
      <section className="order-section">
        <h2>신고 사진</h2>
        <IssuePhotos
          key={`${report.revision}/${report.photos[0]?.url ?? ""}`}
          photos={report.photos}
          refresh={refresh}
        />
        <h2>신고 내용</h2>
        <InfoRows
          rows={[
            ["신고", `주문 ${report.order.orderNo} · 버전 ${report.orderVersion}`],
            ["결제 금액", money(report.paidAmount)],
            [
              "신고 시각",
              <>
                {time(report.reportedAt)} {report.late ? <span className="order-status">기한 뒤</span> : null}
              </>,
            ],
          ]}
        />
        {report.handoff ? (
          <>
            <p>에스컬레이션 건에서 남긴 신고예요. 신고한 분은 주문자가 아니에요.</p>
            <p>신고한 분에게는 이 건의 답으로 결과를 전해 주세요. 환불은 결제한 주문자에게 돌아가요.</p>
            <OwnerIssueLink href={handoffHref(report.handoff.handoffId)} disabled={locked}>
              에스컬레이션 건 보기
            </OwnerIssueLink>
          </>
        ) : null}
        {report.originalOrder ? (
          <>
            <p>
              재제작 주문 {report.order.orderNo}에 들어온 신고예요. 환불은 원래 주문 {report.originalOrder.orderNo}의
              받은 금액으로 정하고 원래 주문에 남아요.
            </p>
            <OwnerIssueLink href={orderHref(report.originalOrder)} disabled={locked}>
              원래 주문 보기
            </OwnerIssueLink>
          </>
        ) : null}
        <h3>설명</h3>
        <IssueDescription key={report.description ?? ""} description={report.description} />
      </section>
      <section className="order-section">
        <h2>주문 내용 · 버전 {report.orderVersion}</h2>
        {read.loading ? <Skeleton rows={3} /> : detail ? <OrderContent detail={detail} privateContact={false} /> : null}
        <OwnerIssueLink href={orderHref(report.order)} disabled={locked}>
          주문 상세 보기
        </OwnerIssueLink>
      </section>
      {report.followUps.length ? (
        <section className="order-section">
          <h2>이어진 신고</h2>
          <ul className="issue-list">
            {report.followUps.map((item) => (
              <li key={item.issueReportId}>
                <OwnerIssueLink
                  href={issueReportHref(item.issueReportId)}
                  disabled={locked}
                >{`${time(item.reportedAt)} 신고 보기`}</OwnerIssueLink>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}

function ReportResult({ report }: { report: IssueReport }) {
  return (
    <section className="order-section">
      <h2>{report.compensation ? DONE[report.compensation] : "보상 결과"}</h2>
      <InfoRows
        rows={[
          ["문제 종류", report.problemKind ? PROBLEMS[report.problemKind] : null],
          ["보상", report.compensation ? COMPENSATIONS[report.compensation] : null],
          ...(report.noCompensationReason ? [["사유", report.noCompensationReason] as [string, string]] : []),
          ...(report.otherCompensationNote ? [["한 일", report.otherCompensationNote] as [string, string]] : []),
          ...(report.otherCompensationAmount !== null
            ? [["보상 금액", money(report.otherCompensationAmount)] as [string, string]]
            : []),
          ...(report.refund ? [["환불 금액", money(report.refund.amount)] as [string, string]] : []),
        ]}
      />
      {report.remakeOrder ? (
        <OwnerIssueLink href={orderHref(report.remakeOrder)}>재제작 주문 보기</OwnerIssueLink>
      ) : null}
      {report.refund ? (
        <OwnerIssueLink href={refundSendHref(report.refund.refundId)}>
          {report.refund.sentAt ? "환불 송금 기록" : "환불 보내기"}
        </OwnerIssueLink>
      ) : null}
    </section>
  );
}

export function OwnerIssueReportScreen(props: Props) {
  const navigate = useNavigate();
  const id = props.issueReportId ?? "";
  const blocked = Boolean(props.sessionChecking || props.sessionFailed || props.logoutPending);
  const sessionBlocked = useRef(blocked);
  sessionBlocked.current = blocked;
  const [kind, setKind] = useState<CompensationInput["problemKind"] | "">("");
  const [compensation, setCompensation] = useState<CompensationInput["compensation"] | "">("");
  const [amount, setAmount] = useState("");
  const [otherAmount, setOtherAmount] = useState("");
  const [note, setNote] = useState("");
  const [reason, setReason] = useState("");
  const [pickup, setPickup] = useState("");
  const [review, setReview] = useState<Review | null>(null);
  const [reasonReview, setReasonReview] = useState<Review | null>(null);
  const [stale, setStale] = useState<string | null>(null);
  const [deniedRevision, setDeniedRevision] = useState<string | null>(null);
  const [submitted, setSubmitted] = useState<CompensationInput | null>(null);
  const read = useVersionedRead<IssueReport>(
    async (signal) => {
      const completed = command.state.kind === "done";
      const response = await fetchIssueReport(id, props.shopId, signal);
      if (completed && response.ok && !signal.aborted) command.reset();
      return response;
    },
    {
      sessionChecking: blocked,
      onSessionExpired: props.onSessionExpired,
      onRegisterShop: props.onRegisterShop,
    },
  );
  const zoneRead = useVersionedRead((signal) => fetchWorkTimeZone(props.shopId, signal), {
    sessionChecking: blocked || compensation !== "remake",
    onSessionExpired: props.onSessionExpired,
  });
  const response = read.result?.response;
  const loaded = response?.ok ? response.data : null;
  const command = useCommand(
    (input: CompensationInput, key) =>
      sessionBlocked.current || !loaded
        ? Promise.resolve(CONNECTION_FAILED)
        : decideIssueReport(id, props.shopId, loaded.order.orderId, input, key),
    { singleInProgressRetry: true },
  );
  const { state, reset } = command;
  const failure = state.kind === "failed" ? state.failure : null;
  const { read: refresh, deferRead } = read;
  const { onSessionExpired, onRegisterShop, onNavigate } = props;
  useEffect(() => {
    if (blocked) {
      setReview(null);
      setReasonReview(null);
      if (state.kind === "confirm") reset();
      deferRead();
    }
  }, [blocked, deferRead, reset, state.kind]);
  useEffect(() => {
    if (!failure || blocked) return;
    if (failure.status === 401) onSessionExpired();
    if (failure.code === "shop_not_registered") onRegisterShop?.();
    const code = failure.code;
    if (code === "version_conflict" || code === "already_decided" || code === "invalid_state") {
      if (code === "invalid_state") setDeniedRevision(submitted?.baseRevision ?? null);
      setStale(STALE[code]);
      setReview(null);
      setReasonReview(null);
      reset();
      refresh("stale");
    }
  }, [failure, blocked, onSessionExpired, onRegisterShop, refresh, reset, submitted]);
  useEffect(() => {
    if (blocked || state.kind !== "done" || !state.data.refund) return;
    navigate(refundSendHref(state.data.refund.refundId), {
      state: { compensationRefundId: state.data.refund.refundId },
    });
  }, [blocked, state, navigate]);

  const report = state.kind === "done" ? state.data : loaded;
  const readFailed = read.failure
    ? classify(read.failure.status, read.failure.problem, read.failure.retryAfterSeconds)
    : null;
  const fatal = readFailed ?? (failure?.status === 404 || failure?.status === 401 ? failure : null);
  const timeZone = zoneRead.result?.response.ok ? zoneRead.result.response.data : null;
  const pickupAt = timeZone ? issuePickupAt(pickup, timeZone) : null;
  const now = Date.now() + (response?.ok ? (response.clockOffsetMs ?? 0) : 0);
  const validPickup = pickupAt && Date.parse(pickupAt) > now && Date.parse(pickupAt) <= now + 60 * 86_400_000;
  const limit = report?.refundableAmount ?? 0;
  const valid = Boolean(
    kind &&
      compensation &&
      (compensation === "remake"
        ? validPickup
        : compensation === "partial_refund"
          ? Number(amount) > 0 && Number(amount) <= limit
          : compensation === "full_refund"
            ? limit > 0
            : compensation === "other_compensation"
              ? note.trim() && Number(otherAmount) <= MAX_OTHER_AMOUNT
              : true),
  );
  const items = state.kind === "confirm" ? state.items : [];
  const confirmation = submitted && items.length ? { input: submitted, confirm: items } : reasonReview;
  const risk = confirmation?.confirm.some(({ kind }) => kind === "no_compensation_standard") ?? false;
  const fields = [
    "/problemKind",
    "/compensation",
    ...(compensation === "partial_refund" || compensation === "full_refund" ? ["/refundAmount"] : []),
    ...(compensation === "remake" ? ["/remakePickupAt"] : []),
    ...(compensation === "other_compensation" ? ["/otherCompensationNote", "/otherCompensationAmount"] : []),
    ...(risk ? ["/noCompensationReason"] : []),
  ];
  const errors = fieldErrorsFor(failure?.fieldErrors ?? [], fields).byField;
  const retryOnly = failure !== null && (failure.retry !== "none" || failure.outcome !== "field");
  const locked =
    blocked || command.busy || command.blocked || read.loading || review !== null || state.kind === "confirm";
  const canEdit = report?.status === "reported" && !report.firstReport && deniedRevision !== report.revision;
  function edit() {
    if (failure?.outcome === "field") reset();
  }
  function prepare() {
    if (!report || !kind || !compensation || !valid || locked || retryOnly) return;
    const input: CompensationInput = {
      baseRevision: report.revision,
      problemKind: kind,
      compensation,
      ...(compensation === "partial_refund" ? { refundAmount: Number(amount) } : {}),
      ...(compensation === "remake" && pickupAt ? { remakePickupAt: pickupAt } : {}),
      ...(compensation === "other_compensation"
        ? {
            otherCompensationNote: note,
            ...(otherAmount === "" ? {} : { otherCompensationAmount: Number(otherAmount) }),
          }
        : {}),
    };
    setReasonReview(null);
    setReview({ input, confirm: [] });
  }
  function send(input: CompensationInput) {
    if (blocked || read.loading || command.busy || input.baseRevision !== report?.revision || !canEdit) return;
    setSubmitted(input);
    setStale(null);
    command.submit(input);
  }
  function confirmServer() {
    if (!confirmation) return;
    const input = withConfirm(
      confirmation.input,
      confirmation.confirm.map(({ kind }) => kind),
    );
    if (risk && !reason.trim()) return;
    if (risk) setReasonReview(confirmation);
    send(risk ? { ...input, noCompensationReason: reason } : input);
  }
  const moneyField = (pointer: string, label: string, value: string, update: (text: string) => void, max: number) => (
    <TextField
      pointer={pointer}
      label={label}
      inputMode="numeric"
      value={value}
      maxLength={9}
      errors={errors.get(pointer)}
      help={`최대 ${money(max)}`}
      disabled={locked || retryOnly}
      note={Number(value) > max && !errors.has(pointer) ? `${money(max)}까지 입력할 수 있어요` : undefined}
      onChange={(event) => {
        const next = event.currentTarget.value;
        if (!/^\d*$/.test(next)) return;
        edit();
        update(next);
      }}
    />
  );
  let notice: ReactNode = null;
  if (review) {
    const { input } = review;
    notice = (
      <>
        {input.compensation === "remake" ? (
          <p>
            새 픽업 일시 {pickup.replace("T", " ")} ({timeZone})
          </p>
        ) : null}
        {input.compensation === "partial_refund" || input.compensation === "full_refund" ? (
          <p>환불 금액 {money(input.refundAmount ?? limit)}</p>
        ) : null}
        {input.compensation === "other_compensation" ? (
          <>
            <p className="issue-description">{input.otherCompensationNote}</p>
            {input.otherCompensationAmount !== undefined ? (
              <p>보상 금액 {money(input.otherCompensationAmount)}</p>
            ) : null}
          </>
        ) : null}
        {input.compensation === "none" ? <p>보상 없이 신고를 닫아요.</p> : null}
        <p>
          {report?.handoff
            ? "신고한 분에게는 이 건의 답으로 결과를 전해 주세요."
            : input.compensation === "other_compensation"
              ? "손님에게 ‘사장님이 직접 연락해 보상을 처리해 드려요’라고 안내해요."
              : "손님에게 결과 안내가 가요."}
        </p>
        <p>보상을 정하면 되돌릴 수 없어요.</p>
      </>
    );
  }
  const listLink = <OwnerIssueLink href="/owner/orders">주문 목록으로</OwnerIssueLink>;
  const status = (
    <CommandStatus state={state} fields={fields} onRetry={command.retry} disabled={blocked || read.loading} />
  );
  const reasonOpen = Boolean(
    !blocked &&
      !read.loading &&
      !command.busy &&
      confirmation &&
      (state.kind === "confirm" || (risk && failure?.outcome === "field")),
  );
  return (
    <OwnerLayout
      screen="SCR-027"
      title="문제 신고"
      shopName={blocked ? "" : props.shopName}
      back={!blocked && !fatal && report ? orderHref(report.order) : "/owner/orders"}
      busy={locked && !read.loading}
      onNavigate={(href, event) => {
        event.preventDefault();
        if (!locked) onNavigate(href);
      }}
    >
      <section className="owner-orders owner-issue" aria-label="문제 신고">
        {blocked || read.loading ? (
          <IssueLoading title="문제 신고" photo />
        ) : fatal ? (
          <LoadFailure
            failure={fatal}
            notFoundAction={listLink}
            onRetry={() => {
              reset();
              refresh();
            }}
          />
        ) : report ? (
          <>
            <ReportContent
              key={report.issueReportId}
              report={report}
              props={props}
              locked={locked}
              refresh={read.retry}
            />
            {stale ? (
              <div role="status">
                <Banner tone="warning">{stale}</Banner>
              </div>
            ) : null}
            {report.firstReport ? (
              <section className="order-section">
                <h2>첫 신고와 함께 처리해요</h2>
                <p>첫 신고 상태 · {ISSUE_STATUS[report.firstReport.status]}</p>
                <OwnerIssueLink href={issueReportHref(report.firstReport.issueReportId)}>첫 신고 보기</OwnerIssueLink>
              </section>
            ) : report.status !== "reported" ? (
              <ReportResult report={report} />
            ) : null}
            {!reasonOpen ? status : null}
            {canEdit ? (
              <section className="order-section issue-compensation">
                <h2>보상</h2>
                <fieldset className="issue-fields" disabled={locked || retryOnly}>
                  <Choice
                    name="problemKind"
                    label="문제 종류"
                    choices={PROBLEMS}
                    value={kind}
                    error={errors.has("/problemKind") ? "문제 종류를 확인해 주세요" : undefined}
                    onChange={(value) => {
                      edit();
                      setKind(value);
                    }}
                  />
                  <Choice
                    name="compensation"
                    label="보상 종류"
                    choices={COMPENSATIONS}
                    value={compensation}
                    error={errors.has("/compensation") ? "보상 종류를 확인해 주세요" : undefined}
                    onChange={(value) => {
                      edit();
                      setCompensation(value);
                    }}
                  />
                  {compensation === "partial_refund"
                    ? moneyField("/refundAmount", "환불 금액(원)", amount, setAmount, limit)
                    : null}
                  {compensation === "full_refund" ? <p>환불할 잔액 {money(limit)}</p> : null}
                  {compensation === "full_refund" || compensation === "partial_refund" ? (
                    <>
                      {errors.has("/refundAmount") && compensation === "full_refund" ? (
                        <p className="ui-field__error">환불 한도가 바뀌었어요.</p>
                      ) : null}
                      {limit === 0 ? <p>환불할 잔액이 없어요.</p> : null}
                    </>
                  ) : null}
                  {compensation === "other_compensation" ? (
                    <>
                      <IssueTextField
                        pointer="/otherCompensationNote"
                        label="한 일"
                        max={200}
                        errors={errors.get("/otherCompensationNote")}
                        value={note}
                        onChange={(value) => {
                          edit();
                          setNote(value);
                        }}
                      />
                      {moneyField(
                        "/otherCompensationAmount",
                        "보상 금액(원, 선택)",
                        otherAmount,
                        setOtherAmount,
                        MAX_OTHER_AMOUNT,
                      )}
                    </>
                  ) : null}
                  {compensation === "remake" ? (
                    <TextField
                      label="새 픽업 일시"
                      pointer="/remakePickupAt"
                      type="datetime-local"
                      errors={errors.get("/remakePickupAt")}
                      value={pickup}
                      disabled={!timeZone}
                      help={`지금부터 60일 이내${timeZone ? ` · ${timeZone}` : ""}`}
                      note={pickup && !validPickup ? "지금부터 60일 이내의 픽업 일시를 입력해 주세요" : undefined}
                      onChange={(event) => {
                        edit();
                        setPickup(event.currentTarget.value);
                      }}
                    />
                  ) : null}
                </fieldset>
                {compensation === "remake" && zoneRead.failure ? (
                  <LoadFailure
                    failure={classify(
                      zoneRead.failure.status,
                      zoneRead.failure.problem,
                      zoneRead.failure.retryAfterSeconds,
                    )}
                    onRetry={zoneRead.retry}
                  />
                ) : null}
                <div className="issue-actions">
                  {command.busy ? <p role="status">처리하고 있어요. 잠시 뒤 다시 확인해 주세요</p> : null}
                  <Button
                    onClick={prepare}
                    busy={command.busy}
                    kind="primary"
                    disabled={(locked && !command.busy) || !valid || retryOnly}
                  >
                    보상 정하기
                  </Button>
                </div>
              </section>
            ) : null}
          </>
        ) : null}
      </section>
      <ConfirmDialog
        open={review !== null && !blocked}
        title={
          review
            ? review.input.compensation === "none"
              ? "보상 없이 닫을까요?"
              : review.input.compensation === "other_compensation"
                ? "그 밖의 보상으로 남길까요?"
                : review.input.compensation === "remake"
                  ? "재제작으로 정할까요?"
                  : `${COMPENSATIONS[review.input.compensation]}로 정할까요?`
            : "보상 정하기"
        }
        confirmLabel="보상 정하기"
        onCancel={() => setReview(null)}
        onConfirm={() => {
          if (review) send(review.input);
          setReview(null);
        }}
      >
        {notice}
      </ConfirmDialog>
      <ConfirmDialog
        open={reasonOpen}
        title="저장하기 전에 확인해 주세요"
        confirmLabel={
          risk
            ? "그래도 보상 없이 닫기"
            : items.some(({ kind }) => kind !== "closed_day")
              ? "추가로 받기"
              : "이날로 정하기"
        }
        confirmDisabled={risk && !reason.trim()}
        onConfirm={confirmServer}
        onCancel={() => {
          command.reset();
          setReasonReview(null);
          setReason("");
        }}
      >
        {reasonOpen && failure?.outcome === "field" ? status : null}
        {confirmation?.confirm.map(({ kind, day }) => (
          <p key={`${kind}/${day ?? ""}`}>{CONFIRM_COPY[kind]}</p>
        ))}
        {risk ? (
          <IssueTextField
            pointer="/noCompensationReason"
            label="보상 없음 사유"
            max={200}
            value={reason}
            errors={errors.get("/noCompensationReason")}
            onChange={setReason}
          />
        ) : null}
      </ConfirmDialog>
    </OwnerLayout>
  );
}
