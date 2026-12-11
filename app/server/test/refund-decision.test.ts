import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { runDueJobs } from "../src/job-runner";
import { runnableJobs } from "../src/jobs";
import { ApiError } from "../src/problem";
import { createShopScope } from "../src/shop-scope";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newRequestKey, newUuid, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createTestRole, roleConnection } from "./support/purge-role";
import { createShop, issueTestBookingLink, type ShopFixture } from "./support/shops";

describeDb("TASK-123 환불 결정과 보냄", () => {
  const role = `refund123_${newUuid().replaceAll("-", "")}`;
  const { fc } = singleKeyCrypto();
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, now: Date;
  const logs: string[] = [];
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await createTestRole(isolated.db, role, "app");
  }, 30000);
  afterAll(async () => {
    await isolated?.close();
    const db = testDb();
    try {
      await db.query(`DROP ROLE IF EXISTS "${role}"`);
    } finally {
      await db.close();
    }
  });
  beforeEach(async () => {
    logs.length = 0;
    shop = await createShop(isolated.db, "합성 환불");
    await issueTestBookingLink(isolated.db, shop);
    now = new Date();
    await isolated.db.query(
      "INSERT INTO ledger_links(shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref) VALUES($1,$2,'합성 장부','{}',$3)",
      [shop.shopId, newUuid(), newUuid()],
    );
  });
  const connect = () => roleConnection(isolated.connect(), role);
  function call(
    path: string,
    body?: unknown,
    key = newRequestKey(),
    options: { login?: boolean; failLog?: boolean } = {},
  ) {
    return createApp({
      connect: options.failLog ? failingAccessInsert(connect) : connect,
      scopes: {
        owner: async () => {
          if (options.login === false) throw new ApiError("unauthenticated");
          return createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId });
        },
      },
      services: { now: () => now, fieldCrypto: fc },
      logSink: (line) => logs.push(line),
    }).request(
      `https://siljang.example/api/owner/${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", "idempotency-key": key, "CF-Connecting-IP": "203.0.113.24" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      testEnv(),
    );
  }
  const incoming = (amount: number, revision = "1") =>
    call(`payment-requests/${shop.paymentRequestId}/reconciliation`, {
      baseRevision: revision,
      result: "arrived",
      arrivedAmount: amount,
    });
  async function cancelled() {
    await isolated.db.query(
      "UPDATE orders SET status='cancelled',cancel_kind='no_payment',cancelled_at=$2 WHERE id=$1",
      [shop.orderId, now],
    );
    await isolated.db.query(
      "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='order_cancelled' WHERE id=$1",
      [shop.paymentRequestId, now],
    );
  }
  async function revision() {
    return String(
      (await isolated.db.query("SELECT lock_version FROM orders WHERE id=$1", [shop.orderId])).rows[0]?.lock_version,
    );
  }
  function decision(amount = 40000, baseRevision = "2", extra: Record<string, unknown> = {}, key = newRequestKey()) {
    return call(
      `orders/${shop.orderId}/refunds`,
      {
        baseRevision,
        cause: "paid_after_cancel",
        paymentRequestId: shop.paymentRequestId,
        decision: "full",
        amount,
        ...extra,
      },
      key,
    );
  }
  async function response(r: Response, status: number, schema: string) {
    expect(r.status, await r.clone().text()).toBe(status);
    const body = await r.json();
    expectSchema(schema, body);
    return body;
  }
  async function jobs(name: string, at: Date) {
    const db = connect(),
      errors: unknown[] = [];
    await runDueJobs({
      db,
      jobs: runnableJobs().filter((j) => j.name === name),
      now: at,
      log: (level, fields) => {
        if (level === "error") errors.push(fields);
      },
    }).finally(() => db.close());
    expect(errors).toEqual([]);
  }
  async function counts() {
    return (
      await isolated.db.query(
        `SELECT
      (SELECT count(*)::int FROM refunds WHERE shop_id=$1) AS refunds,
      (SELECT count(*)::int FROM owner_tasks WHERE shop_id=$1 AND kind='refund_send' AND closed_at IS NULL) AS send,
      (SELECT count(*)::int FROM notifications WHERE shop_id=$1 AND kind IN ('refund','refund_sent')) AS notices,
      (SELECT count(*)::int FROM ledger_writes WHERE shop_id=$1 AND event_kind IN ('refund','refund_sent')) AS writes`,
        [shop.shopId],
      )
    ).rows[0];
  }
  it("SPEC-047 #1 #2 #3 #4 #5 #6: 실제 입금, 초과/미달 차단, 요청 재생, 다시 알림과 보냄", async () => {
    await cancelled();
    expect((await incoming(40000)).status).toBe(200);
    expect(await revision()).toBe("2");
    await expectProblem(await decision(60000), "validation_failed");
    await expectProblem(await decision(30000), "validation_failed");
    const key = newRequestKey();
    const decided = await response(await decision(40000, "2", {}, key), 201, "RefundResult");
    const id = decided.refund.refundId;
    expect(decided.refund).toMatchObject({ calculatedAmount: 40000, refundAccount: null, sentAt: null });
    expect(await counts()).toEqual({ refunds: 1, send: 1, notices: 1, writes: 1 });
    expect((await decision(40000, "2", {}, key)).headers.get("idempotency-replayed")).toBe("true");
    await expectProblem(await decision(40000, await revision()), "already_decided");
    await jobs("refund_send_realert", new Date(+now + 86399999));
    const alerts = async () =>
      (
        await isolated.db.query(
          "SELECT count(*)::int AS n FROM owner_alerts a JOIN owner_tasks t ON t.id=a.owner_task_id WHERE a.shop_id=$1 AND t.kind='refund_send' AND a.kind='task_realert'",
          [shop.shopId],
        )
      ).rows[0]?.n;
    expect(await alerts()).toBe(0);
    await jobs("refund_send_realert", new Date(+now + 86400000));
    await jobs("refund_send_realert", new Date(+now + 86460000));
    expect(await alerts()).toBe(1);
    now = new Date();
    const sentInput = {
      baseRevision: decided.refund.revision,
      method: "bank_transfer",
      refundAccount: { bankName: "합성은행", accountNumber: "000-111-2222", holderName: "합성 손님" },
    };
    const sent = await response(await call(`refunds/${id}/sent`, sentInput), 200, "RefundResult");
    expect(sent.refund).toMatchObject({ method: "bank_transfer", refundAccount: null });
    expect(sent.refund.sentAt).not.toBeNull();
    expect(await counts()).toEqual({ refunds: 1, send: 0, notices: 2, writes: 2 });
    expect((await response(await call(`refunds/${id}/sent`, sentInput), 200, "RefundResult")).outcome).toBe(
      "unchanged",
    );
    const read = await response(await call(`refunds/${id}`), 200, "Refund");
    expect(read.refundAccount).toEqual(sentInput.refundAccount);
    const stored = (
      await isolated.db.query("SELECT refund_account_enc,refund_account_last4 FROM refunds WHERE id=$1", [id])
    ).rows[0];
    expect(stored).toMatchObject({ refund_account_last4: "2222" });
    expect(stored.refund_account_enc).not.toContain("000-111-2222");
    expect(JSON.stringify(logs)).not.toContain("000-111-2222");
    expect(
      (
        await isolated.db.query("SELECT count(*)::int AS n FROM access_logs WHERE shop_id=$1 AND api_id='API-060'", [
          shop.shopId,
        ])
      ).rows[0]?.n,
    ).toBe(1);
    expect(
      (
        await isolated.db.query("SELECT public.finish_settled_order($1,$2,$3) AS finished", [
          shop.shopId,
          shop.orderId,
          now,
        ])
      ).rows[0]?.finished,
    ).toBe(true);
    expect(
      (await isolated.db.query("SELECT finished_at FROM orders WHERE id=$1", [shop.orderId])).rows[0]?.finished_at,
    ).toEqual(now);
  });
  it("SPEC-047 #7: 실제 결정 업무는 지연 안내 한 번 뒤에도 열린다", async () => {
    await cancelled();
    expect((await incoming(40000)).status).toBe(200);
    const task = (
      await isolated.db.query("SELECT id,wait_due_at FROM owner_tasks WHERE shop_id=$1 AND kind='refund_decision'", [
        shop.shopId,
      ])
    ).rows[0];
    expect(task.wait_due_at).toBeInstanceOf(Date);
    await jobs("owner_wait", task.wait_due_at);
    await jobs("owner_wait", new Date(+task.wait_due_at + 86400000));
    expect(
      (await isolated.db.query("SELECT wait_status,closed_at FROM owner_tasks WHERE id=$1", [task.id])).rows[0],
    ).toEqual({ wait_status: "late", closed_at: null });
    expect(
      (
        await isolated.db.query(
          "SELECT count(*)::int AS n FROM notifications WHERE shop_id=$1 AND kind='delay_notice'",
          [shop.shopId],
        )
      ).rows[0]?.n,
    ).toBe(1);
    expect(
      (
        await isolated.db.query(
          "SELECT count(*)::int AS n FROM owner_alerts WHERE owner_task_id=$1 AND kind='task_realert'",
          [task.id],
        )
      ).rows[0]?.n,
    ).toBe(1);
  });
  it("입금 뒤 낡은 주문 revision으로 정하지 못한다", async () => {
    await cancelled();
    expect((await incoming(40000)).status).toBe(200);
    const before = await revision();
    now = new Date(+now + 1000);
    expect((await incoming(10000, "2")).status).toBe(200);
    await expectProblem(await decision(40000, before), "version_conflict");
    expect(await counts()).toEqual({ refunds: 0, send: 0, notices: 0, writes: 0 });
  });
  it("401/404/default 및 접속기록 실패 때 원자적 롤백", async () => {
    await cancelled();
    expect((await incoming(40000)).status).toBe(200);
    const input = {
      baseRevision: await revision(),
      cause: "paid_after_cancel",
      paymentRequestId: shop.paymentRequestId,
      decision: "full",
      amount: 40000,
    };
    await expectProblem(
      await call(`orders/${shop.orderId}/refunds`, input, newRequestKey(), { login: false }),
      "unauthenticated",
    );
    await expectProblem(await call(`orders/${newUuid()}/refunds`, input), "not_found");
    await expectProblem(
      await call(`orders/${shop.orderId}/refunds`, input, newRequestKey(), { failLog: true }),
      "internal",
    );
    expect(await counts()).toEqual({ refunds: 0, send: 0, notices: 0, writes: 0 });
  });
});
