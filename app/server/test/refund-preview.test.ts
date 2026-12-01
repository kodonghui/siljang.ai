import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { ApiError } from "../src/problem";
import { createShopScope } from "../src/shop-scope";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newUuid, testEnv } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, type ShopFixture } from "./support/shops";

const now = new Date("2026-11-24T00:00:00Z");
describeDb("환불 미리보기 API-049", () => {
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
  const call = (id: string, query = "?cause=customer_cancel", authorized = true, failLog = false) =>
    createApp({
      connect: failLog ? failingAccessInsert(() => isolated.connect()) : () => isolated.connect(),
      scopes: {
        owner: async () => {
          if (!authorized) throw new ApiError("unauthenticated");
          return createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId });
        },
      },
      services: { now: () => now },
      logSink: () => {},
    }).request(
      `https://siljang.example/api/owner/orders/${id}/refund-preview${query}`,
      { headers: { "CF-Connecting-IP": "203.0.113.24" } },
      testEnv(),
    );
  it("결제 전 취소를 0원으로 반환하고 접속기록을 남긴다", async () => {
    const response = await call(shop.orderId),
      body = await response.json();
    expect(response.status).toBe(200);
    expectSchema("RefundPreview", body);
    expect(body).toMatchObject({ cause: "customer_cancel", receivedAmount: 0, calculatedAmount: 0 });
    expect((await isolated.db.query("SELECT api_id FROM access_logs WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { api_id: "API-049" },
    ]);
  });
  it("로그인이 없으면401이다", async () => {
    await expectProblem(await call(shop.orderId, undefined, false), "unauthenticated");
  });
  it("다른 가게 주문은404다", async () => {
    const other = await createShop(isolated.db, "다른 가게");
    await expectProblem(await call(other.orderId), "not_found");
  });
  it("사유가 없으면422다", async () => {
    await expectProblem(await call(shop.orderId, ""), "validation_failed");
  });
  it("접속기록이 실패하면 환불 내역을 반환하지 않고 500이다", async () => {
    await expectProblem(await call(shop.orderId, undefined, true, true), "internal");
  });
  it("초과 입금과 이전에 셈한 환불 뒤 추가 입금을 각각 계산한다", async () => {
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=now(),arrived_amount=36000,arrived_at=now() WHERE id=$1",
        [shop.paymentRequestId],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,now())",
        [newUuid(), shop.shopId, shop.orderId, shop.paymentRequestId],
      );
    });
    const query = `?cause=over_received&paymentRequestId=${shop.paymentRequestId}`;
    const first = await call(shop.orderId, query);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ receivedAmount: 36000, confirmedAmount: 35000, calculatedAmount: 1000 });
    await isolated.db.query(
      `INSERT INTO refunds(id,shop_id,order_id,cause,payment_request_id,event_key,decision,amount,calculated_amount,calc_basis)
      VALUES($1,$2,$3,'over_received',$4,$5,'partial',1000,1000,'{}')`,
      [
        newUuid(),
        shop.shopId,
        shop.orderId,
        shop.paymentRequestId,
        `refund:${shop.paymentRequestId}:over_received:36000`,
      ],
    );
    await isolated.db.query("UPDATE payment_requests SET arrived_amount=41000,arrived_at=now() WHERE id=$1", [
      shop.paymentRequestId,
    ]);
    const second = await call(shop.orderId, query);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ receivedAmount: 41000, refundedAmount: 1000, calculatedAmount: 5000 });
  });
  it("다른 가게 결제 안내를 참조하면 422다", async () => {
    const other = await createShop(isolated.db, "다른 가게");
    await expectProblem(
      await call(shop.orderId, `?cause=over_received&paymentRequestId=${other.paymentRequestId}`),
      "validation_failed",
    );
  });
});
