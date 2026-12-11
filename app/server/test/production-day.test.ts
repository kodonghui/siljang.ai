import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { pgConnector, type Queryable } from "../src/db";
import { OWNER_COOKIE } from "../src/owner-oauth";
import { createOwnerSession } from "../src/owner-session";
import { Secret } from "../src/settings";
import { accessLogCount, expectOneAccessRow, failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { collectLogs, describeDb, newUuid, TEST_DATABASE_URL, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, type ShopFixture } from "./support/shops";

const NOW = new Date("2026-12-11T03:00:00Z");
const DAY = "2026-12-12";
const PICKUP = "2026-12-12T05:00:00Z";
const PATH = "/api/owner/production-days/";

interface ProductionDayResponse {
  readonly day: string;
  readonly items: readonly {
    readonly order: { readonly orderId: string };
    readonly summary: { readonly lettering: string | null };
    readonly production: {
      readonly undoableUntil: string | null;
      readonly revision: string;
      readonly needsCustomMaterial: boolean;
      readonly completionPhotos: readonly { readonly url: string; readonly consent: string }[];
    };
  }[];
}

describeDb("TASK-132 날짜별 제작 목록 API-051", () => {
  const role = `owner132_${newUuid().replaceAll("-", "")}`;
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, url: string, a: ShopFixture, b: ShopFixture;
  let token: string, otherToken: string;
  let logs = collectLogs();
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await isolated.db.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await isolated.db.query(
      readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
        ':"runtime_role"',
        `"${role}"`,
      ),
    );
    const database = await isolated.db.query<{ name: string }>("SELECT current_database() AS name");
    const connection = new URL(TEST_DATABASE_URL);
    connection.pathname = `/${database.rows[0]?.name}`;
    connection.username = role;
    connection.password = "";
    url = connection.toString();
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
  async function session(shop: ShopFixture) {
    const row = await isolated.db.query<{ kakao_account_id: string }>(
      "SELECT kakao_account_id FROM owners WHERE id=$1",
      [shop.ownerId],
    );
    const accountId = row.rows[0]?.kakao_account_id;
    if (!accountId) throw new Error("합성 사장님 없음");
    return (await createOwnerSession(isolated.db, { accountId, friend: null }, NOW, false)).token;
  }
  beforeEach(async () => {
    a = await createShop(isolated.db, "합성 제작 A");
    b = await createShop(isolated.db, "합성 제작 B");
    token = await session(a);
    otherToken = await session(b);
    logs = collectLogs();
  });
  async function paid(shop: ShopFixture, pickup = PICKUP, production = true) {
    const payment = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE order_details SET pickup_at=$2 WHERE order_id=$1", [shop.orderId, pickup]);
      await tx.query(
        "UPDATE payment_requests SET status='paid',arrived_amount=amount,arrived_at=$2,paid_at=$2 WHERE id=$1",
        [shop.paymentRequestId, NOW],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
        [payment, shop.shopId, shop.orderId, shop.paymentRequestId, NOW],
      );
      await tx.query(
        `UPDATE orders SET status='confirmed',confirmed_at=$2,confirmed_payment_id=$3,pickup_at=$4,order_no='ROOT01',
         pickup_day=($4::timestamptz AT TIME ZONE 'Asia/Seoul')::date,lock_version=lock_version+1 WHERE id=$1`,
        [shop.orderId, NOW, payment, pickup],
      );
      if (production)
        await tx.query("INSERT INTO productions(shop_id,order_id) VALUES($1,$2)", [shop.shopId, shop.orderId]);
    });
  }
  async function remake(
    no: string,
    pickup = PICKUP,
    status = "confirmed",
    finished: string | null = null,
    purged = false,
  ) {
    const id = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,price_list_id,operating_rules_id,
         pickup_at,pickup_day,amount,remake_of_order_id,confirmed_at,finished_at,personal_data_purged_at,cancelled_at,cancel_kind)
         SELECT $2,shop_id,$3,customer_id,consultation_id,kind,$4,price_list_id,operating_rules_id,$5,
         ($5::timestamptz AT TIME ZONE 'Asia/Seoul')::date,0,id,$6::timestamptz,$7,CASE WHEN $8::boolean THEN $6::timestamptz ELSE NULL END,
         CASE WHEN $4='cancelled' THEN $6::timestamptz ELSE NULL END,CASE WHEN $4='cancelled' THEN 'customer' ELSE NULL END
         FROM orders WHERE id=$1`,
        [a.orderId, id, no, status, pickup, NOW, finished, purged],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,flavor_option_id,
         allergy_consent,allergy_consent_version,allergy_consent_at,amount,allergy_answer,excluded_ingredients)
         SELECT shop_id,$2,1,'remake',price_list_id,$3,size_option_id,flavor_option_id,'agreed','allergy-v1',
         allergy_consent_at,0,'합성 재제작 답','합성 재제작 재료' FROM order_details WHERE order_id=$1 AND version=1`,
        [a.orderId, id, pickup],
      );
      await tx.query(
        `INSERT INTO productions(shop_id,order_id,handed_over_at,handover_kind,no_pickup_at)
         VALUES($1,$2,CASE WHEN $3='received' THEN $4::timestamptz END,CASE WHEN $3='received' THEN 'pickup' END,
         CASE WHEN $3='no_pickup' THEN $4::timestamptz END)`,
        [a.shopId, id, status, NOW],
      );
    });
    return id;
  }
  async function unpaid(no: string, status: string) {
    const id = newUuid(),
      draft = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "INSERT INTO order_drafts SELECT (jsonb_populate_record(NULL::order_drafts,to_jsonb(d)||$2::jsonb)).* FROM order_drafts d WHERE d.id=$1",
        [a.draftId, JSON.stringify({ id: draft, order_kind: "custom" })],
      );
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,draft_id,kind,status,price_list_id,operating_rules_id,
         details_confirmed_at,terms_consented_at,pickup_at,pickup_day,amount,accepted_at,accepted_version,rejected_at)
         SELECT $2,shop_id,$3,customer_id,consultation_id,$4,'custom',$5,price_list_id,operating_rules_id,
         details_confirmed_at,terms_consented_at,pickup_at,pickup_day,amount,
         CASE WHEN $5 IN ('awaiting_payment','payment_overdue') THEN $6::timestamptz END,
         CASE WHEN $5 IN ('awaiting_payment','payment_overdue') THEN 1 END,
         CASE WHEN $5='rejected' THEN $6::timestamptz END FROM orders WHERE id=$1`,
        [a.orderId, id, no, draft, status, NOW],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,allergy_consent,allergy_consent_at,
         allergy_consent_version,amount) SELECT shop_id,$2,1,'request',price_list_id,pickup_at,allergy_consent,
         allergy_consent_at,allergy_consent_version,amount FROM order_details WHERE order_id=$1 AND version=1`,
        [a.orderId, id],
      );
    });
    return id;
  }
  async function call(
    day = DAY,
    options: {
      cookie?: string;
      failLog?: boolean;
      queryCount?: string[];
      afterRead?: () => Promise<void>;
      now?: Date;
      expectedShop?: string;
      detail?: string;
    } = {},
  ) {
    const count = (q: Queryable): Queryable => ({
      async query<R>(sql: string, params?: readonly unknown[]) {
        options.queryCount?.push(sql);
        const result = await q.query<R>(sql, params);
        if (/FROM orders o\b/.test(sql) && /productions/.test(sql)) await options.afterRead?.();
        return result;
      },
    });
    const connect = () => {
      const db = pgConnector(new Secret(url));
      return {
        ...count(db),
        transaction: <T>(fn: (tx: Queryable) => Promise<T>) => db.transaction((tx) => fn(count(tx))),
        abort: () => db.abort(),
        close: () => db.close(),
      };
    };
    return createApp({
      connect: options.failLog ? failingAccessInsert(connect) : connect,
      services: { now: () => options.now ?? NOW },
      logSink: logs.sink,
    }).request(
      `https://siljang.example${options.detail ? `/api/owner/orders/${options.detail}` : PATH + day}`,
      {
        headers: {
          "CF-Connecting-IP": "203.0.113.24",
          cookie: `${OWNER_COOKIE}=${options.cookie ?? token}`,
          ...(options.expectedShop ? { "X-Expected-Shop-Id": options.expectedShop } : {}),
        },
      },
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );
  }
  async function body(response: Response) {
    expect(response.status, await response.clone().text()).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const data = await response.json();
    expectSchema("ProductionDay", data);
    return data as ProductionDayResponse;
  }
  it("SPEC-050 #1 확정 2건·결제 전 1건, 다른 가게 제외, 날짜와 주문번호 순", async () => {
    await paid(a);
    await paid(b);
    const same = await remake("000001");
    await unpaid("UNPAID", "awaiting_payment");
    const logged = await expectOneAccessRow(isolated.db, a.shopId, () => call(), {
      actor_kind: "owner",
      owner_id: a.ownerId,
      action: "read",
      api_id: "API-051",
      subject_ids: [a.customerId],
    });
    const data = JSON.parse(logged.text);
    expectSchema("ProductionDay", data);
    expect(data.items.map((i: { order: { orderId: string } }) => i.order.orderId)).toEqual([same, a.orderId]);
    expect(logged.text).not.toContain(b.orderId);
    expect(await accessLogCount(isolated.db, b.shopId)).toBe(0);
    expect((await body(await call(DAY, { cookie: otherToken }))).items).toMatchObject([
      { order: { orderId: b.orderId } },
    ]);
  });
  it("시간대의 자정 전후 1분, 픽업 시각 순 및 상태별 노출, 삭제·30일 경과 제외", async () => {
    await paid(a, "2026-12-11T15:01:00Z");
    const before = await remake("BEFORE", "2026-12-11T14:59:00Z");
    const end = await remake("DAYEND", "2026-12-12T14:59:00Z", "received");
    const next = await remake("DAYNXT", "2026-12-12T15:01:00Z");
    const missed = await remake("MISSED", PICKUP, "no_pickup");
    await remake("CANCEL", PICKUP, "cancelled");
    await remake("PURGED", PICKUP, "received", "2026-12-10T00:00:00Z", true);
    await remake("OLDEND", PICKUP, "received", "2026-11-01T00:00:00Z");
    await unpaid("REQEST", "requested");
    await unpaid("OVERDU", "payment_overdue");
    await unpaid("REJECT", "rejected");
    expect((await body(await call())).items.map((i: { order: { orderId: string } }) => i.order.orderId)).toEqual([
      a.orderId,
      missed,
      end,
    ]);
    expect((await body(await call("2026-12-11"))).items).toMatchObject([
      { order: { orderId: before }, pickupAt: "2026-12-11T23:59:00+09:00" },
    ]);
    expect((await body(await call("2026-12-13"))).items).toMatchObject([
      { order: { orderId: next }, pickupAt: "2026-12-13T00:01:00+09:00" },
    ]);
    expect(await body(await call("2026-12-14"))).toEqual({ day: "2026-12-14", items: [] });
    await isolated.db.query("UPDATE shops SET time_zone='America/Los_Angeles' WHERE id=$1", [a.shopId]);
    expect((await body(await call("2026-12-11"))).items).toMatchObject([
      { order: { orderId: before }, pickupAt: "2026-12-11T06:59:00-08:00" },
      { order: { orderId: a.orderId }, pickupAt: "2026-12-11T07:01:00-08:00" },
      { order: { orderId: missed }, pickupAt: "2026-12-11T21:00:00-08:00" },
    ]);
    await isolated.db.query(
      "UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=$2,lock_version=lock_version+1 WHERE id=$1",
      [a.orderId, NOW],
    );
    expect((await body(await call("2026-12-11"))).items).toMatchObject([
      { order: { orderId: before } },
      { order: { orderId: missed } },
    ]);
  });
  it("SPEC-050 #2~3 현재 내용·옵션·알레르기, 빼야 할 재료와 사진 수는 해당 주문에만", async () => {
    await paid(a);
    const other = await remake("AGREED");
    const extra = newUuid();
    await isolated.db.query(
      "INSERT INTO price_options(id,shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position) VALUES($1,$2,$3,'extra','초 추가','fixed',0,true,4)",
      [extra, a.shopId, a.priceListId],
    );
    await isolated.db.query(
      "UPDATE order_details SET allergy_consent='agreed',allergy_answer='합성 땅콩 답',excluded_ingredients='땅콩',design_option_id=$2,design_id=$3,lettering='합성 문구',colors='분홍',design_notes='합성 디자인' WHERE order_id=$1",
      [a.orderId, a.designOptionId, a.designId],
    );
    await isolated.db.query(
      "INSERT INTO order_detail_extras(shop_id,order_detail_id,price_list_id,option_id) SELECT shop_id,id,price_list_id,$2 FROM order_details WHERE order_id=$1",
      [a.orderId, extra],
    );
    await isolated.db.query(
      "UPDATE order_details SET allergy_consent='declined',allergy_answer=NULL WHERE order_id=$1",
      [other],
    );
    for (const position of [1, 2])
      await isolated.db.query(
        "INSERT INTO reference_photos(shop_id,draft_id,message_id,position,storage_key,content_type,byte_size) VALUES($1,$2,$3,$4,$5,'image/png',10)",
        [a.shopId, a.draftId, a.messageId, position, `synthetic/reference-${position}.png`],
      );
    await isolated.db.query("DELETE FROM reference_photos WHERE draft_id=$1 AND position=1", [a.draftId]);
    await isolated.db.query("UPDATE productions SET needs_custom_material=true WHERE order_id=$1", [a.orderId]);
    const logged = await expectOneAccessRow(isolated.db, a.shopId, () => call(), {
      api_id: "API-051",
      action: "read",
      subject_ids: [a.customerId],
    });
    const data = JSON.parse(logged.text);
    expectSchema("ProductionDay", data);
    const items = data.items as { order: { orderId: string }; summary: unknown; production: unknown }[];
    expect(items.find((i) => i.order.orderId === a.orderId)).toMatchObject({
      summary: {
        size: "1호",
        flavor: "생크림",
        designOption: "레터링",
        design: "꽃 도안",
        lettering: "합성 문구",
        colors: "분홍",
        designNotes: "합성 디자인",
        extras: ["초 추가"],
        allergyAnswer: "합성 땅콩 답",
        allergyConsent: "agreed",
        excludedIngredients: "땅콩",
        referencePhotoCount: 1,
      },
      production: { needsCustomMaterial: true },
    });
    expect(items.find((i) => i.order.orderId === other)).toMatchObject({
      isRemake: true,
      summary: {
        allergyAnswer: null,
        allergyConsent: "declined",
        excludedIngredients: "합성 재제작 재료",
        referencePhotoCount: 0,
        extras: [],
      },
    });
    const serialized = JSON.stringify(data);
    for (const value of [
      "시험손님",
      "010-0000-0000",
      "storage_key",
      "synthetic/reference",
      "account_number",
      "합성 재제작 답",
    ])
      expect(serialized).not.toContain(value);
    for (const value of ["합성 땅콩 답", "땅콩", "합성 문구", "합성 디자인", "합성 재제작 재료"]) {
      expect(logs.lines.join("\n")).not.toContain(value);
      expect(logged.row.row_text).not.toContain(value);
    }
    await isolated.db.query(
      "INSERT INTO business_calendars(shop_id,daily_capacity,order_cutoff_days,order_cutoff_time) VALUES($1,2,2,'18:00')",
      [a.shopId],
    );
    const detail = await call(DAY, { detail: a.orderId });
    expect(detail.status).toBe(200);
    const order = (await detail.json()) as { referencePhotos: unknown[] };
    expectSchema("Order", order);
    expect(order.referencePhotos).toHaveLength(1);
  });
  it("변경 협의 중·차액 결제 중에도 미반영 값을 읽지 않고 반영된 현재 버전만 읽음", async () => {
    await paid(a);
    const card = newUuid(),
      change = newUuid();
    await isolated.db.query(
      `INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,expires_at)
       VALUES($1,$2,$3,$4,$5,'change_request',$6,1,'{}',now()+interval '15 minutes')`,
      [card, a.shopId, a.consultationId, a.customerId, newUuid(), a.orderId],
    );
    await isolated.db.query(
      `INSERT INTO change_requests(id,shop_id,order_id,card_id,base_version,changes,new_pickup_at)
       VALUES($1,$2,$3,$4,1,'{"lettering":"미반영 문구"}','2026-12-13T03:00:00Z')`,
      [change, a.shopId, a.orderId, card],
    );
    expect((await body(await call())).items[0]?.summary.lettering).toBeNull();
    await isolated.db.query(
      "UPDATE change_requests SET status='awaiting_difference',amount_delta=1000,decided_at=$2,lock_version=lock_version+1 WHERE id=$1",
      [change, NOW],
    );
    expect((await body(await call())).items[0]?.summary.lettering).toBeNull();
    expect((await body(await call("2026-12-13"))).items).toEqual([]);
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE change_requests SET status='applied',applied_at=$2,applied_version=2,lock_version=lock_version+1 WHERE id=$1",
        [change, NOW],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,change_request_id,price_list_id,pickup_at,allergy_consent,
         allergy_consent_at,allergy_consent_version,amount,lettering,courier_pickup)
         SELECT shop_id,order_id,2,'change_request',$2,price_list_id,'2026-12-13T03:00:00Z',allergy_consent,
         allergy_consent_at,allergy_consent_version,amount,'반영 문구',true FROM order_details WHERE order_id=$1 AND version=1`,
        [a.orderId, change],
      );
      await tx.query(
        "UPDATE orders SET version=2,pickup_at='2026-12-13T03:00:00Z',pickup_day='2026-12-13',lock_version=lock_version+1 WHERE id=$1",
        [a.orderId],
      );
      await tx.query("UPDATE productions SET changed_after_start=true WHERE order_id=$1", [a.orderId]);
    });
    expect((await body(await call())).items).toEqual([]);
    expect((await body(await call("2026-12-13"))).items[0]).toMatchObject({
      courierPickup: true,
      summary: { lettering: "반영 문구" },
      production: { changedAfterStart: true },
    });
  });
  it("완성 사진 동의·서명 주소, 되돌리기 경계와 제작 revision", async () => {
    await paid(a);
    const production = (
      await isolated.db.query<{ id: string }>("SELECT id FROM productions WHERE order_id=$1", [a.orderId])
    ).rows[0]?.id;
    if (!production) throw new Error("합성 제작 없음");
    const beforePhotos: string[] = [],
      afterPhotos: string[] = [];
    const first = (await body(await call(DAY, { queryCount: beforePhotos }))).items[0]?.production;
    if (!first) throw new Error("제작 응답 없음");
    expect(first.undoableUntil).toBeNull();
    await isolated.db.query(
      "UPDATE productions SET custom_material_ordered_at='2026-12-11T02:53:00Z',production_started_at='2026-12-11T02:56:00Z',completed_at='2026-12-11T02:58:00Z' WHERE id=$1",
      [production],
    );
    for (const [position, consent] of [
      [1, "consented"],
      [2, "withdrawn"],
      [3, "not_consented"],
    ] as const) {
      const photo = newUuid();
      await isolated.db.query(
        "INSERT INTO completion_photos(id,shop_id,production_id,position,storage_key,content_type,byte_size) VALUES($1,$2,$3,$4,$5,'image/jpeg',1)",
        [photo, a.shopId, production, position, `synthetic/completion-${position}.jpg`],
      );
      if (consent !== "not_consented")
        await isolated.db.query(
          "INSERT INTO photo_consents(shop_id,order_id,scope,completion_photo_id,consented,withdrawn_at,publishable) VALUES($1,$2,'completion_photo',$3,true,$4,$5)",
          [a.shopId, a.orderId, photo, consent === "withdrawn" ? NOW : null, consent === "consented"],
        );
    }
    const marked = (await body(await call(DAY, { queryCount: afterPhotos }))).items[0]?.production;
    if (!marked) throw new Error("제작 응답 없음");
    expect(afterPhotos).toEqual(beforePhotos);
    expect(marked.revision).not.toBe(first.revision);
    expect(marked.undoableUntil).toBe("2026-12-11T12:03:00+09:00");
    expect(marked.completionPhotos).toMatchObject(
      ["consented", "withdrawn", "not_consented"].map((consent) => ({
        consent,
        url: expect.stringContaining("/api/files/v1/"),
      })),
    );
    for (const photo of marked.completionPhotos) {
      expect(new URL(photo.url).searchParams.get("exp")).toBe(String(NOW.getTime() / 1000 + 900));
      expect(photo.url).not.toContain("synthetic/completion");
    }
    expect(
      (await body(await call(DAY, { now: new Date("2026-12-11T03:03:00Z") }))).items[0]?.production.undoableUntil,
    ).toBeNull();
    await isolated.db.query("UPDATE productions SET completed_at=NULL WHERE id=$1", [production]);
    expect((await body(await call())).items[0]?.production.undoableUntil).toBe("2026-12-11T12:01:00+09:00");
  });
  it("1건과 30건 동일한 질의 수, 한 스냅샷에서 목록을 반환", async () => {
    await paid(a);
    const one: string[] = [],
      many: string[] = [];
    expect((await body(await call(DAY, { queryCount: one }))).items).toHaveLength(1);
    for (let i = 0; i < 29; i++) await remake(`R${String(i).padStart(5, "0")}`);
    let changed = false;
    const data = await body(
      await call(DAY, {
        queryCount: many,
        afterRead: async () => {
          changed = true;
          await isolated.db.query("UPDATE productions SET needs_custom_material=true WHERE order_id=$1", [a.orderId]);
        },
      }),
    );
    expect(data.items).toHaveLength(30);
    expect(one).toHaveLength(5);
    expect(many).toEqual(one);
    expect(many.filter((sql) => /FROM orders o\b/.test(sql))).toHaveLength(1);
    expect(changed).toBe(true);
    expect(data.items.find((i) => i.order.orderId === a.orderId)?.production.needsCustomMaterial).toBe(false);
    expect(
      (await body(await call())).items.find((i) => i.order.orderId === a.orderId)?.production.needsCustomMaterial,
    ).toBe(true);
    for (let i = 29; i < 99; i++) await remake(`R${String(i).padStart(5, "0")}`);
    expect((await body(await call())).items).toHaveLength(100);
    await remake("R00100");
    await expectProblem(await call(), "internal");
  });
  it("401·404·422·default 오류 계약, 누락 제작·접속기록 실패는 값 없이 닫는다", async () => {
    await expectProblem(await call(DAY, { cookie: "" }), "unauthenticated");
    await expectProblem(await call(DAY, { expectedShop: b.shopId }), "unauthenticated");
    const unregistered = await createOwnerSession(isolated.db, { accountId: "12345678901", friend: null }, NOW, false);
    await expectProblem(await call(DAY, { cookie: unregistered.token }), "shop_not_registered");
    for (const day of ["2026-02-30", "2026-2-01", "bad-date"])
      expect((await expectProblem(await call(day), "validation_failed")).errors).toEqual([
        { field: "path:day", code: "bad_format" },
      ]);
    await paid(a, PICKUP, false);
    await expectProblem(await call(), "internal");
    expect(logs.lines.map((l) => JSON.parse(l))).toContainEqual(
      expect.objectContaining({ code: "production_missing", itemId: a.orderId }),
    );
    expect(await accessLogCount(isolated.db, a.shopId)).toBe(0);
    await isolated.db.query("INSERT INTO productions(shop_id,order_id) VALUES($1,$2)", [a.shopId, a.orderId]);
    await expectProblem(await call(DAY, { failLog: true }), "internal");
    expect(await accessLogCount(isolated.db, a.shopId)).toBe(0);
  });
});
