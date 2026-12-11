import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { prepareAiConfirmCard } from "../src/ai-confirm-card";
import { createApp } from "../src/app";
import { showConfirmCard } from "../src/confirm-card-store";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { expectSchema } from "./support/contract";
import { describeDb, newUuid, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { createTestRole, roleConnection } from "./support/purge-role";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

describeDb("TASK-122 / SPEC-046 손님 취소 실제 API-071", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, clock: Date, key: string;
  const role = `cancel122_${newUuid().replaceAll("-", "")}`;
  const logs: string[] = [];
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await createTestRole(isolated.db, role, "app");
  }, 30000);
  afterAll(async () => {
    await isolated?.close();
    const db = testDb();
    await db.query(`DROP ROLE IF EXISTS "${role}"`).finally(() => db.close());
  });
  beforeEach(async () => {
    shop = await createShop(isolated.db, "합성 손님 취소 가게");
    await issueTestBookingLink(isolated.db, shop);
    await linkTestChannel(isolated.db, shop.channelId);
    key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    clock = new Date(Date.now() + 1000);
    logs.length = 0;
    await isolated.db.query("UPDATE operating_rules SET cancellation_fee_krw=5000 WHERE id=$1", [
      shop.operatingRulesId,
    ]);
    await isolated.db.query(
      "INSERT INTO ledger_links(shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref) VALUES($1,$2,'합성 장부','{}',$3)",
      [shop.shopId, newUuid(), newUuid()],
    );
    await isolated.db.query(
      "INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day FROM orders WHERE id=$1",
      [shop.orderId],
    );
    await isolated.db.query(
      `INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status)
       SELECT shop_id,pickup_day,id,$2,'hold:'||id::text||':'||$2::uuid::text,'held' FROM orders WHERE id=$1`,
      [shop.orderId, shop.paymentRequestId],
    );
  });
  const identity = () => ({ customerId: shop.customerId, consultationId: shop.consultationId });
  const connect = () => roleConnection(isolated.connect(), role);
  const scope = () => createShopScope(shop.shopId, { kind: "job", job: "owner_wait" });
  const show = async (orderId = shop.orderId) => {
    const connection = connect();
    return showConfirmCard(shopRequestDb(scope(), connection), {
      ...identity(),
      kind: "cancel",
      orderId,
      now: clock,
    }).finally(() => connection.close());
  };
  const call = (cardKey: string, choice = "confirm", user = shop.userKey) =>
    createApp({ connect, services: { now: () => clock }, logSink: (line) => logs.push(line) }).request(
      "/api/kakao/skills/card",
      {
        method: "POST",
        headers: { "content-type": "application/json", "Siljang-Skill-Key": key },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "합성 취소 사유: 시험 입력",
            block: { id: "blk-card" },
            user: { id: user, type: "botUserKey" },
          },
          action: { id: "synthetic-card", params: {}, clientExtra: { cardKey, choice } },
        }),
      },
      testEnv(),
    );
  async function answer(response: Response, expected: string) {
    expect(response.status).toBe(200);
    expect(response.headers.get("Siljang-Outcome"), await response.clone().text()).toBe(expected);
    const body = await response.json();
    expectSchema("SkillTemplateResponse", body);
    return JSON.stringify(body);
  }
  const order = async (id = shop.orderId) =>
    (await isolated.db.query("SELECT status,cancel_kind,cancel_reason FROM orders WHERE id=$1", [id])).rows[0];
  const tasks = async () =>
    (
      await isolated.db.query(
        "SELECT kind,order_id,payment_request_id,detail FROM owner_tasks WHERE shop_id=$1 AND closed_at IS NULL ORDER BY kind",
        [shop.shopId],
      )
    ).rows;
  async function paid() {
    const payment = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE quotes SET amount=50000 WHERE id=$1", [shop.quoteId]);
      await tx.query("UPDATE order_details SET amount=50000 WHERE order_id=$1", [shop.orderId]);
      await tx.query("UPDATE orders SET amount=50000 WHERE id=$1", [shop.orderId]);
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,amount=50000,arrived_amount=50000,arrived_at=$2 WHERE id=$1",
        [shop.paymentRequestId, clock],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,50000,$5)",
        [payment, shop.shopId, shop.orderId, shop.paymentRequestId, clock],
      );
      await tx.query("UPDATE orders SET status='confirmed',confirmed_payment_id=$2,confirmed_at=$3 WHERE id=$1", [
        shop.orderId,
        payment,
        clock,
      ]);
      await tx.query("UPDATE slot_holds SET status='fixed',fixed_at=$2 WHERE order_id=$1", [shop.orderId, clock]);
      await tx.query("INSERT INTO productions(shop_id,order_id) VALUES($1,$2)", [shop.shopId, shop.orderId]);
    });
    clock = new Date(+clock + 1000);
  }
  async function counts() {
    return (
      await isolated.db.query(
        `SELECT (SELECT count(*)::int FROM notifications WHERE shop_id=$1 AND kind='cancelled') AS notices,
        (SELECT count(*)::int FROM ledger_writes WHERE shop_id=$1 AND event_kind='cancelled') AS writes,
        (SELECT count(*)::int FROM refunds WHERE shop_id=$1) AS refunds,
        (SELECT count(*)::int FROM owner_alerts WHERE shop_id=$1 AND kind='new_task') AS alerts`,
        [shop.shopId],
      )
    ).rows[0];
  }

  it("SPEC-046 #1: 확정 50,000원, 환불 45,000원, 동시 누름으로도 취소·자리·업무·안내·장부 한 번", async () => {
    await paid();
    const card = await show();
    expect(card.cancel?.refund).toMatchObject({ amount: 45000, ifConfirmed: false });
    const rs = await Promise.all([call(card.cardKey), call(card.cardKey)]);
    expect(rs.map((r) => r.headers.get("Siljang-Outcome")).sort()).toEqual(["card_used", "order_cancelled"]);
    for (const r of rs)
      expect(await answer(r, r.headers.get("Siljang-Outcome") ?? "")).toContain("환불은 사장님이 정한 뒤 알려 드려요");
    expect(await order()).toEqual({ status: "cancelled", cancel_kind: "customer", cancel_reason: null });
    expect((await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1", [shop.orderId])).rows).toEqual([
      { status: "released" },
    ]);
    expect(await tasks()).toEqual([
      {
        kind: "refund_decision",
        order_id: shop.orderId,
        payment_request_id: null,
        detail: { cause: "customer_cancel" },
      },
    ]);
    expect(await counts()).toEqual({ notices: 1, writes: 1, refunds: 0, alerts: 1 });
    expect(logs.join("\n")).not.toContain("합성 취소 사유");
  });
  it("SPEC-046 #2: AI 제안·거절만으로 주문은 변경되지 않는다", async () => {
    const number = (
      await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId])
    ).rows[0]?.order_no;
    const connection = connect();
    const card = await shopRequestDb(scope(), connection)
      .transaction((tx) =>
        prepareAiConfirmCard(
          tx,
          { kind: "cancel", order_no: number },
          { ...identity(), now: clock, sourceMessageId: shop.messageId },
          { kind: "explicit", orderNo: number ?? "" },
        ),
      )
      .finally(() => connection.close());
    expect(card).toHaveProperty("cardKey");
    if (!card || !("cardKey" in card)) throw new Error("취소 카드 없음");
    expect(await answer(await call(card.cardKey, "decline"), "declined")).toContain("알겠어요");
    expect(await order()).toMatchObject({ status: "awaiting_payment", cancel_kind: null });
    expect(await counts()).toEqual({ notices: 0, writes: 0, refunds: 0, alerts: 0 });
  });
  it("SPEC-046 #3: 입금 요청 중이면 조건부 안내, 늦은 입금 대조만 남긴다", async () => {
    await isolated.db.query("UPDATE payment_requests SET status='claimed',claimed_at=$2 WHERE id=$1", [
      shop.paymentRequestId,
      clock,
    ]);
    const card = await show();
    expect(card.cancel?.refund).toMatchObject({ amount: 30000, ifConfirmed: true });
    expect(await answer(await call(card.cardKey), "order_cancelled")).not.toContain("자동");
    expect(await order()).toMatchObject({ status: "cancelled", cancel_kind: "customer" });
    expect(
      (await isolated.db.query("SELECT status,close_reason FROM payment_requests WHERE id=$1", [shop.paymentRequestId]))
        .rows,
    ).toEqual([{ status: "closed", close_reason: "order_cancelled" }]);
    expect(await tasks()).toEqual([
      { kind: "arrival_check", order_id: shop.orderId, payment_request_id: shop.paymentRequestId, detail: null },
    ]);
    expect(await counts()).toEqual({ notices: 1, writes: 1, refunds: 0, alerts: 1 });
  });
  it("SPEC-046 #4: 결제 기한 지남도 취소하고 기한 선택 업무 종료", async () => {
    await isolated.db.query("UPDATE orders SET status='payment_overdue' WHERE id=$1", [shop.orderId]);
    await isolated.db.query("UPDATE payment_requests SET status='expired',expired_at=$2 WHERE id=$1", [
      shop.paymentRequestId,
      clock,
    ]);
    await isolated.db.query(
      "UPDATE slot_holds SET status='released',released_at=$2,release_reason='payment_overdue' WHERE order_id=$1",
      [shop.orderId, clock],
    );
    await isolated.db.query(
      "INSERT INTO owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,opened_at) VALUES($1,$2,$3,$4,'payment_overdue',$5)",
      [shop.shopId, `task:payment_overdue:${shop.paymentRequestId}`, shop.orderId, shop.paymentRequestId, clock],
    );
    const card = await show();
    await answer(await call(card.cardKey), "order_cancelled");
    expect(await order()).toMatchObject({ status: "cancelled", cancel_kind: "customer" });
    expect(await tasks()).toEqual([]);
  });
  it("SPEC-046 #5: 재제작 카드의 금액은 원래 주문, 취소·결정 업무 대상은 재제작, 장부는 원주문", async () => {
    await paid();
    const remake = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,version,price_list_id,operating_rules_id,pickup_at,pickup_day,amount,remake_of_order_id,confirmed_at)
      SELECT $2,shop_id,'REMAKE1',customer_id,consultation_id,kind,'confirmed',1,price_list_id,operating_rules_id,pickup_at,pickup_day,0,id,$3 FROM orders WHERE id=$1`,
        [shop.orderId, remake, clock],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount)
      SELECT shop_id,$2,1,'remake',price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,0 FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId, remake],
      );
    });
    clock = new Date(+clock + 1000);
    const card = await show(remake);
    expect(card.cancel?.refund?.amount).toBe(45000);
    await answer(await call(card.cardKey), "order_cancelled");
    expect(await order(remake)).toMatchObject({ status: "cancelled", cancel_kind: "customer" });
    expect(await order()).toMatchObject({ status: "confirmed" });
    expect(await tasks()).toEqual([
      { kind: "refund_decision", order_id: remake, payment_request_id: null, detail: { cause: "customer_cancel" } },
    ]);
    expect((await isolated.db.query("SELECT order_id FROM ledger_rows WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { order_id: shop.orderId },
    ]);
  });
  it("제작 시각만 바뀌고 금액이 같아도 카드 교체, 만료·다른 사용자도 취소하지 않음", async () => {
    await paid();
    const card = await show();
    await answer(await call(card.cardKey, "confirm", "synthetic-other-user"), "card_not_yours");
    await isolated.db.query("UPDATE productions SET production_started_at=$2 WHERE order_id=$1", [shop.orderId, clock]);
    clock = new Date(+clock + 1000);
    expect(await answer(await call(card.cardKey), "card_stale")).toContain("45,000원");
    expect(await order()).toMatchObject({ status: "confirmed" });
    const fresh = await show();
    clock = new Date(+clock + 1800000);
    await answer(await call(fresh.cardKey), "card_expired");
    expect(await order()).toMatchObject({ status: "confirmed" });
    expect(await counts()).toEqual({ notices: 0, writes: 0, refunds: 0, alerts: 0 });
  });
});
