import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { readPickupAvailability } from "../src/booking-capacity";
import { pgConnector } from "../src/db";
import { DUE_SOURCES } from "../src/due-sources";
import { eventKeys } from "../src/event-keys";
import { runDueJobs } from "../src/job-runner";
import { runnableJobs } from "../src/jobs";
import { ApiError } from "../src/problem";
import { runScheduled } from "../src/scheduled";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { fixPaidOrderSlotInTransaction, releaseCancelledOrderSlotsInTransaction } from "../src/slot-holds";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newRequestKey, newUuid, TEST_DATABASE_URL, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, issueTestBookingLink, type ShopFixture } from "./support/shops";

describeDb("TASK-098 결제 기한 지남", () => {
  const { fc } = singleKeyCrypto();
  const role = `overdue098_${newUuid().replaceAll("-", "")}`;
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
    shop = await createShop(isolated.db, "합성 기한 지남 가게");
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
  async function state() {
    return (
      await isolated.db.query(
        `SELECT o.status,o.cancel_kind,o.lock_version,p.status AS payment_status,h.status AS hold_status,
      (SELECT count(*)::int FROM owner_tasks t WHERE t.order_id=o.id AND t.kind='payment_overdue') AS tasks,
      (SELECT count(*)::int FROM owner_tasks t WHERE t.order_id=o.id AND t.kind='payment_overdue' AND t.closed_at IS NOT NULL) AS closed,
      (SELECT count(*)::int FROM owner_alerts a JOIN owner_tasks t ON t.id=a.owner_task_id WHERE t.order_id=o.id AND t.kind='payment_overdue') AS alerts,
      (SELECT count(*)::int FROM notifications n WHERE n.order_id=o.id AND n.kind='cancelled') AS notices,
      (SELECT count(*)::int FROM notifications n WHERE n.order_id=o.id) AS all_notices,
      (SELECT count(*)::int FROM ledger_writes w JOIN ledger_rows l ON l.id=w.ledger_row_id WHERE l.order_id=o.id) AS writes,
      (SELECT count(*)::int FROM ledger_rows l WHERE l.order_id=o.id) AS ledger_rows
      FROM orders o JOIN payment_requests p ON p.order_id=o.id JOIN slot_holds h ON h.order_id=o.id WHERE o.id=$1`,
        [shop.orderId],
      )
    ).rows[0];
  }
  async function availability() {
    const day = (
      await isolated.db.query<{ day: string }>("SELECT pickup_day::text AS day FROM orders WHERE id=$1", [shop.orderId])
    ).rows[0]?.day;
    if (!day) throw new Error("missing pickup day");
    return shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "payment_due" }), isolated.db).transaction(
      (tx) => readPickupAvailability(tx, day, now),
    );
  }
  async function pickupAt(at: Date) {
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE order_details SET pickup_at=$2 WHERE order_id=$1", [shop.orderId, at]);
      await tx.query("UPDATE orders SET pickup_at=$2 WHERE id=$1", [shop.orderId, at]);
    });
  }
  function call(
    body: unknown = { baseRevision: "2", decision: "cancel" },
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
  const expired = {
    status: "payment_overdue",
    payment_status: "expired",
    hold_status: "released",
    lock_version: 2,
    tasks: 1,
    closed: 0,
    alerts: 1,
    notices: 0,
    all_notices: 0,
    writes: 0,
    ledger_rows: 0,
  };
  const cancelled = {
    ...expired,
    status: "cancelled",
    cancel_kind: "no_payment",
    lock_version: 3,
    closed: 1,
    notices: 1,
    all_notices: 1,
    writes: 1,
    ledger_rows: 1,
  };
  it("SPEC-037 #1, SPEC-015 #2: 일반 실행기 두 개가 만료해 자리를 열고 할 일과 알림 하나만 저장", async () => {
    expect((await availability()).status).toBe("closed");
    await Promise.all([run(), run()]);
    expect(await state()).toMatchObject(expired);
    expect((await availability()).status).toBe("open");
    await run();
    expect(await state()).toMatchObject(expired);
  });
  it("SPEC-037 #2: 픽업 일시 전에는 유지, 일시에 자동 취소 및 안내·장부 각각 한 건", async () => {
    await pickupAt(new Date(+now + 1000));
    await run();
    expect(await state()).toMatchObject(expired);
    await Promise.all([run(new Date(+now + 1000)), run(new Date(+now + 1000))]);
    expect(await state()).toMatchObject(cancelled);
    expect((await isolated.db.query("SELECT finished_at FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
      { finished_at: new Date(+now + 1000) },
    ]);
    const writes = (
      await isolated.db.query(
        "SELECT w.event_key,w.event_kind,w.status,w.attempts FROM ledger_writes w JOIN ledger_rows l ON l.id=w.ledger_row_id WHERE l.order_id=$1",
        [shop.orderId],
      )
    ).rows;
    expect(writes).toEqual([
      {
        event_key: eventKeys.ledger(shop.orderId, "cancelled"),
        event_kind: "cancelled",
        status: "pending",
        attempts: 0,
      },
    ]);
    expect(
      (await isolated.db.query(DUE_SOURCES.ledger_write.find, [new Date(+now + 60000), 100])).rows,
    ).not.toContainEqual(expect.objectContaining({ shop_id: shop.shopId }));
    const scheduled = await runScheduled({ scheduledTime: +now + 60000, cron: "* * * * *" }, testEnv(), {
      connect,
      logSink: () => {},
    });
    expect(scheduled?.jobs.ledger_write).toEqual({ found: 0, done: 0, skipped: 0, failed: 0 });
    expect((await isolated.db.query("SELECT ledger_write_enabled FROM shops WHERE id=$1", [shop.shopId])).rows).toEqual(
      [{ ledger_write_enabled: false }],
    );
    expect((await isolated.db.query("SELECT kind FROM owner_tasks WHERE order_id=$1", [shop.orderId])).rows).toEqual([
      { kind: "payment_overdue" },
    ]);
    expect(await state()).toMatchObject(cancelled);
    await expectProblem(
      await call(undefined, newRequestKey(), shop.orderId, { at: new Date(+now + 1000) }),
      "invalid_state",
    );
  });
  it("SPEC-037 #3: 확인 요청은 상한까지 보호, 상한에 할 일 종료 및 자리 해제", async () => {
    await isolated.db.query("UPDATE payment_requests SET status='claimed',claimed_at=delivered_at WHERE id=$1", [
      shop.paymentRequestId,
    ]);
    await isolated.db.query(
      "INSERT INTO owner_tasks(shop_id,kind,event_key,order_id,payment_request_id,wait_status,wait_due_at,opened_at) VALUES($1,'payment_claim',$2,$3,$4,'waiting',$5,$6)",
      [
        shop.shopId,
        eventKeys.task("payment_claim", shop.paymentRequestId),
        shop.orderId,
        shop.paymentRequestId,
        new Date(+now + 120000),
        new Date(+now - 1000),
      ],
    );
    await run();
    expect(await state()).toMatchObject({
      status: "awaiting_payment",
      payment_status: "claimed",
      hold_status: "held",
      tasks: 0,
    });
    await run(new Date(+now + 60000));
    expect(await state()).toMatchObject(expired);
    expect(
      (
        await isolated.db.query("SELECT wait_status FROM owner_tasks WHERE shop_id=$1 AND kind='payment_claim'", [
          shop.shopId,
        ])
      ).rows,
    ).toEqual([{ wait_status: "closed_no_answer" }]);
  });
  it("API-047 요청 키·버전·가게·입력·기본 오류와 롤백", async () => {
    await run();
    const other = await createShop(isolated.db, "합성 다른 가게");
    await expectProblem(await call(undefined, newRequestKey(), shop.orderId, { login: false }), "unauthenticated");
    for (const id of [other.orderId, newUuid(), "wrong"])
      await expectProblem(await call(undefined, newRequestKey(), id), "not_found");
    await expectProblem(await call({ baseRevision: "1", decision: "cancel" }), "version_conflict");
    await expectProblem(
      await call({ baseRevision: "2", decision: "wait", confirm: ["past_cutoff", "past_cutoff"] }),
      "validation_failed",
    );
    const key = newRequestKey();
    await expectProblem(
      await call({ baseRevision: "2", decision: "wait", confirm: ["past_cutoff"] }, key),
      "invalid_state",
    );
    await expectProblem(await call(undefined, key, shop.orderId, { failLog: true }), "internal");
    expect(await state()).toMatchObject(expired);
    expect(await success(await call(undefined, key))).toMatchObject({ order: { status: "cancelled" } });
    const repeat = await call(undefined, key);
    expect(repeat.headers.get("Idempotency-Replayed")).toBe("true");
    await success(repeat);
    await expectProblem(await call(), "already_decided");
    expect(await state()).toMatchObject(cancelled);
  });

  it("사장님 마감은 자리 해제 뒤에도 유지한다", async () => {
    await isolated.db.query("UPDATE calendar_days SET manually_closed_at=$2 WHERE shop_id=$1", [shop.shopId, now]);
    await run();
    expect(await state()).toMatchObject(expired);
    expect((await availability()).status).toBe("closed");
  });

  it("맞추는 중은 상한 뒤에도 그대로이고, 미전달 결제 안내는 상한에 만료한다", async () => {
    await isolated.db.query(
      "UPDATE payment_requests SET status='mismatch',mismatch_amount=100,mismatch_at=$2,arrived_amount=100,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    await run(new Date(+now + 60000));
    expect(await state()).toMatchObject({
      status: "awaiting_payment",
      payment_status: "mismatch",
      hold_status: "held",
      tasks: 0,
      all_notices: 0,
    });
    // 별도 합성 미전달 사례: 같은 상한을 넘기 전에는 열려 있다.
    await isolated.db.query(
      "UPDATE payment_requests SET status='open',mismatch_amount=NULL,mismatch_at=NULL,arrived_amount=NULL,arrived_at=NULL,delivered_at=NULL,due_at=due_cap_at WHERE id=$1",
      [shop.paymentRequestId],
    );
    await run(now);
    expect(await state()).toMatchObject({
      status: "awaiting_payment",
      payment_status: "open",
      hold_status: "held",
      tasks: 0,
    });
    await run(new Date(+now + 60000));
    expect(await state()).toMatchObject(expired);
  });

  it("픽업 자동 취소와 사장님 취소의 경합도 같은 이벤트 한 건만 남긴다", async () => {
    const at = new Date(+now + 1000);
    await pickupAt(at);
    await run();
    const [response] = await Promise.all([call(), run(at), run(at)]);
    if (response.status === 200) await success(response);
    else await expectProblem(response, "invalid_state");
    expect(await state()).toMatchObject(cancelled);
    await run(at);
    expect(await state()).toMatchObject(cancelled);
    expect(
      (
        await isolated.db.query("SELECT event_key FROM notifications WHERE order_id=$1 AND kind='cancelled'", [
          shop.orderId,
        ])
      ).rows,
    ).toEqual([{ event_key: eventKeys.notice(shop.orderId, "cancelled") }]);
  });

  it("기한 처리와 확인 요청 경합: 주문 잠금을 먼저 얻은 요청은 상한까지 지킨다", async () => {
    await isolated.db.transaction(async (tx) => {
      await tx.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [shop.orderId]);
      await run(); // 선점하지 못해 기다리지 않아야 한다.
      await tx.query(
        "UPDATE payment_requests SET status='claimed',claimed_at=delivered_at,version=version+1 WHERE id=$1",
        [shop.paymentRequestId],
      );
    });
    await run();
    expect(await state()).toMatchObject({
      status: "awaiting_payment",
      payment_status: "claimed",
      hold_status: "held",
      tasks: 0,
    });
    await run(new Date(+now + 60000));
    expect(await state()).toMatchObject(expired);
  });

  it("기한 처리와 입금 확인 경합: 주문을 먼저 잠근 입금 확인 결과와 확정 자리를 지킨다", async () => {
    await shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "fixture" }), isolated.db).transaction(
      async (tx) => {
        await tx.run("SELECT id FROM orders WHERE shop_id=$1 AND id=$2 FOR UPDATE", [shop.orderId]);
        await run();
        await tx.run(
          "UPDATE payment_requests SET status='paid',paid_at=$3,arrived_at=$3,arrived_amount=amount,version=version+1 WHERE shop_id=$1 AND id=$2",
          [shop.paymentRequestId, now],
        );
        const payment = await tx.found<{ id: string }>(
          "INSERT INTO payments(shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,35000,$4) RETURNING id",
          [shop.orderId, shop.paymentRequestId, now],
        );
        await tx.run(
          "UPDATE orders SET status='confirmed',confirmed_at=$3,confirmed_payment_id=$4,lock_version=lock_version+1 WHERE shop_id=$1 AND id=$2",
          [shop.orderId, now, payment.id],
        );
        expect(
          (
            await fixPaidOrderSlotInTransaction(tx, {
              orderId: shop.orderId,
              paymentRequestId: shop.paymentRequestId,
              now,
            })
          ).kind,
        ).toBe("fixed");
      },
    );
    await run();
    expect(await state()).toMatchObject({
      status: "confirmed",
      payment_status: "paid",
      hold_status: "fixed",
      tasks: 0,
      notices: 0,
      writes: 0,
    });
    await expectProblem(await call(), "version_conflict");
  });

  it("기한 처리와 주문 취소 경합: 취소된 주문을 기한 지남으로 되돌리지 않는다", async () => {
    await shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "fixture" }), isolated.db).transaction(
      async (tx) => {
        await tx.run("SELECT id FROM orders WHERE shop_id=$1 AND id=$2 FOR UPDATE", [shop.orderId]);
        await run();
        await tx.run(
          "UPDATE payment_requests SET status='closed',closed_at=$3,close_reason='order_cancelled',version=version+1 WHERE shop_id=$1 AND id=$2",
          [shop.paymentRequestId, now],
        );
        await tx.run(
          "UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=$3,finished_at=$3,lock_version=lock_version+1 WHERE shop_id=$1 AND id=$2",
          [shop.orderId, now],
        );
        expect((await releaseCancelledOrderSlotsInTransaction(tx, { orderId: shop.orderId, now })).kind).toBe(
          "released",
        );
      },
    );
    await run();
    expect(await state()).toMatchObject({
      status: "cancelled",
      payment_status: "closed",
      hold_status: "released",
      tasks: 0,
      notices: 0,
      writes: 0,
    });
  });

  it("제한 역할은 직접 취소·장부 입력을 할 수 없고, 제한 함수는 아직 열린 주문을 바꾸지 않는다", async () => {
    const db = connect();
    try {
      await expect(
        db.query("UPDATE orders SET cancel_kind='no_payment' WHERE id=$1", [shop.orderId]),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        db.query("INSERT INTO ledger_rows(shop_id,order_id) VALUES($1,$2)", [shop.shopId, shop.orderId]),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(
        db.query("INSERT INTO ledger_writes(shop_id,ledger_row_id,event_key,event_kind) VALUES($1,$2,$3,'cancelled')", [
          shop.shopId,
          newUuid(),
          eventKeys.ledger(shop.orderId, "cancelled"),
        ]),
      ).rejects.toMatchObject({ code: "42501" });
      for (const at of [now, null, "infinity", new Date(+now + 600000)])
        expect(
          (
            await db.query("SELECT public.cancel_unpaid_overdue_order($1,$2,$3) AS allowed", [
              shop.shopId,
              shop.orderId,
              at,
            ])
          ).rows,
        ).toEqual([{ allowed: false }]);
      expect(
        (
          await db.query("SELECT public.cancel_unpaid_overdue_order($1,$2,$3) AS allowed", [
            newUuid(),
            shop.orderId,
            now,
          ])
        ).rows,
      ).toEqual([{ allowed: false }]);
    } finally {
      await db.close();
    }
  });

  it("제한 함수는 기한 지남 상태라도 살아 있는 자리나 무효가 아닌 확인 결제가 있으면 거부한다", async () => {
    await isolated.db.query("UPDATE orders SET status='payment_overdue' WHERE id=$1", [shop.orderId]);
    await isolated.db.query("UPDATE payment_requests SET status='expired',expired_at=$2 WHERE id=$1", [
      shop.paymentRequestId,
      now,
    ]);
    const db = connect();
    try {
      const check = () =>
        db.query("SELECT public.cancel_unpaid_overdue_order($1,$2,$3) AS allowed", [shop.shopId, shop.orderId, now]);
      expect((await check()).rows).toEqual([{ allowed: false }]);
      await isolated.db.query(
        "UPDATE slot_holds SET status='released',released_at=$2,release_reason='payment_overdue' WHERE order_id=$1",
        [shop.orderId, now],
      );
      await isolated.db.query(
        "INSERT INTO payments(shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,35000,$4)",
        [shop.shopId, shop.orderId, shop.paymentRequestId, now],
      );
      expect((await check()).rows).toEqual([{ allowed: false }]);
      expect(await state()).toMatchObject({ status: "payment_overdue", writes: 0, notices: 0 });
    } finally {
      await db.close();
    }
  });

  it("기한 처리 중 할 일 알림 저장 실패는 결제·주문·자리까지 되돌리고 다음 실행이 한 번만 처리한다", async () => {
    await isolated.db.query(`REVOKE INSERT ON owner_alerts FROM "${role}"`);
    try {
      const db = connect();
      const result = await runDueJobs({
        db,
        jobs: runnableJobs().filter((j) => j.name === "payment_due"),
        now,
        log: () => {},
      }).finally(() => db.close());
      expect(result.jobs.payment_due?.failed).toBeGreaterThanOrEqual(1);
      expect(await state()).toMatchObject({
        status: "awaiting_payment",
        payment_status: "open",
        hold_status: "held",
        tasks: 0,
        alerts: 0,
        lock_version: 1,
      });
    } finally {
      await isolated.db.query(`GRANT INSERT ON owner_alerts TO "${role}"`);
    }
    await run();
    expect(await state()).toMatchObject(expired);
  });

  it("다른 열린 할 일이 있으면 취소해도 개인정보 보존 기산 시각을 앞당기지 않는다(A22)", async () => {
    await run();
    const task = newUuid();
    await isolated.db.query(
      "INSERT INTO owner_tasks(id,shop_id,kind,event_key,order_id,payment_request_id,opened_at) VALUES($1,$2,'arrival_check',$3,$4,$5,$6)",
      [
        task,
        shop.shopId,
        eventKeys.task("arrival_check", shop.paymentRequestId),
        shop.orderId,
        shop.paymentRequestId,
        now,
      ],
    );
    await success(await call());
    expect(await state()).toMatchObject(cancelled);
    expect((await isolated.db.query("SELECT finished_at FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
      { finished_at: null },
    ]);
    expect((await isolated.db.query("SELECT closed_at FROM owner_tasks WHERE id=$1", [task])).rows).toEqual([
      { closed_at: null },
    ]);
  });

  it.each(["linked", "auth_lost", "unlinked", "none"] as const)(
    "장부 연결 %s: 살아 있는 연결에만 장부 대기 행을 남긴다",
    async (status) => {
      if (status === "none") await isolated.db.query("DELETE FROM ledger_links WHERE shop_id=$1", [shop.shopId]);
      else
        await isolated.db.query(
          "UPDATE ledger_links SET status=$2,unlinked_at=CASE WHEN $2='unlinked' THEN $3::timestamptz ELSE NULL END WHERE shop_id=$1",
          [shop.shopId, status, now],
        );
      await run();
      await success(await call());
      const count = status === "linked" || status === "auth_lost" ? 1 : 0;
      expect(await state()).toMatchObject({ ...cancelled, writes: count, ledger_rows: count });
    },
  );

  it("확인 시각이 남았어도 그 확인이 취소되어 연결 결제가 없으면 결제 없어 취소한다", async () => {
    await run();
    await isolated.db.query("UPDATE orders SET confirmed_at=$2 WHERE id=$1", [shop.orderId, now]);
    await isolated.db.query(
      "INSERT INTO payments(shop_id,order_id,payment_request_id,amount,confirmed_at,voided_at,void_reason) VALUES($1,$2,$3,35000,$4,$4,'합성 확인 취소')",
      [shop.shopId, shop.orderId, shop.paymentRequestId, now],
    );
    await success(await call());
    expect(await state()).toMatchObject(cancelled);
  });

  it("픽업 뒤에도 아직 기한 지남이면 연장만 막고 사장님 취소를 받는다", async () => {
    await run();
    await pickupAt(new Date(+now - 1000));
    await expectProblem(await call({ baseRevision: "2", decision: "wait" }), "invalid_state");
    const key = newRequestKey();
    await success(await call(undefined, key));
    await success(await call(undefined, key));
    await expectProblem(await call(), "already_decided");
    await run();
    expect(await state()).toMatchObject(cancelled);
  });
});
