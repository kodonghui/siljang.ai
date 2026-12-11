import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import { InfoRows, OrderContent, OrderPhotos, orderStatusText, QuoteSummary, time } from "./OwnerOrderParts";
import { type CustomDecisionInput, decideCustomOrder } from "./owner-custom-decision-api";
import { awaitingAmount } from "./owner-order-detail-api";
import type { Order, OrderCommandResult, QuoteView } from "./owner-order-types";
import { money, orderHref } from "./owner-orders-api";
import { classify, type Failure } from "./problems";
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
import { type OwnerOrderProps, useOwnerOrder } from "./useOwnerOrder";
import "./owner-order-detail.css";
import "./owner-custom-decision.css";

const fields = ["/amount", "/amountChangeReason", "/rejectReason"];
const doneText = (r: OrderCommandResult) =>
  r.paymentRequest === null
    ? "거절했어요. 손님에게 알렸어요"
    : awaitingAmount(r.paymentRequest)
      ? "수락했어요. 손님이 새 금액을 확인하면 결제 안내가 가요"
      : "수락했어요. 손님에게 결제 안내를 보냈어요";
function requestState(order: Order) {
  if (order.cancelKind === "no_answer") return "답 없어 닫힘";
  return "이미 처리됐어요";
}
function DecisionForm({
  order,
  quote,
  at,
  shopId,
  onRefresh,
  onStale,
  onFatal,
  onDone,
  onBusy,
}: {
  order: Order;
  quote: QuoteView;
  at: number;
  shopId: string;
  onRefresh: () => void;
  onStale: (failure: Failure) => void;
  onFatal: (failure: Failure) => void;
  onDone: (text: string) => void;
  onBusy: (busy: boolean) => void;
}) {
  const [amount, setAmount] = useState("");
  const [reason, setReason] = useState("");
  const [rejectReason, setRejectReason] = useState("");
  const [rejecting, setRejecting] = useState(false);
  const [notice, setNotice] = useState<CustomDecisionInput | null>(null);
  const [sentDecision, setSentDecision] = useState<CustomDecisionInput["decision"] | null>(null);
  const [local, setLocal] = useState<Record<string, string>>({});
  const command = useCommand<CustomDecisionInput, OrderCommandResult>(
    (input, key) => decideCustomOrder(order.orderId, shopId, input, key),
    { confirmationKeepsKey: true },
  );
  const callbacks = useRef({ onStale, onFatal, onDone, onBusy });
  callbacks.current = { onStale, onFatal, onDone, onBusy };
  useEffect(() => {
    if (command.state.kind === "done") callbacks.current.onDone(doneText(command.state.data));
    else if (command.state.kind === "failed") {
      const f = command.state.failure;
      if (
        f.status === 409 &&
        ["version_conflict", "already_decided", "order_cancelled", "invalid_state"].includes(f.code ?? "")
      )
        callbacks.current.onStale(f);
      else if (f.status === 401 || f.status === 404) callbacks.current.onFatal(f);
    }
  }, [command.state]);
  const pending = command.busy || command.state.kind === "confirm" || command.state.kind === "done" || command.blocked;
  useEffect(() => {
    callbacks.current.onBusy(pending);
    return () => callbacks.current.onBusy(false);
  }, [pending]);
  const failure = command.state.kind === "failed" ? command.state.failure : null;
  const byField = fieldErrorsFor(failure?.fieldErrors ?? [], fields).byField;
  const num = /^\d+$/.test(amount) ? Number(amount) : NaN;
  const seen = quote.displayKind === "range" ? (quote.amountMax ?? quote.amount) : quote.amount;
  const validAmount = Number.isInteger(num) && num >= 1 && num <= 10000000;
  const high = validAmount && num > seen;
  const summary = validAmount
    ? `손님에게 ${money(num)} 결제 안내가 가요.${high ? ` 보신 금액 ${money(seen)}보다 높아 손님이 먼저 확인해요` : ""}`
    : "";
  const content = order.details.find((d) => d.version === order.version);
  function edit() {
    if (command.state.kind === "failed") command.reset();
    setLocal({});
  }
  function prepare(decision: CustomDecisionInput["decision"]) {
    if (pending || notice) return;
    const errors: Record<string, string> = {};
    if (decision === "accept_with_amount") {
      if (!amount) errors["/amount"] = "최종 금액을 넣어 주세요";
      else if (!validAmount) errors["/amount"] = "1원~10,000,000원으로 정해 주세요";
      else if (quote.displayKind !== "fixed" && num < quote.amount)
        errors["/amount"] = `견적의 아래 끝(${money(quote.amount)})보다 낮게 정할 수 없어요`;
      if (!reason.trim() || [...reason].length > 200) errors["/amountChangeReason"] = "사유를 1~200자로 넣어 주세요";
    }
    if (decision === "reject" && [...rejectReason].length > 200)
      errors["/rejectReason"] = "사유는 200자까지 넣을 수 있어요";
    setLocal(errors);
    if (Object.keys(errors).length) return;
    command.reset();
    setNotice({
      baseRevision: order.revision,
      decision,
      ...(decision === "accept_with_amount"
        ? { amount: num, amountChangeReason: reason }
        : decision === "reject"
          ? { rejectReason }
          : {}),
    });
  }
  const notifyText =
    notice?.decision === "reject"
      ? "손님에게 거절 안내가 가요. 거절한 요청은 되돌릴 수 없어요"
      : notice?.decision === "accept_with_amount"
        ? high
          ? "손님에게 정한 금액과 사유가 가요. 손님이 새 금액을 먼저 확인해요"
          : "손님에게 정한 금액과 사유가 가요"
        : "손님에게 결제 안내가 가요";
  return (
    <>
      <div className="custom-decision-columns" inert={pending}>
        <section className="order-section">
          <OrderPhotos photos={order.referencePhotos} at={at} onRefresh={onRefresh} />
        </section>
        <section className="order-section">
          <h2>요청 내용</h2>
          <InfoRows
            rows={[
              ["주문번호", order.orderNo],
              ["요청 시각", time(order.requestedAt)],
            ]}
          />
          {content ? <OrderContent detail={content} privateContact={false} /> : null}
          <QuoteSummary quote={quote} day={order.day} />
          <TextField
            pointer="/amount"
            label="최종 금액"
            inputMode="numeric"
            value={amount}
            disabled={pending}
            help={quote.displayKind !== "fixed" ? `${money(quote.amount)} 이상` : undefined}
            note={local["/amount"]}
            errors={byField.get("/amount")}
            messages={{
              required: "최종 금액을 넣어 주세요",
              below_quote_min: `견적의 아래 끝(${money(quote.amount)})보다 낮게 정할 수 없어요`,
            }}
            onChange={(e) => {
              edit();
              setAmount(e.target.value);
            }}
          />
          <Field
            pointer="/amountChangeReason"
            label="금액 변경 사유"
            note={local["/amountChangeReason"]}
            errors={byField.get("/amountChangeReason")}
          >
            {(ids) => (
              <textarea
                {...ids}
                maxLength={200}
                rows={3}
                value={reason}
                disabled={pending}
                onChange={(e) => {
                  edit();
                  setReason(e.target.value);
                }}
              />
            )}
          </Field>
          {summary ? (
            <p className="custom-decision-preview" role="status">
              {summary}
            </p>
          ) : null}
          {rejecting ? (
            <Field
              pointer="/rejectReason"
              label="거절 사유"
              note={local["/rejectReason"]}
              errors={byField.get("/rejectReason")}
            >
              {(ids) => (
                <textarea
                  {...ids}
                  maxLength={200}
                  rows={3}
                  value={rejectReason}
                  disabled={pending}
                  onChange={(e) => {
                    edit();
                    setRejectReason(e.target.value);
                  }}
                />
              )}
            </Field>
          ) : null}
        </section>
      </div>
      {Object.keys(local).length ? <Banner tone="danger">입력한 내용을 확인해 주세요</Banner> : null}
      <CommandStatus state={command.state} fields={fields} disabled={pending} onRetry={command.retry} />
      {command.busy ? <p role="status">처리하고 있어요. 잠시 뒤 다시 확인해 주세요</p> : null}
      <div className="custom-decision-actions">
        {quote.displayKind === "fixed" ? (
          <Button
            kind="primary"
            disabled={pending}
            busy={command.busy && sentDecision === "accept"}
            onClick={() => prepare("accept")}
          >
            수락
          </Button>
        ) : null}
        <Button
          kind="primary"
          disabled={pending}
          busy={command.busy && sentDecision === "accept_with_amount"}
          onClick={() => prepare("accept_with_amount")}
        >
          금액 변경 수락
        </Button>
        <Button
          kind="danger"
          disabled={pending}
          busy={command.busy && sentDecision === "reject"}
          onClick={() => (rejecting ? prepare("reject") : setRejecting(true))}
        >
          {rejecting ? "거절하기" : "거절"}
        </Button>
      </div>
      <ConfirmDialog
        open={notice !== null}
        title={notice?.decision === "reject" ? "거절할까요?" : "수락할까요?"}
        confirmLabel={notice?.decision === "reject" ? "거절하기" : "수락하기"}
        onCancel={() => setNotice(null)}
        onConfirm={() => {
          if (notice) {
            setSentDecision(notice.decision);
            command.submit(notice);
            setNotice(null);
          }
        }}
      >
        {notifyText}
      </ConfirmDialog>
      <ConfirmRequired
        items={command.state.kind === "confirm" ? command.state.items : null}
        confirmLabel="추가로 받기"
        onConfirm={command.confirm}
        onCancel={command.cancelConfirm}
      />
    </>
  );
}
export function OwnerCustomDecisionScreen(props: OwnerOrderProps) {
  const location = useLocation();
  const id = props.orderId ?? location.pathname.split("/")[3] ?? "";
  const read = useOwnerOrder(props, id);
  const order = read.order;
  const href = orderHref({ orderId: id });
  const [stale, setStale] = useState<string | null>(null);
  const [fatal, setFatal] = useState<Failure | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [commandBusy, setCommandBusy] = useState(false);
  const navigate = useRef(props.onNavigate);
  navigate.current = props.onNavigate;
  useEffect(() => {
    if (!done || read.blocked) return;
    const timer = setTimeout(() => navigate.current(href), 3000);
    return () => clearTimeout(timer);
  }, [done, read.blocked, href]);
  useEffect(() => {
    if (read.blocked) {
      setDone(null);
      setFatal(null);
      setStale(null);
    }
  }, [read.blocked]);
  const canDecide = order?.kind === "custom" && order.status === "requested" && order.quote !== null;
  const failure = read.failure
    ? classify(read.failure.status, read.failure.problem, read.failure.retryAfterSeconds)
    : fatal;
  return (
    <OwnerLayout
      screen="SCR-022"
      title="맞춤 주문 검토"
      back={href}
      shopName={read.blocked ? "" : props.shopName}
      busy={read.loading || commandBusy}
      onNavigate={(to, e) => {
        e.preventDefault();
        if (!read.loading && !commandBusy) props.onNavigate(to);
      }}
    >
      <section className="owner-orders owner-custom-decision" aria-label="맞춤 주문 검토">
        {read.loading ? (
          <div className="custom-decision-columns">
            <section className="order-section">
              <h2>참고 사진</h2>
              <div className="order-photo-placeholder" />
              <Skeleton label="주문을 불러오고 있어요" />
            </section>
            <section className="order-section">
              <h2>요청 내용</h2>
              <Skeleton rows={6} />
            </section>
          </div>
        ) : failure ? (
          <LoadFailure
            failure={failure}
            onRetry={() => {
              setFatal(null);
              void read.read();
            }}
            notFoundAction={<Button onClick={() => props.onNavigate("/owner/orders")}>주문 목록으로</Button>}
          />
        ) : done ? (
          <Banner tone="success" actions={<Button onClick={() => props.onNavigate(href)}>주문 상세</Button>}>
            {done}
          </Banner>
        ) : order ? (
          <>
            {stale ? <Banner tone="warning">{stale}</Banner> : null}
            {canDecide && order.quote ? (
              <DecisionForm
                key={order.revision}
                order={order}
                quote={order.quote}
                at={read.at}
                shopId={props.shopId}
                onRefresh={() => void read.read()}
                onStale={(f) => {
                  setStale(f.message);
                  void read.read();
                }}
                onFatal={(f) => {
                  setFatal(f);
                  if (f.status === 401) props.onSessionExpired();
                }}
                onDone={setDone}
                onBusy={setCommandBusy}
              />
            ) : (
              <div className="order-section">
                <Banner tone="warning" actions={<Button onClick={() => props.onNavigate(href)}>주문 상세</Button>}>
                  {stale ? orderStatusText(order) : requestState(order)}
                </Banner>
                <InfoRows
                  rows={[
                    ["주문번호", order.orderNo],
                    ["상태", orderStatusText(order)],
                    ["금액", money(order.amount)],
                    ["닫힌 시각", time(order.cancelledAt)],
                  ]}
                />
                {order.cancelKind === "no_answer" ? <p>답이 없어 닫혔어요. 손님에게 알렸어요</p> : null}
              </div>
            )}
          </>
        ) : null}
        {props.logoutFailure ? <LoadFailure failure={props.logoutFailure} onRetry={props.onLogout} /> : null}
        <Button disabled={read.loading || commandBusy} onClick={props.onLogout}>
          로그아웃
        </Button>
      </section>
    </OwnerLayout>
  );
}
