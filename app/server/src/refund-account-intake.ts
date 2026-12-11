/** SPEC-049: 손님·주문 범위와 현재 수신의 계좌만 검증한다. 원래 번호는 응답하지 않는다. */
import { isAccountNumber, sealAccountNumber } from "./account-number";
import type { AiTurnOutput } from "./ai-turn-output";
import { FieldCryptoError } from "./field-crypto";
import { kakaoOrderReference } from "./kakao-order-reference";
import { maskedValuePlaceholderPattern, openStoredMaskedValue, type StoredMaskedValue } from "./masked-values";
import { bankContext } from "./message-masking";
import type { Services } from "./services";
import type { ShopDb } from "./shop-scope";

const ASK = "은행, 계좌번호, 예금주를 한 번에 적어 주세요.";
const NONE = "지금 환불받을 계좌를 남길 환불이 없어요.";
const ORDER = "어느 주문의 환불인가요? 주문번호를 함께 적어 주세요.";
const SAVED = "환불받을 계좌를 받았어요. 사장님이 환불을 보내실 때 확인하실 거예요.";
const UNCHANGED = "이미 최근에 알려 주신 환불 계좌가 있어요.";

type PendingOrder = { readonly id: string };

/** 지금 상담이 시작되기 전에 정한 환불도 받을 수 있다. 읽는 열에는 계좌 정보가 없다. */
export async function pendingRefundOrders(db: ShopDb, customerId: string, sourceAt: Date) {
  return (
    await db.run<PendingOrder>(
      `SELECT DISTINCT o.id FROM refunds f JOIN orders o ON o.shop_id=$1 AND o.id=f.order_id
       LEFT JOIN orders c ON c.shop_id=$1 AND c.id=f.cancelled_order_id
       WHERE f.shop_id=$1 AND o.customer_id=$2 AND o.remake_of_order_id IS NULL
         AND o.personal_data_purged_at IS NULL AND o.finished_at IS NULL
         AND f.amount>0 AND f.sent_at IS NULL AND f.decided_at<=$3
         AND (f.cancelled_order_id IS NULL OR (c.customer_id=$2 AND c.personal_data_purged_at IS NULL
           AND c.finished_at IS NULL AND (c.id=o.id OR c.remake_of_order_id=o.id)))
       ORDER BY o.id`,
      [customerId, sourceAt],
    )
  ).rows;
}

function accountPlaceholders(text: string): readonly string[] {
  return [
    ...new Set([...text.matchAll(maskedValuePlaceholderPattern())].filter((m) => m[1] === "계좌번호").map((m) => m[0])),
  ];
}

/** 환불이 없으면 명시적 환불 계좌 입력만 처리하고, 일반 입금·송금·결제는 상담에 맡긴다. */
export function refundAccountAttempt(text: string, waiting: boolean): boolean {
  const explicitRefund = /환불.{0,12}계좌|계좌.{0,12}환불/u.test(text);
  const numbers = [...text.matchAll(maskedValuePlaceholderPattern()), ...text.matchAll(/\p{Nd}+/gu)];
  if (explicitRefund && numbers.length > 0) return true;
  if (!waiting) return false;
  // 손님이 했거나 하겠다는 진술만 제외한다. 가게에 '해 주세요/해줘/해주시면/부탁'하는 말은 계좌 입력일 수 있다.
  if (
    !text.includes("환불") &&
    /(?:입금|송금|결제)\s*(?:(?:을|를)\s*)?(?:했|하였|할|하겠|합니|완료|예정|되었|됐|됩니다|(?:해\s*)?드(?:렸|릴|리겠))/u.test(
      text,
    )
  )
    return false;
  if (accountPlaceholders(text).length > 0) return true;
  // 마스킹의 bankContext는 '계좌' 단어도 인식한다. 상담 분기에서는 은행 이름만 근거로 쓰며 위치는 보존한다.
  const bankText = text.replaceAll("계좌", "  ");
  return (
    explicitRefund ||
    /예금주/u.test(text) ||
    numbers.some((m) => bankContext(bankText, m.index, m.index + m[0].length)) ||
    (/^[가-힣A-Za-z]{1,30}[.!]?$/u.test(text.trim()) && bankContext(bankText, text.length, text.length)) ||
    /^\s*(?:\[(?:전화번호|카드번호|긴숫자)[0-9]{1,3}\]\s*|[\p{Nd}\s-]+)+$/u.test(text)
  );
}

const compact = (value: string) => value.normalize("NFKC").replace(/\s/gu, "");
function validName(value: string | undefined): value is string {
  return (
    value !== undefined && compact(value) !== "" && /^[\p{L}\p{M} .·'()-]+$/u.test(value) && [...value].length <= 30
  );
}

/** AI가 골라 준 이름도 이번 글의 값에 근거해야 한다. 이전 차례와 합치지 않는다. */
function groundedNames(text: string, bank: string | undefined, holder: string | undefined) {
  if (!validName(bank) || !validName(holder)) return false;
  // 표시자 또는 직접 입력한 표시자 인용 사이를 이어 붙이지 않는다.
  const words = compact(
    text
      .replace(maskedValuePlaceholderPattern(), "|")
      .replace(/［(?:전화번호|계좌번호|카드번호|긴숫자)[0-9]{1,3}］/gu, "|"),
  );
  const bankWord = compact(bank).replace(/(?:은행|뱅크)$/u, "");
  const holderWord = compact(holder);
  if (!bankWord) return false;
  for (let start = words.indexOf(bankWord); start >= 0; start = words.indexOf(bankWord, start + 1)) {
    let end = start + bankWord.length;
    const suffix = /^(?:은행|뱅크)/u.exec(words.slice(end))?.[0];
    if (suffix) end += suffix.length;
    // 은행 이름 속 낱말만 예금주로 제안해도 실제 예금주를 말한 것으로 보지 않는다.
    if (words.slice(0, start).includes(holderWord) || words.slice(end).includes(holderWord)) return true;
  }
  return false;
}

/** 최종 고객/상담 잠금 안에서 호출한다. 다중 환불의 같은 원래 주문은 SQL에서 함께 갱신한다. */
export async function receiveRefundAccount(
  db: ShopDb,
  source: {
    readonly customerId: string;
    readonly consultationId: string;
    readonly messageId: string;
    readonly sourceAt: Date;
    readonly sourceText: string;
  },
  patch: AiTurnOutput["refund_account_patch"],
  services: Pick<Services, "fieldCrypto">,
): Promise<string> {
  const pending = await pendingRefundOrders(db, source.customerId, source.sourceAt);
  if (pending.length === 0) return NONE;
  // 손님이 적은 번호를 전체 가게 주문 인덱스의 조건으로 사용하지 않는다. 자기 대기 주문과 재제작 번호만 비교한다.
  const found = await db.run<{ root_id: string; order_no: string }>(
    `SELECT coalesce(remake_of_order_id,id) AS root_id,order_no FROM orders
      WHERE shop_id=$1 AND customer_id=$2 AND personal_data_purged_at IS NULL
        AND (id=ANY($3::uuid[]) OR remake_of_order_id=ANY($3::uuid[]))`,
    [source.customerId, pending.map((row) => row.id)],
  );
  const orderIds = new Map(found.rows.map((row) => [row.order_no, row.root_id]));
  // 원문에는 10~12자리 계좌도 주문번호 후보가 될 수 있으므로 마스킹한 현재 글에서만 찾는다.
  // 영문 예금주 등은 실제 대기 주문번호와 일치하거나 '주문번호' 바로 뒤에 있을 때만 후보로 본다.
  const reference = kakaoOrderReference(
    source.sourceText,
    (orderNo, start) => orderIds.has(orderNo) || /주문\s*번호\s*[:：#]?\s*$/u.test(source.sourceText.slice(0, start)),
  );
  if (reference.kind === "ambiguous") return ORDER;
  let orderId: string | undefined;
  if (reference.kind === "explicit") {
    orderId = orderIds.get(reference.orderNo);
    if (orderId === undefined || !pending.some((row) => row.id === orderId)) return NONE;
  } else {
    if (pending.length !== 1) return ORDER;
    orderId = pending[0]?.id;
  }
  if (orderId === undefined) return NONE;
  const placeholders = accountPlaceholders(source.sourceText);
  if (
    patch === undefined ||
    placeholders.length !== 1 ||
    placeholders[0] !== patch.account_number ||
    !groundedNames(source.sourceText, patch.bank_name, patch.holder_name)
  )
    return ASK;
  const value = (
    await db.run<StoredMaskedValue>(
      `SELECT kind,original_enc,last4 FROM masked_values
       WHERE shop_id=$1 AND consultation_id=$2 AND placeholder=$3 AND kind='account'`,
      [source.consultationId, patch.account_number],
    )
  ).rows[0];
  if (value === undefined) return ASK;
  let sealed: Awaited<ReturnType<typeof sealAccountNumber>>;
  try {
    const fields = services.fieldCrypto();
    const opened = await openStoredMaskedValue(value, db.scope.shopId, () => fields);
    if (opened.original === null || !/^[0-9]{10,16}$/.test(opened.original) || !isAccountNumber(opened.original))
      return ASK;
    sealed = await sealAccountNumber(fields, opened.original, "refunds.refund_account", db.scope.shopId);
  } catch (error) {
    if (!(error instanceof FieldCryptoError)) throw error;
    return ASK;
  }
  const { result } = await db.found<{ result: string }>(
    "SELECT public.save_customer_refund_account($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result FROM shops WHERE id=$1",
    [
      source.customerId,
      source.consultationId,
      source.messageId,
      orderId,
      patch.account_number,
      patch.bank_name,
      sealed.enc,
      sealed.last4,
      patch.holder_name,
    ],
  );
  if (result === "saved") return SAVED;
  if (result === "unchanged") return UNCHANGED;
  return result === "none" ? NONE : ASK;
}
