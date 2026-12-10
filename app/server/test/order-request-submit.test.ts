import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { pressConfirmCard, showConfirmCard } from "../src/confirm-card-store";
import { pgConnector } from "../src/db";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { describeDb, newUuid, testDb, TEST_DATABASE_URL } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { prepareOrderCardSource } from "./support/order-card";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

describeDb("TASK-083/084 실제 주문 요청", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, draft: ShopFixture, now: Date;
  let runtimeUrl: string;
  const role = `request083_${newUuid().replaceAll("-", "")}`;
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await isolated.db.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await isolated.db.query(readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(':"runtime_role"', `"${role}"`));
    const url = new URL(TEST_DATABASE_URL);
    url.pathname = "/" + (await isolated.db.query<{name: string}>("SELECT current_database() AS name")).rows[0]?.name;
    url.username = role;
    url.password = "";
    runtimeUrl = url.toString();
  }, 30000);
  beforeEach(async () => {
    shop = await createShop(isolated.db, "합성 주문 요청");
    await linkTestChannel(isolated.db, shop.channelId);
    await issueTestBookingLink(isolated.db, shop);
    now = new Date();
    await isolated.db.query("UPDATE business_calendars SET closed_weekdays='{}',daily_capacity=5 WHERE shop_id=$1", [shop.shopId]);
    await isolated.db.query("UPDATE customers SET channel_friend=false WHERE id=$1", [shop.customerId]);
    draft = {...shop, draftId: newUuid(), quoteId: newUuid()};
    await isolated.db.query("INSERT INTO order_drafts SELECT (jsonb_populate_record(NULL::order_drafts,to_jsonb(d)||$2::jsonb)).* FROM order_drafts d WHERE d.id=$1", [shop.draftId, JSON.stringify({id:draft.draftId,status:"active",courier_pickup:true})]);
    await isolated.db.query("INSERT INTO quotes SELECT (jsonb_populate_record(NULL::quotes,to_jsonb(q)||$2::jsonb)).* FROM quotes q WHERE q.id=$1", [shop.quoteId, JSON.stringify({id:draft.quoteId,draft_id:draft.draftId})]);
    await prepareOrderCardSource(isolated.db, draft, now);
  });
  afterAll(async () => {
    await isolated?.close();
    const admin = testDb();
    try { await admin.query(`DROP ROLE IF EXISTS "${role}"`); } finally { await admin.close(); }
  });
  const identity = () => ({customerId:shop.customerId,consultationId:shop.consultationId});
  const scoped = (db = isolated.db) => shopRequestDb(createShopScope(shop.shopId,{kind:"customer",channelId:shop.channelId}),db);
  const show = () => showConfirmCard(scoped(), {...identity(), kind:"order_request", draftId:draft.draftId, sourceMessageId:shop.messageId, now});
  const press = async (key: string, choice: "confirm"|"decline" = "confirm") => {
    const conn = pgConnector(new Secret(runtimeUrl));
    try { return await pressConfirmCard(scoped(conn), {...identity(), cardKey:key, choice, now}); } finally { await conn.close(); }
  };
  const saved = () => isolated.db.query(`SELECT o.order_no,o.status,o.details_confirmed_at,o.terms_consented_at,d.courier_pickup,d.allergy_consent,d.customer_phone,
       p.delivered_at,p.due_at,p.due_cap_at,h.status AS hold_status,n.status AS notice_status
       FROM orders o JOIN order_details d ON d.order_id=o.id
       LEFT JOIN payment_requests p ON p.order_id=o.id LEFT JOIN slot_holds h ON h.order_id=o.id
       LEFT JOIN notifications n ON n.order_id=o.id WHERE o.draft_id=$1`, [draft.draftId]);

  it("동의·버전·주문·자리·미전달 안내를 한 번 저장하고 동시 재시도는 처음 결과를 돌려준다", async () => {
    const card = await show();
    const answers = await Promise.all([press(card.cardKey),press(card.cardKey)]);
    expect(answers.map(a=>a.outcome).sort()).toEqual(["card_used","order_requested"]);
    const first=answers.find(a=>a.outcome==="order_requested");
    expect(first?.text).toContain("결제가 확인되면 확정돼요");
    expect(first?.text).toContain("채널");
    expect(answers.find(a=>a.outcome==="card_used")?.firstResult?.text).toBe(first?.text);
    const result=await saved();
    expect(result.rows).toEqual([expect.objectContaining({order_no:expect.stringMatching(/^[A-Z0-9]{6,8}$/),status:"awaiting_payment",details_confirmed_at:now,terms_consented_at:now,courier_pickup:true,allergy_consent:"declined",customer_phone:"010-0000-0000",delivered_at:null,hold_status:"held",notice_status:"deferred"})]);
    expect(result.rows[0]?.due_at).toEqual(result.rows[0]?.due_cap_at);
  });
  it("안 할래요는 초안과 주문을 그대로 둔다", async () => {
    const card = await show();
    expect((await press(card.cardKey,"decline")).outcome).toBe("declined");
    expect((await saved()).rowCount).toBe(0);
    expect((await isolated.db.query("SELECT status FROM order_drafts WHERE id=$1",[draft.draftId])).rows[0]).toEqual({status:"active"});
  });
  it("한도 도달이면 주문 없이 한도 건만 남긴다", async () => {
    await isolated.db.query("UPDATE shops SET awaiting_payment_limit=1 WHERE id=$1",[shop.shopId]);
    const card=await show();
    const result=await press(card.cardKey);
    expect(result.outcome).toBe("order_limit_reached");
    expect(result.text).toContain("사장님이 확인한 뒤 알려 드릴게요");
    expect((await saved()).rowCount).toBe(0);
    expect((await isolated.db.query("SELECT reason FROM handoffs WHERE consultation_id=$1",[shop.consultationId])).rows).toEqual([{reason:"order_limit"}]);
  });
  it("한도 0이면 기존 주문이 있어도 새 주문을 받는다", async () => {
    await isolated.db.query("UPDATE shops SET awaiting_payment_limit=0 WHERE id=$1",[shop.shopId]);
    expect((await press((await show()).cardKey)).outcome).toBe("order_requested");
    expect((await saved()).rowCount).toBe(1);
  });
  it("그날이 마감되면 주문·결제·자리 없이 가까운 날을 안내한다", async () => {
    await isolated.db.query("INSERT INTO calendar_days(shop_id,day,closed,manually_closed_at) SELECT shop_id,pickup_day,true,now() FROM order_drafts WHERE id=$1",[draft.draftId]);
    const answer=await press((await show()).cardKey);
    expect(answer.outcome).toBe("day_full");
    expect(answer.text).toContain("그 사이 그날이 다 찼어요");
    expect((await saved()).rowCount).toBe(0);
  });
});
