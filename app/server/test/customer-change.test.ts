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

describeDb("TASK-116 / SPEC-041 실제 변경 요청", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, clock: Date, key: string;
  const role = `change116_${newUuid().replaceAll("-", "")}`;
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
    shop = await createShop(isolated.db, "합성 변경 요청 가게");
    await issueTestBookingLink(isolated.db, shop);
    await linkTestChannel(isolated.db, shop.channelId);
    key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    clock = new Date(Date.now() + 1000);
    const payment = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_at=$2,arrived_amount=amount WHERE id=$1",
        [shop.paymentRequestId, clock],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
        [payment, shop.shopId, shop.orderId, shop.paymentRequestId, clock],
      );
      await tx.query("UPDATE orders SET status='confirmed',confirmed_payment_id=$2,confirmed_at=$3 WHERE id=$1", [
        shop.orderId,
        payment,
        clock,
      ]);
      await tx.query("INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day FROM orders WHERE id=$1", [
        shop.orderId,
      ]);
      await tx.query(
        `INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status,fixed_at)
       SELECT shop_id,pickup_day,id,$2,'hold:'||id::text||':'||$2::uuid::text,'fixed',$3 FROM orders WHERE id=$1`,
        [shop.orderId, shop.paymentRequestId, clock],
      );
      await tx.query("INSERT INTO productions(shop_id,order_id) VALUES($1,$2)", [shop.shopId, shop.orderId]);
      await tx.query(
        "INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text) VALUES($1,$2,'change_deadline',1,'합성 변경 마감','픽업 48시간 전까지','이후에는 변경할 수 없어요')",
        [shop.shopId, shop.operatingRulesId],
      );
    });
    clock = new Date(+clock + 1000);
  });
  const identity = () => ({ customerId: shop.customerId, consultationId: shop.consultationId });
  const connect = () => roleConnection(isolated.connect(), role);
  const scope = () => createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" });
  const show = async (proposedChanges: Readonly<Record<string, unknown>> = { lettering: "합성 축하 문구" }) => {
    const connection = connect();
    return showConfirmCard(shopRequestDb(scope(), connection), {
      ...identity(),
      kind: "change_request",
      orderId: shop.orderId,
      proposedChanges,
      now: clock,
    }).finally(() => connection.close());
  };
  const call = (cardKey: string, choice = "confirm") =>
    createApp({ connect, services: { now: () => clock }, logSink: () => {} }).request(
      "/api/kakao/skills/card",
      {
        method: "POST",
        headers: { "content-type": "application/json", "Siljang-Skill-Key": key },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "변경 요청",
            block: { id: "blk-card" },
            user: { id: shop.userKey, type: "botUserKey" },
          },
          action: { id: "synthetic-change", params: { lettering: "다른 문구" }, clientExtra: { cardKey, choice } },
        }),
      },
      testEnv(),
    );
  const owner = (id: string, ownerId = shop.ownerId, shopId = shop.shopId) =>
    createApp({
      connect,
      scopes: { owner: async () => createShopScope(shopId, { kind: "owner", ownerId }) },
      services: { now: () => clock },
      logSink: () => {},
    }).request(`/api/owner/change-requests/${id}`, { headers: { "CF-Connecting-IP": "203.0.113.24" } }, testEnv());
  const changes = async () =>
    (
      await isolated.db.query<{ id: string; changes: unknown; status: string; needs_owner_day: boolean }>(
        "SELECT id,changes,status,needs_owner_day FROM change_requests WHERE shop_id=$1",
        [shop.shopId],
      )
    ).rows;
  const taskCounts = async () =>
    (
      await isolated.db.query(
        `SELECT (SELECT count(*)::int FROM owner_tasks WHERE shop_id=$1 AND kind='change_request') AS tasks,
     (SELECT count(*)::int FROM owner_alerts WHERE shop_id=$1 AND kind='new_task') AS alerts`,
        [shop.shopId],
      )
    ).rows[0];
  it("SPEC-041 #1: 두 번 누름으로도 변경 요청·대기 업무·알림 하나, 원래 주문과 자리 불변, API-062", async () => {
    const card = await show({ size: "1호", lettering: "합성 축하 문구" });
    const responses = await Promise.all([call(card.cardKey), call(card.cardKey)]);
    expect(responses.map((r) => r.headers.get("Siljang-Outcome")).sort()).toEqual(["card_used", "change_requested"]);
    for (const r of responses) {
      expect(r.status).toBe(200);
      expectSchema("SkillTemplateResponse", await r.json());
    }
    const rows = await changes();
    expect(rows).toEqual([
      { id: expect.any(String), changes: { lettering: "합성 축하 문구" }, status: "requested", needs_owner_day: false },
    ]);
    expect(await taskCounts()).toEqual({ tasks: 1, alerts: 1 });
    expect(
      (
        await isolated.db.query("SELECT wait_status,wait_due_at,change_request_id FROM owner_tasks WHERE shop_id=$1", [
          shop.shopId,
        ])
      ).rows,
    ).toEqual([{ wait_status: "waiting", wait_due_at: expect.any(Date), change_request_id: rows[0]?.id }]);
    expect(
      (await isolated.db.query("SELECT status,version,amount FROM orders WHERE id=$1", [shop.orderId])).rows,
    ).toEqual([{ status: "confirmed", version: 1, amount: 35000 }]);
    expect((await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1", [shop.orderId])).rows).toEqual([
      { status: "fixed" },
    ]);
    const id = rows[0]?.id ?? "";
    const response = await owner(id);
    expect(response.status).toBe(200);
    const body = await response.json();
    expectSchema("ChangeRequest", body);
    expect(body).toMatchObject({
      changeRequestId: id,
      orderVersion: 1,
      orderAmount: 35000,
      baseVersion: 1,
      changes: { lettering: "합성 축하 문구" },
      differencePayment: null,
    });
    const other = await createShop(isolated.db, "합성 다른 가게");
    expect((await owner(id, other.ownerId, other.shopId)).status).toBe(404);
    expect((await owner("invalid")).status).toBe(404);
  });
  it("같은 주문의 다른 두 카드 중 하나만 저장", async () => {
    const a = await show(),
      b = await show({ lettering: "합성 두 번째" });
    const responses = await Promise.all([call(a.cardKey), call(b.cardKey)]);
    expect(responses.map((r) => r.headers.get("Siljang-Outcome")).sort()).toEqual([
      "change_requested",
      "not_allowed_now",
    ]);
    expect(await changes()).toHaveLength(1);
    expect(await taskCounts()).toEqual({ tasks: 1, alerts: 1 });
  });
  it("SPEC-041 #2: 변경 마감 정각은 조문만 제공", async () => {
    const card = await show();
    const order = (
      await isolated.db.query<{ pickup_at: Date }>("SELECT pickup_at FROM orders WHERE id=$1", [shop.orderId])
    ).rows[0];
    if (!order) throw new Error("missing synthetic order");
    clock = new Date(+order.pickup_at - 48 * 3600000);
    const response = await call(card.cardKey);
    expect(response.headers.get("Siljang-Outcome")).toBe("not_allowed_now");
    expect(JSON.stringify(await response.json())).toContain("픽업 48시간 전까지");
    expect(await changes()).toEqual([]);
    expect(await taskCounts()).toEqual({ tasks: 0, alerts: 0 });
  });
  it("AI 제안은 손님 카드만 만들고 저장하지 않는다", async () => {
    const connection = connect();
    const card = await shopRequestDb(scope(), connection)
      .transaction((tx) =>
        prepareAiConfirmCard(
          tx,
          { kind: "change_request", changes: { lettering: "합성 축하 문구" } },
          { ...identity(), sourceMessageId: shop.messageId, now: clock },
          { kind: "none" },
        ),
      )
      .finally(() => connection.close());
    expect(card).toHaveProperty("cardKey");
    expect(await changes()).toEqual([]);
    if (!card || !("cardKey" in card)) throw new Error("missing change card");
    expect((await call(card.cardKey, "decline")).headers.get("Siljang-Outcome")).toBe("declined");
    expect(await changes()).toEqual([]);
  });
});
