import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { type DbConnector, pgConnector, type Queryable } from "../src/db";
import { eventKeys } from "../src/event-keys";
import { maskValue } from "../src/masked-values";
import { ApiError } from "../src/problem";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newUuid, TEST_DATABASE_URL, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, type ShopFixture } from "./support/shops";

describeDb("사장님 인계 상세 API-041", () => {
  const { fc } = singleKeyCrypto();
  const role = `owner073_${newUuid().replaceAll("-", "")}`;
  let runtimeUrl: string;
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, handoff: string;
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await isolated.db.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await isolated.db.query(
      readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
        ':"runtime_role"',
        `"${role}"`,
      ),
    );
    const name = (await isolated.db.query<{ name: string }>("SELECT current_database() AS name")).rows[0]?.name;
    const url = new URL(TEST_DATABASE_URL);
    url.pathname = `/${name}`;
    url.username = role;
    url.password = "";
    runtimeUrl = url.toString();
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
  beforeEach(async () => {
    shop = await createShop(isolated.db, "합성 인계 가게");
    handoff = newUuid();
    await isolated.db.query("UPDATE messages SET body_masked='첫 질문' WHERE id=$1", [shop.messageId]);
    await isolated.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason) VALUES($1,$2,$3,$4,'edibility')",
      [handoff, shop.shopId, shop.consultationId, shop.messageId],
    );
  });
  function call(id: string, authenticated = true, failLog = false, runtime = false, override?: DbConnector) {
    const connect = override ?? (runtime ? () => pgConnector(new Secret(runtimeUrl)) : () => isolated.connect());
    const app = createApp({
      connect: failLog ? failingAccessInsert(connect) : connect,
      scopes: {
        owner: async () => {
          if (!authenticated) throw new ApiError("unauthenticated");
          return createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId });
        },
      },
      services: { fieldCrypto: fc },
      logSink: () => {},
    });
    return app.request(
      `https://siljang.example/api/owner/handoffs/${id}`,
      { headers: { "CF-Connecting-IP": "203.0.113.24" } },
      testEnv(),
    );
  }
  it("원래 질문과 덧붙은 질문을 계약대로 반환한다", async () => {
    const message = newUuid();
    await isolated.db.query(
      "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked) VALUES($1,$2,$3,'inbound','customer','text',$1::uuid::text,'추가 질문')",
      [message, shop.shopId, shop.consultationId],
    );
    await isolated.db.query(
      "INSERT INTO handoff_questions(shop_id,handoff_id,message_id,reason) VALUES($1,$2,$3,'cannot_answer')",
      [shop.shopId, handoff, message],
    );
    const response = await call(handoff);
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    expectSchema("Handoff", body);
    expect(body).toMatchObject({
      handoffId: handoff,
      customerLines: [
        { text: "첫 질문", reason: "edibility" },
        { text: "추가 질문", reason: "cannot_answer" },
      ],
    });
  });
  it("전화와 계좌만 복원하고 카드 끝 네 자리와 긴 숫자 표시자를 지킨다", async () => {
    const scoped = shopRequestDb(createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }), isolated.db);
    const values = await scoped.transaction(async (tx) =>
      Promise.all([
        maskValue(tx, fc, shop.consultationId, "phone", "01000005678"),
        maskValue(tx, fc, shop.consultationId, "account", "110123456789"),
        maskValue(tx, fc, shop.consultationId, "card", "4111111111111234"),
        maskValue(tx, fc, shop.consultationId, "long_number", "9911221234567"),
      ]),
    );
    await isolated.db.query("UPDATE messages SET body_masked=$2 WHERE id=$1", [shop.messageId, values.join(" / ")]);
    const response = await call(handoff);
    expect(response.status).toBe(200);
    const body = JSON.stringify(await response.json());
    expect(body).toContain("01000005678");
    expect(body).toContain("110123456789");
    expect(body).toContain("1234");
    expect(body).not.toContain("4111111111111234");
    expect(body).not.toContain("9911221234567");
  });
  it("새 질문이 붙으면 인계 버전도 바뀐다", async () => {
    const before = (await (await call(handoff)).json()) as { revision: string };
    const message = newUuid();
    await isolated.db.query(
      "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked) VALUES($1,$2,$3,'inbound','customer','text',$1::uuid::text,'새 질문')",
      [message, shop.shopId, shop.consultationId],
    );
    await isolated.db.query(
      "INSERT INTO handoff_questions(shop_id,handoff_id,message_id,reason) VALUES($1,$2,$3,'cannot_answer')",
      [shop.shopId, handoff, message],
    );
    const after = (await (await call(handoff)).json()) as { revision: string };
    expect(after.revision).not.toBe(before.revision);
  });
  it("배포 역할로 기다림과 첫 질문 및 가장 최근 덧붙은 49개를 읽는다", async () => {
    const dueAt = "2030-01-01T12:00:00Z";
    await isolated.db.query(
      "INSERT INTO owner_tasks(shop_id,event_key,handoff_id,kind,wait_status,wait_due_at) VALUES($1,$2,$3,'handoff','waiting',$4)",
      [shop.shopId, eventKeys.task("handoff", handoff), handoff, dueAt],
    );
    // 입력 순서를 시간순과 반대로 넣어서 선택과 표시 순서를 모두 검사한다.
    await isolated.db.query(
      `WITH added AS (
         INSERT INTO messages(shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked,created_at)
         SELECT $1,$2,'inbound','customer','text',$3::uuid::text || ':' || n,'추가 질문 ' || n,
                now() + n * interval '1 minute' FROM generate_series(52,1,-1) AS n RETURNING id
       )
       INSERT INTO handoff_questions(shop_id,handoff_id,message_id,reason)
       SELECT $1,$3,id,'cannot_answer' FROM added`,
      [shop.shopId, shop.consultationId, handoff],
    );
    const response = await call(handoff, true, false, true);
    expect(response.status, await response.clone().text()).toBe(200);
    const body = (await response.json()) as {
      waitStatus: string;
      waitDueAt: string;
      omittedQuestionCount: number;
      customerLines: { text: string }[];
    };
    expectSchema("Handoff", body);
    expect(body.waitStatus).toBe("waiting");
    expect(Date.parse(body.waitDueAt)).toBe(Date.parse(dueAt));
    expect(body.omittedQuestionCount).toBe(3);
    expect(body.customerLines.map(({ text }: { text: string }) => text)).toEqual([
      "첫 질문",
      ...Array.from({ length: 49 }, (_, index) => `추가 질문 ${index + 4}`),
    ]);
    const log = await isolated.db.query<{ action: string; owner_id: string; subject_ids: string[] }>(
      "SELECT action,owner_id,subject_ids FROM access_logs WHERE shop_id=$1 AND api_id='API-041' AND request_path=$2",
      [shop.shopId, `/api/owner/handoffs/${handoff}`],
    );
    expect(log.rows).toEqual([{ action: "read", owner_id: shop.ownerId, subject_ids: [shop.customerId] }]);
    await isolated.db.query(
      "UPDATE owner_tasks SET wait_status='late',late_notice_at=now() WHERE shop_id=$1 AND handoff_id=$2",
      [shop.shopId, handoff],
    );
    expect(await (await call(handoff, true, false, true)).json()).toMatchObject({ waitStatus: "late" });
  });
  it("질문 조회 직후 새 질문이 커밋돼도 본문과 버전은 같은 시점이다", async () => {
    const before = (await (await call(handoff)).json()) as { revision: string };
    const message = newUuid();
    await isolated.db.query(
      "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked) VALUES($1,$2,$3,'inbound','customer','text',$1::uuid::text,'동시 질문')",
      [message, shop.shopId, shop.consultationId],
    );
    let inserted = false;
    const connect: DbConnector = () => {
      const db = isolated.connect();
      return {
        query: (sql, params) => db.query(sql, params),
        transaction: (fn) =>
          db.transaction((tx) => {
            const wrapped: Queryable = {
              query: async <R>(sql: string, params?: readonly unknown[]) => {
                const result = await tx.query<R>(sql, params);
                if (!inserted && sql.includes("FROM handoffs h") && sql.includes("JOIN messages")) {
                  inserted = true;
                  await isolated.db.query(
                    "INSERT INTO handoff_questions(shop_id,handoff_id,message_id,reason) VALUES($1,$2,$3,'cannot_answer')",
                    [shop.shopId, handoff, message],
                  );
                }
                return result;
              },
            };
            return fn(wrapped);
          }),
        abort: () => db.abort(),
        close: () => db.close(),
      };
    };
    const during = (await (await call(handoff, true, false, false, connect)).json()) as {
      revision: string;
      customerLines: { text: string }[];
    };
    const after = (await (await call(handoff)).json()) as { revision: string };
    expect(inserted).toBe(true);
    expect(during.customerLines.map((x) => x.text)).not.toContain("동시 질문");
    expect(during.revision).toBe(before.revision);
    expect(after.revision).not.toBe(during.revision);
  });
  it("마스킹 복원으로 길어진 질문도 계약의 100,000자 상한을 지킨다", async () => {
    const scoped = shopRequestDb(createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }), isolated.db);
    const card = await scoped.transaction((tx) => maskValue(tx, fc, shop.consultationId, "card", "4111111111111234"));
    await isolated.db.query("UPDATE messages SET body_masked=$2 WHERE id=$1", [
      shop.messageId,
      "가".repeat(99984) + card,
    ]);
    const response = await call(handoff);
    expect(response.status).toBe(200);
    const body = await response.json();
    expectSchema("Handoff", body);
  });
  it("한도 건은 그 손님의 결제 기다림 주문만 보여준다", async () => {
    await isolated.db.query("UPDATE handoffs SET reason='order_limit' WHERE id=$1", [handoff]);
    const other = await createShop(isolated.db, "다른 가게 주문");
    const response = await call(handoff);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { awaitingPaymentOrders: { orderId: string }[] };
    expectSchema("Handoff", body);
    expect(body.awaitingPaymentOrders.map((order) => order.orderId)).toEqual([shop.orderId]);
    expect(JSON.stringify(body)).not.toContain(other.orderId);
  });
  it("배포 역할의 열 권한으로 자기 가게 인계 상세를 조회한다", async () => {
    const response = await call(handoff, true, false, true);
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    expectSchema("Handoff", body);
    expect(body).toMatchObject({ waitStatus: null, waitDueAt: null, omittedQuestionCount: 0 });
  });
  it("세션이 없으면 401", async () => {
    await expectProblem(await call(handoff, false), "unauthenticated");
  });
  it("없는 건·다른 가게 건·잘못된 ID는 404", async () => {
    const other = await createShop(isolated.db, "다른 합성 가게");
    const otherHandoff = newUuid();
    await isolated.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason) VALUES($1,$2,$3,$4,'edibility')",
      [otherHandoff, other.shopId, other.consultationId, other.messageId],
    );
    for (const id of [newUuid(), otherHandoff, "bad"]) await expectProblem(await call(id), "not_found");
  });
  it("접속기록 실패는 기본 오류", async () => {
    await expectProblem(await call(handoff, true, true), "internal");
  });
});
