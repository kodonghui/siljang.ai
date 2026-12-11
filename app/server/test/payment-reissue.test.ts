import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { pgConnector } from "../src/db";
import { eventKeys } from "../src/event-keys";
import { runDueJobs } from "../src/job-runner";
import { runnableJobs } from "../src/jobs";
import { ApiError } from "../src/problem";
import { Secret } from "../src/settings";
import { createShopScope } from "../src/shop-scope";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newRequestKey, newUuid, TEST_DATABASE_URL, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, issueTestBookingLink, type ShopFixture } from "./support/shops";

describeDb("TASK-099 결제 기한 연장", () => {
  const { fc } = singleKeyCrypto();
  const role = `reissue099_${newUuid().replaceAll("-", "")}`;
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, now: Date, url: string;
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await isolated.db.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await isolated.db.query(
      readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
        ':"runtime_role"',
        `"${role}"`,
      ),
    );
    const connection = new URL(TEST_DATABASE_URL);
    connection.pathname = `/${(await isolated.db.query<{ name: string }>("SELECT current_database() AS name")).rows[0]?.name}`;
    connection.username = role;
    connection.password = "";
    url = connection.toString();
  }, 30000);
  afterAll(async () => {
    await isolated?.close();
    const admin = testDb();
    await admin.query(`DROP ROLE IF EXISTS "${role}"`).finally(() => admin.close());
  });
  beforeEach(async () => {
    shop = await createShop(isolated.db, "합성 결제 연장 가게");
    await issueTestBookingLink(isolated.db, shop);
    now = new Date();
    await isolated.db.query("UPDATE business_calendars SET daily_capacity=1,closed_weekdays='{}' WHERE shop_id=$1", [
      shop.shopId,
    ]);
    await isolated.db.query(
      "UPDATE payment_requests SET issued_at=$2,delivered_at=$2,due_at=$3,due_cap_at=$4 WHERE id=$1",
      [shop.paymentRequestId, new Date(+now - 13 * 3600000), now, new Date(+now + 60000)],
    );
    await isolated.db.query(
      "INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day FROM orders WHERE id=$1",
      [shop.orderId],
    );
    await isolated.db.query(
      "INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status) SELECT shop_id,pickup_day,id,$2,$3,'held' FROM orders WHERE id=$1",
      [shop.orderId, shop.paymentRequestId, eventKeys.hold(shop.orderId, shop.paymentRequestId)],
    );
    await isolated.db.query(
      "INSERT INTO ledger_links(shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref) VALUES($1,$2,'합성 장부','{}',$3)",
      [shop.shopId, newUuid(), newUuid()],
    );
  });
  const connect = () => pgConnector(new Secret(url));
  async function run(at = now) {
    const db = connect();
    const errors: unknown[] = [];
    const result = await runDueJobs({
      db,
      jobs: runnableJobs().filter((j) => j.name === "payment_due" || j.name === "owner_wait"),
      now: at,
      log: (level, fields) => {
        if (level === "error") errors.push(fields);
      },
    }).finally(() => db.close());
    expect(errors).toEqual([]);
    return result;
  }
  function call(
    body: unknown = { baseRevision: "2", decision: "wait" },
    key = newRequestKey(),
    id = shop.orderId,
    opts: { login?: boolean; failLog?: boolean; at?: Date } = {},
  ) {
    const app = createApp({
      connect: opts.failLog ? failingAccessInsert(connect) : connect,
      scopes: {
        owner: async () => {
          if (opts.login === false) throw new ApiError("unauthenticated");
          return createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId });
        },
      },
      services: { now: () => opts.at ?? now, fieldCrypto: fc },
      logSink: () => {},
    });
    return app.request(
      `https://siljang.example/api/owner/orders/${id}/overdue-decision`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key, "cf-connecting-ip": "203.0.113.24" },
        body: JSON.stringify(body),
      },
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );
  }
  async function success(response: Response) {
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    expectSchema("OrderCommandResult", body);
    return body;
  }

  async function snapshot() {
    const id = shop.orderId;
    const {
      rows: [order],
    } = await isolated.db.query("SELECT status, lock_version, pickup_at FROM orders WHERE id=$1", [id]);
    const { rows: payments } = await isolated.db.query(
      "SELECT id,kind,status,event_key,amount,requested_amount,needs_amount_confirm,amount_confirmed_at,payment_account_id,delivered_at,due_at,due_cap_at FROM payment_requests WHERE order_id=$1 ORDER BY issued_at,id",
      [id],
    );
    const { rows: holds } = await isolated.db.query(
      "SELECT payment_request_id,status,overbooked FROM slot_holds WHERE order_id=$1 ORDER BY created_at,id",
      [id],
    );
    const { rows: tasks } = await isolated.db.query(
      "SELECT payment_request_id,closed_at FROM owner_tasks WHERE order_id=$1 AND kind='payment_overdue' ORDER BY opened_at,id",
      [id],
    );
    const { rows: notices } = await isolated.db.query(
      "SELECT event_key,kind,status FROM notifications WHERE order_id=$1 ORDER BY created_at,id",
      [id],
    );
    return { order, payments, holds, tasks, notices };
  }

  async function nearPickup(at: Date) {
    // 기존 주문/상세의 픽업 시간과 가예약 날짜를 함께 이동한다(합성 시험 준비).
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE order_details SET pickup_at=$2 WHERE order_id=$1", [shop.orderId, at]);
      const changed = await tx.query<{ day: string }>(
        "UPDATE orders SET pickup_at=$2,pickup_day=($2::timestamptz AT TIME ZONE 'Asia/Seoul')::date WHERE id=$1 RETURNING pickup_day::text AS day",
        [shop.orderId, at],
      );
      const day = changed.rows[0]?.day;
      await tx.query("INSERT INTO calendar_days(shop_id,day) VALUES($1,$2) ON CONFLICT DO NOTHING", [shop.shopId, day]);
      await tx.query("UPDATE slot_holds SET day=$2 WHERE order_id=$1", [shop.orderId, day]);
      await tx.query("UPDATE business_calendars SET order_cutoff_days=2 WHERE shop_id=$1", [shop.shopId]);
    });
  }

  it("SPEC-038 #1: 결제 안내·자리·할 일과 손님 안내를 한 번에 기록하고 같은 키로 다시 읽는다", async () => {
    await run();
    const key = newRequestKey();
    const response = await success(await call(undefined, key));
    expect(response).toMatchObject({
      order: { status: "awaiting_payment" },
      paymentRequest: { kind: "reissue", amount: 35000 },
    });
    const state = await snapshot();
    const payment = state.payments[1];
    expect(state.order).toMatchObject({ status: "awaiting_payment", lock_version: 3 });
    expect(state.payments).toHaveLength(2);
    expect(state.payments[0]).toMatchObject({ id: shop.paymentRequestId, status: "expired" });
    expect(payment).toMatchObject({
      kind: "reissue",
      status: "open",
      event_key: eventKeys.pay(shop.paymentRequestId, "reissue"),
      amount: 35000,
      delivered_at: null,
      due_at: payment.due_cap_at,
    });
    expect(state.holds).toEqual([
      { payment_request_id: shop.paymentRequestId, status: "released", overbooked: false },
      { payment_request_id: payment.id, status: "held", overbooked: false },
    ]);
    expect(state.tasks).toEqual([{ payment_request_id: shop.paymentRequestId, closed_at: now }]);
    expect(state.notices).toEqual([
      { event_key: eventKeys.notice(payment.id, "payment_request"), kind: "payment_request", status: "deferred" },
    ]);
    const repeated = await call(undefined, key);
    expect(repeated.headers.get("Idempotency-Replayed")).toBe("true");
    expect(await success(repeated)).toEqual(response);
    await expectProblem(await call(), "version_conflict");
    expect(await snapshot()).toEqual(state);
  });

  it("SPEC-038 #2·#4: 마감 후 추가 수락을 거부하면 아무것도 쓰지 않고 새 키로 확인한 때에만 연장한다", async () => {
    await run();
    await isolated.db.query("UPDATE calendar_days SET manually_closed_at=$2 WHERE shop_id=$1", [shop.shopId, now]);
    const before = await snapshot();
    const key = newRequestKey();
    const result = await expectProblem(await call(undefined, key), "confirmation_required");
    expect(result.confirm).toEqual([expect.objectContaining({ kind: "overbooking" })]);
    expect(await snapshot()).toEqual(before);
    expect(
      (await isolated.db.query("SELECT count(*)::int AS count FROM request_keys WHERE request_key=$1", [key])).rows,
    ).toEqual([{ count: 0 }]);
    await success(await call({ baseRevision: "2", decision: "wait", confirm: ["overbooking"] }));
    expect((await snapshot()).holds[1]).toMatchObject({ status: "held", overbooked: true });
  });

  it("SPEC-038 #3: 마감이 지난 날은 픽업 일시 상한을 확인하고 연장한다", async () => {
    const pickup = new Date(+now + 24 * 3600000);
    await nearPickup(pickup);
    await run();
    const before = await snapshot();
    const result = await expectProblem(await call(), "confirmation_required");
    expect(result.confirm).toContainEqual(expect.objectContaining({ kind: "past_cutoff" }));
    expect(await snapshot()).toEqual(before);
    await success(await call({ baseRevision: "2", decision: "wait", confirm: ["past_cutoff"] }));
    expect((await snapshot()).payments[1]).toMatchObject({ delivered_at: null, due_at: pickup, due_cap_at: pickup });
  });

  it("픽업 일시에는 연장할 수 없고 접속기록 실패는 업무 변경 전체를 롤백한다", async () => {
    await run();
    const before = await snapshot();
    await expectProblem(
      await call(undefined, newRequestKey(), shop.orderId, { at: before.order.pickup_at }),
      "invalid_state",
    );
    const key = newRequestKey();
    await expectProblem(await call(undefined, key, shop.orderId, { failLog: true }), "internal");
    expect(await snapshot()).toEqual(before);
    await success(await call(undefined, key));
  });
});
