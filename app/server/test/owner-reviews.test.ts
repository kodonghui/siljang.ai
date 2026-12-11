import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app";
import { pgConnector } from "../src/db";
import { ApiError } from "../src/problem";
import { Secret } from "../src/settings";
import { createShopScope } from "../src/shop-scope";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newUuid, TEST_DATABASE_URL, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { newFieldKey } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, type ShopFixture } from "./support/shops";

const NOW = new Date("2026-11-26T03:00:00.000Z");
describeDb("API-066 후기 목록", () => {
  let suite: Awaited<ReturnType<typeof isolatedTestDb>>;
  let shop: ShopFixture;
  let foreign: ShopFixture;
  const role = `owner_reviews_${newUuid().replaceAll("-", "")}`;
  const scope = (target: ShopFixture) => createShopScope(target.shopId, { kind: "owner", ownerId: target.ownerId });
  const connect = () => pgConnector(new Secret(runtimeUrl.toString()));
  const runtimeUrl = new URL(TEST_DATABASE_URL);
  const env = testEnv({ FILE_URL_KEY: TEST_HASH_KEY, FIELD_KEY_CURRENT: "1", FIELD_KEY_V1: newFieldKey() });
  const request = (query = "", owner = async () => scope(shop), settings = env) =>
    createApp({
      connect,
      scopes: { owner },
      services: { now: () => NOW },
      logSink: () => {},
    }).request(`https://siljang.example/api/owner/reviews${query}`, { headers: { "CF-Connecting-IP": "203.0.113.42" } }, settings);

  beforeAll(async () => {
    suite = await isolatedTestDb();
    runtimeUrl.pathname = `/${(await suite.db.query<{ name: string }>("SELECT current_database() AS name")).rows[0]?.name}`;
    runtimeUrl.username = role;
    runtimeUrl.password = "";
    await suite.db.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await suite.db.query(
      readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
        ':"runtime_role"', `"${role}"`,
      ),
    );
    shop = await createShop(suite.db, "합성 후기 목록 가게");
    foreign = await createShop(suite.db, "합성 별도 가게");
  }, 30000);
  afterAll(async () => {
    await suite?.close();
    const db = testDb();
    try {
      await db.query(`DROP ROLE IF EXISTS "${role}"`);
    } finally {
      await db.close();
    }
  });

  it("200 빈 목록·성공과 가게 범위, 401·404·422·default 응답", async () => {
    const empty = await request();
    expect(empty.status).toBe(200);
    expect(await empty.json()).toEqual({ items: [], nextCursor: null });
    await expectProblem(await request("", async () => { throw new ApiError("unauthenticated"); }), "unauthenticated");
    await expectProblem(await request("", async () => { throw new ApiError("shop_not_registered"); }), "shop_not_registered");
    for (const q of ["?limit=101", "?limit=1.5", "?cursor=invalid"])
      await expectProblem(await request(q), "validation_failed");

    for (const target of [shop, foreign]) {
      const payment = newUuid();
      await suite.db.transaction(async (tx) => {
        await tx.query(
          "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_at=$2,arrived_amount=amount WHERE id=$1",
          [target.paymentRequestId, NOW],
        );
        await tx.query(
          "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
          [payment, target.shopId, target.orderId, target.paymentRequestId, NOW],
        );
        await tx.query(
          "UPDATE orders SET status='received',confirmed_at=$2,confirmed_payment_id=$3 WHERE id=$1",
          [target.orderId, NOW, payment],
        );
      });
    }
    const id = newUuid();
    const photo = newUuid();
    const storageKey = `shops/${shop.shopId}/review/${photo}/1`;
    await suite.db.query(
      `INSERT INTO reviews(id,shop_id,order_id,version,body,created_at,superseded_at)
      VALUES(gen_random_uuid(),$1,$2,1,'이전 합성 후기',$3,$3),
        ($4,$1,$2,2,'현재 합성 후기',$3,NULL),
        (gen_random_uuid(),$5,$6,1,'다른 가게 합성 후기',$3,NULL)`,
      [shop.shopId, shop.orderId, NOW, id, foreign.shopId, foreign.orderId],
    );
    await suite.db.query(
      "INSERT INTO review_photos(id,shop_id,review_id,position,storage_key,content_type,byte_size) VALUES($1,$2,$3,1,$4,'image/png',12)",
      [photo, shop.shopId, id, storageKey],
    );
    const response = await request();
    expect(response.status).toBe(200);
    const body = await response.json();
    expectSchema("ReviewList", body);
    expect(body).toEqual({
      items: [{
        reviewId: id,
        order: { orderId: shop.orderId, orderNo: expect.stringMatching(/^[A-Z0-9]{6,8}$/) },
        version: 2,
        body: "현재 합성 후기",
        createdAt: expect.any(String),
        photos: [{ photoId: photo, url: expect.stringContaining("/api/files/v1/"), consent: "not_consented", inPortfolio: false }],
      }],
      nextCursor: null,
    });
    expect(JSON.stringify(body)).not.toContain(storageKey);
    const failing = { ...env };
    delete failing.FILE_URL_KEY;
    await expectProblem(await request("", undefined, failing), "internal");
  });
});
