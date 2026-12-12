import type { AiTurnOutput } from "./ai-turn-output";
import { type ConfirmCardView, prepareConfirmCardInTransaction } from "./confirm-card-store";
import { type CollectingIssue, readCollectingIssue } from "./customer-issue-store";
import { eventKeys } from "./event-keys";
import { consultationIntent, containsHealthInformation } from "./kakao-consultation-guard";
import { KAKAO_CONSULTATION_TEXT } from "./kakao-consultation-message";
import { recordKakaoHandoff } from "./kakao-handoff";
import { ISSUE_MEDICAL_NOTICE } from "./kakao-issue-report-message";
import type { KakaoOrderReference } from "./kakao-order-reference";
import type { ShopDb } from "./shop-scope";

const ASK_ORDER = "문제가 있는 주문의 주문번호를 알려 주세요";
const ASK_DETAILS = "어떤 문제가 있었는지 설명해 주세요. 사진이 있으면 함께 보내 주세요";
const WINDOW_REPLY = "기한 뒤에도 신고는 받아요. 사장님이 보시고 정하실 거예요";
const WINDOW_QUESTION =
  /(?:신고|접수).{0,12}(?:기한|언제까지)|(?:기한|하루|24\s*시간|시간이).{0,24}(?:신고|접수)|(?:아직|지금도|늦었).{0,12}신고/u;

export function describesOrderProblem(text: string): boolean {
  const intent = consultationIntent(text);
  return (
    /문제.{0,5}(?:있|생겼)|(?:케이크|주문).{0,20}(?:이상(?:해|하|이)|상했)|무너졌|망가졌|상했|상해|상한|변질|파손|이물|머리카락|깨졌|녹았|썩|벌레|곰팡|쉰\s*냄새|맛이\s*이상|틀렸|누락|빠졌|(?:사진|문구|색깔|색상|크기|디자인).{0,16}(?:다르|달라|틀리)/u.test(
      intent,
    ) || reportsHealthConcern(intent)
  );
}

export function reportsOrderProblem(text: string): boolean {
  const intent = consultationIntent(text);
  return (
    describesOrderProblem(intent) ||
    /문제\s*신고|신고.{0,8}(?:할|하겠|하고|돼|되|기한)/u.test(intent) ||
    WINDOW_QUESTION.test(intent)
  );
}

function reportsHealthConcern(text: string): boolean {
  const intent = consultationIntent(text);
  return (
    /먹(?:고|었|은\s*뒤|은\s*후)|섭취(?:하고|한|했)|마시(?:고|었)/u.test(intent) &&
    (/아프|아파|메스꺼|어지러|몸이\s*불편/u.test(intent) || containsHealthInformation(intent))
  );
}

export function proposesIssue(output: AiTurnOutput): boolean {
  return (
    output.card?.kind === "issue_report" ||
    output.handoff?.reason === "pre_receipt_issue" ||
    output.issue_patch !== undefined
  );
}

export function continuesIssue(output: AiTurnOutput): boolean {
  return (
    output.handoff === undefined &&
    output.card === undefined &&
    output.quote_request === undefined &&
    output.draft_patch === undefined
  );
}

type IssueReply = { readonly text: string; readonly outcome?: "handed_over" } | { readonly card: ConfirmCardView };

interface IssueTurn {
  readonly messageId: string;
  readonly consultationId: string;
  readonly customerId: string;
  readonly sourceText: string;
  readonly now: Date;
}

function saveIssue(db: ShopDb, input: IssueTurn, orderId: string | null, description: string | null, health: boolean) {
  return db.found<{ saved: boolean }>("SELECT collect_customer_issue($1,$2,$3,$4,$5,$6,$7,$8) AS saved", [
    input.customerId,
    input.consultationId,
    orderId,
    input.messageId,
    description,
    health,
    input.now,
  ]);
}

async function askIssueOrder(db: ShopDb, input: IssueTurn, collecting: CollectingIssue | undefined, health: boolean) {
  if (collecting === undefined || (collecting.order_id === null && health && !collecting.health_concern))
    await saveIssue(db, input, null, null, health);
  return { text: health ? `${ISSUE_MEDICAL_NOTICE}\n${ASK_ORDER}` : ASK_ORDER };
}

/** 현재 손님 주문으로 확인되지 않아 인계하는 동안에도 진료를 안내한다. */
export async function prepareUnresolvedHealthIssue(db: ShopDb, input: IssueTurn) {
  if (!reportsHealthConcern(input.sourceText)) return undefined;
  const collecting = await readCollectingIssue(db, input.customerId, input.consultationId);
  return askIssueOrder(db, input, collecting, true);
}

/** 상태와 현재 수신은 서버 자료를 기준으로 읽고, 모델의 답 문장은 사용하지 않는다. */
export async function prepareIssueIntake(
  db: ShopDb,
  input: IssueTurn,
  reference?: KakaoOrderReference,
  handoffRequested = false,
): Promise<IssueReply | undefined> {
  const collecting = await readCollectingIssue(db, input.customerId, input.consultationId);
  const pendingHealth = collecting?.order_id === null && collecting.health_concern;
  const health = reportsHealthConcern(input.sourceText) || pendingHealth;
  const handoffText = health
    ? `${ISSUE_MEDICAL_NOTICE}\n${KAKAO_CONSULTATION_TEXT.handoff}`
    : KAKAO_CONSULTATION_TEXT.handoff;
  const connectOwner = async (orderId?: string) => {
    await recordKakaoHandoff(db, input.consultationId, input.messageId, "customer_request", input.now, orderId);
    return { text: handoffText, outcome: "handed_over" as const };
  };
  const askOrder = async () => {
    const reply = await askIssueOrder(db, input, collecting, health);
    return handoffRequested ? connectOwner() : reply;
  };
  if (reference?.kind === "ambiguous") return askOrder();
  const number = reference?.kind === "explicit" ? reference.orderNo : null;
  const orders = (
    await db.run<{ id: string; status: string }>(
      `SELECT o.id,o.status FROM orders o WHERE o.shop_id=$1 AND o.customer_id=$2
       AND o.personal_data_purged_at IS NULL AND ($3::text IS NULL OR o.order_no=$3)
       AND ($4::uuid IS NULL OR o.id=$4) ORDER BY o.id LIMIT 2 FOR UPDATE`,
      [input.customerId, number, number === null ? (collecting?.order_id ?? null) : null],
    )
  ).rows;
  const order = orders[0];
  if (order === undefined)
    return number !== null && !health && !handoffRequested ? { text: "찾을 수 없는 주문이에요" } : askOrder();
  if (orders.length !== 1) return askOrder();
  if (health) await alertIssueHealth(db, input, order.id);
  if (order.status !== "received") {
    if (collecting?.order_id === null) await saveIssue(db, input, order.id, null, health);
    await recordKakaoHandoff(db, input.consultationId, input.messageId, "pre_receipt_issue", input.now, order.id);
    return { text: handoffText, outcome: "handed_over" };
  }
  const windowQuestion = WINDOW_QUESTION.test(consultationIntent(input.sourceText));
  const description = input.sourceText.trim();
  const haveDescription =
    !windowQuestion &&
    !/^(?:주문\s*번호\s*)?[A-Z0-9]{6,12}(?:이요|이에요|입니다)?[.! ]*$/iu.test(description) &&
    !/^(?:(?:네|예)[,. ]*)?(?:네|예|없어요|사진\s*(?:은|는|이|가|도)?\s*(?:없어요|없습니다|있어요|있습니다)|(?:(?:문제\s*)?신고(?:를)?\s*)(?:할게요|접수해\s*주세요))[.! ]*$/u.test(
      description,
    ) &&
    (collecting?.order_id === order.id || describesOrderProblem(description)) &&
    [...description].length >= 1 &&
    [...description].length <= 1000;
  const saved = await saveIssue(db, input, order.id, haveDescription ? description : null, health);
  if (handoffRequested) return connectOwner(order.id);
  if (!saved.saved) return { text: ASK_DETAILS };
  if (!windowQuestion && collecting?.order_id === order.id) {
    const card = await prepareConfirmCardInTransaction(db, {
      kind: "issue_report",
      orderId: order.id,
      customerId: input.customerId,
      consultationId: input.consultationId,
      sourceMessageId: input.messageId,
      now: input.now,
    });
    if ("cardKey" in card) return { card };
  }
  return {
    text: [health ? ISSUE_MEDICAL_NOTICE : "", windowQuestion ? WINDOW_REPLY : "", ASK_DETAILS]
      .filter(Boolean)
      .join("\n"),
  };
}

async function alertIssueHealth(db: ShopDb, input: IssueTurn, orderId: string) {
  // 같은 상담 행을 잠근 수신만 실행한다.
  await db.run(
    `INSERT INTO owner_alerts (shop_id,event_key,kind,next_attempt_at,created_at)
     SELECT $1,$2,'health_concern',$3,$3 WHERE NOT EXISTS (
       SELECT 1 FROM owner_alerts a WHERE a.shop_id=$1 AND a.kind='health_concern'
         AND split_part(a.event_key,':',4)=$4
     ) ON CONFLICT (shop_id,event_key) DO NOTHING`,
    [`${eventKeys.alert("health_concern", orderId)}:${input.consultationId}`, input.now, input.consultationId],
  );
}
