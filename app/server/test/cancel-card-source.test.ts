import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { readPreparedCancelCard } from "../src/cancel-card-presentation";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { describeDb } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, type ShopFixture } from "./support/shops";

describeDb("취소 카드의 서버 원본", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture;
  beforeAll(async () => {
    isolated = await isolatedTestDb();
  }, 30000);
  beforeEach(async () => {
    shop = await createShop(isolated.db, "합성 취소 가게");
  });
  afterAll(async () => {
    await isolated?.close();
  });
  const read = () =>
    readPreparedCancelCard(
      shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "cancel-card" }), isolated.db),
      {
        orderId: shop.orderId,
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        now: new Date("2026-11-24T00:00:00Z"),
      },
    );
  it("결제 전이면 환불 없음으로 표시한다", async () => {
    expect(await read()).toMatchObject({ available: true, presentation: { refund: null } });
  });
  it("확인 요청 중이면 입금을 가정한 계산값과 조건을 보인다", async () => {
    await isolated.db.query("UPDATE payment_requests SET status='claimed',claimed_at=now() WHERE id=$1", [
      shop.paymentRequestId,
    ]);
    expect(await read()).toMatchObject({
      available: true,
      presentation: { refund: { amount: 35000, ifConfirmed: true } },
    });
  });
  it("받은 주문은 행동 카드를 만들지 않는다", async () => {
    await isolated.db.query(
      "UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=now() WHERE id=$1",
      [shop.orderId],
    );
    expect(await read()).toMatchObject({ available: false, text: "지금은 할 수 없어요: 이미 취소된 주문이에요" });
  });
});
