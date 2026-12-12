import { Fragment, type ReactNode, useEffect, useId, useRef, useState } from "react";
import { CONNECTION_FAILED } from "./api";
import { formatKoreanDate } from "./format-date";
import { IssueDescription, IssueLoading, IssuePhotos, IssueTextField, OwnerIssueLink } from "./OwnerIssueParts";
import { InfoRows, time } from "./OwnerOrderParts";
import {
  answerHandoff,
  fetchHandoff,
  ISSUE_STATUS,
  issueReportHref,
  reportHandoffIssue,
} from "./owner-issue-report-api";
import { fetchOwnerOrder } from "./owner-order-detail-api";
import type { Handoff, HandoffAnswerInput, IssueFromHandoffInput } from "./owner-order-types";
import { orderHref } from "./owner-orders-api";
import { classify, fieldReasonText } from "./problems";
import { Banner, Button, CommandStatus, ConfirmDialog, fieldErrorsFor, LoadFailure, OwnerLayout } from "./ui";
import { useCommand } from "./useCommand";
import type { OwnerOrderProps } from "./useOwnerOrder";
import { useVersionedRead } from "./useVersionedRead";
import "./owner-issue-report.css";

const REASONS: Record<Handoff["reason"], string> = {
  edibility: "먹어도 되는지 묻는 질문",
  cannot_answer: "답할 수 없는 질문",
  closed_day: "마감된 날 문의",
  legal_medical: "법·의료 질문",
  customer_request: "손님 요청",
  other_user: "다른 카카오 사용자",
  pre_receipt_issue: "받기 전 문제",
  ai_failure: "AI 오류",
  ai_cost_limit: "AI 비용 한도",
  callback_timeout: "콜백 시간 초과",
  masking_failed: "마스킹 실패",
  empty_answer: "빈 답",
  clause_missing: "조문 없음",
  order_limit: "결제 기다림 주문 한도",
};
const STALE = {
  version_conflict: "그 사이 바뀌었어요. 지금 상태를 확인해 주세요",
  invalid_state: "지금 상태에서는 할 수 없어요",
  already_decided: "이미 처리됐어요",
};
const REPORT_ACTION = "이 주문의 문제 신고로 남기기";
const REPORT_FIELDS = ["/description"];
const ANSWER_FIELDS = ["/text"];
const DECISIONS = {
  closed_day: { field: "dayDecision", pointer: "/dayDecision", accepted: "추가 수락", label: "마감된 날 주문" },
  order_limit: {
    field: "limitDecision",
    pointer: "/limitDecision",
    accepted: "한도를 넘겨 받기",
    label: "결제 기다림 주문 한도",
  },
} as const;
type Decision = "accepted" | "declined";
type Props = Omit<OwnerOrderProps, "orderId"> & { handoffId?: string };

function HandoffWait({
  dueAt,
  status,
  clockOffsetMs,
}: {
  dueAt: string;
  status: Handoff["waitStatus"];
  clockOffsetMs: number;
}) {
  const due = Date.parse(dueAt);
  const [localNow, setLocalNow] = useState(Date.now);
  const now = localNow + clockOffsetMs;
  useEffect(() => {
    if (status !== "waiting" || now >= due) return;
    const timer = window.setTimeout(() => setLocalNow(Date.now()), Math.min(due - now, 60000));
    return () => window.clearTimeout(timer);
  }, [due, now, status]);
  return status === "late" || (status === "waiting" && now >= due) ? "지연" : `${time(dueAt)}까지`;
}

export function OwnerHandoffScreen(props: Props) {
  const id = props.handoffId ?? "";
  const blocked = Boolean(props.sessionChecking || props.sessionFailed || props.logoutPending);
  const sessionBlocked = useRef(blocked);
  sessionBlocked.current = blocked;
  const [openingRevision, setOpeningRevision] = useState<string | null>(null);
  const [description, setDescription] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [decision, setDecision] = useState<Decision | null>(null);
  const [pendingAnswer, setPendingAnswer] = useState<HandoffAnswerInput | null>(null);
  const [stale, setStale] = useState<{ message: string; detail: string | null; closedAnswer: boolean } | null>(null);
  const [invalidRevision, setInvalidRevision] = useState<string | null>(null);
  const decisionErrorId = useId();
  const messageHeading = useRef<HTMLHeadingElement>(null);
  const { onSessionExpired, onRegisterShop, onNavigate } = props;
  const read = useVersionedRead<Handoff>(
    async (signal) => {
      const reported = report.state.kind === "done";
      const answered = answer.state.kind === "done";
      const response = await fetchHandoff(id, props.shopId, signal);
      if (response.ok && !signal.aborted) {
        if (reported) report.reset();
        if (answered) answer.reset();
      }
      return response;
    },
    {
      sessionChecking: blocked,
      onSessionExpired,
      onRegisterShop,
    },
  );
  const base = read.result?.response.ok ? read.result.response.data : null;
  const report = useCommand(
    (input: IssueFromHandoffInput, key) =>
      sessionBlocked.current || !base?.order
        ? Promise.resolve(CONNECTION_FAILED)
        : reportHandoffIssue(id, props.shopId, base.order.orderId, input, key),
    { singleInProgressRetry: true },
  );
  const answer = useCommand(
    (input: HandoffAnswerInput, key) =>
      sessionBlocked.current ? Promise.resolve(CONNECTION_FAILED) : answerHandoff(id, props.shopId, input, key),
    {
      singleInProgressRetry: true,
    },
  );
  const reportResult = report.state.kind === "done" ? report.state.data : null;
  const answerResult = answer.state.kind === "done" ? answer.state.data : null;
  const handoff = answerResult?.handoff ?? reportResult?.handoff ?? base;
  const orderId = handoff?.order?.orderId;
  const eligible =
    handoff?.reason === "other_user" && handoff.status === "open" && !handoff.issueReport && Boolean(orderId);
  const order = useVersionedRead((signal) => fetchOwnerOrder(orderId ?? "", props.shopId, signal), {
    sessionChecking: blocked || read.loading || !eligible,
    onSessionExpired,
    onRegisterShop,
  });
  const orderResponse = order.result?.response;
  const received =
    orderResponse?.ok && orderResponse.data.orderId === orderId && orderResponse.data.status === "received";
  const reportFailure = report.state.kind === "failed" ? report.state.failure : null;
  const answerFailure = answer.state.kind === "failed" ? answer.state.failure : null;
  const failure = reportFailure ?? answerFailure;
  const { read: refresh, deferRead } = read;
  const deferOrder = order.deferRead;
  const resetAnswer = answer.reset;
  const resetReport = report.reset;
  useEffect(() => {
    if (blocked) {
      setOpeningRevision(null);
      setPendingAnswer(null);
      deferRead();
      deferOrder();
    }
  }, [blocked, deferRead, deferOrder]);
  useEffect(() => {
    if (!failure || blocked) return;
    if (failure.status === 401) onSessionExpired();
    if (failure.code === "shop_not_registered") onRegisterShop?.();
    const code = failure.code;
    if (code === "version_conflict" || code === "invalid_state" || code === "already_decided") {
      if (code === "invalid_state" && reportFailure) setInvalidRevision(openingRevision ?? base?.revision ?? null);
      setStale({
        message: STALE[code],
        detail: code === "invalid_state" && answerFailure && base?.reason === "order_limit" ? failure.detail : null,
        closedAnswer: code === "invalid_state" && answerFailure !== null,
      });
      setOpeningRevision(null);
      setPendingAnswer(null);
      if (reportFailure) resetReport();
      resetAnswer();
      deferOrder();
      refresh("stale");
    }
  }, [
    failure,
    blocked,
    reportFailure,
    answerFailure,
    onSessionExpired,
    onRegisterShop,
    refresh,
    deferOrder,
    resetReport,
    resetAnswer,
    openingRevision,
    base?.revision,
    base?.reason,
  ]);
  const busy = blocked || read.loading || report.busy || report.blocked || answer.busy || answer.blocked;
  const uncertain = failure !== null && failure.outcome !== "field";
  const canReport = eligible && received && !order.loading && !order.failure && invalidRevision !== handoff?.revision;
  const openDialog =
    openingRevision !== null && openingRevision === handoff?.revision && canReport && !busy && !uncertain;
  const loading = blocked || read.loading;
  const fatal = read.failure
    ? classify(read.failure.status, read.failure.problem, read.failure.retryAfterSeconds)
    : failure?.status === 404 || failure?.status === 401
      ? failure
      : null;
  const descriptionErrors = fieldErrorsFor(reportFailure?.fieldErrors ?? [], REPORT_FIELDS).byField.get("/description");
  const answerEnabled = handoff?.status === "open";
  const special =
    handoff?.reason === "closed_day" || handoff?.reason === "order_limit" ? DECISIONS[handoff.reason] : null;
  const decisionLabel = (value: Decision) => (value === "accepted" ? special?.accepted : "받지 않음");
  const answerFields = special ? [...ANSWER_FIELDS, special.pointer] : ANSWER_FIELDS;
  const answerErrors = fieldErrorsFor(answerFailure?.fieldErrors ?? [], answerFields).byField;
  const decisionErrors = special ? answerErrors.get(special.pointer) : undefined;
  const readyToAnswer = answerEnabled && (special ? decision !== null : Boolean(text.trim()));
  const answerDialog =
    pendingAnswer !== null && pendingAnswer.baseRevision === handoff?.revision && readyToAnswer && !busy && !uncertain;
  const questionRows: [string, ReactNode][] = [];
  if (handoff) {
    questionRows.push(["사유", REASONS[handoff.reason]], ["받은 시각", time(handoff.createdAt)]);
    if (handoff.status === "open" && handoff.waitDueAt)
      questionRows.push([
        "기다림",
        <HandoffWait
          key="wait"
          dueAt={handoff.waitDueAt}
          status={handoff.waitStatus}
          clockOffsetMs={read.result?.response.ok ? (read.result.response.clockOffsetMs ?? 0) : 0}
        />,
      ]);
    if (handoff.requestedDay) questionRows.push(["원한 날짜", formatKoreanDate(handoff.requestedDay)]);
  }
  function prepare() {
    if (!handoff || !canReport || busy || uncertain) return;
    setDescription(
      (previous) =>
        previous ??
        [
          ...handoff.customerLines
            .map((line) => line.text)
            .filter(Boolean)
            .join("\n"),
        ]
          .slice(0, 1000)
          .join(""),
    );
    setOpeningRevision(handoff.revision);
  }
  function sendIssue() {
    if (!openDialog || !description?.trim() || !openingRevision) return;
    setStale(null);
    report.submit({ baseRevision: openingRevision, description });
  }
  function prepareAnswer() {
    if (!handoff || !readyToAnswer || busy || uncertain) return;
    setPendingAnswer({
      baseRevision: handoff.revision,
      ...(text.trim() ? { text } : {}),
      ...(special && decision ? { [special.field]: decision } : {}),
    });
  }
  function sendAnswer() {
    if (!pendingAnswer || !answerDialog) return;
    if (reportFailure) report.reset();
    setOpeningRevision(null);
    setPendingAnswer(null);
    setStale(null);
    answer.submit(pendingAnswer);
  }
  const reportStatus = (
    <CommandStatus
      state={report.state}
      fields={REPORT_FIELDS}
      onRetry={report.retry}
      disabled={busy}
      done={({ outcome }) => (outcome === "done" ? "문제 신고로 남겼어요" : "이미 문제 신고로 남겼어요")}
    />
  );
  return (
    <OwnerLayout
      screen="SCR-017"
      title="에스컬레이션 건"
      shopName={blocked ? "" : props.shopName}
      back="/owner"
      busy={busy && !loading}
      onNavigate={(href, event) => {
        event.preventDefault();
        if (!busy) onNavigate(href);
      }}
    >
      <section className="owner-orders owner-issue" aria-label="에스컬레이션 건">
        {loading ? (
          <IssueLoading title="에스컬레이션 건" />
        ) : fatal ? (
          <LoadFailure
            failure={fatal}
            notFoundAction={<OwnerIssueLink href="/owner">할 일 목록으로</OwnerIssueLink>}
            onRetry={read.retry}
          />
        ) : handoff ? (
          <>
            {stale && !(handoff.status === "closed_no_answer" && stale.closedAnswer) ? (
              <div role="status">
                <Banner tone="warning" detail={handoff.status === "open" ? stale.detail : null}>
                  {stale.message}
                </Banner>
              </div>
            ) : null}
            {handoff.status === "closed_no_answer" ? (
              <Banner tone="warning" detail={time(handoff.closedAt)}>
                답이 없어 닫혔어요
              </Banner>
            ) : null}
            {!openDialog && !answerResult ? reportStatus : null}
            {report.busy || answer.busy ? <p role="status">처리하고 있어요. 잠시 뒤 다시 확인해 주세요</p> : null}
            <section className="order-section">
              <h2>받은 질문</h2>
              <InfoRows rows={questionRows} />
              {handoff.order ? (
                <OwnerIssueLink
                  href={orderHref(handoff.order)}
                  disabled={busy}
                >{`주문 ${handoff.order.orderNo}`}</OwnerIssueLink>
              ) : null}
              {handoff.reason === "order_limit" ? (
                <div className="issue-linked">
                  <h3>이 손님의 결제 기다림 주문</h3>
                  {handoff.awaitingPaymentOrders.length ? (
                    <ul className="issue-list">
                      {handoff.awaitingPaymentOrders.map((order) => (
                        <li key={order.orderId}>
                          <OwnerIssueLink
                            href={orderHref(order)}
                            disabled={busy}
                          >{`주문 ${order.orderNo}`}</OwnerIssueLink>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p>이 손님이 지금 결제를 기다리는 주문은 없어요.</p>
                  )}
                </div>
              ) : null}
              {canReport ? (
                <Button
                  kind="secondary"
                  onClick={prepare}
                  busy={report.busy}
                  disabled={(busy && !report.busy) || uncertain}
                >
                  {REPORT_ACTION}
                </Button>
              ) : null}
              {eligible && order.failure && order.failure.status !== 404 ? (
                <LoadFailure
                  failure={classify(order.failure.status, order.failure.problem, order.failure.retryAfterSeconds)}
                  onRetry={order.retry}
                />
              ) : null}
              {handoff.issueReport ? (
                <div className="issue-linked">
                  <p>
                    {ISSUE_STATUS[handoff.issueReport.status]} · {time(handoff.issueReport.reportedAt)}{" "}
                    {handoff.issueReport.late ? <span className="order-status">기한 뒤</span> : null}
                  </p>
                  <OwnerIssueLink href={issueReportHref(handoff.issueReport.issueReportId)} disabled={busy}>
                    문제 신고 보기
                  </OwnerIssueLink>
                </div>
              ) : null}
            </section>
            <section className="order-section">
              <h2 ref={messageHeading} tabIndex={-1}>
                손님 말
              </h2>
              <ul className="issue-list">
                {handoff.customerLines.map((line, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 서버 응답에 메시지 ID가 없고 받은 순서대로 표시한다.
                  <Fragment key={`${line.at}/${index}`}>
                    {index === 1 && (handoff.omittedQuestionCount ?? 0) > 0 ? (
                      <li>{handoff.omittedQuestionCount}개 질문은 생략됐어요</li>
                    ) : null}
                    <li>
                      <p>
                        {time(line.at)} · {REASONS[line.reason]}
                      </p>
                      {line.text ? <IssueDescription description={line.text} disabled={busy} /> : null}
                      {line.photos.length ? (
                        <IssuePhotos
                          key={line.photos[0]?.url ?? ""}
                          photos={line.photos}
                          disabled={busy || uncertain}
                          refresh={() => {
                            if (!busy && !uncertain) refresh();
                          }}
                        />
                      ) : null}
                      {line.order && (index > 0 || line.order.orderId !== orderId) ? (
                        <OwnerIssueLink
                          href={orderHref(line.order)}
                          disabled={busy}
                        >{`주문 ${line.order.orderNo}`}</OwnerIssueLink>
                      ) : null}
                    </li>
                  </Fragment>
                ))}
              </ul>
              <OwnerIssueLink href={`/owner/consultations/${handoff.consultationId}`} disabled={busy}>
                상담 대화 전체 보기
              </OwnerIssueLink>
            </section>
            {handoff.status === "answered" || answerEnabled ? (
              <section className={`order-section${answerEnabled ? " issue-compensation" : ""}`}>
                {!answerEnabled ? <h2>보낸 답</h2> : null}
                <CommandStatus
                  state={answer.state}
                  fields={answerFields}
                  disabled={busy}
                  onRetry={answer.retry}
                  done={({ delivery }) => (delivery === "sent" ? "손님에게 전해요" : "다음 대화 때 먼저 전해요")}
                />
                {handoff.answerText ? <p className="issue-description">{handoff.answerText}</p> : null}
                {handoff.status === "answered" ? <HandoffAnswerSummary handoff={handoff} /> : null}
                {answerEnabled ? (
                  <>
                    {special ? (
                      <fieldset
                        className="issue-choices"
                        disabled={busy || uncertain}
                        aria-invalid={decisionErrors ? true : undefined}
                        aria-describedby={decisionErrors ? decisionErrorId : undefined}
                      >
                        <legend>{special.label}</legend>
                        <div>
                          {(["accepted", "declined"] as const).map((value) => (
                            <label key={value}>
                              <input
                                type="radio"
                                name={special.field}
                                checked={decision === value}
                                onChange={() => {
                                  if (answerFailure) answer.reset();
                                  setDecision(value);
                                }}
                              />
                              {decisionLabel(value)}
                            </label>
                          ))}
                        </div>
                        {decisionErrors ? (
                          <p id={decisionErrorId} className="ui-field__error">
                            {decisionErrors.map((code) => fieldReasonText(code)).join(" · ")}
                          </p>
                        ) : null}
                      </fieldset>
                    ) : null}
                    {!handoff.customerChannelFriend ? <p>손님이 채널 친구가 아니어서 다음 대화 때 전해요.</p> : null}
                    <IssueTextField
                      pointer="/text"
                      label="답"
                      value={text}
                      max={1000}
                      errors={answerErrors.get("/text")}
                      disabled={busy || uncertain}
                      onChange={(value) => {
                        if (answerFailure) answer.reset();
                        setText(value);
                      }}
                    />
                    <div className="issue-actions">
                      <Button
                        kind="primary"
                        onClick={prepareAnswer}
                        busy={answer.busy}
                        disabled={(busy && !answer.busy) || uncertain || !readyToAnswer}
                      >
                        보내기
                      </Button>
                    </div>
                  </>
                ) : null}
              </section>
            ) : null}
            {!answerEnabled ? (
              <>
                {stale && text ? (
                  <section className="order-section">
                    <h2>쓰던 답</h2>
                    <p className="issue-description">{text}</p>
                  </section>
                ) : null}
                <OwnerIssueLink href="/owner">할 일 목록으로</OwnerIssueLink>
              </>
            ) : null}
          </>
        ) : null}
      </section>
      <ConfirmDialog
        open={Boolean(openDialog)}
        title="이 주문의 문제 신고로 남길까요?"
        confirmLabel="문제 신고로 남기기"
        onConfirm={sendIssue}
        confirmDisabled={!description?.trim()}
        onCancel={() => {
          setOpeningRevision(null);
          if (reportFailure?.outcome === "field") report.reset();
        }}
      >
        <p>보상은 문제 신고에서 정해요. 신고한 분에게는 이 건의 답으로 결과를 전해 주세요.</p>
        {openDialog ? reportStatus : null}
        <IssueTextField
          pointer="/description"
          label="신고 설명"
          value={description ?? ""}
          max={1000}
          errors={descriptionErrors}
          onChange={(value) => {
            if (reportFailure) report.reset();
            setDescription(value);
          }}
        />
      </ConfirmDialog>
      <ConfirmDialog
        open={answerDialog}
        title="손님에게 보낼까요?"
        confirmLabel="보내기"
        onConfirm={sendAnswer}
        onCancel={() => setPendingAnswer(null)}
        fallbackFocus={messageHeading}
      >
        {decision && special ? <p>{decisionLabel(decision)}</p> : null}
        {pendingAnswer?.text ? <p className="issue-description">{pendingAnswer.text}</p> : null}
        {!handoff?.customerChannelFriend ? <p>다음 대화 때 먼저 전해요.</p> : null}
      </ConfirmDialog>
    </OwnerLayout>
  );
}

function HandoffAnswerSummary({ handoff }: { handoff: Handoff }) {
  const dayDecision = handoff.dayDecision;
  const chosen = dayDecision ?? handoff.limitDecision;
  const expiresAt = dayDecision ? handoff.dayAcceptExpiresAt : handoff.limitAcceptExpiresAt;
  const used = dayDecision ? handoff.dayUsedOrder : handoff.limitUsedOrder;
  const rows: [string, ReactNode][] = [["답한 시각", time(handoff.answeredAt)]];
  if (chosen) {
    rows.push(["결정", chosen === "declined" ? "받지 않음" : dayDecision ? "추가 수락" : "한도를 넘겨 받기"]);
  }
  if (expiresAt) rows.push([dayDecision ? "추가 수락 기한" : "한도를 넘겨 받는 기한", time(expiresAt)]);
  if (used)
    rows.push([
      "주문 요청에 씀",
      <OwnerIssueLink key={used.orderId} href={orderHref(used)}>{`주문 ${used.orderNo}`}</OwnerIssueLink>,
    ]);
  return <InfoRows rows={rows} />;
}
