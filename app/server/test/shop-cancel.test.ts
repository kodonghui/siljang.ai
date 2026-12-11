import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { ApiError } from "../src/problem";
import { createShopScope } from "../src/shop-scope";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newRequestKey, newUuid, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createTestRole, roleConnection } from "./support/purge-role";
import { createShop, issueTestBookingLink, type ShopFixture } from "./support/shops";

describeDb("TASK-124 / API-048 가게 사정 취소", () => {
  const role = `cancel124_${newUuid().replaceAll("-", "")}`;
  const { fc } = singleKeyCrypto();
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, now: Date;
  const reason = "합성 취소 사유 010-0000-9999";
  const logs: string[] = [];
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await createTestRole(isolated.db, role, "app");
  }, 30000);
  afterAll(async () => {
    await isolated?.close();
    const db = testDb();
    try {
      await db.query(`DROP ROLE IF EXISTS "${role}"`);
    } finally {
      await db.close();
    }
  });
  beforeEach(async () => {
    shop = await createShop(isolated.db, "합성 취소");
    await issueTestBookingLink(isolated.db, shop);
    now = new Date(Date.now() + 1000);
    logs.length = 0;
    await isolated.db.query(
      "INSERT INTO ledger_links(shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref) VALUES($1,$2,'합성 장부','{}',$3)",
      [shop.shopId, newUuid(), newUuid()],
    );
  });
  const connect = () => roleConnection(isolated.connect(), role);
  function call(
    path: string,
    body?: unknown,
    key = newRequestKey(),
    options: { login?: boolean; failLog?: boolean } = {},
  ) {
    return createApp({
      connect: options.failLog ? failingAccessInsert(connect) : connect,
      scopes: {
        owner: async () => {
          if (options.login === false) throw new ApiError("unauthenticated");
          return createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId });
        },
      },
      services: { now: () => now, fieldCrypto: fc },
      logSink: (line) => logs.push(line),
    }).request(
      `https://siljang.example/api/owner/${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", "idempotency-key": key, "CF-Connecting-IP": "203.0.113.24" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      testEnv(),
    );
  }
  const cancel = (
    id = shop.orderId,
    body: unknown = { baseRevision: "1", reason },
    key = newRequestKey(),
    options = {},
  ) => call(`orders/${id}/shop-cancel`, body, key, options);
  async function result(r: Response) {
    expect(r.status, await r.clone().text()).toBe(200);
    const body = await r.json();
    expectSchema("ShopCancelResult", body);
    return body as {
      outcome: string;
      order: { revision: string; status: string; cancelReason: string };
      refundPreview: { calculatedAmount: number; order: { orderId: string } } | null;
    };
  }
  async function paid() {
    const id = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_amount=35000,arrived_at=$2 WHERE id=$1",
        [shop.paymentRequestId, now],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
        [id, shop.shopId, shop.orderId, shop.paymentRequestId, now],
      );
      await tx.query("UPDATE orders SET status='confirmed',confirmed_payment_id=$2,confirmed_at=$3 WHERE id=$1", [
        shop.orderId,
        id,
        now,
      ]);
      await tx.query(
        "INSERT INTO productions(shop_id,order_id,production_started_at,completed_at) VALUES($1,$2,$3,$3)",
        [shop.shopId, shop.orderId, now],
      );
    });
  }
  async function counts() {
    return (
      await isolated.db.query(
        `SELECT
      (SELECT count(*)::int FROM refunds WHERE shop_id=$1) AS refunds,
      (SELECT count(*)::int FROM notifications WHERE shop_id=$1 AND kind='cancelled') AS notices,
      (SELECT count(*)::int FROM owner_tasks WHERE shop_id=$1 AND kind='refund_decision' AND closed_at IS NULL) AS tasks,
      (SELECT count(*)::int FROM ledger_writes WHERE shop_id=$1 AND event_kind='cancelled') AS writes`,
        [shop.shopId],
      )
    ).rows[0];
  }
  it("SPEC-048 #1 확정·제작 완료 주문: 전액, 한 번만 안내·할 일·장부, 계산 공유", async () => {
    await paid();
    const key = newRequestKey();
    const first = await result(await cancel(shop.orderId, { baseRevision: "1", reason }, key));
    expect(first).toMatchObject({
      outcome: "done",
      order: { status: "cancelled", cancelReason: reason },
      refundPreview: { calculatedAmount: 35000 },
    });
    const preview = await call(`orders/${shop.orderId}/refund-preview?cause=shop_cancel`);
    expect(preview.status).toBe(200);
    expect(first.refundPreview).toEqual(await preview.json());
    expect((await cancel(shop.orderId, { baseRevision: "1", reason }, key)).headers.get("idempotency-replayed")).toBe(
      "true",
    );
    expect((await result(await cancel())).outcome).toBe("unchanged");
    expect(await counts()).toEqual({ refunds: 0, notices: 1, tasks: 1, writes: 1 });
    expect(JSON.stringify(logs)).not.toContain(reason);
  });
  it("SPEC-048 #2 금액 불일치 31,000원 취소 및 입금 안내 연결", async () => {
    await isolated.db.query(
      "UPDATE payment_requests SET status='mismatch',mismatch_amount=31000,mismatch_at=$2,arrived_amount=31000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    const c = await result(await cancel());
    expect(c.refundPreview?.calculatedAmount).toBe(31000);
    expect(
      (
        await isolated.db.query(
          "SELECT payment_request_id,detail FROM owner_tasks WHERE shop_id=$1 AND kind='refund_decision'",
          [shop.shopId],
        )
      ).rows,
    ).toEqual([{ payment_request_id: shop.paymentRequestId, detail: { cause: "shop_cancel" } }]);
  });
  it("SPEC-048 #3 재제작 취소: 원래 주문 돈·장부, 재제작의 환불 결정 업무", async () => {
    await paid();
    const remake = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,version,price_list_id,operating_rules_id,pickup_at,pickup_day,amount,remake_of_order_id,confirmed_at)
        SELECT $2,shop_id,'REMAKE1',customer_id,consultation_id,kind,'confirmed',1,price_list_id,operating_rules_id,pickup_at,pickup_day,0,id,$3 FROM orders WHERE id=$1`,
        [shop.orderId, remake, now],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount)
        SELECT shop_id,$2,1,'remake',price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,0 FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId, remake],
      );
    });
    const c = await result(await cancel(remake));
    expect(c.refundPreview).toMatchObject({
      calculatedAmount: 35000,
      order: { orderId: shop.orderId },
      basis: { remakeOrder: { orderId: remake } },
    });
    expect((await isolated.db.query("SELECT order_id FROM ledger_rows WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { order_id: shop.orderId },
    ]);
    expect(
      (
        await isolated.db.query("SELECT order_id FROM owner_tasks WHERE shop_id=$1 AND kind='refund_decision'", [
          shop.shopId,
        ])
      ).rows,
    ).toEqual([{ order_id: remake }]);
  });
  it("계약 오류·접속기록 실패를 되돌림", async () => {
    await expectProblem(
      await cancel(shop.orderId, { baseRevision: "1", reason }, newRequestKey(), { login: false }),
      "unauthenticated",
    );
    await expectProblem(await cancel(newUuid()), "not_found");
    await expectProblem(await cancel(shop.orderId, { baseRevision: "2", reason }), "version_conflict");
    await expectProblem(await cancel(shop.orderId, { baseRevision: "1", reason: "" }), "validation_failed");
    expect((await cancel(shop.orderId, { baseRevision: "1", reason }, newRequestKey(), { failLog: true })).status).toBe(
      500,
    );
    expect(await counts()).toEqual({ refunds: 0, notices: 0, tasks: 0, writes: 0 });
    expect((await isolated.db.query("SELECT status FROM orders WHERE id=$1", [shop.orderId])).rows[0]).toEqual({
      status: "awaiting_payment",
    });
  });
});
