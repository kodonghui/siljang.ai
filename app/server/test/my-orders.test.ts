import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { purgeOrder } from "../src/purge-order";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { expectSchema } from "./support/contract";
import { collectLogs, describeDb, newUuid, TEST_HASH_KEY, testEnv } from "./support/db";
import { newFieldKey } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

const NOW = new Date("2026-11-16T10:00:00+09:00");
describeDb("TASK-105 SPEC-040 서버 내 주문", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture;
  const env = testEnv({ FIELD_KEY_CURRENT: "1", FIELD_KEY_V1: newFieldKey() });
  const enqueue = vi.fn(async () => {});
  const logs = collectLogs();
  beforeAll(async () => {
    isolated = await isolatedTestDb();
  }, 30000);
  beforeEach(async () => {
    enqueue.mockClear();
    logs.lines.length = 0;
    shop = await createShop(isolated.db, "합성 내 주문");
    await issueTestBookingLink(isolated.db, shop);
    await linkTestChannel(isolated.db, shop.channelId);
    await isolated.db.query("UPDATE orders SET order_no='K7Q3M9' WHERE id=$1", [shop.orderId]);
  });
  afterAll(async () => isolated?.close());
  async function send(utterance: string, user = shop.userKey, friend = true, at = NOW) {
    const key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    const response = await createApp({
      connect: isolated.connect,
      services: { now: () => at, kakaoCallbackQueue: { send: enqueue } },
      logSink: logs.sink,
    }).request("/api/kakao/skills/message", {
      method: "POST",
      headers: { "Content-Type": "application/json", "Siljang-Skill-Key": key },
      body: JSON.stringify({
        bot: { id: shop.botId },
        userRequest: { utterance, block: { id: "input" }, user: { id: user, type: "botUserKey", properties: { isFriend: friend } },
          callbackUrl: "https://bot-api.kakao.com/v1/callback/synthetic" },
        action: { id: "message", params: {} },
      }),
    }, env);
    expect(response.status).toBe(200);
    const body = await response.json();
    expectSchema("SkillResponse", body);
    return { outcome: response.headers.get("Siljang-Outcome"), body };
  }
  it("다른 손님·없는 주문·다른 가게 번호는 같은 고정 응답과 기록, 인계·AI 0건 (#1)", async () => {
    const other = await createShop(isolated.db, "다른 합성 가게");
    await isolated.db.query("UPDATE orders SET order_no='OTHER007' WHERE id=$1", [other.orderId]);
    const user = newUuid();
    const results = [];
    for (const number of ["K7Q3M9", "ZZZZZZZZ", "OTHER007"]) {
      results.push(await send(`${number} 주문 취소해 주세요`, user));
    }
    expect(results[0]).toEqual(results[1]);
    expect(results[1]).toEqual(results[2]);
    expect(results[0]).toMatchObject({ outcome: "answered", body: { template: { outputs: [{ simpleText: { text: "찾을 수 없는 주문이에요" } }] } } });
    expect(enqueue).not.toHaveBeenCalled();
    expect((await isolated.db.query("SELECT id FROM handoffs WHERE shop_id=$1", [shop.shopId])).rowCount).toBe(0);
    const records = await isolated.db.query<{ body_masked: string }>("SELECT body_masked FROM messages WHERE shop_id=$1 AND direction='inbound' AND body_masked IS NOT NULL", [shop.shopId]);
    expect(new Set(records.rows.map((r) => r.body_masked)).size).toBe(1);
    for (const number of ["K7Q3M9", "ZZZZZZZZ", "OTHER007"]) expect(JSON.stringify([records.rows, logs.lines])).not.toContain(number);
  });
  it("사정을 말하면 같은 안내, 관련 주문은 사장님 인계에만 기록 (#2)", async () => {
    const user = newUuid();
    const found = await send("선물 받은 K7Q3M9 케이크가 상했어요", user, false);
    const missing = await send("선물 받은 ZZZZZZZZ 케이크가 상했어요", user, false);
    expect(found).toEqual(missing);
    expect(found.outcome).toBe("handed_over");
    expect(JSON.stringify(found.body)).toContain("사장님 확인");
    expect(JSON.stringify(found.body)).not.toContain("K7Q3M9");
    const rows = await isolated.db.query("SELECT reason,order_id FROM handoffs WHERE shop_id=$1 ORDER BY order_id NULLS LAST", [shop.shopId]);
    expect(rows.rows).toEqual([{ reason: "other_user", order_id: shop.orderId }, { reason: "other_user", order_id: null }]);
    expect(enqueue).not.toHaveBeenCalled();
  });
  it("실제로 보관 처리한 본인 주문은 목록에도 카드에도 없고 사장님께 인계 (#3)", async () => {
    const finished = new Date(NOW.getTime() - 40 * 86400000);
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='order_cancelled' WHERE order_id=$1", [shop.orderId, finished]);
      await tx.query("UPDATE orders SET status='cancelled',cancelled_at=$2,cancel_kind='no_payment',finished_at=$2,lock_version=lock_version+1 WHERE id=$1", [shop.orderId, finished]);
    });
    const scoped = shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), isolated.db);
    expect(await scoped.transaction((tx) => purgeOrder(tx, shop.orderId, NOW))).toBe(1);
    const result = await send("내 주문 보여 주세요");
    expect(result.outcome).toBe("handed_over");
    expect(JSON.stringify(result.body)).not.toContain("K7Q3M9");
    const outsider = await send("K7Q3M9 내 주문", newUuid());
    expect(outsider.outcome).toBe("answered");
    expect(JSON.stringify(outsider.body)).toContain("찾을 수 없는 주문");
    expect(enqueue).not.toHaveBeenCalled();
  });
  it("본인 주문 카드는 저장된 내용·결제·환불·변경 마감만 쓰고 미구현 명령 버튼은 없음 (#4)", async () => {
    const paid = new Date("2026-11-12T00:00:00Z");
    const sent = new Date("2026-11-15T00:00:00Z");
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE order_details SET amount=36000,customer_name='비공개합성주문자',customer_phone='010-5555-9999',lettering='생일 축하' WHERE order_id=$1", [shop.orderId]);
      await tx.query("UPDATE payment_requests SET amount=36000,status='paid',paid_at=$2,arrived_at=$2,arrived_amount=36000 WHERE id=$1", [shop.paymentRequestId, paid]);
      const payment = await tx.query<{ id: string }>("INSERT INTO payments(shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,36000,$4) RETURNING id", [shop.shopId, shop.orderId, shop.paymentRequestId, paid]);
      await tx.query("UPDATE orders SET amount=36000,status='cancelled',confirmed_at=$2,confirmed_payment_id=$3,cancelled_at=$4,cancel_kind='customer',lock_version=lock_version+1 WHERE id=$1", [shop.orderId, paid, payment.rows[0]?.id, sent]);
      await tx.query("INSERT INTO refunds(shop_id,order_id,cause,event_key,decision,amount,calculated_amount,calc_basis,method,decided_at,sent_at) VALUES($1,$2,'customer_cancel','synthetic-refund','partial',31000,31000,'{}','bank_transfer',$3,$3)", [shop.shopId,shop.orderId,sent]);
    });
    const result = await send("내 주문 보여 주세요");
    const body = JSON.stringify(result.body);
    expect(result.outcome).toBe("card_shown");
    for (const fact of ["K7Q3M9", "취소됨", "1호", "생크림", "생일 축하", "36,000원 · 결제 확인 11월 12일", "환불 31,000원 · 11월 15일 보냄", "변경 마감", "지금 취소하면 환불"]) expect(body).toContain(fact);
    for (const secret of ["비공개합성주문자", "010-5555-9999", "바꾸고 싶어요", "취소할래요", "문제가 있어요"]) expect(body).not.toContain(secret);
    expect(enqueue).not.toHaveBeenCalled();
  });
});
