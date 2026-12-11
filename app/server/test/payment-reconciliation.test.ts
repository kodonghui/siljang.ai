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

describeDb("TASK-095·097 입금 대조", () => {
  const { fc } = singleKeyCrypto();
  const role = `reconcile095_${newUuid().replaceAll("-", "")}`;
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
    shop = await createShop(isolated.db, "달빛케이크");
    await issueTestBookingLink(isolated.db, shop);
    now = new Date();
    await isolated.db.query(
      "UPDATE payment_requests SET issued_at=$2,delivered_at=$2,due_at=$3,due_cap_at=$4 WHERE id=$1",
      [shop.paymentRequestId, new Date(+now - 3600000), new Date(+now + 60000), new Date(+now + 120000)],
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
  function request(
    path: string,
    body?: unknown,
    key = newRequestKey(),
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
      `https://siljang.example/api/owner/payment-requests${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", "idempotency-key": key, "cf-connecting-ip": "203.0.113.24" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );
  }
  function decide(result = "received", revision = "1", key = newRequestKey(), opts = {}) {
    return request(`/${shop.paymentRequestId}/reconciliation`, { baseRevision: revision, result }, key, opts);
  }
  async function success(response: Response, schema = "ReconciliationResult") {
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    expectSchema(schema, body);
    return body;
  }
  async function claimed() {
    await isolated.db.query(
      "UPDATE payment_requests SET status='claimed', claimed_at=$2,depositor_name='합성입금자' WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    await isolated.db.query(
      "INSERT INTO owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,wait_status,wait_due_at,opened_at) VALUES($1,$2,$3,$4,'payment_claim','waiting',$5,$6)",
      [
        shop.shopId,
        eventKeys.task("payment_claim", shop.paymentRequestId),
        shop.orderId,
        shop.paymentRequestId,
        new Date(+now + 60000),
        now,
      ],
    );
  }
  async function state() {
    return (
      await isolated.db.query(
        `SELECT o.status,o.lock_version,o.confirmed_payment_id,p.status AS payment_status,p.version,p.claim_rejected_at,p.arrived_amount,h.status AS hold_status,
      (SELECT count(*)::int FROM payments v WHERE v.order_id=o.id AND v.voided_at IS NULL) AS payments,
      (SELECT count(*)::int FROM productions v WHERE v.order_id=o.id) AS productions,
      (SELECT count(*)::int FROM notifications n WHERE n.order_id=o.id AND n.kind='order_confirmed') AS notices,
      (SELECT count(*)::int FROM ledger_writes w JOIN ledger_rows l ON l.id=w.ledger_row_id WHERE l.order_id=o.id AND w.event_kind='confirmed') AS writes,
      (SELECT count(*)::int FROM owner_tasks t WHERE t.order_id=o.id AND t.kind='payment_claim' AND t.wait_status='answered') AS answered,
      (SELECT count(*)::int FROM owner_tasks t WHERE t.order_id=o.id AND t.kind='payment_overdue') AS overdue
      FROM orders o JOIN payment_requests p ON p.order_id=o.id JOIN slot_holds h ON h.order_id=o.id AND h.payment_request_id=p.id WHERE o.id=$1`,
        [shop.orderId],
      )
    ).rows[0];
  }
  async function expire(at: Date) {
    const db = connect();
    const errors: unknown[] = [];
    await runDueJobs({
      db,
      jobs: runnableJobs().filter((j) => j.name === "payment_due"),
      now: at,
      log: (level, fields) => {
        if (level === "error") errors.push(fields);
      },
    }).finally(() => db.close());
    expect(errors).toEqual([]);
  }
  it("SPEC-034·036: 확인·확정·자리·제작·알림·장부·할 일은 한 번만", async () => {
    await claimed();
    const key = newRequestKey();
    const first = await success(await decide("received", "1", key));
    expect(first).toMatchObject({
      outcome: "done",
      paymentRequest: { status: "paid", arrivedAmount: 35000 },
      payment: { amount: 35000 },
      order: { status: "confirmed" },
    });
    expect(await success(await decide("received", "1", key))).toMatchObject({ outcome: "done" });
    expect(await success(await decide())).toMatchObject({ outcome: "unchanged" });
    expect(await state()).toMatchObject({
      status: "confirmed",
      lock_version: 2,
      payment_status: "paid",
      version: 2,
      hold_status: "fixed",
      payments: 1,
      productions: 1,
      notices: 1,
      writes: 1,
      answered: 1,
    });
    await expectProblem(await decide("not_received", "2"), "already_decided");
  });
  it("미입금 후 기한 전에는 자리 유지, 실제로 입금된 뒤에는 확정 가능", async () => {
    await claimed();
    expect(await success(await decide("not_received"))).toMatchObject({
      outcome: "done",
      paymentRequest: { status: "open" },
      payment: null,
    });
    expect(await state()).toMatchObject({
      status: "awaiting_payment",
      payment_status: "open",
      hold_status: "held",
      payments: 0,
      productions: 0,
      notices: 0,
      writes: 0,
      answered: 1,
    });
    expect(await success(await decide("not_received"))).toMatchObject({ outcome: "unchanged" });
    await expectProblem(await decide("received"), "version_conflict");
    await success(await decide("received", "2"));
    expect(await state()).toMatchObject({ status: "confirmed", payments: 1, notices: 1, writes: 1 });
  });
  it("기한에 미입금: 같은 트랜잭션에서 자리 해제와 기한 지남", async () => {
    await claimed();
    await success(await decide("not_received", "1", newRequestKey(), { at: new Date(+now + 60000) }));
    expect(await state()).toMatchObject({
      status: "payment_overdue",
      payment_status: "expired",
      hold_status: "released",
      payments: 0,
      notices: 0,
      writes: 0,
      answered: 1,
      overdue: 1,
    });
    await expectProblem(await decide("received", "3"), "slot_released");
  });
  it("기한 경계: 확인이 먼저이면 확정, 실행기가 먼저이면 자리 풀림", async () => {
    const at = new Date(+now + 120000);
    await success(await decide("received", "1", newRequestKey(), { at }));
    await expire(at);
    expect(await state()).toMatchObject({ status: "confirmed", payments: 1, hold_status: "fixed", overdue: 0 });
  });
  it("기한 실행기가 먼저이면 입금됨은 slot_released", async () => {
    await expire(new Date(+now + 120000));
    await expectProblem(await decide("received", "1"), "slot_released");
    expect(await state()).toMatchObject({
      status: "payment_overdue",
      payments: 0,
      hold_status: "released",
      notices: 0,
      writes: 0,
    });
  });
  it("다른 키 동시 확인은 결제·확정 안내·장부 대기가 한 건", async () => {
    const values = await Promise.all([decide(), decide()]);
    const results = await Promise.all(values.map((r) => success(r)));
    expect(results.map((r) => r.outcome).sort()).toEqual(["done", "unchanged"]);
    expect(await state()).toMatchObject({ payments: 1, notices: 1, writes: 1, productions: 1 });
  });
  it("접속기록 쓰기 실패면 모두 되돌린다", async () => {
    const before = await state();
    await expectProblem(await decide("received", "1", newRequestKey(), { failLog: true }), "internal");
    expect(await state()).toEqual(before);
  });
  it("API-057·058: 목록과 상세의 계약, 가게 범위 및 입력 실패", async () => {
    const list = await success(await request(""), "PaymentRequestList");
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({
      paymentRequestId: shop.paymentRequestId,
      depositorName: "시험손님",
      revision: "1",
    });
    expect(await success(await request(`/${shop.paymentRequestId}`), "PaymentRequest")).toEqual(list.items[0]);
    await expectProblem(await request("?status=bad"), "validation_failed");
    await expectProblem(await request("/not-a-uuid"), "not_found");
    await expectProblem(await request("", undefined, undefined, { login: false }), "unauthenticated");
  });
  it("범위 밖 결정은 유효한 입력이어도 요청 키를 소비하지 않는다", async () => {
    const key = newRequestKey();
    const before = await state();
    await expectProblem(
      await request(
        `/${shop.paymentRequestId}/reconciliation`,
        { baseRevision: "1", result: "mismatch", mismatchAmount: 1 },
        key,
      ),
      "invalid_state",
    );
    expect(await state()).toEqual(before);
    await success(await decide("received", "1", key));
  });
});
