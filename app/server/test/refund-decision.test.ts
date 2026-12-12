import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { sealAccountNumber } from "../src/account-number";
import { recordAiCall } from "../src/ai-calls";
import type { AiModel } from "../src/ai-model";
import type { AiTurnOutput } from "../src/ai-turn-output";
import { createApp } from "../src/app";
import { runDueJobs } from "../src/job-runner";
import { runnableJobs } from "../src/jobs";
import { consumeKakaoCallback } from "../src/kakao-callback-queue";
import type { KakaoCallbackJob } from "../src/kakao-callback-store";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { ApiError } from "../src/problem";
import { purgeOrder } from "../src/purge-order";
import { refundAccountAttempt } from "../src/refund-account-intake";
import { Secret } from "../src/settings";
import { createShopScope, shopDb } from "../src/shop-scope";
import { toShopIso } from "../src/time";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newRequestKey, newUuid, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { seedOperatorSession } from "./support/operator";
import { createTestRole, roleConnection } from "./support/purge-role";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

interface RefundView {
  refundId: string;
  revision: string;
  amount: number;
  calculatedAmount: number;
  basis: unknown;
  refundAccount: unknown;
  sentAt: string | null;
}
interface ResponseTypes {
  Refund: RefundView;
  RefundPreview: { calculatedAmount: number; basis: unknown };
  RefundResult: { outcome: "done" | "unchanged"; refund: RefundView; customerNotice: string };
}

describeDb("TASK-123 환불 결정과 보냄", () => {
  const role = `refund123_${newUuid().replaceAll("-", "")}`;
  const purgeRole = `refund123_purge_${newUuid().replaceAll("-", "")}`;
  const { fc } = singleKeyCrypto();
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, now: Date;
  const logs: string[] = [];
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await createTestRole(isolated.db, role, "app");
    await createTestRole(isolated.db, purgeRole, "purge");
  }, 30000);
  afterAll(async () => {
    await isolated?.close();
    const db = testDb();
    try {
      await db.query(`DROP ROLE IF EXISTS "${role}", "${purgeRole}"`);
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
  async function task(
    cause: string,
    orderId = shop.orderId,
    paymentId: string | null = null,
    changeId: string | null = null,
  ) {
    const id = newUuid();
    await isolated.db.query(
      `INSERT INTO owner_tasks(id,shop_id,event_key,order_id,payment_request_id,change_request_id,kind,wait_status,wait_due_at,opened_at,detail)
       VALUES($1,$2,$3,$4,$5,$6,'refund_decision','waiting',$7,$8,jsonb_build_object('cause',$9::text))`,
      [
        id,
        shop.shopId,
        `task:refund_decision:${id}`,
        orderId,
        paymentId,
        changeId,
        new Date(+now + 3600000),
        now,
        cause,
      ],
    );
    return id;
  }
  async function paid() {
    const id = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_amount=35000,arrived_at=$2 WHERE id=$1",
        [shop.paymentRequestId, now],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
        [id, shop.shopId, shop.orderId, shop.paymentRequestId, now],
      );
      await tx.query("UPDATE orders SET status='confirmed',confirmed_payment_id=$2,confirmed_at=$3 WHERE id=$1", [
        shop.orderId,
        id,
        now,
      ]);
    });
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
  async function response<S extends keyof ResponseTypes>(
    r: Response,
    status: number,
    schema: S,
  ): Promise<ResponseTypes[S]> {
    expect(r.status, await r.clone().text()).toBe(status);
    const body = await r.json();
    expectSchema(schema, body);
    return body as ResponseTypes[S];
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
    const notice = await isolated.db.query<{ body: string }>(
      "SELECT body FROM notifications WHERE shop_id=$1 AND kind='refund'",
      [shop.shopId],
    );
    expect(notice.rows).toHaveLength(1);
    expect(notice.rows[0]?.body).toContain("은행, 계좌번호, 예금주");
    expect(notice.rows[0]?.body).toContain("카드로 결제하셨다면 계좌는 적지 않으셔도 돼요");

    expect((await decision(40000, "2", {}, key)).headers.get("idempotency-replayed")).toBe("true");
    expect(await expectProblem(await decision(40000, await revision()), "already_decided")).toMatchObject({
      refundId: id,
    });
    const orderDetail = await call(`orders/${shop.orderId}`);
    expect(orderDetail.status).toBe(200);
    expect(await orderDetail.json()).toMatchObject({
      refunds: [
        { refundId: id, paymentRequestId: shop.paymentRequestId, changeRequestId: null, cancelledOrderId: null },
      ],
    });
    // 같은 요청 키의 기존 오류 저장 형식은 유지한다. 새 응답에서만 ID가 붙을 수 있다.
    const duplicateKey = newRequestKey();
    const duplicateRevision = await revision();
    expect(
      await expectProblem(await decision(40000, duplicateRevision, {}, duplicateKey), "already_decided"),
    ).toMatchObject({ refundId: id });
    const duplicateReplay = await decision(40000, duplicateRevision, {}, duplicateKey);
    expect(duplicateReplay.headers.get("idempotency-replayed")).toBe("true");
    expect(await expectProblem(duplicateReplay, "already_decided")).not.toHaveProperty("refundId");
    const original = shop;
    const other = await createShop(isolated.db, "다른 가게 환불 ID 차단");
    shop = other;
    try {
      const foreign = await expectProblem(
        await call(`orders/${original.orderId}/refunds`, {
          baseRevision: duplicateRevision,
          cause: "paid_after_cancel",
          paymentRequestId: original.paymentRequestId,
          decision: "full",
          amount: 40000,
        }),
        "not_found",
      );
      expect(foreign).not.toHaveProperty("refundId");
      const detail = await expectProblem(await call(`orders/${original.orderId}`), "not_found");
      expect(JSON.stringify(detail)).not.toContain(id);
      expect(detail).not.toHaveProperty("refundId");
    } finally {
      shop = original;
    }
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
    expect(
      (
        await isolated.db.query("SELECT public.finish_settled_order($1,$2,$3) AS finished", [
          shop.shopId,
          shop.orderId,
          now,
        ])
      ).rows[0]?.finished,
    ).toBe(false);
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
    // API-050의 재생도 현재 환불 상태는 읽지만 계좌를 공개하지 않는다.
    const replay = await response(await decision(40000, "2", {}, key), 201, "RefundResult");
    expect(replay.refund.refundAccount).toBeNull();
    const read = await response(await call(`refunds/${id}`), 200, "Refund");
    expect(read.refundAccount).toEqual(sentInput.refundAccount);
    const stored = (
      await isolated.db.query<{ refund_account_enc: string | null; refund_account_last4: string | null }>(
        "SELECT refund_account_enc,refund_account_last4 FROM refunds WHERE id=$1",
        [id],
      )
    ).rows[0];
    expect(stored).toMatchObject({ refund_account_last4: "2222" });
    expect(stored?.refund_account_enc).not.toContain("000-111-2222");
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
      await isolated.db.query<{ id: string; wait_due_at: Date }>(
        "SELECT id,wait_due_at FROM owner_tasks WHERE shop_id=$1 AND kind='refund_decision'",
        [shop.shopId],
      )
    ).rows[0];
    if (!task) throw new Error("합성 환불 결정 업무 없음");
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
  it("SPEC-047 #8·#10: 취소 계산을 공유하고 높은 금액의 사유는 비공개", async () => {
    await cancelled();
    const material = new Date(+now - 2000),
      start = new Date(+now - 1000);
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE orders SET cancel_kind='customer' WHERE id=$1", [shop.orderId]);
      await tx.query(
        "UPDATE operating_rules SET version=2,cancellation_fee_krw=5000,pre_production_refund_pct=100 WHERE id=$1",
        [shop.operatingRulesId],
      );
      await tx.query(
        "UPDATE payment_requests SET mismatch_amount=50000,mismatch_at=$2,arrived_amount=50000,arrived_at=$2 WHERE id=$1",
        [shop.paymentRequestId, material],
      );
      await tx.query(
        "INSERT INTO productions(shop_id,order_id,custom_material_ordered_at,production_started_at) VALUES($1,$2,$3,$4)",
        [shop.shopId, shop.orderId, material, start],
      );
    });
    const pending = await task("customer_cancel", shop.orderId, shop.paymentRequestId);
    const separate = await task("over_received", shop.orderId);
    const quote = await response(
      await call(`orders/${shop.orderId}/refund-preview?cause=customer_cancel`),
      200,
      "RefundPreview",
    );
    expect(quote).toMatchObject({
      calculatedAmount: 45000,
      basis: {
        operatingRulesVersion: 2,
        cancelledAt: toShopIso(now, "Asia/Seoul"),
        customMaterialOrderedAt: toShopIso(material, "Asia/Seoul"),
        productionStartedAt: toShopIso(start, "Asia/Seoul"),
      },
    });
    const args = { baseRevision: "1", cause: "customer_cancel", decision: "partial", amount: 46000 };
    await expectProblem(await call(`orders/${shop.orderId}/refunds`, args), "validation_failed");
    await expectProblem(
      await call(`orders/${shop.orderId}/refunds`, { ...args, decision: "full", overrideReason: "합성 내부 사유" }),
      "validation_failed",
    );
    const result = await response(
      await call(`orders/${shop.orderId}/refunds`, { ...args, overrideReason: "합성 내부 사유" }),
      201,
      "RefundResult",
    );
    expect(result.refund).toMatchObject({
      amount: 46000,
      calculatedAmount: 45000,
      basis: quote.basis,
      overrideReason: "합성 내부 사유",
    });
    expect(
      (
        await isolated.db.query("SELECT payment_request_id,counted_arrived_amount FROM refunds WHERE id=$1", [
          result.refund.refundId,
        ])
      ).rows[0],
    ).toEqual({ payment_request_id: shop.paymentRequestId, counted_arrived_amount: 50000 });
    expect(
      (await isolated.db.query("SELECT closed_at FROM owner_tasks WHERE id=$1", [pending])).rows[0]?.closed_at,
    ).toEqual(now);
    expect(
      (await isolated.db.query("SELECT closed_at FROM owner_tasks WHERE id=$1", [separate])).rows[0]?.closed_at,
    ).toBeNull();
    const notices = await isolated.db.query("SELECT body FROM notifications WHERE shop_id=$1 AND kind='refund'", [
      shop.shopId,
    ]);
    expect(JSON.stringify(notices.rows)).not.toContain("합성 내부 사유");
    expect(JSON.stringify(logs)).not.toContain("합성 내부 사유");
  });
  it("SPEC-047 #9: 적용된 감액 변경은 차액 계산과 partial만 허용", async () => {
    await paid();
    const change = newUuid(),
      card = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at)
       VALUES($1,$2,$3,$4,$5,'change_request',$6,1,'{}',$7,$7::timestamptz+interval '30 minutes')`,
        [card, shop.shopId, shop.consultationId, shop.customerId, `ck_${card}`, shop.orderId, now],
      );
      await tx.query(
        `INSERT INTO change_requests(id,shop_id,order_id,card_id,base_version,changes,status,amount_delta,decided_at,applied_version,applied_at)
       VALUES($1,$2,$3,$4,1,'{}','applied',-10000,$5,2,$5)`,
        [change, shop.shopId, shop.orderId, card, now],
      );
    });
    await task("change_reduced", shop.orderId, null, change);
    const preview = await response(
      await call(`orders/${shop.orderId}/refund-preview?cause=change_reduced&changeRequestId=${change}`),
      200,
      "RefundPreview",
    );
    expect(preview.calculatedAmount).toBe(10000);
    const input = {
      baseRevision: "1",
      cause: "change_reduced",
      changeRequestId: change,
      decision: "full",
      amount: 10000,
    };
    await expectProblem(await call(`orders/${shop.orderId}/refunds`, input), "validation_failed");
    const result = await response(
      await call(`orders/${shop.orderId}/refunds`, { ...input, decision: "partial" }),
      201,
      "RefundResult",
    );
    expect(result.refund).toMatchObject({ cause: "change_reduced", amount: 10000, decision: "partial" });
  });
  it("0원 결정에서는 안내·보냄 할 일이 없고 장부 이벤트만 남는다", async () => {
    await cancelled();
    await isolated.db.query("UPDATE orders SET cancel_kind='customer' WHERE id=$1", [shop.orderId]);
    await task("customer_cancel");
    const result = await response(
      await call(`orders/${shop.orderId}/refunds`, {
        baseRevision: "1",
        cause: "customer_cancel",
        decision: "none",
        amount: 0,
      }),
      201,
      "RefundResult",
    );
    expect(result.customerNotice).toBe("none");
    expect(await counts()).toEqual({ refunds: 1, send: 0, notices: 0, writes: 1 });
    await expectProblem(
      await call(`refunds/${result.refund.refundId}/sent`, {
        baseRevision: result.refund.revision,
        method: "card_cancel",
      }),
      "invalid_state",
    );
  });
  it("동시 결정/같은 요청 키·다른 키/동시 보냄은 이벤트 하나만", async () => {
    await cancelled();
    expect((await incoming(40000)).status).toBe(200);
    const key = newRequestKey();
    const results = await Promise.all([
      decision(40000, "2", {}, key),
      decision(40000, "2", {}, key),
      decision(40000, "2"),
    ]);
    expect(results.map((r) => r.status).sort()).toContain(201);
    expect(results.every((r) => r.status === 201 || r.status === 409)).toBe(true);
    expect(await counts()).toEqual({ refunds: 1, send: 1, notices: 1, writes: 1 });
    const id = (await isolated.db.query("SELECT id FROM refunds WHERE shop_id=$1", [shop.shopId])).rows[0]?.id;
    const current = await response(await call(`refunds/${id}`), 200, "Refund");
    const input = { baseRevision: current.revision, method: "card_cancel" };
    const sent = await Promise.all([call(`refunds/${id}/sent`, input), call(`refunds/${id}/sent`, input)]);
    const bodies = await Promise.all(sent.map((r) => response(r, 200, "RefundResult")));
    expect(bodies.map((b) => b.outcome).sort()).toEqual(["done", "unchanged"]);
    expect(await counts()).toEqual({ refunds: 1, send: 0, notices: 2, writes: 2 });
  });
  it("동시 추가 입금과 결정은 같은 금액 기준을 두 번 사용하지 않는다", async () => {
    await cancelled();
    expect((await incoming(40000)).status).toBe(200);
    now = new Date(+now + 1000);
    const [d, a] = await Promise.all([decision(), incoming(10000, "2")]);
    expect(a.status).toBe(200);
    if (d.status === 201) {
      const body = await response(d, 201, "RefundResult");
      expect(body.refund.amount).toBe(40000);
      const next = await response(
        await decision(10000, await revision(), { cause: "over_received" }),
        201,
        "RefundResult",
      );
      expect(next.refund.amount).toBe(10000);
    } else {
      await expectProblem(d, "version_conflict");
      await response(await decision(50000, await revision()), 201, "RefundResult");
    }
    expect(
      (await isolated.db.query("SELECT sum(amount)::int AS sum FROM refunds WHERE shop_id=$1", [shop.shopId])).rows[0]
        ?.sum,
    ).toBe(50000);
  });
  it("결제 확인 취소와 환불 결정이 겹쳐도 확인된 원금은 유지", async () => {
    await paid();
    expect((await incoming(10000)).status).toBe(200);
    const [d, v] = await Promise.all([
      decision(10000, "2", { cause: "over_received" }),
      call(`payment-requests/${shop.paymentRequestId}/reconciliation`, {
        baseRevision: "2",
        result: "void",
        voidReason: "합성 취소",
      }),
    ]);
    await response(d, 201, "RefundResult");
    await expectProblem(v, "invalid_state");
    expect(
      (await isolated.db.query("SELECT voided_at FROM payments WHERE order_id=$1", [shop.orderId])).rows[0]?.voided_at,
    ).toBeNull();
  });
  it("API-060/061의 오류·계좌 격리, 보낸 뒤 삭제와 경합", async () => {
    await cancelled();
    expect((await incoming(40000)).status).toBe(200);
    const decided = await response(await decision(), 201, "RefundResult"),
      id = decided.refund.refundId;
    const sent = {
      baseRevision: decided.refund.revision,
      method: "bank_transfer",
      refundAccount: { bankName: "합성은행", accountNumber: "000-111-2222", holderName: "합성 손님" },
    };
    await expectProblem(await call(`refunds/${id}`, undefined, newRequestKey(), { login: false }), "unauthenticated");
    await expectProblem(await call(`refunds/${id}/sent`, sent, newRequestKey(), { login: false }), "unauthenticated");
    await expectProblem(await call(`refunds/${newUuid()}`), "not_found");
    await expectProblem(await call(`refunds/${newUuid()}/sent`, sent), "not_found");
    await expectProblem(await call(`refunds/${id}/sent`, { ...sent, baseRevision: "stale" }), "version_conflict");
    await expectProblem(await call(`refunds/${id}/sent`, { ...sent, refundAccount: null }), "validation_failed");
    await expectProblem(await call(`refunds/${id}/sent`, sent, newRequestKey(), { failLog: true }), "internal");
    expect(await counts()).toEqual({ refunds: 1, send: 1, notices: 1, writes: 1 });
    await response(await call(`refunds/${id}/sent`, sent), 200, "RefundResult");
    await expectProblem(await call(`refunds/${id}`, undefined, newRequestKey(), { failLog: true }), "internal");
    const original = shop;
    shop = await createShop(isolated.db, "다른 합성 가게");
    await expectProblem(await call(`refunds/${id}`), "not_found");
    await expectProblem(await call(`refunds/${id}/sent`, sent), "not_found");
    shop = original;
    const result = (
      await isolated.db.query("SELECT public.finish_settled_order($1,$2,$3) AS finished", [
        shop.shopId,
        shop.orderId,
        now,
      ])
    ).rows[0];
    expect(result?.finished).toBe(true);
    now = new Date(+now + 31 * 86400000);
    const p = roleConnection(isolated.connect(), purgeRole);
    try {
      const [purged, read, again] = await Promise.all([
        p.transaction((tx) =>
          purgeOrder(shopDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), tx), shop.orderId, now),
        ),
        call(`refunds/${id}`),
        call(`refunds/${id}/sent`, sent),
      ]);
      await expectProblem(read, "not_found");
      await expectProblem(again, "not_found");
      // 읽기 요청이 주문을 먼저 잠갔으면 SKIP LOCKED로 다음 실행에 맡긴다.
      if (purged === 0)
        expect(
          await p.transaction((tx) =>
            purgeOrder(shopDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), tx), shop.orderId, now),
          ),
        ).toBe(1);
      else expect(purged).toBe(1);
    } finally {
      await p.close();
    }
    expect(
      (await isolated.db.query("SELECT refund_account_enc,refund_account_last4 FROM refunds WHERE id=$1", [id]))
        .rows[0],
    ).toEqual({ refund_account_enc: null, refund_account_last4: null });
  });
  it("이미 종료 시각이 있는 주문은 정하기를 거절한다", async () => {
    await cancelled();
    await isolated.db.query("UPDATE orders SET cancel_kind='customer',finished_at=$2 WHERE id=$1", [shop.orderId, now]);
    await task("customer_cancel");
    await expectProblem(
      await call(`orders/${shop.orderId}/refunds`, {
        baseRevision: "1",
        cause: "customer_cancel",
        decision: "none",
        amount: 0,
      }),
      "invalid_state",
    );
    expect(await counts()).toEqual({ refunds: 0, send: 0, notices: 0, writes: 0 });
  });
  it("재제작의 낡은 금액은 계산값 미만으로 막고 환불은 원래 주문에 남긴다", async () => {
    await paid();
    const remake = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,version,price_list_id,operating_rules_id,pickup_at,pickup_day,amount,remake_of_order_id,cancelled_at,cancel_kind,cancel_reason)
      SELECT $2,shop_id,'REMAKE1',customer_id,consultation_id,kind,'cancelled',1,price_list_id,operating_rules_id,pickup_at,pickup_day,0,id,$3,'shop','합성 취소 사유' FROM orders WHERE id=$1`,
        [shop.orderId, remake, now],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount)
      SELECT shop_id,$2,1,'remake',price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,0 FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId, remake],
      );
    });
    await task("shop_cancel", remake);
    const preview = await response(
      await call(`orders/${remake}/refund-preview?cause=shop_cancel`),
      200,
      "RefundPreview",
    );
    expect(preview).toMatchObject({ calculatedAmount: 35000, revision: "1" });
    // 향후 차액 결제 확인이 만드는 합성 상태. 재제작의 revision은 바꾸지 않는다.
    await isolated.db.transaction(async (tx) => {
      const card = newUuid(),
        change = newUuid(),
        difference = newUuid();
      await tx.query(
        `INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at)
      VALUES($1,$2,$3,$4,$5,'change_request',$6,1,'{}',$7,$7::timestamptz+interval '30 minutes')`,
        [card, shop.shopId, shop.consultationId, shop.customerId, `ck_${card}`, shop.orderId, now],
      );
      await tx.query(
        `INSERT INTO change_requests(id,shop_id,order_id,card_id,base_version,changes,status,amount_delta,decided_at,applied_version,applied_at)
      VALUES($1,$2,$3,$4,1,'{}','applied',10000,$5,2,$5)`,
        [change, shop.shopId, shop.orderId, card, now],
      );
      await tx.query(
        `INSERT INTO payment_requests(id,shop_id,order_id,kind,change_request_id,event_key,status,amount,needs_amount_confirm,payment_account_id,issued_at,delivered_at,amount_confirmed_at,due_at,due_cap_at,paid_at,arrived_amount,arrived_at)
      VALUES($1,$2,$3,'difference',$4,$5,'paid',10000,true,$6,$7::timestamptz-interval '1 hour',$7,$7,$7::timestamptz+interval '1 hour',$7::timestamptz+interval '1 hour',$7,10000,$7)`,
        [difference, shop.shopId, shop.orderId, change, `pay:${change}:difference`, shop.paymentAccountId, now],
      );
      await tx.query(
        "INSERT INTO payments(shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,10000,$4)",
        [shop.shopId, shop.orderId, difference, now],
      );
      await tx.query("UPDATE orders SET lock_version=lock_version+1 WHERE id=$1", [shop.orderId]);
    });
    expect(
      await response(await call(`orders/${remake}/refund-preview?cause=shop_cancel`), 200, "RefundPreview"),
    ).toMatchObject({
      calculatedAmount: 45000,
      revision: "1",
      order: { orderId: shop.orderId },
      basis: { remakeOrder: { orderId: remake } },
    });
    const input = { baseRevision: "1", cause: "shop_cancel", decision: "full", amount: 35000 };
    const stale = await call(`orders/${remake}/refunds`, input);
    expect(await expectProblem(stale, "validation_failed")).toMatchObject({
      errors: [{ field: "/amount", code: "below_calculated" }],
    });
    const saved = await response(
      await call(`orders/${remake}/refunds`, { ...input, amount: 45000 }),
      201,
      "RefundResult",
    );
    expect(saved.refund).toMatchObject({
      order: { orderId: shop.orderId },
      basis: { remakeOrder: { orderId: remake } },
      amount: 45000,
    });
    expect(
      (await isolated.db.query("SELECT order_id,cancelled_order_id FROM refunds WHERE id=$1", [saved.refund.refundId]))
        .rows[0],
    ).toEqual({ order_id: shop.orderId, cancelled_order_id: remake });
    const root = await call(`orders/${shop.orderId}`);
    expect(root.status).toBe(200);
    expect(await root.json()).toMatchObject({
      refunds: [
        { refundId: saved.refund.refundId, cancelledOrderId: remake, paymentRequestId: null, changeRequestId: null },
      ],
    });
    expect(
      await expectProblem(await call(`orders/${remake}/refunds`, { ...input, amount: 45000 }), "already_decided"),
    ).toMatchObject({ refundId: saved.refund.refundId });
    const invalidTask = await task("over_received", remake, shop.paymentRequestId);
    const tasks = await call("tasks?status=open");
    expect(tasks.status).toBe(200);
    expect(await tasks.json()).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ taskId: invalidTask, refundTarget: null })]),
    });
    now = new Date(+now + 3000);
    const intake = await customerConsume(needJob((await customerSend(`주문 REMAKE1 국민 ${ACCOUNT} MICHAEL`)).job), {
      ...accountProposal(),
      refund_account_patch: { account_number: "[계좌번호1]", bank_name: "국민은행", holder_name: "MICHAEL" },
    });
    expect(intake.replies.join("")).toContain("환불받을 계좌를 받았어요");
    expect((await accountRow(saved.refund.refundId))?.refund_account_last4).toBe("9012");
  });
  it("이전 결제 안내의 환불을 보는 동안 현재 결제 안내의 금액 불일치가 생기면 이전 주문 revision을 막는다", async () => {
    // 0075가 실제 허용하는 superseded 안내의 입금과 0072의 새 안내 불일치가 같은 주문에 겹친다.
    const reissue = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='superseded' WHERE id=$1", [
        shop.paymentRequestId,
        now,
      ]);
      await tx.query(
        `INSERT INTO payment_requests(id,shop_id,order_id,kind,event_key,status,amount,payment_account_id,issued_at,delivered_at,due_at,due_cap_at)
        SELECT $2,shop_id,order_id,'reissue',$3,'open',amount,payment_account_id,issued_at,delivered_at,due_at,due_cap_at FROM payment_requests WHERE id=$1`,
        [shop.paymentRequestId, reissue, `pay:${shop.paymentRequestId}:reissue`],
      );
      await tx.query("INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day FROM orders WHERE id=$1", [
        shop.orderId,
      ]);
      await tx.query(
        "INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status) SELECT shop_id,pickup_day,id,$2,$3,'held' FROM orders WHERE id=$1",
        [shop.orderId, reissue, `hold:${shop.orderId}:${reissue}`],
      );
    });
    expect((await incoming(10000)).status).toBe(200);
    const before = await revision();
    now = new Date(+now + 1000);
    const mismatch = await call(`payment-requests/${reissue}/reconciliation`, {
      baseRevision: "1",
      result: "mismatch",
      mismatchAmount: 40000,
    });
    expect(mismatch.status, await mismatch.clone().text()).toBe(200);
    await expectProblem(await decision(10000, before, { cause: "over_received" }), "version_conflict");
  });
  it("공개 역할/정기 삭제 역할은 제한 함수 실행 불가, runtime은 계좌 컬럼 직접 조회 불가", async () => {
    const checks = (
      await isolated.db.query(
        `SELECT
      has_function_privilege($1,'public.read_order_refund_account(uuid,uuid)','EXECUTE') AS account_allowed,
      has_column_privilege($1,'refunds','refund_account_enc','SELECT') AS direct_account,
      has_table_privilege($1,'refunds','INSERT') AS direct_insert,
      has_function_privilege($2,'public.decide_order_refund(uuid,uuid,uuid,uuid,uuid,uuid,text,text,integer,integer,jsonb,text,integer,integer,timestamptz)','EXECUTE') AS purge_decide,
      EXISTS(SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
        WHERE p.proname IN ('decide_order_refund','mark_order_refund_sent','read_order_refund','read_order_refund_account') AND a.grantee=0 AND a.privilege_type='EXECUTE') AS public_exec
      `,
        [role, purgeRole],
      )
    ).rows[0];
    expect(checks).toEqual({
      account_allowed: true,
      direct_account: false,
      direct_insert: false,
      purge_decide: false,
      public_exec: false,
    });
  });
  it("계산 근거에 허용되지 않는 필드와 다른 가게 관계를 제한 함수가 거절한다", async () => {
    await cancelled();
    expect((await incoming(40000)).status).toBe(200);
    const preview = await response(
      await call(
        `orders/${shop.orderId}/refund-preview?cause=paid_after_cancel&paymentRequestId=${shop.paymentRequestId}`,
      ),
      200,
      "RefundPreview",
    );
    const pending = (
      await isolated.db.query<{ id: string }>(
        "SELECT id FROM owner_tasks WHERE shop_id=$1 AND kind='refund_decision'",
        [shop.shopId],
      )
    ).rows[0];
    if (!pending) throw new Error("합성 환불 결정 업무 없음");
    const other = await createShop(isolated.db, "다른 합성 가게");
    const db = connect();
    try {
      const sql =
        "SELECT public.decide_order_refund($1,$2,$3,$4,$5,NULL,'paid_after_cancel','full',40000,40000,$6::jsonb,NULL,2,40000,$7) AS id";
      const basis = { ...(preview.basis as Record<string, unknown>), unexpectedField: "합성 비공개 값" };
      expect(
        (
          await db.query(sql, [
            shop.shopId,
            shop.orderId,
            shop.orderId,
            pending.id,
            shop.paymentRequestId,
            JSON.stringify(basis),
            now,
          ])
        ).rows,
      ).toEqual([{ id: null }]);
      expect(
        (
          await db.query(sql, [
            shop.shopId,
            other.orderId,
            other.orderId,
            pending.id,
            shop.paymentRequestId,
            JSON.stringify(preview.basis),
            now,
          ])
        ).rows,
      ).toEqual([{ id: null }]);
    } finally {
      await db.close();
    }
    expect(await counts()).toEqual({ refunds: 0, send: 0, notices: 0, writes: 0 });
  });
  it("장부 연결 없는 가게의 환불에는 외부 장부 작업이 생기지 않는다", async () => {
    await isolated.db.query("DELETE FROM ledger_links WHERE shop_id=$1", [shop.shopId]);
    await cancelled();
    expect((await incoming(40000)).status).toBe(200);
    const result = await response(await decision(), 201, "RefundResult");
    await response(
      await call(`refunds/${result.refund.refundId}/sent`, {
        baseRevision: result.refund.revision,
        method: "card_cancel",
      }),
      200,
      "RefundResult",
    );
    await jobs("refund_send_realert", new Date(+now + 86400000));
    expect(await counts()).toEqual({ refunds: 1, send: 0, notices: 2, writes: 0 });
    expect(
      (
        await isolated.db.query(
          "SELECT count(*)::int AS n FROM owner_alerts a JOIN owner_tasks t ON t.id=a.owner_task_id WHERE a.shop_id=$1 AND t.kind='refund_send' AND a.kind='task_realert'",
          [shop.shopId],
        )
      ).rows[0]?.n,
    ).toBe(0);
  });
  it("동일 결제 안내의 두 번째 입금은 새 몫만 결정하며 셈한 합계를 각각 남긴다", async () => {
    await cancelled();
    expect((await incoming(40000)).status).toBe(200);
    await response(await decision(), 201, "RefundResult");
    now = new Date(+now + 1000);
    expect((await incoming(10000, "2")).status).toBe(200);
    const next = await response(
      await decision(10000, await revision(), { cause: "over_received" }),
      201,
      "RefundResult",
    );
    expect(next.refund.calculatedAmount).toBe(10000);
    await expectProblem(await decision(10000, await revision(), { cause: "over_received" }), "already_decided");
    expect(
      (
        await isolated.db.query(
          "SELECT amount,counted_arrived_amount FROM refunds WHERE shop_id=$1 ORDER BY counted_arrived_amount",
          [shop.shopId],
        )
      ).rows,
    ).toEqual([
      { amount: 40000, counted_arrived_amount: 40000 },
      { amount: 10000, counted_arrived_amount: 50000 },
    ]);
  });
  const ACCOUNT = "123456789012";
  const NEW_ACCOUNT = "123456789013";
  const accountProposal = (placeholder = "[계좌번호1]"): AiTurnOutput => ({
    reply: "환불을 보냈어요.",
    refund_account_patch: { account_number: placeholder, bank_name: "국민은행", holder_name: "합성 손님" },
  });

  async function customerSend(
    utterance: string,
    options: { user?: string; invalidKey?: boolean; invalidPayload?: boolean; failDb?: boolean } = {},
  ) {
    await linkTestChannel(isolated.db, shop.channelId);
    const queued: KakaoCallbackJob[] = [];
    const key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    const response = await createApp({
      connect: options.failDb
        ? () => {
            throw new Error("synthetic connect failure");
          }
        : connect,
      services: {
        now: () => now,
        fieldCrypto: fc,
        kakaoCallbackQueue: {
          send: async (job) => {
            queued.push(job);
          },
        },
      },
      logSink: (line) => logs.push(line),
    }).request(
      "/api/kakao/skills/message",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Siljang-Skill-Key": options.invalidKey ? "invalid" : key },
        body: JSON.stringify(
          options.invalidPayload
            ? { bot: { id: shop.botId } }
            : {
                bot: { id: shop.botId },
                userRequest: {
                  utterance,
                  callbackUrl: "https://bot-api.kakao.com/v1/callback/synthetic_refund_account",
                  block: { id: "input" },
                  user: { id: options.user ?? shop.userKey, type: "botUserKey" },
                },
                action: { id: "input" },
              },
        ),
      },
      testEnv(),
    );
    return { response, job: queued[0] };
  }
  function needJob(job: KakaoCallbackJob | undefined) {
    if (job === undefined) throw new Error("합성 콜백 작업 없음");
    return job;
  }
  async function customerConsume(
    job: KakaoCallbackJob,
    output = accountProposal(),
    beforeReply?: () => Promise<void>,
    allowRetry = false,
  ) {
    const modelInputs: string[] = [],
      replies: string[] = [];
    const aiModel: AiModel = {
      provider: "anthropic",
      model: "claude-haiku-5-5",
      async call(input) {
        modelInputs.push(JSON.stringify(input.messages));
        const aiCallId = await recordAiCall(input.db, {
          consultationId: input.consultationId,
          traceId: input.traceId,
          attempt: input.attempt,
          provider: "anthropic",
          model: "claude-haiku-5-5",
          promptVersion: input.promptVersion,
          reasoning: {},
          sentAt: now,
          firstTokenMs: 0,
          totalMs: 1,
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          cost: { usd: "0.00", krw: "0.00", basis: "synthetic" },
          result: "success",
          stopReason: null,
          errorKind: null,
          fallbackReason: null,
        });
        await beforeReply?.();
        return { ok: true, aiCallId, output };
      },
    };
    const result = await consumeKakaoCallback(job, testEnv(), {
      connect,
      now: () => new Date(+now + 1000),
      services: { aiModel, fieldCrypto: fc },
      fetch: async (_url, init) => {
        replies.push(String(init?.body));
        return Response.json({ status: "SUCCESS" });
      },
      logSink: (line) => logs.push(line),
    });
    if (!allowRetry) expect(result).toBe("done");
    return { modelInputs, replies, result };
  }
  async function refundNotice(refundId: string) {
    const notice = (
      await isolated.db.query<{ id: string }>("SELECT id FROM notifications WHERE shop_id=$1 AND event_key=$2", [
        shop.shopId,
        `notice:${refundId}:refund`,
      ])
    ).rows[0];
    if (!notice) throw new Error("환불 안내 없음");
    await linkTestChannel(isolated.db, shop.channelId);
    const key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    const res = await createApp({
      connect,
      services: { now: () => now, fieldCrypto: fc },
      logSink: (line) => logs.push(line),
    }).request(
      "/api/kakao/skills/event",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Siljang-Skill-Key": key },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "",
            params: { noticeKey: notice.id },
            user: { id: shop.userKey, type: "botUserKey" },
          },
          action: { id: "notice", params: {} },
        }),
      },
      testEnv(),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("Siljang-Outcome")).toBe("notice_shown");
    const body = await res.json();
    expectSchema("SkillTemplateResponse", body);
    return JSON.stringify(body);
  }
  async function makeRefund() {
    await cancelled();
    expect((await incoming(40000)).status).toBe(200);
    const result = await response(await decision(), 201, "RefundResult");
    now = new Date(+now + 3000);
    return result.refund;
  }
  async function accountRow(id: string) {
    return (
      await isolated.db.query<{
        refund_account_enc: string | null;
        refund_account_last4: string | null;
        refund_account_received_at: Date | null;
        revision: string;
        sent_at: Date | null;
      }>(
        "SELECT refund_account_enc,refund_account_last4,refund_account_received_at,xmin::text AS revision,sent_at FROM refunds WHERE id=$1",
        [id],
      )
    ).rows[0];
  }
  it("TASK-125 API-070 401·422·default는 계약 오류이며 수신·AI 작업 없음", async () => {
    await expectProblem((await customerSend("합성", { invalidKey: true })).response, "skill_key_invalid");
    await expectProblem((await customerSend("합성", { invalidPayload: true })).response, "validation_failed");
    await expectProblem((await customerSend("합성", { failDb: true })).response, "internal");
    expect(
      (await isolated.db.query("SELECT id FROM messages WHERE shop_id=$1 AND id<>$2", [shop.shopId, shop.messageId]))
        .rowCount,
    ).toBe(0);
  });

  it("TASK-125 옛 상담에서 정한 계좌 환불을 새 상담에서 받고 사장님·운영자 조회 및 정기 삭제로 확인", async () => {
    const f = await makeRefund();
    expect(await refundNotice(f.refundId)).toContain("은행, 계좌번호, 예금주를 한 번에");
    await isolated.db.query("UPDATE consultations SET status='ended',ended_at=$2 WHERE id=$1", [
      shop.consultationId,
      now,
    ]);
    const newConsultation = newUuid();
    await isolated.db.query(
      "INSERT INTO consultations(id,shop_id,customer_id,ai_disclosed_at,ai_disclosed_policy_version,opened_at,last_customer_message_at) VALUES($1,$2,$3,$4,1,$4,$4)",
      [newConsultation, shop.shopId, shop.customerId, now],
    );
    now = new Date(+now + 3000);
    const text = `국민 ${ACCOUNT} 합성손님`;
    const inbound = await customerSend(text);
    expect(inbound.response.status).toBe(200);
    expectSchema("SkillResponse", await inbound.response.json());
    expect(inbound.response.headers.get("Siljang-Outcome")).toBe("callback_pending");
    const receivedAt = now;
    const result = await customerConsume(needJob(inbound.job));
    expect(result.modelInputs.join("")).toContain("[계좌번호1]");
    expect(result.modelInputs.join("")).not.toContain(ACCOUNT);
    expect(result.replies.join("")).toContain("환불받을 계좌를 받았어요");
    expect(result.replies.join("")).not.toMatch(/9012|환불을 보냈어요|은행, 계좌번호, 예금주를 한 번에/);
    const afterNotice = await refundNotice(f.refundId);
    expect(afterNotice).toContain("환불 금액은");
    expect(afterNotice).not.toMatch(/9012|은행, 계좌번호, 예금주를 한 번에/);
    const stored = await accountRow(f.refundId);
    expect(stored).toMatchObject({
      refund_account_last4: "9012",
      refund_account_received_at: receivedAt,
      sent_at: null,
    });
    expect(stored?.revision).not.toBe(f.revision);
    const duplicate = await customerSend(text);
    expect(duplicate.response.headers.get("Siljang-Outcome")).toBe("duplicate");
    expect(await duplicate.response.json()).toEqual({ version: "2.0", template: { outputs: [] } });
    expect(duplicate.job).toBeUndefined();
    expect(await accountRow(f.refundId)).toEqual(stored);
    const replay = await customerConsume(needJob(inbound.job));
    expect(replay.modelInputs).toEqual([]);
    expect(await accountRow(f.refundId)).toEqual(stored);

    // 소유자 화면만 원래 값을 반환하고, 운영자는 사유를 적고 열어야 한다.
    const account = { bankName: "국민은행", accountNumber: ACCOUNT, holderName: "합성 손님" };
    const read = await response(await call(`refunds/${f.refundId}`), 200, "Refund");
    expect(read.refundAccount).toEqual(account);
    const operator = await seedOperatorSession(isolated.db, now);
    const original = await createApp({
      connect,
      services: { now: () => now, fieldCrypto: fc },
      logSink: (line) => logs.push(line),
    }).request(
      `https://siljang.example/api/operator/shops/${shop.shopId}/originals`,
      {
        method: "POST",
        headers: {
          cookie: operator.cookie,
          origin: "https://siljang.example",
          "Content-Type": "application/json",
          "Idempotency-Key": newRequestKey(),
          "CF-Connecting-IP": "203.0.113.24",
        },
        body: JSON.stringify({ targetKind: "refund_account", targetId: f.refundId, reason: "합성 환불 계좌 확인" }),
      },
      testEnv(),
    );
    expect(original.status).toBe(200);
    const originalBody = await original.json();
    expectSchema("OriginalValue", originalBody);
    expect(originalBody).toMatchObject({ refundAccount: account });
    expect(
      (
        await isolated.db.query(
          "SELECT id FROM access_logs WHERE shop_id=$1 AND api_id='API-077' AND action='open_original' AND target_id=$2",
          [shop.shopId, f.refundId],
        )
      ).rowCount,
    ).toBe(1);

    await expectProblem(
      await call(`refunds/${f.refundId}/sent`, { baseRevision: f.revision, method: "bank_transfer" }),
      "version_conflict",
    );
    const sent = await response(
      await call(`refunds/${f.refundId}/sent`, { baseRevision: read.revision, method: "bank_transfer" }),
      200,
      "RefundResult",
    );
    expect(sent.refund.refundAccount).toBeNull();
    expect(await counts()).toEqual({ refunds: 1, send: 0, notices: 2, writes: 2 });
    const forbidden = await isolated.db.query(
      "SELECT body_masked AS value FROM messages WHERE shop_id=$1 UNION ALL SELECT body FROM notifications WHERE shop_id=$1 UNION ALL SELECT detail::text FROM owner_tasks WHERE shop_id=$1 UNION ALL SELECT to_jsonb(k)::text FROM request_keys k WHERE actor_id IN ($2,$3) UNION ALL SELECT to_jsonb(w)::text FROM ledger_writes w WHERE shop_id=$1 UNION ALL SELECT to_jsonb(a)::text FROM access_logs a WHERE shop_id=$1",
      [shop.shopId, shop.ownerId, operator.operatorId],
    );
    expect(JSON.stringify(forbidden.rows)).not.toContain(ACCOUNT);
    expect(logs.join("")).not.toContain(ACCOUNT);
    // 송금 표시 이후 환불 원래 값·수신 시각을 삭제하며 늦은 답과 경합해도 새 계좌는 생기지 않는다.
    await isolated.db.query("UPDATE orders SET finished_at=$2 WHERE id=$1", [shop.orderId, now]);
    now = new Date(+now + 31 * 86400000);
    const purgeDb = roleConnection(isolated.connect(), purgeRole);
    try {
      const late = await customerSend(`환불 계좌 국민 ${NEW_ACCOUNT} 합성손님`);
      const [purged, lateResult] = await Promise.all([
        purgeDb.transaction((tx) =>
          purgeOrder(shopDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), tx), shop.orderId, now),
        ),
        customerConsume(needJob(late.job), accountProposal("[계좌번호2]")),
      ]);
      if (purged === 0)
        expect(
          await purgeDb.transaction((tx) =>
            purgeOrder(shopDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), tx), shop.orderId, now),
          ),
        ).toBe(1);
      expect(lateResult.replies.join("")).toContain("환불받을 계좌를 남길 환불이 없어요");
    } finally {
      await purgeDb.close();
    }
    expect(await accountRow(f.refundId)).toMatchObject({
      refund_account_enc: null,
      refund_account_last4: null,
      refund_account_received_at: null,
    });
  });

  it("TASK-125 같은 원주문의 여러 환불은 함께 받고, 역순 콜백에서 최신 수신 시각만 보존", async () => {
    const first = await makeRefund();
    expect((await incoming(10000, "2")).status).toBe(200);
    const second = (
      await response(await decision(10000, await revision(), { cause: "over_received" }), 201, "RefundResult")
    ).refund;
    now = new Date(+now + 3000);
    const old = needJob((await customerSend(`국민 ${ACCOUNT} 합성손님`)).job);
    now = new Date(+now + 3000);
    const recentAt = now;
    const recent = needJob((await customerSend(`국민 ${NEW_ACCOUNT} 합성손님`)).job);
    let enter!: () => void, resume!: () => void;
    const started = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const released = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const laterPending = customerConsume(recent, accountProposal("[계좌번호2]"), async () => {
      enter();
      await released;
    });
    await started;
    try {
      const parallel = await customerConsume(old, accountProposal(), undefined, true);
      expect(parallel.result).toBe("retry");
      expect(parallel.modelInputs).toEqual([]);
    } finally {
      resume();
    }
    const later = await laterPending;
    expect(later.replies.join("")).toContain("환불받을 계좌를 받았어요");
    const snapshot = [await accountRow(first.refundId), await accountRow(second.refundId)];
    for (const row of snapshot)
      expect(row).toMatchObject({ refund_account_last4: "9013", refund_account_received_at: recentAt });
    const earlier = await customerConsume(old);
    expect(earlier.replies.join("")).toContain("이미 최근에 알려 주신");
    expect([await accountRow(first.refundId), await accountRow(second.refundId)]).toEqual(snapshot);
    // 최신 정정은 두 건의 revision을 바꾼다.
    now = new Date(+now + 3000);
    const corrected = needJob((await customerSend(`국민 ${ACCOUNT} 합성손님`)).job);
    await customerConsume(corrected);
    for (const id of [first.refundId, second.refundId])
      expect(await accountRow(id)).toMatchObject({ refund_account_last4: "9012", refund_account_received_at: now });
    const sameTime = needJob((await customerSend(`국민 ${NEW_ACCOUNT} 합성손님`)).job);
    const same = await customerConsume(sameTime, accountProposal("[계좌번호2]"));
    expect(same.replies.join("")).toContain("이미 최근에 알려 주신");
    for (const id of [first.refundId, second.refundId])
      expect(await accountRow(id)).toMatchObject({ refund_account_last4: "9012", refund_account_received_at: now });
  });

  it("TASK-125 AI가 계좌 제안을 만드는 동안 사장님이 먼저 보냄을 표시하면 계좌를 바꾸지 않음", async () => {
    const f = await makeRefund();
    const queued = needJob((await customerSend(`국민 ${ACCOUNT} 합성손님`)).job);
    let enter!: () => void, resume!: () => void;
    const started = new Promise<void>((resolve) => {
      enter = resolve;
    });
    const released = new Promise<void>((resolve) => {
      resume = resolve;
    });
    const consuming = customerConsume(queued, accountProposal(), async () => {
      enter();
      await released;
    });
    await started;
    try {
      await response(
        await call(`refunds/${f.refundId}/sent`, {
          baseRevision: f.revision,
          method: "bank_transfer",
          refundAccount: { bankName: "합성은행", accountNumber: NEW_ACCOUNT, holderName: "합성 손님" },
        }),
        200,
        "RefundResult",
      );
    } finally {
      resume();
    }
    expect((await consuming).replies.join("")).toContain("환불받을 계좌를 남길 환불이 없어요");
    expect(await accountRow(f.refundId)).toMatchObject({
      refund_account_last4: "9013",
      refund_account_received_at: null,
      sent_at: expect.any(Date),
    });
  });

  it("TASK-125 환불 대기 중 일반 은행 위치 문의와 카드 결제 진술은 계좌 입력으로 분류하지 않는다", () => {
    expect(refundAccountAttempt("국민은행 근처에 주차장이 있나요?", true)).toBe(false);
    expect(refundAccountAttempt("카드로 결제했어요", true)).toBe(false);
    expect(refundAccountAttempt("국민은행", true)).toBe(true);
    expect(refundAccountAttempt("국민 12345678 합성손님", true)).toBe(true);
    expect(refundAccountAttempt("국민 [계좌번호1] 합성손님", false)).toBe(false);
    expect(refundAccountAttempt("환불 계좌 국민 [계좌번호1] 합성손님", false)).toBe(true);
    expect(refundAccountAttempt("계좌로 35,000원 입금했어요", true)).toBe(false);
    expect(refundAccountAttempt("국민 [계좌번호1]에서 송금할게요", true)).toBe(false);
    expect(refundAccountAttempt("국민 [계좌번호1]에서 결제했어요", true)).toBe(false);
    expect(refundAccountAttempt("국민 [계좌번호1]에서 입금할게요", true)).toBe(false);
    expect(refundAccountAttempt("국민 [계좌번호1]에서 결제 완료", true)).toBe(false);
    expect(refundAccountAttempt("국민 [계좌번호1]에서 송금하겠습니다", true)).toBe(false);
    expect(refundAccountAttempt("국민 [계좌번호1]에서 입금해 드렸어요", true)).toBe(false);
    expect(refundAccountAttempt("국민 [계좌번호1]에서 입금해 드릴게요", true)).toBe(false);
    expect(refundAccountAttempt("환불 계좌 국민 [계좌번호1]로 입금해 주세요", true)).toBe(true);
  });
  it.each(["입금해 주세요", "송금해 주세요", "입금 부탁드려요", "입금해주시면 돼요", "입금해줘"])(
    "TASK-125 가게에 해 달라는 %s: 환불 대기 중에만 계좌 입력으로 분류한다",
    (request) => {
      const text = `국민 [계좌번호1] 합성손님, 여기로 ${request}`;
      expect(refundAccountAttempt(text, true)).toBe(true);
      expect(refundAccountAttempt(text, false)).toBe(false);
    },
  );
  it.each(["", "메모 654321, 참고 REFERENCE, "])(
    "TASK-125 대기 환불 하나에서 영문 예금주와 일치하지 않는 번호 후보를 무시한다(%s)",
    async (prefix) => {
      const f = await makeRefund();
      const result = await customerConsume(needJob((await customerSend(`${prefix}국민 ${ACCOUNT} MICHAEL`)).job), {
        ...accountProposal(),
        refund_account_patch: { account_number: "[계좌번호1]", bank_name: "국민은행", holder_name: "MICHAEL" },
      });
      expect(result.replies.join("")).toContain("환불받을 계좌를 받았어요");
      expect((await accountRow(f.refundId))?.refund_account_last4).toBe("9012");
      expect(
        (await isolated.db.query("SELECT refund_holder_name FROM refunds WHERE id=$1", [f.refundId])).rows[0]
          ?.refund_holder_name,
      ).toBe("MICHAEL");
    },
  );
  it("TASK-125 지금 글의 실제 계좌 한 개와 은행·예금주가 없으면 재질문하고 과거·직접 친 표시자는 사용하지 않는다", async () => {
    const f = await makeRefund();
    const cases: readonly [string, AiTurnOutput][] = [
      [
        `국민은행 ${ACCOUNT}`,
        {
          ...accountProposal(),
          refund_account_patch: { account_number: "[계좌번호1]", bank_name: "국민은행", holder_name: "국민" },
        },
      ],
      ["국민은행 [계좌번호1] 합성손님", accountProposal()],
      [`국민 ${NEW_ACCOUNT} 합성손님`, accountProposal()],
      [`국민 ${ACCOUNT} / ${NEW_ACCOUNT} 합성손님`, accountProposal()],
      ["국민 123456789 합성손님", accountProposal()],
      ["국민 010-0000-1234 합성손님", accountProposal()],
      ["국민 4111-1111-1111-1111 합성손님", accountProposal()],
      ["국민 900101-1234567 합성손님", accountProposal()],
      [
        `국민 ${ACCOUNT} 합성손님`,
        {
          ...accountProposal(),
          refund_account_patch: { account_number: ACCOUNT, bank_name: "국민은행", holder_name: "합성손님" },
        },
      ],
      [
        `국민 ${ACCOUNT} 합성손님`,
        {
          ...accountProposal(),
          refund_account_patch: { account_number: "[계좌번호1]", bank_name: "다른은행", holder_name: "합성손님" },
        },
      ],
    ];
    for (const [index, [message, output]] of cases.entries()) {
      now = new Date(+now + 3000);
      const request = await customerSend(message);
      const job = needJob(request.job);
      const result = await customerConsume(job, output);
      expect(result.replies.join(""), `case ${index + 1}`).toContain("은행, 계좌번호, 예금주를 한 번에 적어 주세요");
      expect(
        (
          await isolated.db.query(
            "SELECT body_masked FROM messages WHERE shop_id=$1 AND trace_id=$2 AND author='system'",
            [shop.shopId, `consultation:${job.messageId}`],
          )
        ).rows[0]?.body_masked,
      ).toBe("은행, 계좌번호, 예금주를 한 번에 적어 주세요.");
      expect(result.replies.join("")).not.toMatch(/9012|9013|환불을 보냈어요/);
      expect((await accountRow(f.refundId))?.refund_account_enc).toBeNull();
      expect(result.modelInputs.join("")).not.toContain(ACCOUNT);
    }
    now = new Date(+now + 3000);
    const card = await customerConsume(needJob((await customerSend("카드로 결제했어요")).job), {
      reply: "사장님께 확인해 주세요.",
    });
    expect(card.replies.join("")).not.toContain("은행, 계좌번호, 예금주를 한 번에");
    expect((await accountRow(f.refundId))?.refund_account_enc).toBeNull();
  });

  it("TASK-125 다른 손님은 대기 환불 문맥도 볼 수 없고 명시하지 않은 대상에 저장하지 않는다", async () => {
    const f = await makeRefund();
    const otherUser = newUuid(),
      otherCustomer = newUuid(),
      otherConsultation = newUuid();
    await isolated.db.query("INSERT INTO customers(id,shop_id,kakao_channel_id,kakao_user_key) VALUES($1,$2,$3,$4)", [
      otherCustomer,
      shop.shopId,
      shop.channelId,
      otherUser,
    ]);
    await isolated.db.query(
      "INSERT INTO consultations(id,shop_id,customer_id,ai_disclosed_at,ai_disclosed_policy_version,opened_at,last_customer_message_at) VALUES($1,$2,$3,$4,1,$4,$4)",
      [otherConsultation, shop.shopId, otherCustomer, now],
    );
    const bare = await customerSend(ACCOUNT, { user: otherUser });
    const bareJob = needJob(bare.job);
    expect(
      (await isolated.db.query("SELECT body_masked FROM messages WHERE id=$1", [bareJob.messageId])).rows[0]
        ?.body_masked,
    ).toBe("[긴숫자1]");
    const response = await customerConsume(bareJob, { reply: "사장님께 확인해 주세요." });
    expect(response.modelInputs.join("")).not.toContain("[계좌번호1]");
    const orderNo = (
      await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId])
    ).rows[0]?.order_no;
    now = new Date(+now + 3000);
    const explicit = await customerConsume(
      needJob((await customerSend(`주문 ${orderNo} 환불 계좌 국민 ${ACCOUNT} 합성손님`, { user: otherUser })).job),
    );
    expect(explicit.replies.join("")).toContain("환불받을 계좌를 남길 환불이 없어요");
    now = new Date(+now + 3000);
    const wrong = await customerConsume(
      needJob((await customerSend(`주문번호: NONE1234 국민 ${ACCOUNT} MICHAEL`)).job),
      {
        ...accountProposal(),
        refund_account_patch: { account_number: "[계좌번호1]", bank_name: "국민은행", holder_name: "MICHAEL" },
      },
    );
    expect(wrong.replies.join("")).toContain("환불받을 계좌를 남길 환불이 없어요");
    expect((await accountRow(f.refundId))?.refund_account_enc).toBeNull();
    const otherShop = await createShop(isolated.db, "합성 다른 가게");
    const otherOrderNo = (
      await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [otherShop.orderId])
    ).rows[0]?.order_no;
    const otherRefund = newUuid();
    await isolated.db.query(
      "INSERT INTO refunds(id,shop_id,order_id,cause,cancelled_order_id,event_key,decision,amount,calculated_amount,calc_basis,decided_at) VALUES($1,$2,$3,'customer_cancel',$3,$4,'partial',10000,10000,'{}',$5)",
      [otherRefund, otherShop.shopId, otherShop.orderId, `refund:${otherShop.orderId}:customer_cancel`, now],
    );
    now = new Date(+now + 3000);
    const crossShop = await customerConsume(
      needJob((await customerSend(`주문번호 ${otherOrderNo} 국민 ${ACCOUNT} 합성손님`)).job),
    );
    const lastReply = (body: string) => JSON.parse(body).template.outputs.at(-1);
    expect(lastReply(crossShop.replies.join(""))).toEqual(lastReply(wrong.replies.join("")));
    expect((await accountRow(otherRefund))?.refund_account_enc).toBeNull();
  });

  it("TASK-125 원래 주문이 두 개면 주문번호를 확인하고 명시된 주문에만 계좌를 남김", async () => {
    const f = await makeRefund();
    const draft = newUuid(),
      quote = newUuid(),
      order = newUuid(),
      refund = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO order_drafts(id,shop_id,consultation_id,status,revision,price_list_id,pickup_day,pickup_time,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,customer_name,customer_phone,order_kind)
         SELECT $2,shop_id,consultation_id,status,revision,price_list_id,pickup_day,pickup_time,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,customer_name,customer_phone,order_kind FROM order_drafts WHERE id=$1`,
        [shop.draftId, draft],
      );
      await tx.query(
        `INSERT INTO quotes(id,shop_id,draft_id,draft_revision,price_list_id,operating_rules_id,order_kind,display_kind,amount,basis,valid_until)
         SELECT $3,shop_id,$2,draft_revision,price_list_id,operating_rules_id,order_kind,display_kind,amount,basis,valid_until FROM quotes WHERE id=$1`,
        [shop.quoteId, draft, quote],
      );
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,draft_id,kind,status,version,price_list_id,operating_rules_id,details_confirmed_at,terms_consented_at,pickup_at,pickup_day,amount,cancelled_at,cancel_kind)
         SELECT $3,shop_id,'SECOND12',customer_id,consultation_id,$2,kind,status,version,price_list_id,operating_rules_id,details_confirmed_at,terms_consented_at,pickup_at,pickup_day,amount,cancelled_at,cancel_kind FROM orders WHERE id=$1`,
        [shop.orderId, draft, order],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,quote_id,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,customer_name,customer_phone,amount)
         SELECT shop_id,$2,version,source,$3,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,customer_name,customer_phone,amount FROM order_details WHERE order_id=$1`,
        [shop.orderId, order, quote],
      );
      await tx.query(
        "INSERT INTO refunds(id,shop_id,order_id,cause,cancelled_order_id,event_key,decision,amount,calculated_amount,calc_basis,decided_at) VALUES($1,$2,$3,'customer_cancel',$3,$4,'partial',10000,10000,'{}',$5)",
        [refund, shop.shopId, order, `refund:${order}:customer_cancel`, now],
      );
    });
    now = new Date(+now + 3000);
    const englishHolder = {
      ...accountProposal(),
      refund_account_patch: { account_number: "[계좌번호1]", bank_name: "국민은행", holder_name: "MICHAEL" },
    };
    const unresolved = await customerConsume(
      needJob((await customerSend(`국민 ${ACCOUNT} MICHAEL`)).job),
      englishHolder,
    );
    expect(unresolved.replies.join("")).toContain("어느 주문의 환불인가요");
    expect((await accountRow(f.refundId))?.refund_account_enc).toBeNull();
    expect((await accountRow(refund))?.refund_account_enc).toBeNull();
    const firstNumber = (
      await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId])
    ).rows[0]?.order_no;
    now = new Date(+now + 3000);
    const ambiguous = await customerConsume(
      needJob((await customerSend(`${firstNumber}, SECOND12 국민 ${ACCOUNT} MICHAEL`)).job),
      englishHolder,
    );
    expect(ambiguous.replies.join("")).toContain("어느 주문의 환불인가요");
    expect((await accountRow(f.refundId))?.refund_account_enc).toBeNull();
    expect((await accountRow(refund))?.refund_account_enc).toBeNull();
    now = new Date(+now + 3000);
    const resolved = await customerConsume(
      needJob((await customerSend(`second12 국민 ${ACCOUNT} MICHAEL`)).job),
      englishHolder,
    );
    expect(resolved.replies.join("")).toContain("환불받을 계좌를 받았어요");
    expect((await accountRow(f.refundId))?.refund_account_enc).toBeNull();
    expect((await accountRow(refund))?.refund_account_last4).toBe("9012");
  });

  it("TASK-125 공개 역할·삭제 역할에는 쓰기 함수 실행권한이 없고 runtime에는 계좌/수신 시각 열 권한 없음", async () => {
    const oldDb = await isolatedTestDb({ lastMigration: 79 });
    const rollback = new Error("rollback synthetic roles");
    try {
      await expect(
        oldDb.db.transaction(async (tx) => {
          await tx.query(`DO $$ DECLARE role_name text; BEGIN
          FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role','siljang_runtime','siljang_purge'] LOOP
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN EXECUTE format('CREATE ROLE %I',role_name); END IF;
          END LOOP;
        END $$;
        ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC,anon,authenticated,service_role,siljang_runtime,siljang_purge;`);
          const oldDef = (
            await tx.query<{ def: string }>(
              "SELECT pg_get_functiondef('public.decide_order_refund(uuid,uuid,uuid,uuid,uuid,uuid,text,text,integer,integer,jsonb,text,integer,integer,timestamptz)'::regprocedure) AS def",
            )
          ).rows[0]?.def;
          await tx.query(
            readFileSync(new URL("../../../db/migrations/0080_customer_refund_account.sql", import.meta.url), "utf8"),
          );
          const newDef = (
            await tx.query<{ def: string }>(
              "SELECT pg_get_functiondef('public.decide_order_refund(uuid,uuid,uuid,uuid,uuid,uuid,text,text,integer,integer,jsonb,text,integer,integer,timestamptz)'::regprocedure) AS def",
            )
          ).rows[0]?.def;
          expect(newDef).toBe(
            oldDef?.replace(
              "가게 계좌에서 반환하거나 카드 결제를 취소해 드려요.",
              "가게 계좌에서 반환하거나 카드 결제를 취소해 드려요. 계좌로 환불받으시려면 은행, 계좌번호, 예금주를 한 번에 적어 주세요. 카드로 결제하셨다면 계좌는 적지 않으셔도 돼요.",
            ),
          );
          const fn = "public.save_customer_refund_account(uuid,uuid,uuid,uuid,uuid,text,text,text,text,text)";
          expect(
            (await tx.query("SELECT prosecdef,proconfig FROM pg_proc WHERE oid=$1::regprocedure", [fn])).rows[0],
          ).toEqual({ prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"] });
          for (const name of ["anon", "authenticated", "service_role", "siljang_runtime", "siljang_purge"]) {
            expect(
              (await tx.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [name, fn])).rows[0]
                ?.allowed,
            ).toBe(name === "siljang_runtime");
          }
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    } finally {
      await oldDb.close();
    }
    expect(
      (
        await isolated.db.query(
          "SELECT has_column_privilege($1,'refunds','refund_account_enc','SELECT') AS enc, has_column_privilege($1,'refunds','refund_account_received_at','SELECT') AS seen, has_column_privilege($1,'refunds','refund_account_received_at','UPDATE') AS changed, has_function_privilege($1,'public.save_customer_refund_account(uuid,uuid,uuid,uuid,uuid,text,text,text,text,text)','EXECUTE') AS allowed",
          [role],
        )
      ).rows[0],
    ).toEqual({ enc: false, seen: false, changed: false, allowed: true });
  });
  it("상담에서 받은 합성 환불 계좌를 새 입력 없이 보냄에 사용하고 계좌는 상세에서만 확인", async () => {
    await cancelled();
    expect((await incoming(40000)).status).toBe(200);
    const result = await response(await decision(), 201, "RefundResult"),
      id = result.refund.refundId;
    const account = { bankName: "합성은행", accountNumber: "000-111-2222", holderName: "합성 손님" };
    const sealed = await sealAccountNumber(fc, account.accountNumber, "refunds.refund_account", shop.shopId);
    // TASK-125에서 생성하는 계좌 보관 상태만 합성한다.
    await isolated.db.query(
      "UPDATE refunds SET refund_bank_name=$2,refund_account_enc=$3,refund_account_last4=$4,refund_holder_name=$5 WHERE id=$1",
      [id, account.bankName, sealed.enc, sealed.last4, account.holderName],
    );
    const read = await response(await call(`refunds/${id}`), 200, "Refund");
    expect(read.refundAccount).toEqual(account);
    await expectProblem(
      await call(`refunds/${id}/sent`, { baseRevision: result.refund.revision, method: "bank_transfer" }),
      "version_conflict",
    );
    const key = newRequestKey(),
      input = { baseRevision: read.revision, method: "bank_transfer" };
    const sent = await response(await call(`refunds/${id}/sent`, input, key), 200, "RefundResult");
    expect(sent.refund.refundAccount).toBeNull();
    expect(
      (await response(await call(`refunds/${id}/sent`, input, key), 200, "RefundResult")).refund.refundAccount,
    ).toBeNull();
    expect((await response(await call(`refunds/${id}`), 200, "Refund")).refundAccount).toEqual(account);
    expect(
      (await isolated.db.query("SELECT refund_account_enc FROM refunds WHERE id=$1", [id])).rows[0]?.refund_account_enc,
    ).toBe(sealed.enc);
    expect(
      (
        await isolated.db.query(
          "SELECT action,subject_ids FROM access_logs WHERE shop_id=$1 AND api_id='API-060' ORDER BY accessed_at",
          [shop.shopId],
        )
      ).rows,
    ).toEqual([
      { action: "read", subject_ids: [shop.customerId] },
      { action: "read", subject_ids: [shop.customerId] },
    ]);
  });
  it("보관 기한 지난 주문의 결정과 삭제가 겹쳐도 환불이 새로 만들어지지 않음", async () => {
    await cancelled();
    await isolated.db.query("UPDATE orders SET cancel_kind='customer',finished_at=$2 WHERE id=$1", [shop.orderId, now]);
    await task("customer_cancel");
    now = new Date(+now + 31 * 86400000);
    const p = roleConnection(isolated.connect(), purgeRole);
    try {
      const purge = () =>
        p.transaction((tx) =>
          purgeOrder(shopDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), tx), shop.orderId, now),
        );
      const [deleted, res] = await Promise.all([
        purge(),
        call(`orders/${shop.orderId}/refunds`, {
          baseRevision: "1",
          cause: "customer_cancel",
          decision: "none",
          amount: 0,
        }),
      ]);
      await expectProblem(res, "not_found");
      if (deleted === 0) expect(await purge()).toBe(1);
      else expect(deleted).toBe(1);
    } finally {
      await p.close();
    }
    expect(await counts()).toEqual({ refunds: 0, send: 0, notices: 0, writes: 0 });
  });
});
