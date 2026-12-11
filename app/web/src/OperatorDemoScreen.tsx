import { type MouseEventHandler, useEffect, useState } from "react";
import { type ApiResult, request } from "./api";
import { classify } from "./problems";
import { Button, LoadFailure, Skeleton, StateBox } from "./ui";
import { useCommand } from "./useCommand";
import "./operator-demo.css";

export const OPERATOR_DEMO_PATH = "/operator/demo";

type DemoCommand =
  | { action: "seed" | "clear"; body: Record<string, never> }
  | { action: "new-consultation"; body: { guest: number } }
  | { action: "message"; body: { guest: number; utterance: string; realAi?: true } }
  | {
      action: "card-action";
      body: {
        guest: number;
        action:
          | "order_confirm"
          | "amount_confirm_show"
          | "amount_confirm_confirm"
          | "amount_confirm_decline"
          | "payment_claim_show"
          | "payment_claim_confirm"
          | "payment_claim_decline";
        latest: true;
      };
    }
  | {
      action: "card-action";
      body: { guest: number; action: "payment_claim_depositor"; latest: true; fields: { depositorName: string } };
    }
  | { action: "deposit"; body: { paymentRequestId: string; amount: number } }
  | { action: "job"; body: { job: "payment_due" | "day_before_notice" } };

interface DemoState {
  readonly seeded: boolean;
  readonly shopId: string | null;
  readonly realAiAvailable?: boolean;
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
  readonly outbound?: readonly { kind: string; title: string | null; body: string }[];
  readonly result?: { outcome: string; card?: unknown } | { job: string; changed: number } | { ai: DemoAiResult };
}

interface DemoAiResult {
  readonly status: "pending" | "answered" | "handed_over" | "cost_limit" | "not_received" | "no_reply";
  readonly reply: string | null;
  readonly disclosure: string | null;
  readonly handoff: string | null;
  readonly draft: {
    pickupDay: string | null;
    pickupTime: string | null;
    size: string | null;
    flavor: string | null;
    design: string | null;
    lettering: string | null;
  } | null;
  readonly costKrw: string | null;
  readonly calls: number;
  readonly unpricedCalls: number;
}

const AI_STATUS: Record<DemoAiResult["status"], string> = {
  pending: "실제 AI 답을 준비하고 있어요.",
  answered: "AI 답을 확인했어요.",
  handed_over: "사장님 확인으로 전달했어요.",
  cost_limit: "AI 비용 한도에 도달했어요.",
  not_received: "같은 메시지이거나 지금은 받을 수 없어요.",
  no_reply: "저장된 AI 답이 없어요.",
};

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

async function sendDemoCommand(input: DemoCommand, key: string): Promise<ApiResult<DemoState>> {
  const send = () =>
    request<DemoState>(`${OPERATOR_DEMO_PATH}/${input.action}`, { method: "POST", body: input.body, key });
  const deadline = Date.now() + 55_000;
  let response = await send();
  while (
    response.ok &&
    response.data.result &&
    "ai" in response.data.result &&
    response.data.result.ai.status === "pending" &&
    Date.now() < deadline
  ) {
    // 같은 요청 키로 저장된 결과만 읽습니다.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    response = await send();
  }
  return response;
}

function AiResult({ result }: { result: DemoAiResult }) {
  const draft = result.draft;
  const cost =
    result.costKrw !== null
      ? `${result.costKrw}원`
      : result.calls > 0 || result.status === "pending" || result.status === "no_reply"
        ? "미확인"
        : "0원";
  return (
    <section aria-live="polite">
      <h3>실제 AI 상담 결과</h3>
      <p role="status">{AI_STATUS[result.status]}</p>
      {result.disclosure ? <p>{result.disclosure}</p> : null}
      {result.reply ? <p className="operator-demo__reply">{result.reply}</p> : null}
      <dl>
        <dt>초안</dt>
        <dd>
          {draft
            ? [draft.pickupDay, draft.pickupTime, draft.size, draft.flavor, draft.design, draft.lettering]
                .filter(Boolean)
                .join(" · ") || "미입력"
            : "없음"}
        </dd>
        <dt>사장님 전달</dt>
        <dd>{result.handoff ? "있음" : "없음"}</dd>
        <dt>기록된 비용</dt>
        <dd>
          {result.calls}회 · {cost}
          {result.unpricedCalls > 0 ? ` · 비용 미기록 ${result.unpricedCalls}회` : ""}
        </dd>
      </dl>
    </section>
  );
}

export function OperatorDemoLink({ onClick }: { onClick: MouseEventHandler<HTMLAnchorElement> }) {
  return (
    <p>
      <a href={OPERATOR_DEMO_PATH} onClick={onClick}>
        데이터 만들기
      </a>
    </p>
  );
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
  const [realAi, setRealAi] = useState(false);
  const [paymentRequestId, setPaymentRequestId] = useState("");
  const [amount, setAmount] = useState("35000");
  const [confirmClear, setConfirmClear] = useState(false);
  const command = useCommand<DemoCommand, DemoState>(sendDemoCommand);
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
      {command.state.kind === "failed" ? (
        command.state.failure.code === "demo_reset_blocked" ? (
          <StateBox tone="error" title={command.state.failure.message}>
            {command.state.failure.detail}
          </StateBox>
        ) : (
          <LoadFailure failure={command.state.failure} onRetry={command.retry} />
        )
      ) : null}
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
              const paid = data.realAiAvailable && realAi;
              if (command.submit({ action: "message", body: { guest, utterance, ...(paid ? { realAi: true } : {}) } }))
                setRealAi(false);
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
            <Button disabled={disabled} onClick={() => command.submit({ action: "new-consultation", body: { guest } })}>
              새 상담 시작
            </Button>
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
            {data.realAiAvailable ? (
              <p>
                <label className="operator-demo__paid-choice">
                  <input
                    type="checkbox"
                    checked={realAi}
                    disabled={disabled}
                    onChange={(event) => setRealAi(event.target.checked)}
                  />
                  실제 AI로 보내기(유료)
                </label>
              </p>
            ) : null}
            <Button type="submit" disabled={disabled || !utterance.trim()}>
              메시지 보내기
            </Button>
          </form>
          <Button
            disabled={disabled}
            onClick={() =>
              command.submit({ action: "card-action", body: { guest, action: "order_confirm", latest: true } })
            }
          >
            준비된 주문 요청 확인
          </Button>
          <Button
            disabled={disabled}
            onClick={() =>
              command.submit({ action: "card-action", body: { guest, action: "payment_claim_show", latest: true } })
            }
          >
            결제 확인 카드 보기
          </Button>
          <Button
            disabled={disabled}
            onClick={() =>
              command.submit({ action: "card-action", body: { guest, action: "payment_claim_confirm", latest: true } })
            }
          >
            결제 확인 요청
          </Button>
          <Button
            disabled={disabled}
            onClick={() =>
              command.submit({
                action: "card-action",
                body: {
                  guest,
                  action: "payment_claim_depositor",
                  latest: true,
                  fields: { depositorName: "합성 입금자" },
                },
              })
            }
          >
            합성 입금자 이름으로 요청
          </Button>
          <Button
            disabled={disabled}
            onClick={() =>
              command.submit({ action: "card-action", body: { guest, action: "payment_claim_decline", latest: true } })
            }
          >
            결제 확인 요청 안 함
          </Button>
          <Button
            disabled={disabled}
            onClick={() =>
              command.submit({ action: "card-action", body: { guest, action: "amount_confirm_show", latest: true } })
            }
          >
            새 금액 카드 보기
          </Button>
          <Button
            disabled={disabled}
            onClick={() =>
              command.submit({ action: "card-action", body: { guest, action: "amount_confirm_confirm", latest: true } })
            }
          >
            이 금액으로 할게요
          </Button>
          <Button
            disabled={disabled}
            onClick={() =>
              command.submit({ action: "card-action", body: { guest, action: "amount_confirm_decline", latest: true } })
            }
          >
            안 할래요
          </Button>
          {result && "outcome" in result && !("card" in result) ? (
            <section aria-live="polite">
              <h3>확인 카드 응답</h3>
              {data.outbound?.length ? (
                <p className="operator-demo__reply">
                  {data.outbound.map((item) => (item.title ? `${item.title}\n${item.body}` : item.body)).join("\n\n")}
                </p>
              ) : (
                <p>지금은 표시할 응답이 없어요.</p>
              )}
            </section>
          ) : null}
          {result && "ai" in result ? <AiResult result={result.ai} /> : null}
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
