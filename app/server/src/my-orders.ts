/** SPEC-040: 손님의 현재 주문만 읽고 모델을 사용하지 않는다. */
import type { KakaoDisclosurePolicy } from "./kakao-ai-disclosure";
import { deferredKakaoBatch, deferredKakaoTexts, markDeferredKakaoMessages } from "./kakao-deferred";
import { replyKakaoHandoffInTransaction } from "./kakao-handoff";
import { type KakaoMessageContent, kakaoMessageTemplate } from "./kakao-message-content";
import { type KakaoMyOrderDisplayView, type KakaoMyOrderSummary, kakaoMyOrderMessage } from "./kakao-my-order-message";
import { type KakaoOrderReference, kakaoOrderReference } from "./kakao-order-reference";
import { kakaoReply } from "./kakao-reply";
import type { InboundReceipt } from "./kakao-skill-store";
import { storeMaskedMessageText } from "./message-masking";
import { quoteOrderCancellation } from "./order-refund-quote";
import { readRefundLedger } from "./refund-ledger-store";
import type { ShopRequest } from "./routes";
import { type ShopDb, withShopSavepoint } from "./shop-scope";

type Receipt = Extract<InboundReceipt, { kind: "received" }>;
type Intent = { readonly reference: KakaoOrderReference; readonly circumstances: boolean };

export function myOrderIntent(text: string): Intent | null {
  const parsed = kakaoOrderReference(text);
  const reference: KakaoOrderReference =
    parsed.kind === "none" && /주문\s*번호\s*[:#]?\s*[0-9A-Za-z]/u.test(text) ? { kind: "ambiguous" } : parsed;
  const orderLike = Array.from(text.matchAll(/(?<![0-9A-Za-z])[0-9A-Za-z]{6,12}(?![0-9A-Za-z])/g)).some(
    (match) => /[0-9]/u.test(match[0]) || match[0] === match[0].toUpperCase(),
  );
  const relation = /선물|받았|받은|주문한\s*사람|다른\s*사람|친구|지인|가족|사준/u.test(text);
  const issue =
    /상했|상해|상한|상하|상함|변질|이물|머리카락|아프|썩|벌레|곰팡|파손|깨졌|녹았|쉰\s*냄새|이상한\s*냄새|맛이\s*이상|틀렸|틀려|누락|빠졌|(?:사진|문구|색깔|색상|크기|디자인).{0,16}(?:다르|달라|틀리|틀렸)/u.test(
      text,
    );
  const gift =
    /선물(?:로)?\s*받(?:았|은|아서|아\s*가)|(?:친구|지인|가족|다른\s*사람)(?:가|이)\s*(?:주문한|주문했|사준)/u.test(
      text,
    );
  const circumstances = ((relation || (reference.kind === "explicit" && orderLike)) && issue) || gift;
  const own = /(?:내|제|저의|제가\s*한|제가\s*요청한|받은)\s*주문|주문\s*(?:번호|내역|상태|조회|확인)/u.test(text);
  const action = /주문(?:을|의)?\s*(?:취소해|취소하고|취소할|변경해|변경하고|변경할|신고|바꾸|보여|볼래)/u.test(text);
  const bareNumber = /^(?:[0-9A-Z]{6,12}|(?=[0-9A-Za-z]*[0-9])[0-9A-Za-z]{6,12})$/u.test(text.trim());
  const numberedRequest =
    reference.kind !== "none" &&
    (orderLike || own || action) &&
    /주문|취소|변경|바꾸|신고|철회|픽업|결제|입금|받은|선물|알려|보여|찾아|봐\s*주/u.test(text);
  const generalPolicy =
    reference.kind === "none" && !own && /(?:규정|정책|취소하면|취소할 때|변경하면|변경할 때)/u.test(text);
  return !generalPolicy && (own || action || bareNumber || numberedRequest || circumstances)
    ? { reference, circumstances }
    : null;
}

interface OwnOrder {
  id: string;
  order_no: string;
  pickup_at: Date;
  requested_at: Date;
  personal_data_purged_at: Date | null;
}

type SummaryRow = {
  status: KakaoMyOrderSummary["status"];
  order_no: string;
  amount: number;
  pickup_at: Date;
  confirmed_at: Date | null;
  change_deadline: Date;
  time_zone: string;
  size_name: string | null;
  flavor_name: string | null;
  design_name: string | null;
  lettering: string | null;
  extras: string[];
};

async function ownSummary(tx: ShopDb, customerId: string, id: string, now: Date): Promise<KakaoMyOrderSummary | null> {
  // 최신 버전과 보관 여부를 잠금 아래 다시 확인한다. 이름·연락처·알레르기는 SELECT하지 않는다.
  const locked = (
    await tx.run<{ remake_of_order_id: string | null }>(
      "SELECT remake_of_order_id FROM orders WHERE shop_id=$1 AND customer_id=$2 AND id=$3 AND personal_data_purged_at IS NULL FOR UPDATE",
      [customerId, id],
    )
  ).rows[0];
  if (!locked) return null;
  if (locked.remake_of_order_id !== null) {
    const parent = await tx.run(
      "SELECT id FROM orders WHERE shop_id=$1 AND customer_id=$2 AND id=$3 AND personal_data_purged_at IS NULL FOR UPDATE",
      [customerId, locked.remake_of_order_id],
    );
    if (!parent.rowCount) return null;
  }
  const row = (
    await tx.run<SummaryRow>(
      `SELECT o.order_no,o.status,o.amount,o.pickup_at,o.confirmed_at,s.time_zone,
      o.pickup_at-make_interval(hours=>r.change_deadline_hours) AS change_deadline,
      sz.name AS size_name,fl.name AS flavor_name,coalesce(de.name,ds.name) AS design_name,d.lettering,
      ARRAY(SELECT p.name FROM order_detail_extras x JOIN price_options p ON p.shop_id=$1 AND p.price_list_id=x.price_list_id AND p.id=x.option_id
        WHERE x.shop_id=$1 AND x.order_detail_id=d.id ORDER BY p.position,p.id) AS extras
      FROM orders o JOIN order_details d ON d.shop_id=$1 AND d.order_id=o.id AND d.version=o.version
      JOIN shops s ON s.id=$1 JOIN operating_rules r ON r.shop_id=$1 AND r.id=o.operating_rules_id
      LEFT JOIN price_options sz ON sz.shop_id=$1 AND sz.price_list_id=d.price_list_id AND sz.id=d.size_option_id
      LEFT JOIN price_options fl ON fl.shop_id=$1 AND fl.price_list_id=d.price_list_id AND fl.id=d.flavor_option_id
      LEFT JOIN price_options ds ON ds.shop_id=$1 AND ds.price_list_id=d.price_list_id AND ds.id=d.design_option_id
      LEFT JOIN designs de ON de.shop_id=$1 AND de.price_list_id=d.price_list_id AND de.id=d.design_id
      WHERE o.shop_id=$1 AND o.customer_id=$2 AND o.id=$3 AND o.personal_data_purged_at IS NULL`,
      [customerId, id],
    )
  ).rows[0];
  if (!row) return null;
  const funds = await readRefundLedger(tx, id, false);
  const quote = await quoteOrderCancellation(tx, { orderId: id, cancelledAt: now, funds, reason: "customer" });
  const refunds = (
    await tx.run<{ amount: number; sent_at: Date | null }>(
      "SELECT amount,sent_at FROM refunds WHERE shop_id=$1 AND order_id=$2 ORDER BY id",
      [id],
    )
  ).rows;
  return {
    orderNo: row.order_no,
    status: row.status,
    pickupAt: row.pickup_at.toISOString(),
    contents: {
      size: row.size_name ?? "크기 미정",
      flavor: row.flavor_name ?? "맛 미정",
      ...(row.design_name === null ? {} : { design: row.design_name }),
      ...(row.lettering ? { message: row.lettering } : {}),
      options: row.extras,
    },
    amount: row.amount,
    paidAt: row.confirmed_at?.toISOString() ?? null,
    ...(refunds.length
      ? { refunds: refunds.map((refund) => ({ amount: refund.amount, sentAt: refund.sent_at?.toISOString() ?? null })) }
      : {}),
    changeDeadline: row.change_deadline.toISOString(),
    refundNow: { amount: quote.amount, clause: quote.clauseTitle },
    timeZone: row.time_zone,
  };
}

async function rememberQuestion(tx: ShopDb, r: ShopRequest, receipt: Receipt, preserve: boolean) {
  if (preserve) {
    // 사장님 인계에 필요한 사정은 기존 마스킹 경로에 보존한다. 인계된 메시지는 AI 문맥에서 제외된다.
    try {
      await withShopSavepoint(tx, (part) =>
        storeMaskedMessageText(part, () => r.services.fieldCrypto(), receipt, r.kakaoSkill?.payload.utterance ?? ""),
      );
      return;
    } catch {
      // 마스킹 실패에도 원문을 기록하지 않는다.
    }
  }
  await tx.run(
    "UPDATE messages SET body_masked=$3 WHERE shop_id=$1 AND id=$2 AND consultation_id=$4 AND direction='inbound' AND kind='text' AND body_masked IS NULL",
    [receipt.messageId, "내 주문 문의", receipt.consultationId],
  );
}

async function replyView(
  tx: ShopDb,
  r: ShopRequest,
  receipt: Receipt,
  view: KakaoMyOrderDisplayView | { state: "error"; reason: "not_found" },
) {
  const outcome = view.state === "normal" || view.state === "stale" ? "card_shown" : "answered";
  const now = r.services.now();
  const current = kakaoMyOrderMessage(view);
  // 주문 내용은 전달 기록에 저장하지 않는다. 앞선 안내가 있으면 같은 손님의 것만 먼저 표시한다.
  const active = await tx.run(
    `SELECT m.id FROM messages m JOIN consultations c ON c.shop_id=$1 AND c.id=m.consultation_id
       WHERE m.shop_id=$1 AND c.customer_id=$2 AND m.kakao_callback_claim_until>$3 LIMIT 1`,
    [receipt.customerId, now],
  );
  const previous = active.rowCount
    ? { messages: [], currentBlocked: false }
    : await deferredKakaoBatch(tx, receipt.customerId, {
        now,
        allowFullOrderCard: true,
        fields: () => r.services.fieldCrypto(),
        allergyConsentRequired: r.services.allergyConsentRequired,
      });
  const texts = deferredKakaoTexts(previous.messages);
  const prior = kakaoMessageTemplate(texts);
  if (!("template" in current)) throw new Error("my order template missing");
  const included = !previous.currentBlocked && prior.outputs.length + current.template.outputs.length <= 3;
  const contents: KakaoMessageContent[] = [...texts];
  if (included && (view.state === "normal" || view.state === "stale" || view.state === "empty"))
    contents.push({ kind: "my_order", view });
  else if (included) contents.push("찾을 수 없는 주문이에요");
  else if (!contents.length) contents.push("내 주문을 다시 말씀해 주세요");
  const response = r.json({ version: "2.0", template: kakaoMessageTemplate(contents) }, 200, {
    "Siljang-Outcome": included ? outcome : "answered",
    "Cache-Control": "no-store",
  });
  await markDeferredKakaoMessages(tx, receipt.customerId, previous.messages, now);
  await tx.run(
    `INSERT INTO messages(shop_id,consultation_id,direction,author,kind,body_masked,delivery,sent_at,created_at)
     VALUES($1,$2,'outbound','system','text',$3,$4,$5,$6)`,
    [
      receipt.consultationId,
      included ? "내 주문 안내" : "내 주문을 다시 말씀해 주세요",
      included ? "skill_response" : "deferred",
      included ? now : null,
      now,
    ],
  );
  return response;
}

/** 수신에서 확보한 가게·손님만으로 시작한다. 다른 손님의 주문번호나 없는 번호는 같은 SQL과 분기다. */
export async function receiveMyOrder(
  tx: ShopDb,
  r: ShopRequest,
  receipt: Receipt,
  intent: Intent,
  policy?: KakaoDisclosurePolicy,
  simulation = false,
): Promise<Response> {
  if (receipt.limit !== "ok") {
    await rememberQuestion(tx, r, receipt, false);
    return kakaoReply(r, "rate_limited", { silent: receipt.limit === "silent" });
  }
  const { reference, circumstances } = intent;
  // 주문번호가 SQL의 조건이나 인자로 들어가지 않으므로 가게 번호 인덱스에서 남의 주문을 조회하지 않는다.
  const own = (
    await tx.run<OwnOrder>(
      "SELECT id,order_no,pickup_at,requested_at,personal_data_purged_at FROM orders WHERE shop_id=$1 AND customer_id=$2 ORDER BY requested_at DESC,id",
      [receipt.customerId],
    )
  ).rows;
  const selected =
    reference.kind === "explicit" ? own.find((order) => order.order_no === reference.orderNo) : undefined;
  const visible = own.filter((order) => order.personal_data_purged_at === null);
  const archived =
    selected?.personal_data_purged_at != null || (reference.kind === "none" && !visible.length && own.length > 0);
  const otherCircumstance = circumstances && !selected;
  const handoff = async (reason: "cannot_answer" | "other_user", relatedOrderId?: string) => {
    await rememberQuestion(tx, r, receipt, true);
    return replyKakaoHandoffInTransaction(
      tx,
      receipt,
      r.services.now(),
      (previous, handoffText) => kakaoReply(r, "handed_over", { previous, handoffText }),
      reason,
      policy,
      () => r.services.fieldCrypto(),
      simulation,
      r.services.allergyConsentRequired,
      relatedOrderId,
    );
  };
  if (archived) return handoff("cannot_answer");
  if (otherCircumstance) {
    // SPEC-022: 사정을 말한 경우에 한해 사장님 건에 연결할 ID만 찾는다.
    // 이 결과로 손님 표시·스킬 결과를 바꾸지 않는다.
    const related =
      reference.kind === "explicit"
        ? (
            await tx.run<{ id: string }>(
              "SELECT id FROM orders WHERE shop_id=$1 AND order_no=$2 AND personal_data_purged_at IS NULL",
              [reference.orderNo],
            )
          ).rows[0]?.id
        : undefined;
    return handoff("other_user", related);
  }
  if (reference.kind === "ambiguous" || (reference.kind === "explicit" && !selected)) {
    await rememberQuestion(tx, r, receipt, false);
    return replyView(tx, r, receipt, { state: "error", reason: "not_found" });
  }
  if (reference.kind === "none" && visible.length > 1) {
    await rememberQuestion(tx, r, receipt, false);
    const zone = await tx.found<{ time_zone: string }>("SELECT time_zone FROM shops WHERE id=$1");
    return replyView(tx, r, receipt, {
      state: "normal",
      orders: visible.map((order) => ({
        orderNo: order.order_no,
        pickupAt: order.pickup_at.toISOString(),
        requestedAt: order.requested_at.toISOString(),
      })),
      timeZone: zone.time_zone,
    });
  }
  const target = selected ?? visible[0];
  if (!target) {
    await rememberQuestion(tx, r, receipt, false);
    return replyView(tx, r, receipt, { state: "empty" });
  }
  const summary = await ownSummary(tx, receipt.customerId, target.id, r.services.now());
  if (!summary) return handoff("cannot_answer");
  await rememberQuestion(tx, r, receipt, false);
  return replyView(tx, r, receipt, { state: "normal", order: summary, actions: false });
}
