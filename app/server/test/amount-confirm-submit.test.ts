import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { sealAccountNumber } from "../src/account-number";
import { createApp } from "../src/app";
import { eventKeys } from "../src/event-keys";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { Secret } from "../src/settings";
import { expectSchema } from "./support/contract";
import { describeDb, newUuid, TEST_HASH_KEY, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

const NOW = new Date("2026-11-17T01:00:00Z");
const CAP = new Date("2026-11-18T09:00:00Z");
const ACCOUNT = "123456789012";
const LINK = "https://pay.example/amount";
describeDb("TASK-103 새 금액 확인", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>,
    shop: ShopFixture,
    noticeId: string,
    key: string,
    clock: Date;
  const { fc, keys } = singleKeyCrypto();
  const logs: string[] = [];
  beforeAll(async () => {
    isolated = await isolatedTestDb();
  }, 30000);
  afterAll(async () => {
    await isolated?.close();
  });
  beforeEach(async () => {
    clock = NOW;
    logs.length = 0;
    shop = await createShop(isolated.db, "합성 금액 변경 가게");
    await issueTestBookingLink(isolated.db, shop);
    await linkTestChannel(isolated.db, shop.channelId);
    key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    const sealed = await sealAccountNumber(fc, ACCOUNT, "payment_accounts.account_number", shop.shopId);
    noticeId = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE payment_accounts SET account_number_enc=$2,account_last4=$3 WHERE id=$1", [
        shop.paymentAccountId,
        sealed.enc,
        sealed.last4,
      ]);
      await tx.query("UPDATE quotes SET amount=25000,order_kind='custom' WHERE id=$1", [shop.quoteId]);
      await tx.query("UPDATE order_details SET amount=25000 WHERE order_id=$1 AND version=1", [shop.orderId]);
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,quote_id,price_list_id,pickup_at,allergy_consent,allergy_consent_version,allergy_consent_at,amount,amount_change_reason)
        SELECT shop_id,order_id,2,'owner_amount_change',quote_id,price_list_id,pickup_at,allergy_consent,allergy_consent_version,allergy_consent_at,35000,'합성 추가 장식' FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId],
      );
      await tx.query("UPDATE orders SET version=2,kind='custom',accepted_at=$2,accepted_version=2 WHERE id=$1", [
        shop.orderId,
        new Date(NOW.getTime() - 3600000),
      ]);
      await tx.query(
        "UPDATE payment_requests SET requested_amount=25000,needs_amount_confirm=true,delivered_at=NULL,issued_at=$2,due_at=$3,due_cap_at=$3,card_payment_url=$4 WHERE id=$1",
        [shop.paymentRequestId, new Date(NOW.getTime() - 3600000), CAP, LINK],
      );
      await tx.query(
        "INSERT INTO notifications(id,shop_id,customer_id,consultation_id,order_id,kind,event_key,template_key,body,status) VALUES($1,$2,$3,$4,$5,'payment_request',$6,'payment_request:v1','결제 안내를 확인해 주세요','deferred')",
        [
          noticeId,
          shop.shopId,
          shop.customerId,
          shop.consultationId,
          shop.orderId,
          eventKeys.notice(shop.paymentRequestId, "payment_request"),
        ],
      );
      await tx.query("INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day FROM orders WHERE id=$1", [
        shop.orderId,
      ]);
      await tx.query(
        "INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status) SELECT shop_id,pickup_day,id,$2,$3,'held' FROM orders WHERE id=$1",
        [shop.orderId, shop.paymentRequestId, eventKeys.hold(shop.orderId, shop.paymentRequestId)],
      );
    });
  });
  const call = (path: "event" | "message" | "card", cardKey?: string, choice = "confirm") =>
    createApp({
      connect: () => isolated.connect(),
      services: { now: () => clock, fieldCrypto: fc },
      logSink: (line) => logs.push(line),
    }).request(
      "/api/kakao/skills/" + path,
      {
        method: "POST",
        headers: { "content-type": "application/json", "Siljang-Skill-Key": key },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "합성 카드",
            block: { id: path === "card" ? "blk-card" : "conversation" },
            user: { id: shop.userKey, type: "botUserKey" },
            ...(path === "event" ? { params: { noticeKey: noticeId } } : {}),
          },
          action: { id: "synthetic-amount", params: {}, ...(cardKey ? { clientExtra: { cardKey, choice } } : {}) },
        }),
      },
      testEnv({ FIELD_KEY_CURRENT: "1", FIELD_KEY_V1: keys.get(1) ?? "" }),
    );
  const state = async () =>
    (
      await isolated.db.query(
        "SELECT status,amount_card_id,amount_confirmed_at,amount_declined_at,delivered_at,due_at FROM payment_requests WHERE id=$1",
        [shop.paymentRequestId],
      )
    ).rows[0];
  const card = async () =>
    (
      await isolated.db.query<{ card_key: string; created_at: Date; expires_at: Date }>(
        "SELECT c.card_key,c.created_at,c.expires_at FROM confirm_cards c JOIN payment_requests p ON p.amount_card_id=c.id WHERE p.id=$1",
        [shop.paymentRequestId],
      )
    ).rows[0];
  async function shown(path: "message" | "event" = "message") {
    const decrypt = vi.spyOn(fc, "open");
    try {
      const r = await call(path);
      expect(r.status).toBe(200);
      const body = await r.json();
      expectSchema("SkillTemplateResponse", body);
      const text = JSON.stringify(body);
      expect(text).toContain("이 금액으로 할게요");
      expect(text).toContain("안 할래요");
      expect(text).not.toContain(ACCOUNT);
      expect(text).not.toContain(LINK);
      expect(decrypt).not.toHaveBeenCalled();
      const c = await card();
      expect(c).toBeDefined();
      expect(text).toContain(c?.card_key);
      return c!;
    } finally {
      decrypt.mockRestore();
    }
  }
  it("#1: 계좌 없이 전달하고 확인한 때부터 시계를 시작한다", async () => {
    expect((await state())?.amount_card_id).toBeNull();
    const c = await shown();
    expect(c.created_at).toEqual(NOW);
    expect(c.expires_at).toEqual(new Date(NOW.getTime() + 30 * 60000));
    expect(await state()).toMatchObject({ amount_confirmed_at: null, delivered_at: null, due_at: CAP });
    clock = new Date(NOW.getTime() + 60000);
    const r = await call("card", c.card_key);
    expect(r.headers.get("Siljang-Outcome")).toBe("amount_confirmed");
    const body = await r.json();
    expectSchema("SkillTemplateResponse", body);
    expect(JSON.stringify(body)).toContain(ACCOUNT);
    expect(JSON.stringify(body)).toContain(LINK);
    expect(await state()).toMatchObject({
      amount_confirmed_at: clock,
      delivered_at: clock,
      due_at: new Date(clock.getTime() + 12 * 3600000),
    });
    expect(JSON.stringify(logs)).not.toContain(ACCOUNT);
    expect(JSON.stringify(logs)).not.toContain(LINK);
  });
  it("#2: 같은 카드 확인과 거절 경합에도 취소는 한 번", async () => {
    const c = await shown("event");
    const r = await call("card", c.card_key, "decline");
    expect(r.headers.get("Siljang-Outcome")).toBe("amount_declined");
    expect(await state()).toMatchObject({ status: "closed", amount_declined_at: NOW, amount_confirmed_at: null });
    expect(
      (await isolated.db.query("SELECT status,cancel_kind FROM orders WHERE id=$1", [shop.orderId])).rows[0],
    ).toEqual({ status: "cancelled", cancel_kind: "customer" });
    expect(
      (await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1", [shop.orderId])).rows[0],
    ).toEqual({ status: "released" });
    expect((await isolated.db.query("SELECT kind FROM owner_alerts WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { kind: "order_cancelled" },
    ]);
    expect((await isolated.db.query("SELECT id FROM refunds WHERE order_id=$1", [shop.orderId])).rows).toHaveLength(0);
    const repeat = await call("card", c.card_key, "confirm");
    expect(JSON.stringify(await repeat.json())).not.toContain(ACCOUNT);
  });
  it("만료 카드 대신 새 금액 카드를 보여 준다", async () => {
    const c = await shown("event");
    clock = c.expires_at;
    const fresh = await shown("event");
    expect(fresh.card_key).not.toBe(c.card_key);
    expect(fresh.created_at).toEqual(clock);
  });
});
