import { readFileSync } from "node:fs";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createApp } from "../src/app";
import { pgConnector } from "../src/db";
import { ApiError } from "../src/problem";
import { Secret } from "../src/settings";
import { createShopScope } from "../src/shop-scope";
import { failingAccessInsert } from "./support/access-log";
import { createConsentWithdrawalFixture } from "./support/consent-withdrawal-fixture";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newUuid, TEST_DATABASE_URL, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, type ShopFixture } from "./support/shops";

describeDb("TASK-091 주문 읽기", () => {
  const { fc } = singleKeyCrypto();
  const role = `owner091_${newUuid().replaceAll("-", "")}`;
  let db: Awaited<ReturnType<typeof isolatedTestDb>>, a: ShopFixture, b: ShopFixture, url: string;
  beforeAll(async () => {
    db = await isolatedTestDb();
    a = await createShop(db.db, "합성 A");
    b = await createShop(db.db, "합성 B");
    await db.db.query(
      "INSERT INTO business_calendars(shop_id,daily_capacity,order_cutoff_days,order_cutoff_time) VALUES($1,2,2,'18:00')",
      [a.shopId],
    );
    await db.db.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await db.db.query(
      readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
        ':"runtime_role"',
        `"${role}"`,
      ),
    );
    const name = await db.db.query<{ name: string }>("SELECT current_database() AS name");
    const connection = new URL(TEST_DATABASE_URL);
    connection.pathname = `/${name.rows[0]?.name}`;
    connection.username = role;
    connection.password = "";
    url = connection.toString();
  }, 30000);
  afterAll(async () => {
    await db?.close();
    const admin = testDb();
    try {
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
    } finally {
      await admin.close();
    }
  });
  function call(path: string, login = true, failLog = false, registered = true, current = a) {
    return createApp({
      connect: failLog ? failingAccessInsert(() => pgConnector(new Secret(url))) : () => pgConnector(new Secret(url)),
      scopes: {
        owner: async () => {
          if (!login) throw new ApiError("unauthenticated");
          if (!registered) throw new ApiError("shop_not_registered");
          return createShopScope(current.shopId, { kind: "owner", ownerId: current.ownerId });
        },
      },
      services: { fieldCrypto: fc },
      logSink: () => {},
    }).request(
      `https://siljang.example/api/owner/orders${path}`,
      { headers: { "CF-Connecting-IP": "203.0.113.24" } },
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );
  }
  it("목록에 자기 가게 주문만 있고 계약 외 개인정보가 없다", async () => {
    const response = await call("?limit=1");
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    expectSchema("OrderList", body);
    expect(body).toMatchObject({ items: [{ orderId: a.orderId }], nextCursor: null });
    expect(JSON.stringify(body)).not.toContain("010-0000-0000");
    expect(JSON.stringify(body)).not.toContain(b.orderId);
  });
  it("상세에서 첫 견적, 내용, 결제 안내를 계약대로 읽는다", async () => {
    for (const position of [1, 2])
      await db.db.query(
        "INSERT INTO reference_photos(shop_id,draft_id,message_id,position,storage_key,content_type,byte_size) VALUES($1,$2,$3,$4,$5,'image/png',123)",
        [a.shopId, a.draftId, a.messageId, position, `synthetic/reference-${position}.png`],
      );
    const response = await call(`/${a.orderId}`);
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    expectSchema("Order", body);
    expect(body).toMatchObject({
      orderId: a.orderId,
      details: [{ version: 1, allergyAnswer: null }],
      quote: {
        amount: 35000,
        basis: {
          lines: [
            { group: "size", name: "1호", amount: 35000 },
            { group: "flavor", name: "생크림", amount: 0 },
          ],
        },
      },
      day: { remaining: 2 },
      referencePhotos: [
        { url: expect.stringContaining("/api/files/v1/") },
        { url: expect.stringContaining("/api/files/v1/") },
      ],
      paymentRequests: [{ paymentRequestId: a.paymentRequestId }],
    });
    expect(JSON.stringify(body)).not.toContain("synthetic/reference");
  });
  it("없는 주문과 다른 가게 주문은 404, 잘못된 필터는 422, 로그인 없으면 401", async () => {
    for (const id of [b.orderId, newUuid(), "not-a-uuid"]) await expectProblem(await call(`/${id}`), "not_found");
    for (const query of ["?status=bad", "?cursor=bad", "?limit=0", "?pickupFrom=2026-02-30"])
      await expectProblem(await call(query), "validation_failed");
    await expectProblem(await call("", false), "unauthenticated");
    await expectProblem(await call(`/${a.orderId}`, false), "unauthenticated");
  });
  it("접속기록 실패는 목록과 상세 모두 500으로 닫고 미등록은 404", async () => {
    await expectProblem(await call("", true, true), "internal");
    await expectProblem(await call(`/${a.orderId}`, true, true), "internal");
    await expectProblem(await call("", true, false, false), "shop_not_registered");
  });
  it("두 정렬 시각이 같은 주문도 ID 순으로 빠짐없이 한 건씩 읽는다", async () => {
    const id = newUuid(),
      draft = newUuid();
    await db.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO order_drafts(id,shop_id,consultation_id,status,revision,price_list_id,pickup_day,pickup_time,customer_name,customer_phone,allergy_consent,allergy_consent_at,allergy_consent_version,order_kind)
        SELECT $1,shop_id,consultation_id,status,revision,price_list_id,pickup_day,pickup_time,customer_name,customer_phone,allergy_consent,allergy_consent_at,allergy_consent_version,'custom' FROM order_drafts WHERE id=$2`,
        [draft, a.draftId],
      );
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,draft_id,kind,status,price_list_id,operating_rules_id,details_confirmed_at,terms_consented_at,pickup_at,pickup_day,amount,requested_at)
        SELECT $1,shop_id,'CUST0001',customer_id,consultation_id,$2,'custom','requested',price_list_id,operating_rules_id,details_confirmed_at,terms_consented_at,pickup_at,pickup_day,amount,requested_at FROM orders WHERE id=$3`,
        [id, draft, a.orderId],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,quote_id,price_list_id,pickup_at,allergy_consent,allergy_consent_at,allergy_consent_version,amount)
        SELECT shop_id,$1,version,source,quote_id,price_list_id,pickup_at,allergy_consent,allergy_consent_at,allergy_consent_version,amount FROM order_details WHERE order_id=$2`,
        [id, a.orderId],
      );
    });
    const first = (await (await call("?limit=1")).json()) as { items: { orderId: string }[]; nextCursor: string };
    expectSchema("OrderList", first);
    expect(first.nextCursor).toBeTruthy();
    const second = (await (await call(`?limit=1&cursor=${first.nextCursor}`)).json()) as typeof first;
    expectSchema("OrderList", second);
    expect([...first.items, ...second.items].map((x) => x.orderId)).toEqual([a.orderId, id].sort());
    expect(second.nextCursor).toBeNull();
    await expectProblem(await call(`?kind=custom&cursor=${first.nextCursor}`), "validation_failed");
    expect(await (await call("?kind=custom&status=requested")).json()).toMatchObject({ items: [{ orderId: id }] });
    // 실제 보관 작업 실행 직전이어도 30일 지난 종료 주문은 노출하지 않는다.
    await db.db.query(
      "UPDATE orders SET status='rejected',rejected_at=now()-interval '31 days',finished_at=now()-interval '31 days',lock_version=lock_version+1 WHERE id=$1",
      [id],
    );
    await expectProblem(await call(`/${id}`), "not_found");
    expect(await (await call("")).json()).toMatchObject({ items: [{ orderId: a.orderId }], nextCursor: null });
  });
  it("완성 사진과 해당 사진의 동의를 제한 역할에서 읽고 동의의 주문 연결 열은 열지 않는다", async () => {
    const f = await createConsentWithdrawalFixture(db.db, new Date());
    const res = await call(`/${f.shop.orderId}`, true, false, true, f.shop);
    expect(res.status, await res.clone().text()).toBe(200);
    const body = await res.json();
    expectSchema("Order", body);
    expect(body).toMatchObject({
      production: { completionPhotos: [{ url: expect.stringContaining("/api/files/v1/"), consent: "consented" }] },
    });
    const privileges = await db.db.query<{ can_read: boolean }>(
      "SELECT has_column_privilege($1,'photo_consents','order_id','SELECT') AS can_read",
      [role],
    );
    expect(privileges.rows[0]?.can_read).toBe(false);
  });
});
