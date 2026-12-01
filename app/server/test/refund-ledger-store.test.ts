import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { quoteOrderCancellation } from "../src/order-refund-quote";
import { readRefundLedger } from "../src/refund-ledger-store";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { describeDb, newUuid } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, type ShopFixture } from "./support/shops";

describeDb("가게에 묶인 환불 원장 금액", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture;
  beforeAll(async () => {
    isolated = await isolatedTestDb();
  }, 30000);
  beforeEach(async () => {
    shop = await createShop(isolated.db, "합성 환불 가게");
  });
  afterAll(async () => {
    await isolated?.close();
  });
  const scoped = () => shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "refund" }), isolated.db);
  it("입금 확인 중은 실제로 받은 금액으로 계산한다", async () => {
    await isolated.db.query(
      "UPDATE payment_requests SET status='mismatch',mismatch_amount=31000,mismatch_at=now(),arrived_amount=31000,arrived_at=now() WHERE id=$1",
      [shop.paymentRequestId],
    );
    const result = await readRefundLedger(scoped(), shop.orderId, false);
    expect(result).toMatchObject({ received: 31000, confirmed: 0, unconfirmed: 31000, decided: 0, reserved: 0 });
  });
  it("다른 가게 주문은404다", async () => {
    const other = await createShop(isolated.db, "다른 가게");
    await expect(readRefundLedger(scoped(), other.orderId, false)).rejects.toMatchObject({ code: "not_found" });
  });
  it("손님이 입금을 알린 금액은 취소 카드에서만 가정한다", async () => {
    await isolated.db.query("UPDATE payment_requests SET status='claimed',claimed_at=now() WHERE id=$1", [
      shop.paymentRequestId,
    ]);
    expect((await readRefundLedger(scoped(), shop.orderId, false)).received).toBe(0);
    expect((await readRefundLedger(scoped(), shop.orderId, true)).received).toBe(35000);
  });
  it("SPEC-016 #12 재제작은 원래 주문의 입금과 재제작의 픽업 일시로 셈한다", async () => {
    const remakeId = newUuid(),
      otherRuleId = newUuid();
    await isolated.db.query(
      "UPDATE payment_requests SET status='mismatch',mismatch_amount=50000,mismatch_at=now(),arrived_amount=50000,arrived_at=now() WHERE id=$1",
      [shop.paymentRequestId],
    );
    await isolated.db.query("UPDATE operating_rules SET cancellation_fee_krw=5000 WHERE id=$1", [
      shop.operatingRulesId,
    ]);
    await isolated.db.query("UPDATE operating_rules SET superseded_at=now() WHERE id=$1", [shop.operatingRulesId]);
    await isolated.db.query(
      "INSERT INTO operating_rules(id,shop_id,version,change_deadline_hours,date_change_refund_basis,pre_production_refund_pct,pre_production_lowered_ack) VALUES ($1,$2,2,48,'original_pickup',50,true)",
      [otherRuleId, shop.shopId],
    );
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,version,price_list_id,operating_rules_id,pickup_at,pickup_day,amount,remake_of_order_id)
        SELECT $2,shop_id,'RM0001',customer_id,consultation_id,kind,'awaiting_payment',1,price_list_id,$3,pickup_at,pickup_day,0,id FROM orders WHERE id=$1`,
        [shop.orderId, remakeId, otherRuleId],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount)
        SELECT shop_id,$2,1,'remake',price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,0 FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId, remakeId],
      );
    });
    const funds = await readRefundLedger(scoped(), remakeId, false);
    const result = await quoteOrderCancellation(scoped(), {
      orderId: remakeId,
      cancelledAt: new Date("2026-11-24T00:00:00Z"),
      funds,
      reason: "customer",
    });
    expect(funds.received).toBe(50000);
    expect(result.amount).toBe(45000);
  });
  it("확인 요청 뒤 실제 금액이 다르게 들어온 채 취소되면 맞추던 금액만 취소 환불에 남긴다", async () => {
    const at = new Date("2026-11-24T00:00:00Z");
    await isolated.db.query(
      "UPDATE payment_requests SET status='closed',claimed_at=$2,mismatch_amount=31000,mismatch_at=$2,closed_at=$2,close_reason='order_cancelled',arrived_amount=41000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, at],
    );
    const funds = await readRefundLedger(scoped(), shop.orderId, false);
    expect(funds).toMatchObject({ received: 41000, reserved: 10000 });
  });
});
