import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app";
import { pgConnector } from "../src/db";
import { OWNER_COOKIE } from "../src/owner-oauth";
import { createOwnerSession } from "../src/owner-session";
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
  const request = (query = "", target = shop, settings = env) =>
    createApp({
      connect,
      scopes: { owner: async () => scope(target) },
      services: { now: () => NOW },
      logSink: () => {},
    }).request(
      `https://siljang.example/api/owner/reviews${query}`,
      { headers: { "CF-Connecting-IP": "203.0.113.42" } },
      settings,
    );

  beforeAll(async () => {
    suite = await isolatedTestDb();
    runtimeUrl.pathname = `/${(await suite.db.query<{ name: string }>("SELECT current_database() AS name")).rows[0]?.name}`;
    runtimeUrl.username = role;
    runtimeUrl.password = "";
    await suite.db.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await suite.db.query(
      readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
        ':"runtime_role"',
        `"${role}"`,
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
    const realAuth = createApp({ connect, services: { now: () => NOW }, logSink: () => {} });
    await expectProblem(await realAuth.request("/api/owner/reviews", {}, env), "unauthenticated");
    const accountId = BigInt(`0x${newUuid().replaceAll("-", "").slice(0, 13)}`).toString();
    const session = await createOwnerSession(suite.db, { accountId, friend: false }, NOW, false);
    await expectProblem(
      await realAuth.request(
        "/api/owner/reviews",
        {
          headers: { cookie: `${OWNER_COOKIE}=${session.token}` },
        },
        env,
      ),
      "shop_not_registered",
    );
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
        await tx.query("UPDATE orders SET status='received',confirmed_at=$2,confirmed_payment_id=$3 WHERE id=$1", [
          target.orderId,
          NOW,
          payment,
        ]);
        await tx.query(
          "INSERT INTO productions(shop_id,order_id,handed_over_at,handover_kind) VALUES($1,$2,$3,'pickup')",
          [target.shopId, target.orderId, NOW],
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
      items: [
        {
          reviewId: id,
          order: { orderId: shop.orderId, orderNo: expect.stringMatching(/^[A-Z0-9]{6,8}$/) },
          version: 2,
          body: "현재 합성 후기",
          createdAt: expect.any(String),
          photos: [
            {
              photoId: photo,
              url: expect.stringContaining("/api/files/v1/"),
              consent: "not_consented",
              inPortfolio: false,
            },
          ],
        },
      ],
      nextCursor: null,
    });
    expect(JSON.stringify(body)).not.toContain(storageKey);
    const withdrawn = newUuid(),
      published = newUuid(),
      activeConsent = newUuid();
    await suite.db.query(
      `INSERT INTO review_photos(id,shop_id,review_id,position,storage_key,content_type,byte_size)
      VALUES($1,$3,$4,2,'synthetic/withdrawn.png','image/png',12),($2,$3,$4,3,'synthetic/published.png','image/png',12)`,
      [withdrawn, published, shop.shopId, id],
    );
    await suite.db.query(
      `INSERT INTO photo_consents(shop_id,order_id,scope,review_photo_id,consented,publishable,withdrawn_at)
      VALUES($1,$2,'review_photo',$3,true,false,$4)`,
      [shop.shopId, shop.orderId, withdrawn, NOW],
    );
    await suite.db.query(
      `INSERT INTO photo_consents(id,shop_id,order_id,scope,review_photo_id,consented,publishable)
      VALUES($1,$2,$3,'review_photo',$4,true,true)`,
      [activeConsent, shop.shopId, shop.orderId, published],
    );
    await suite.db.query(
      `INSERT INTO portfolio_items(shop_id,photo_consent_id,review_photo_id,consent_live) VALUES($1,$2,$3,true)`,
      [shop.shopId, activeConsent, published],
    );
    expect(await (await request()).json()).toMatchObject({
      items: [
        {
          photos: [
            { photoId: photo, consent: "not_consented", inPortfolio: false },
            { photoId: withdrawn, consent: "withdrawn", inPortfolio: false },
            { photoId: published, consent: "consented", inPortfolio: true },
          ],
        },
      ],
    });
    const failing = { ...env };
    delete failing.FILE_URL_KEY;
    await expectProblem(await request("", shop, failing), "internal");

    const remake = newUuid(),
      secondReview = newUuid();
    await suite.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,price_list_id,operating_rules_id,
          pickup_at,pickup_day,amount,remake_of_order_id,confirmed_at)
        SELECT $2,shop_id,'REMAKE',customer_id,consultation_id,kind,'received',price_list_id,operating_rules_id,
          pickup_at,pickup_day,0,id,confirmed_at FROM orders WHERE id=$1`,
        [shop.orderId, remake],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,allergy_consent,allergy_consent_version,allergy_consent_at,amount)
        SELECT shop_id,$2,1,'remake',price_list_id,pickup_at,allergy_consent,allergy_consent_version,allergy_consent_at,0
        FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId, remake],
      );
      await tx.query(
        "INSERT INTO productions(shop_id,order_id,handed_over_at,handover_kind) VALUES($1,$2,$3,'pickup')",
        [shop.shopId, remake, NOW],
      );
      await tx.query(
        "INSERT INTO reviews(id,shop_id,order_id,version,body,created_at) VALUES($1,$2,$3,1,'합성 후기 두 번째',$4)",
        [secondReview, shop.shopId, remake, NOW],
      );
    });
    const firstPage = (await (await request("?limit=1")).json()) as {
      items: { reviewId: string }[];
      nextCursor: string;
    };
    expectSchema("ReviewList", firstPage);
    const cursor = `?limit=1&cursor=${firstPage.nextCursor}`;
    const secondPage = (await (await request(cursor)).json()) as typeof firstPage;
    expectSchema("ReviewList", secondPage);
    expect(secondPage.nextCursor).toBeNull();
    expect([...firstPage.items, ...secondPage.items].map((item) => item.reviewId)).toEqual([id, secondReview].sort());
    await expectProblem(await request(cursor, foreign), "validation_failed");
    await suite.db.query("UPDATE orders SET finished_at=$2,personal_data_purged_at=$2 WHERE id=$1", [remake, NOW]);
    expect(await (await request()).json()).toMatchObject({ items: [{ reviewId: id }], nextCursor: null });

    const privileged = connect();
    try {
      await expect(privileged.query("SELECT body FROM reviews")).rejects.toMatchObject({ code: "42501" });
      const projection = await privileged.query("SELECT * FROM read_owner_reviews($1,$2,NULL,NULL,20)", [
        shop.shopId,
        foreign.ownerId,
      ]);
      expect(projection.rows).toEqual([]);
    } finally {
      await privileged.close();
    }
  });
});
