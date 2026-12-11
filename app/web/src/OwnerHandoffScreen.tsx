import { useEffect, useRef, useState } from "react";
import { CONNECTION_FAILED } from "./api";
import { IssueLoading, IssuePhotos, IssueTextField, OwnerIssueLink } from "./OwnerIssueParts";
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
import { classify } from "./problems";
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
type Props = Omit<OwnerOrderProps, "orderId"> & { handoffId?: string };

export function OwnerHandoffScreen(props: Props) {
  const id = props.handoffId ?? "";
  const blocked = Boolean(props.sessionChecking || props.sessionFailed || props.logoutPending);
  const sessionBlocked = useRef(blocked);
  sessionBlocked.current = blocked;
  const [openingRevision, setOpeningRevision] = useState<string | null>(null);
  const [description, setDescription] = useState<string | null>(null);
  const [text, setText] = useState("");
  const [stale, setStale] = useState<string | null>(null);
  const [invalidRevision, setInvalidRevision] = useState<string | null>(null);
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
      setStale(STALE[code]);
      setOpeningRevision(null);
      if (reportFailure) resetReport();
      resetAnswer();
      deferOrder();
      refresh("stale");
    }
  }, [
    failure,
    blocked,
    reportFailure,
    onSessionExpired,
    onRegisterShop,
    refresh,
    deferOrder,
    resetReport,
    resetAnswer,
    openingRevision,
    base?.revision,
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
  const answerErrors = fieldErrorsFor(answerFailure?.fieldErrors ?? [], ANSWER_FIELDS).byField.get("/text");
  const answerEnabled =
    handoff?.status === "open" && handoff.reason !== "order_limit" && handoff.reason !== "closed_day";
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
  function sendAnswer() {
    if (!handoff || !answerEnabled || busy || uncertain || !text.trim()) return;
    if (reportFailure) report.reset();
    setOpeningRevision(null);
    setStale(null);
    answer.submit({ baseRevision: handoff.revision, text });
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
            {stale ? (
              <div role="status">
                <Banner tone="warning">{stale}</Banner>
              </div>
            ) : null}
            {handoff.status === "closed_no_answer" ? (
              <Banner tone="warning" detail={time(handoff.closedAt)}>
                답이 없어 닫혔어요
              </Banner>
            ) : null}
            {!openDialog && !answerResult ? reportStatus : null}
            {report.busy ? <p role="status">처리하고 있어요. 잠시 뒤 다시 확인해 주세요</p> : null}
            <section className="order-section">
              <h2>받은 질문</h2>
              <InfoRows
                rows={[
                  ["사유", REASONS[handoff.reason]],
                  ["받은 시각", time(handoff.createdAt)],
                ]}
              />
              {handoff.order ? (
                <OwnerIssueLink
                  href={orderHref(handoff.order)}
                  disabled={busy}
                >{`주문 ${handoff.order.orderNo}`}</OwnerIssueLink>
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
              <h2>손님 말</h2>
              <ul className="issue-list">
                {handoff.customerLines.map((line, index) => (
                  // biome-ignore lint/suspicious/noArrayIndexKey: 서버 응답에 메시지 ID가 없고 받은 순서대로 표시한다.
                  <li key={`${line.at}/${index}`}>
                    <p>
                      {time(line.at)} · {REASONS[line.reason]}
                    </p>
                    {line.text ? <p className="issue-description">{line.text}</p> : null}
                    {line.photos.length ? (
                      <IssuePhotos
                        key={line.photos[0]?.url ?? ""}
                        photos={line.photos}
                        refresh={() => {
                          if (!busy && !uncertain) refresh();
                        }}
                      />
                    ) : null}
                    {line.order && line.order.orderId !== orderId ? (
                      <OwnerIssueLink
                        href={orderHref(line.order)}
                        disabled={busy}
                      >{`주문 ${line.order.orderNo}`}</OwnerIssueLink>
                    ) : null}
                  </li>
                ))}
              </ul>
              <OwnerIssueLink href={`/owner/consultations/${handoff.consultationId}`} disabled={busy}>
                상담 대화 전체 보기
              </OwnerIssueLink>
            </section>
            {handoff.answerText || answerEnabled ? (
              <section className="order-section">
                {!answerEnabled ? <h2>답</h2> : null}
                <CommandStatus
                  state={answer.state}
                  fields={ANSWER_FIELDS}
                  disabled={busy}
                  onRetry={answer.retry}
                  done={({ delivery }) =>
                    delivery === "sent" ? "손님에게 보냈어요" : "손님이 채널 친구가 아니어서 다음 대화 때 먼저 전해요"
                  }
                />
                {handoff.answerText ? <p className="issue-description">{handoff.answerText}</p> : null}
                {answerEnabled ? (
                  <>
                    {!handoff.customerChannelFriend ? <p>손님이 채널 친구가 아니어서 다음 대화 때 전해요.</p> : null}
                    <IssueTextField
                      pointer="/text"
                      label="답"
                      value={text}
                      max={1000}
                      errors={answerErrors}
                      disabled={busy || uncertain}
                      onChange={(value) => {
                        if (answerFailure) answer.reset();
                        setText(value);
                      }}
                    />
                    <Button onClick={sendAnswer} busy={answer.busy} disabled={busy || uncertain || !text.trim()}>
                      보내기
                    </Button>
                  </>
                ) : null}
              </section>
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
    </OwnerLayout>
  );
}
