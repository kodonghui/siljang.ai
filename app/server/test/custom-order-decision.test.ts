import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { sealAccountNumber } from "../src/account-number";
import { createApp } from "../src/app";
import { customerNoticeContents } from "../src/customer-notice-content";
import { pgConnector } from "../src/db";
import { createCustomOrderTaskInTransaction } from "../src/order-output";
import { ApiError } from "../src/problem";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newRequestKey, newUuid, TEST_DATABASE_URL, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, issueTestBookingLink, type ShopFixture } from "./support/shops";

describeDb("TASK-092 맞춤 주문 답하기", () => {
  const { fc } = singleKeyCrypto();
  const role = `owner092_${newUuid().replaceAll("-", "")}`;
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>,
    shop: ShopFixture,
    other: ShopFixture,
    url: string,
    now: Date;
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await isolated.db.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await isolated.db.query(
      readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
        ':"runtime_role"',
        `"${role}"`,
      ),
    );
    const { rows } = await isolated.db.query<{ name: string }>("SELECT current_database() AS name");
    const connection = new URL(TEST_DATABASE_URL);
    connection.pathname = `/${rows[0]?.name}`;
    connection.username = role;
    connection.password = "";
    url = connection.toString();
    other = await createShop(isolated.db, "합성 별도 가게");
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
    now = new Date();
    shop = await createShop(isolated.db, "합성 맞춤 가게");
    await issueTestBookingLink(isolated.db, shop);
    await isolated.db.transaction(async (tx) => {
      await tx.query("DELETE FROM payment_requests WHERE id=$1", [shop.paymentRequestId]);
      await tx.query("UPDATE quotes SET order_kind='custom' WHERE id=$1", [shop.quoteId]);
      await tx.query("UPDATE orders SET kind='custom',status='requested',requested_at=$2 WHERE id=$1", [
        shop.orderId,
        now,
      ]);
    });
    const scope = createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId });
    await shopRequestDb(scope, isolated.db).transaction((tx) =>
      createCustomOrderTaskInTransaction(tx, shop.orderId, now),
    );
  });
  const accept = { baseRevision: "1", decision: "accept" };
  const reject = { baseRevision: "1", decision: "reject", rejectReason: "합성 재료 부족" };
  function call(
    body: unknown = accept,
    key = newRequestKey(),
    id = shop.orderId,
    opts: { login?: boolean; failLog?: boolean } = {},
  ) {
    const connect = () => pgConnector(new Secret(url));
    const app = createApp({
      connect: opts.failLog ? failingAccessInsert(connect) : connect,
      scopes: {
        owner: async () => {
          if (opts.login === false) throw new ApiError("unauthenticated");
          return createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId });
        },
      },
      services: { now: () => now, fieldCrypto: fc },
      logSink: () => {},
    });
    return app.request(
      `https://siljang.example/api/owner/orders/${id}/custom-decision`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key, "cf-connecting-ip": "203.0.113.24" },
        body: JSON.stringify(body),
      },
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );
  }
  async function counts() {
    const row = await isolated.db.query(
      `SELECT o.status,o.version,o.lock_version,
      (SELECT count(*)::int FROM payment_requests p WHERE p.order_id=o.id) AS payments,
      (SELECT count(*)::int FROM slot_holds h WHERE h.order_id=o.id) AS holds,
      (SELECT count(*)::int FROM notifications n WHERE n.order_id=o.id) AS notices,
      (SELECT count(*)::int FROM owner_tasks t WHERE t.order_id=o.id AND t.closed_at IS NOT NULL) AS closed
      FROM orders o WHERE id=$1`,
      [shop.orderId],
    );
    return row.rows[0];
  }
  async function success(response: Response) {
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    expectSchema("OrderCommandResult", body);
    return body;
  }
  async function display(kind: "from" | "range" | "fixed", amount = 35000, max: number | null = null) {
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE quotes SET display_kind=$2,amount=$3,amount_max=$4 WHERE id=$1", [
        shop.quoteId,
        kind,
        amount,
        max,
      ]);
      await tx.query("UPDATE orders SET amount=$2 WHERE id=$1", [shop.orderId, amount]);
      await tx.query("UPDATE order_details SET amount=$2 WHERE order_id=$1", [shop.orderId, amount]);
    });
  }
  async function noticeContent(fields = () => fc) {
    const { rows } = await isolated.db.query<{ id: string; body: string; template_key: string }>(
      "SELECT id,body,template_key FROM notifications WHERE order_id=$1 AND kind='payment_request'",
      [shop.orderId],
    );
    const notice = rows[0];
    if (!notice) throw new Error("missing notice");
    return shopRequestDb(
      createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }),
      isolated.db,
    ).transaction((tx) =>
      customerNoticeContents(
        tx,
        {
          id: notice.id,
          customerId: shop.customerId,
          kind: "payment_request",
          body: notice.body,
          templateKey: notice.template_key,
        },
        now,
        fields,
      ),
    );
  }
  it("#1 자리 0이면 확인 전 아무것도 남지 않고 초과 수락은 1회", async () => {
    await isolated.db.query("UPDATE business_calendars SET daily_capacity=0 WHERE shop_id=$1", [shop.shopId]);
    const before = await counts();
    const key = newRequestKey();
    const fault = await expectProblem(await call(accept, key), "confirmation_required");
    expect(fault.confirm).toEqual([expect.objectContaining({ kind: "overbooking" })]);
    expect(await counts()).toEqual(before);
    await expectProblem(await call({ ...accept, confirm: ["closed_day"] }), "confirmation_required");
    const result = await success(await call({ ...accept, confirm: ["overbooking"] }, key));
    expect(result).toMatchObject({
      outcome: "done",
      order: { status: "awaiting_payment", version: 1 },
      paymentRequest: { amount: 35000 },
    });
    expect(await counts()).toMatchObject({ holds: 1, payments: 1, notices: 1, closed: 1 });
    expect(
      (await isolated.db.query("SELECT overbooked FROM slot_holds WHERE order_id=$1", [shop.orderId])).rows[0],
    ).toEqual({ overbooked: true });
  });
  it("휴무일 확인은 초과 수락 확인과 구분한다", async () => {
    await isolated.db.query(
      "INSERT INTO calendar_days(shop_id,day,closed) SELECT shop_id,pickup_day,true FROM orders WHERE id=$1",
      [shop.orderId],
    );
    const before = await counts();
    const fault = await expectProblem(await call({ ...accept, confirm: ["overbooking"] }), "confirmation_required");
    expect(fault.confirm).toEqual([expect.objectContaining({ kind: "closed_day" })]);
    expect(await counts()).toEqual(before);
    await success(await call({ ...accept, confirm: ["closed_day"] }));
  });
  it("#2 거절 후 같은 키는 첫 결과를, 다른 키는 이미 답함", async () => {
    const key = newRequestKey();
    const first = await success(await call(reject, key));
    expect(first).toMatchObject({
      order: { status: "rejected", rejectReason: "합성 재료 부족" },
      paymentRequest: null,
    });
    const replay = await call(reject, key);
    expect(replay.headers.get("idempotency-replayed")).toBe("true");
    expect(await success(replay)).toEqual(first);
    await expectProblem(await call(accept, key), "idempotency_key_reused");
    await expectProblem(await call(accept), "already_decided");
    expect(await counts()).toMatchObject({ holds: 0, payments: 0, notices: 1, closed: 1 });
    expect(
      (await isolated.db.query("SELECT kind,status FROM notifications WHERE order_id=$1", [shop.orderId])).rows,
    ).toEqual([{ kind: "custom_rejected", status: "deferred" }]);
  });
  it("#3 마감 지난 요청은 닫힘 오류와 자리/결제 0건", async () => {
    const cutoff = new Date(now.getTime() - 1000),
      requested = new Date(now.getTime() - 86400000 * 3),
      pickup = new Date(now.getTime() + 86400000);
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE business_calendars SET order_cutoff_days=1,order_cutoff_time=($2::timestamptz AT TIME ZONE 'Asia/Seoul')::time WHERE shop_id=$1",
        [shop.shopId, cutoff],
      );
      await tx.query(
        "UPDATE orders SET requested_at=$2,pickup_at=$3,pickup_day=($3::timestamptz AT TIME ZONE 'Asia/Seoul')::date WHERE id=$1",
        [shop.orderId, requested, pickup],
      );
      await tx.query("UPDATE order_details SET pickup_at=$2 WHERE order_id=$1", [shop.orderId, pickup]);
    });
    const before = await counts();
    const fault = await expectProblem(await call(), "invalid_state");
    expect(fault.detail).toBe("답 없어 닫혔어요");
    expect(await counts()).toEqual(before);
  });
  it("#4 범위 내 60,000원 수락은 요청 견적과 사유를 보존하고 계좌 확인을 기다리지 않는다", async () => {
    await display("range", 50000, 70000);
    const account = await sealAccountNumber(fc, "100-0000-0000", "payment_accounts.account_number", shop.shopId);
    await isolated.db.query("UPDATE payment_accounts SET account_number_enc=$2,account_last4=$3 WHERE id=$1", [
      shop.paymentAccountId,
      account.enc,
      account.last4,
    ]);
    const body = await success(
      await call({ ...accept, decision: "accept_with_amount", amount: 60000, amountChangeReason: "합성 디자인" }),
    );
    expect(body).toMatchObject({
      order: {
        amount: 60000,
        version: 2,
        details: [
          { version: 2, amount: 60000, amountChangeReason: "합성 디자인" },
          { version: 1, amount: 50000 },
        ],
      },
      paymentRequest: {
        amount: 60000,
        requestedQuote: { displayKind: "range", amount: 50000, amountMax: 70000 },
        needsAmountConfirm: false,
        deliveredAt: null,
      },
    });
    const contents = JSON.stringify(await noticeContent());
    expect(contents).toContain("100-0000-0000");
    expect(contents).toContain("합성 디자인");
  });
  it("#5 부터 견적은 금액 필수, 아래 끝 미만은 거절", async () => {
    await display("from", 50000);
    const before = await counts();
    expect((await expectProblem(await call(), "validation_failed")).errors).toContainEqual({
      field: "/amount",
      code: "required",
    });
    expect(
      (
        await expectProblem(
          await call({ ...accept, decision: "accept_with_amount", amount: 45000, amountChangeReason: "합성" }),
          "validation_failed",
        )
      ).errors,
    ).toContainEqual({ field: "/amount", code: "below_quote_min" });
    expect(await counts()).toEqual(before);
  });
  it("#6 확정 견적보다 높으면 확인 전 계좌 복원 없음", async () => {
    await display("fixed", 50000);
    const result = await success(
      await call({ ...accept, decision: "accept_with_amount", amount: 55000, amountChangeReason: "합성" }),
    );
    expect(result).toMatchObject({
      paymentRequest: {
        needsAmountConfirm: true,
        amountConfirmedAt: null,
        deliveredAt: null,
        requestedQuote: { displayKind: "fixed", amount: 50000 },
      },
    });
    expect(result.paymentRequest.dueAt).toBe(result.paymentRequest.dueCapAt);
    const contents = await noticeContent(() => {
      throw new Error("must not decrypt account");
    });
    expect(JSON.stringify(contents)).not.toContain("accountNumber");
    expect(await counts()).toMatchObject({ holds: 1, payments: 1, notices: 1, closed: 1 });
  });
  it("가게 경계·취소·버전·입력·접속기록 실패는 상태를 바꾸지 않는다", async () => {
    const before = await counts();
    for (const id of [other.orderId, newUuid(), "bad-id"])
      await expectProblem(await call(accept, newRequestKey(), id), "not_found");
    await expectProblem(await call(accept, newRequestKey(), shop.orderId, { login: false }), "unauthenticated");
    await expectProblem(await call({ ...accept, baseRevision: "2" }), "version_conflict");
    await expectProblem(await call({ ...accept, amount: 10 }), "validation_failed");
    await expectProblem(await call(accept, newRequestKey(), shop.orderId, { failLog: true }), "internal");
    expect(await counts()).toEqual(before);
    await isolated.db.query(
      "UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=$2,lock_version=lock_version+1 WHERE id=$1",
      [shop.orderId, now],
    );
    await expectProblem(await call(accept), "order_cancelled");
  });
});
