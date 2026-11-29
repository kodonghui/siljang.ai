import { type MouseEventHandler, useEffect, useState } from "react";
import { type ApiResult, request } from "./api";
import { classify } from "./problems";
import { Button, LoadFailure, Skeleton } from "./ui";
import { useCommand } from "./useCommand";
import "./operator-demo.css";

export const OPERATOR_DEMO_PATH = "/operator/demo";

type DemoCommand =
  | { action: "seed" | "clear"; body: Record<string, never> }
  | { action: "message"; body: { guest: number; utterance: string } }
  | { action: "deposit"; body: { paymentRequestId: string; amount: number } }
  | { action: "job"; body: { job: "payment_due" | "day_before_notice" } };

interface DemoState {
  readonly seeded: boolean;
  readonly shopId: string | null;
  readonly orders: readonly {
    orderNo: string;
    status: string;
    pickupDay: string;
    paymentRequestId: string;
    paymentStatus: string;
    amount: number;
    hasPickupNotice: boolean;
  }[];
  readonly deposits: readonly { id: string; orderNo: string; amount: number; receivedAt: string }[];
  readonly replayed?: boolean;
  readonly result?: { outcome: string; card: unknown } | { job: string; changed: number };
}

const ORDER_STATUS: Record<string, string> = {
  awaiting_payment: "결제 기다림",
  payment_overdue: "결제 기한 지남",
  confirmed: "확정",
  received: "픽업 완료",
};
const PAYMENT_STATUS: Record<string, string> = {
  open: "대조 대기",
  claimed: "결제 확인 요청",
  paid: "확인됨",
  mismatch: "금액 불일치",
  expired: "기한 지남",
};
const money = (amount: number) => `${amount.toLocaleString("ko-KR")}원`;

function readDemo(signal: AbortSignal) {
  return request<DemoState>(OPERATOR_DEMO_PATH, { cache: "no-store", signal });
}

export function OperatorDemoLink({ onClick }: { onClick: MouseEventHandler<HTMLAnchorElement> }) {
  const [available, setAvailable] = useState(false);
  useEffect(() => {
    const abort = new AbortController();
    void readDemo(abort.signal)
      .then((result) => {
        if (!abort.signal.aborted) setAvailable(result.ok);
      })
      .catch(() => {});
    return () => abort.abort();
  }, []);
  return available ? (
    <p>
      <a href={OPERATOR_DEMO_PATH} onClick={onClick}>
        데이터 만들기
      </a>
    </p>
  ) : null;
}

function replyText(card: unknown): string[] {
  if (!card || typeof card !== "object" || !("template" in card)) return [];
  const template = card.template as { outputs?: readonly Record<string, unknown>[] } | undefined;
  if (!Array.isArray(template?.outputs)) return [];
  return template.outputs.flatMap((output) =>
    Object.values(output).flatMap((value: unknown) => {
      if (!value || typeof value !== "object") return [];
      return ["text", "title", "description"].flatMap((key) => {
        const text = (value as Record<string, unknown>)[key];
        return typeof text === "string" ? [text] : [];
      });
    }),
  );
}

export function OperatorDemoScreen({
  blocked,
  onSessionExpired,
  onBusyChange,
}: {
  blocked: boolean;
  onSessionExpired: () => void;
  onBusyChange: (busy: boolean) => void;
}) {
  const [loaded, setLoaded] = useState<{ revision: number; result: ApiResult<DemoState> } | null>(null);
  const [revision, setRevision] = useState(0);
  const [guest, setGuest] = useState(0);
  const [utterance, setUtterance] = useState("");
  const [paymentRequestId, setPaymentRequestId] = useState("");
  const [amount, setAmount] = useState("35000");
  const [confirmClear, setConfirmClear] = useState(false);
  const command = useCommand<DemoCommand, DemoState>((input, key) =>
    request(`${OPERATOR_DEMO_PATH}/${input.action}`, { method: "POST", body: input.body, key }),
  );
  useEffect(() => {
    const abort = new AbortController();
    void readDemo(abort.signal)
      .then((result) => {
        if (!result.ok && result.status === 401) onSessionExpired();
        else setLoaded({ revision, result });
      })
      .catch(() => {});
    return () => abort.abort();
  }, [revision, onSessionExpired]);
  useEffect(() => {
    onBusyChange(command.busy);
    return () => onBusyChange(false);
  }, [command.busy, onBusyChange]);
  useEffect(() => {
    if (command.state.kind === "failed" && command.state.failure.status === 401) onSessionExpired();
  }, [command.state, onSessionExpired]);

  const load = loaded?.revision === revision ? loaded.result : null;
  if (!load) return <Skeleton label="시연 자료를 확인하고 있어요" />;
  if (!load.ok && load.status === 404) return <p>찾을 수 없어요</p>;
  if (!load.ok)
    return (
      <LoadFailure
        failure={classify(load.status, load.problem, load.retryAfterSeconds)}
        onRetry={() => setRevision((value) => value + 1)}
      />
    );
  const data = command.state.kind === "done" ? command.state.data : load.data;
  const disabled = blocked || command.busy || command.blocked;
  const open = data.orders.filter((order) => ["open", "claimed", "mismatch"].includes(order.paymentStatus));
  const selected = open.some((order) => order.paymentRequestId === paymentRequestId)
    ? paymentRequestId
    : (open[0]?.paymentRequestId ?? "");
  const result = data.result;

  return (
    <div className="operator-demo">
      <p>스테이징 전용 합성 가게 · [시연] 달빛 케이크</p>
      <div className="operator-demo__actions">
        <Button
          kind="primary"
          disabled={disabled || data.seeded}
          onClick={() => command.submit({ action: "seed", body: {} })}
        >
          시연 자료 만들기
        </Button>
        <Button disabled={disabled || !data.seeded} onClick={() => setConfirmClear(true)}>
          시연 자료 지우기
        </Button>
      </div>
      {confirmClear && data.seeded ? (
        <p>
          합성 주문·상담·입금 기록을 지웁니다. 운영자 접속기록은 보존됩니다.{" "}
          <Button
            disabled={disabled}
            onClick={() => {
              if (command.submit({ action: "clear", body: {} })) setConfirmClear(false);
            }}
          >
            지우기
          </Button>{" "}
          <Button disabled={disabled} onClick={() => setConfirmClear(false)}>
            취소
          </Button>
        </p>
      ) : null}
      {command.busy ? <p role="status">처리하고 있어요</p> : null}
      {command.state.kind === "failed" ? <LoadFailure failure={command.state.failure} onRetry={command.retry} /> : null}
      {command.state.kind === "done" ? (
        <p role="status">{data.replayed ? "이미 처리한 요청입니다." : "처리했습니다."}</p>
      ) : null}
      {data.seeded ? (
        <>
          <h2>카카오 메시지 시뮬레이션</h2>
          <p>합성 주문 정보만 입력해 주세요.</p>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              command.submit({ action: "message", body: { guest, utterance } });
            }}
          >
            <p>
              <label>
                시연 손님{" "}
                <select disabled={disabled} value={guest} onChange={(event) => setGuest(Number(event.target.value))}>
                  {[0, 1, 2, 3].map((id) => (
                    <option key={id} value={id}>
                      시연 손님 {id + 1}
                    </option>
                  ))}
                </select>
              </label>
            </p>
            <p>
              <label>
                메시지{" "}
                <input
                  disabled={disabled}
                  value={utterance}
                  maxLength={500}
                  required
                  onChange={(event) => setUtterance(event.target.value)}
                />
              </label>
            </p>
            <Button type="submit" disabled={disabled || !utterance.trim()}>
              메시지 보내기
            </Button>
          </form>
          {result && "card" in result ? (
            <section aria-live="polite">
              <h3>응답 카드</h3>
              <p className="operator-demo__reply">{replyText(result.card).join("\n")}</p>
              <details>
                <summary>응답 본문</summary>
                <code>{JSON.stringify(result.card)}</code>
              </details>
            </section>
          ) : null}
          <h2>시연 입금 기록</h2>
          <p>기록한 금액을 주문의 안내 금액과 대조할 수 있어요. 결제 확인은 주문을 처리하는 단계에서 진행합니다.</p>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              command.submit({ action: "deposit", body: { paymentRequestId: selected, amount: Number(amount) } });
            }}
          >
            <p>
              <label>
                대조할 주문{" "}
                <select
                  disabled={disabled || !selected}
                  value={selected}
                  onChange={(event) => setPaymentRequestId(event.target.value)}
                >
                  {open.map((order) => (
                    <option key={order.paymentRequestId} value={order.paymentRequestId}>
                      {order.orderNo} · {money(order.amount)}
                    </option>
                  ))}
                </select>
              </label>
            </p>
            <p>
              <label>
                입금액(원){" "}
                <input
                  type="number"
                  min={1}
                  max={100000000}
                  required
                  disabled={disabled}
                  value={amount}
                  onChange={(event) => setAmount(event.target.value)}
                />
              </label>
            </p>
            <Button type="submit" disabled={disabled || !selected}>
              입금 기록 추가
            </Button>
          </form>
          <ul>
            {data.deposits.map((deposit) => (
              <li key={deposit.id}>
                {deposit.orderNo} · {money(deposit.amount)}
              </li>
            ))}
          </ul>
          {data.deposits.length === 0 ? <p>등록된 시연 입금이 없어요.</p> : null}
          <h2>자동 작업</h2>
          <div className="operator-demo__actions">
            <Button
              disabled={disabled}
              onClick={() => command.submit({ action: "job", body: { job: "day_before_notice" } })}
            >
              픽업 전날 안내 만들기
            </Button>
            <Button disabled={disabled} onClick={() => command.submit({ action: "job", body: { job: "payment_due" } })}>
              결제 기한 확인
            </Button>
          </div>
          {result && "job" in result ? <p role="status">처리 {result.changed}건</p> : null}

          <h2>시연 주문</h2>
          {data.shopId ? (
            <p>
              <a href={`/operator/shops/${data.shopId}/records`}>가게 기록 보기</a>
            </p>
          ) : null}
          <ul>
            {data.orders.map((order) => (
              <li key={order.paymentRequestId}>
                {order.orderNo} · {ORDER_STATUS[order.status] ?? order.status} · {order.pickupDay} ·{" "}
                {PAYMENT_STATUS[order.paymentStatus] ?? order.paymentStatus} · {money(order.amount)}
                {order.hasPickupNotice ? " · 전날 안내 생성됨" : ""}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </div>
  );
}
