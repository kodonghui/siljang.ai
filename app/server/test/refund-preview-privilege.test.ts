import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app";
import { pgConnector } from "../src/db";
import { Secret } from "../src/settings";
import { createShopScope } from "../src/shop-scope";
import { expectSchema } from "./support/contract";
import { describeDb, newUuid, TEST_DATABASE_URL, testDb, testEnv } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop } from "./support/shops";

const grants = readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8");
describeDb("API-049 제한된 서버 역할", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, roleUrl: string;
  const role = `task121_${newUuid().replaceAll("-", "")}`;
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await isolated.db.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await isolated.db.query(grants.replaceAll(':"runtime_role"', `"${role}"`));
    const db = (await isolated.db.query<{ name: string }>("SELECT current_database() AS name")).rows[0];
    if (!db) throw new Error("합성 데이터베이스 없음");
    const url = new URL(TEST_DATABASE_URL);
    url.pathname = `/${db.name}`;
    url.username = role;
    url.password = "";
    roleUrl = url.toString();
  }, 30000);
  afterAll(async () => {
    await isolated?.close();
    const admin = testDb();
    try {
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
    } finally {
      await admin.close();
    }
  });
  it("제한 역할로 미리보기를 조회하고 접속기록을 남긴다", async () => {
    const shop = await createShop(isolated.db, "합성 권한 가게");
    const app = createApp({
      connect: () => pgConnector(new Secret(roleUrl)),
      scopes: { owner: async () => createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }) },
      services: { now: () => new Date("2026-11-24T00:00:00Z") },
      logSink: () => {},
    });
    const response = await app.request(
      `https://siljang.example/api/owner/orders/${shop.orderId}/refund-preview?cause=customer_cancel`,
      { headers: { "CF-Connecting-IP": "203.0.113.24" } },
      testEnv(),
    );
    expect(response.status).toBe(200);
    expectSchema("RefundPreview", await response.json());
    expect((await isolated.db.query("SELECT api_id FROM access_logs WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { api_id: "API-049" },
    ]);
  });
});
