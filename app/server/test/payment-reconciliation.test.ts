import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { sealAccountNumber } from "../src/account-number";
import { prepareAiConfirmCard } from "../src/ai-confirm-card";
import { createApp } from "../src/app";
import { showConfirmCard } from "../src/confirm-card-store";
import {
  createOrderConfirmedNotice,
  createPaymentRequestNotice,
  recordPaymentNoticeDelivery,
} from "../src/customer-notice-store";
import { createCustomerNoticeHandler } from "../src/customer-notices";
import { type DbConnector, pgConnector } from "../src/db";
import { eventKeys } from "../src/event-keys";
import { runDueJobs } from "../src/job-runner";
import { runnableJobs } from "../src/jobs";
import type { KakaoEvents } from "../src/kakao-event";
import { kakaoMyOrderMessage } from "../src/kakao-my-order-message";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { readPaymentClaimSource, rejectedClaimText } from "../src/payment-claim-presentation";
import { ApiError } from "../src/problem";
import { purgeOrder } from "../src/purge-order";
import { runPurge } from "../src/purge-runner";
import { paymentRefundCause, readRefundPaymentFacts } from "../src/refund-ledger-store";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newRequestKey, newUuid, TEST_DATABASE_URL, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { myOrderSummary } from "./support/kakao-my-order-cases";
import { createTestRole, roleConnection } from "./support/purge-role";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";
import { MemoryStore } from "./support/storage";

describeDb("TASK-095·096·097 입금 대조", () => {
  const { fc, keys } = singleKeyCrypto();
  const logs: string[] = [];
  const role = `reconcile095_${newUuid().replaceAll("-", "")}`;
  const purgeRole = `reconcile102_purge_${newUuid().replaceAll("-", "")}`;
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
    await createTestRole(isolated.db, purgeRole, "purge");
    const connection = new URL(TEST_DATABASE_URL);
    connection.pathname = `/${(await isolated.db.query<{ name: string }>("SELECT current_database() AS name")).rows[0]?.name}`;
    connection.username = role;
    connection.password = "";
    url = connection.toString();
  }, 30000);
  afterAll(async () => {
    await isolated?.close();
    const admin = testDb();
    try {
      for (const r of [role, purgeRole]) await admin.query(`DROP ROLE IF EXISTS "${r}"`);
    } finally {
      await admin.close();
    }
  });
  beforeEach(async () => {
    logs.length = 0;
    shop = await createShop(isolated.db, "달빛케이크");
    await issueTestBookingLink(isolated.db, shop);
    now = new Date();
    await isolated.db.query("UPDATE business_calendars SET closed_weekdays='{}' WHERE shop_id=$1", [shop.shopId]);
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
  async function request(
    path: string,
    body?: unknown,
    key = newRequestKey(),
    opts: { login?: boolean; failLog?: boolean; at?: Date; unregistered?: boolean; connector?: DbConnector } = {},
  ) {
    const app = createApp({
      connect: opts.connector ?? (opts.failLog ? failingAccessInsert(connect) : connect),
      scopes: {
        owner: async () => {
          if (opts.login === false) throw new ApiError("unauthenticated");
          if (opts.unregistered) throw new ApiError("shop_not_registered");
          return createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId });
        },
      },
      services: { now: () => opts.at ?? now, fieldCrypto: fc },
      logSink: (line) => logs.push(line),
    });
    return app.request(
      `https://siljang.example${path.startsWith("/api/") ? path : `/api/owner/payment-requests${path}`}`,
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
  async function success<T = { outcome: string }>(response: Response, schema = "ReconciliationResult"): Promise<T> {
    expect(response.status, (await response.clone().text()) + JSON.stringify(logs)).toBe(200);
    const body = await response.json();
    expectSchema(schema, body);
    return body as T;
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
        `SELECT o.status,o.lock_version,o.confirmed_payment_id,p.status AS payment_status,p.version,p.claim_rejected_at,p.arrived_amount,h.status AS hold_status,h.day::text AS hold_day,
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
    const list = await success<{ items: Record<string, unknown>[] }>(await request(""), "PaymentRequestList");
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
      await request(`/${shop.paymentRequestId}/reconciliation`, { baseRevision: "1", result: "close_change" }, key),
      "invalid_state",
    );
    expect(await state()).toEqual(before);
    await success(await decide("received", "1", key));
  });
  function voidPayment(revision = "2", key = newRequestKey(), opts = {}, reason = "합성 정정 사유") {
    return request(
      `/${shop.paymentRequestId}/reconciliation`,
      { baseRevision: revision, result: "void", voidReason: reason },
      key,
      opts,
    );
  }
  async function voidEffects() {
    return (
      await isolated.db.query(
        `SELECT
      (SELECT count(*)::int FROM payments v WHERE v.order_id=$1 AND v.voided_at IS NOT NULL) AS voids,
      (SELECT count(*)::int FROM notifications n WHERE n.order_id=$1 AND n.kind='payment_corrected') AS corrections,
      (SELECT count(*)::int FROM ledger_writes w JOIN ledger_rows l ON l.id=w.ledger_row_id WHERE l.order_id=$1 AND w.event_kind='payment_voided') AS void_writes`,
        [shop.orderId],
      )
    ).rows[0];
  }
  it("SPEC-070 #1/A17: 결제 확인 취소는 자리·제작·주문·금액을 원복하고 정정 기록을 한 번 남긴다", async () => {
    await claimed();
    const confirmed = await success<{ payment: { paymentId: string } }>(await decide());
    const key = newRequestKey();
    const body = await success(await voidPayment("2", key));
    expect(body).toMatchObject({
      outcome: "done",
      paymentRequest: { status: "open", arrivedAmount: null, arrivedAt: null, paidAt: null, mismatchAmount: null },
      payment: { paymentId: confirmed.payment.paymentId, voidReason: "합성 정정 사유", voidedAt: expect.any(String) },
      order: { status: "awaiting_payment" },
    });
    expect(await state()).toMatchObject({
      status: "awaiting_payment",
      lock_version: 3,
      confirmed_payment_id: null,
      payment_status: "open",
      version: 3,
      arrived_amount: null,
      hold_status: "held",
      payments: 0,
      productions: 0,
      notices: 1,
      writes: 1,
      answered: 1,
    });
    expect(await voidEffects()).toEqual({ voids: 1, corrections: 1, void_writes: 1 });
    const notices = (
      await isolated.db.query(
        "SELECT event_key,status,body FROM notifications WHERE order_id=$1 AND kind IN ('order_confirmed','payment_corrected') ORDER BY kind",
        [shop.orderId],
      )
    ).rows;
    expect(notices).toMatchObject([
      { event_key: eventKeys.notice(confirmed.payment.paymentId, "order_confirmed"), status: "dropped" },
      {
        event_key: eventKeys.notice(confirmed.payment.paymentId, "payment_corrected"),
        status: "deferred",
        body: "결제 확인을 잘못 남겨 바로잡았어요. 이미 보내셨다면 알려 주세요",
      },
    ]);
    expect(JSON.stringify(notices) + JSON.stringify(logs)).not.toContain("합성 정정 사유");
    expect(await success(await voidPayment("2", key))).toMatchObject({ outcome: "done" });
    expect(await success(await voidPayment("2"))).toMatchObject({ outcome: "unchanged" });
    await expectProblem(await voidPayment("1"), "version_conflict");
    const next = await success<{ payment: { paymentId: string } }>(await decide("received", "3"));
    expect(next.payment.paymentId).not.toBe(confirmed.payment.paymentId);
    expect(await state()).toMatchObject({
      status: "confirmed",
      payment_status: "paid",
      version: 4,
      payments: 1,
      productions: 1,
      notices: 2,
      writes: 2,
      answered: 1,
    });
    await expectProblem(await voidPayment("2"), "version_conflict");
    expect(await voidEffects()).toEqual({ voids: 1, corrections: 1, void_writes: 1 });
  });
  it.each(["custom_material_ordered_at", "production_started_at", "completed_at"])(
    "SPEC-070 #2: 제작 행 %s 표시 뒤에는 409",
    async (column) => {
      await success(await decide());
      await isolated.db.query(`UPDATE productions SET ${column}=$2 WHERE order_id=$1`, [shop.orderId, now]);
      const before = await state();
      await expectProblem(await voidPayment(), "invalid_state");
      expect(await state()).toEqual(before);
      expect(await voidEffects()).toEqual({ voids: 0, corrections: 0, void_writes: 0 });
    },
  );
  it("확인 취소: 접속기록 실패 롤백, 인증/대상/사유 오류와 기한 경과", async () => {
    await success(await decide());
    const before = await state();
    await expectProblem(await voidPayment("2", newRequestKey(), { failLog: true }), "internal");
    await expectProblem(await voidPayment("2", newRequestKey(), { login: false }), "unauthenticated");
    await expectProblem(
      await request(`/${newUuid()}/reconciliation`, { baseRevision: "2", result: "void", voidReason: "합성" }),
      "not_found",
    );
    for (const reason of ["", "가".repeat(201), "합성\0사유"])
      await expectProblem(await voidPayment("2", newRequestKey(), {}, reason), "validation_failed");
    expect(await state()).toEqual(before);
    expect(await voidEffects()).toEqual({ voids: 0, corrections: 0, void_writes: 0 });
    expect(await success(await voidPayment("2", newRequestKey(), { at: new Date(+now + 60000) }))).toMatchObject({
      order: { status: "awaiting_payment" },
    });
    await expire(new Date(+now + 60000));
    expect(await state()).toMatchObject({
      status: "payment_overdue",
      payment_status: "expired",
      hold_status: "released",
      overdue: 1,
    });
  });
  it("확인 취소 동시 요청은 같은 키와 다른 키 모두 정정/장부 한 건만 남긴다", async () => {
    await success(await decide());
    const key = newRequestKey();
    const results = await Promise.all([voidPayment("2", key), voidPayment("2", key), voidPayment("2")]);
    for (const response of results) {
      if (response.status === 409) await expectProblem(response, "request_in_progress");
      else await success(response);
    }
    expect(["done", "unchanged"]).toContain((await success(await voidPayment("2", key))).outcome);
    expect(await voidEffects()).toEqual({ voids: 1, corrections: 1, void_writes: 1 });
  });
  it("확인 취소와 들어옴이 경합하면 원래 결제와 정정 중 하나만 바뀐다", async () => {
    await success(await decide());
    const [cancel, incoming] = await Promise.all([voidPayment(), arrived(1000, "2")]);
    expect([cancel.status, incoming.status].sort()).toEqual([200, 409]);
    if (cancel.status === 200) expect(await voidEffects()).toEqual({ voids: 1, corrections: 1, void_writes: 1 });
    else expect(await state()).toMatchObject({ status: "confirmed", arrived_amount: 36000, payments: 1 });
  });
  it("확인 취소: 미결정 환불 업무와 정한 환불, 초과 입금은 각각 독립적으로 거절", async () => {
    await success(await decide());
    const task = newUuid();
    await isolated.db.query(
      `INSERT INTO owner_tasks(id,shop_id,order_id,event_key,kind,wait_status,wait_due_at,opened_at,detail)
      VALUES($1,$2,$3,$4,'refund_decision','waiting',$5,$6,'{}')`,
      [task, shop.shopId, shop.orderId, eventKeys.task("refund_decision", shop.orderId), new Date(+now + 60000), now],
    );
    const before = await state();
    await expectProblem(await voidPayment(), "invalid_state");
    expect(await state()).toEqual(before);
    await isolated.db.query("UPDATE owner_tasks SET closed_at=$2,wait_status='answered' WHERE id=$1", [task, now]);
    await isolated.db.query(
      `INSERT INTO refunds(shop_id,order_id,cause,payment_request_id,event_key,decision,amount,calculated_amount,calc_basis,decided_at)
      VALUES($1,$2,'over_received',$3,$4,'none',0,0,'{}',$5)`,
      [
        shop.shopId,
        shop.orderId,
        shop.paymentRequestId,
        eventKeys.refund(shop.paymentRequestId, "over_received", 35000),
        now,
      ],
    );
    await expectProblem(await voidPayment(), "invalid_state");
    expect(await state()).toEqual(before);
    expect(await voidEffects()).toEqual({ voids: 0, corrections: 0, void_writes: 0 });
  });
  it("확인 취소: 384 초과 대조 완료의 입금 금액과 환불 업무를 지우지 않는다", async () => {
    await success(await mismatch(40000));
    await success(await resolve("excess_returned", "2"));
    const before = await state(),
      tasks = await openRefundTasks();
    expect(tasks).toHaveLength(1);
    await expectProblem(await voidPayment("3"), "invalid_state");
    expect(await state()).toEqual(before);
    expect(await openRefundTasks()).toEqual(tasks);
    expect(await voidEffects()).toEqual({ voids: 0, corrections: 0, void_writes: 0 });
  });
  it.each(["requested", "awaiting_difference", "applied"])("확인 취소: 변경 요청 %s은 거절", async (status) => {
    await success(await decide());
    const card = newUuid();
    await isolated.db.query(
      `INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at)
      VALUES($1,$2,$3,$4,$5,'change_request',$6,1,'{}',$7,$8)`,
      [
        card,
        shop.shopId,
        shop.consultationId,
        shop.customerId,
        `ck_${card}`,
        shop.orderId,
        now,
        new Date(+now + 60000),
      ],
    );
    await isolated.db.query(
      `INSERT INTO change_requests(shop_id,order_id,card_id,base_version,changes,status,amount_delta,decided_at,applied_version,applied_at)
      VALUES($1,$2,$3,1,'{}',$4,CASE WHEN $4='awaiting_difference' THEN 1000 ELSE NULL END,
      CASE WHEN $4='requested' THEN NULL ELSE $5::timestamptz END,CASE WHEN $4='applied' THEN 2 ELSE NULL END,CASE WHEN $4='applied' THEN $5::timestamptz ELSE NULL END)`,
      [shop.shopId, shop.orderId, card, status, now],
    );
    const before = await state();
    await expectProblem(await voidPayment(), "invalid_state");
    expect(await state()).toEqual(before);
    expect(await voidEffects()).toEqual({ voids: 0, corrections: 0, void_writes: 0 });
  });
  it.each(["not_shown", "shown", "explicit"])(
    "확인 취소: 새 금액 확인 (%s)의 실제 확인과 자동 확인을 구분해 기한을 복원",
    async (mode) => {
      const notice = await makeAmountNotice();
      await isolated.db.query("UPDATE payment_requests SET due_cap_at=$2,due_at=$2 WHERE id=$1", [
        shop.paymentRequestId,
        new Date(+now + 86400000),
      ]);
      if (mode !== "not_shown") {
        expect((await skill("event", now, { noticeId: notice })).headers.get("Siljang-Outcome")).toBe("notice_shown");
        if (mode === "explicit") {
          const card = (
            await isolated.db.query<{ card_key: string }>(
              "SELECT c.card_key FROM confirm_cards c JOIN payment_requests p ON p.amount_card_id=c.id WHERE p.id=$1",
              [shop.paymentRequestId],
            )
          ).rows[0];
          if (!card) throw new Error("synthetic amount card missing");
          expect((await skill("card", now, { cardKey: card.card_key })).headers.get("Siljang-Outcome")).toBe(
            "amount_confirmed",
          );
        }
      }
      const clock = async () =>
        (
          await isolated.db.query(
            "SELECT amount_confirmed_at,delivered_at,due_at,due_cap_at FROM payment_requests WHERE id=$1",
            [shop.paymentRequestId],
          )
        ).rows[0];
      const original = await clock();
      const rev = Number((await state())?.version);
      await success(
        await decide("received", String(rev), newRequestKey(), {
          at: mode === "explicit" ? now : new Date(+now + 1000),
        }),
      );
      if (mode !== "explicit") expect(await clock()).not.toEqual(original);
      await success(await voidPayment(String(rev + 1), newRequestKey(), { at: new Date(+now + 2000) }));
      expect(await clock()).toEqual(original);
      if (mode !== "explicit")
        expect((await skill("event", new Date(+now + 3000), { noticeId: notice })).headers.get("Siljang-Outcome")).toBe(
          "notice_shown",
        );
    },
  );
  it.each([false, true])(
    "확인 취소: 레거시 주문 ID 확정 안내 (%s전송됨)는 중복 생성하지 않고 재확정은 새 이벤트",
    async (sent) => {
      await success(await decide());
      const legacy = (
        await isolated.db.query<{ id: string }>(
          `UPDATE notifications SET event_key=$2,status=CASE WHEN $3 THEN 'delivered_on_reply' ELSE 'deferred' END,sent_at=CASE WHEN $3 THEN $4::timestamptz ELSE NULL END
      WHERE order_id=$1 AND kind='order_confirmed' RETURNING id`,
          [shop.orderId, eventKeys.notice(shop.orderId, "order_confirmed"), sent, now],
        )
      ).rows[0];
      expect(await scoped().transaction((db) => createOrderConfirmedNotice(db, shop.orderId, now))).toEqual({
        id: legacy?.id,
        created: false,
      });
      await success(await voidPayment());
      expect(
        (await isolated.db.query("SELECT status,sent_at FROM notifications WHERE id=$1", [legacy?.id])).rows,
      ).toEqual([{ status: sent ? "delivered_on_reply" : "dropped", sent_at: sent ? now : null }]);
      await success(await decide("received", "3"));
      expect(await state()).toMatchObject({ notices: 2, payments: 1, writes: 2, productions: 1 });
    },
  );
  it("확인 취소: 이미 닫힌 확인 요청은 기한을 지키지 않고 픽업 자동 취소에도 대조 업무를 다시 열지 않는다", async () => {
    await claimed();
    const pickup = new Date(+now + 61000);
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE order_details SET pickup_at=$2 WHERE order_id=$1", [shop.orderId, pickup]);
      const day = (
        await tx.query<{ day: string }>(
          "UPDATE orders SET pickup_at=$2,pickup_day=($2::timestamptz AT TIME ZONE 'Asia/Seoul')::date WHERE id=$1 RETURNING pickup_day::text AS day",
          [shop.orderId, pickup],
        )
      ).rows[0]?.day;
      await tx.query("INSERT INTO calendar_days(shop_id,day) VALUES($1,$2) ON CONFLICT DO NOTHING", [shop.shopId, day]);
      await tx.query("UPDATE slot_holds SET day=$2 WHERE order_id=$1", [shop.orderId, day]);
    });
    await success(await decide());
    await success(await voidPayment());
    const currentOrder = (
      await isolated.db.query<{ status: "awaiting_payment"; confirmed_at: Date | null }>(
        "SELECT status,confirmed_at FROM orders WHERE id=$1",
        [shop.orderId],
      )
    ).rows[0];
    if (!currentOrder) throw new Error("synthetic order missing");
    const myOrder = JSON.stringify(
      kakaoMyOrderMessage({
        state: "normal",
        order: {
          ...myOrderSummary,
          status: currentOrder.status,
          paidAt: currentOrder.confirmed_at?.toISOString() ?? null,
        },
      }),
    );
    expect(myOrder).toContain("결제 기다림");
    expect(myOrder).toContain("결제 전");
    const ownerList = await success<{ items: unknown[] }>(
      await request("/api/owner/orders?status=awaiting_payment"),
      "OrderList",
    );
    expect(ownerList.items).toMatchObject([{ status: "awaiting_payment", paymentNotice: { status: "open" } }]);
    const ownerPayments = await success<{ items: unknown[] }>(await request("?status=open"), "PaymentRequestList");
    expect(ownerPayments.items).toMatchObject([{ status: "open", claimedAt: expect.any(String) }]);
    await linkTestChannel(isolated.db, shop.channelId);
    const source = await scoped().transaction((tx) =>
      readPaymentClaimSource(tx, {
        orderId: shop.orderId,
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        now,
      }),
    );
    expect(source).toMatchObject({ available: false, text: expect.stringContaining("이미 사장님께 알렸어요") });
    const at = new Date(+now + 60000);
    await expire(at);
    expect(await state()).toMatchObject({
      status: "payment_overdue",
      payment_status: "expired",
      hold_status: "released",
      answered: 1,
    });
    await expire(pickup);
    expect(await state()).toMatchObject({ status: "cancelled", payments: 0 });
    expect(
      (
        await isolated.db.query(
          "SELECT count(*)::int AS n FROM owner_tasks WHERE order_id=$1 AND kind='arrival_check'",
          [shop.orderId],
        )
      ).rows,
    ).toEqual([{ n: 0 }]);
    await success(await arrived(1000, "4", newRequestKey(), shop.paymentRequestId, pickup));
    expect(await previewIncoming("paid_after_cancel")).toMatchObject({ calculatedAmount: 1000 });
  });
  it("확인 취소: 기한 경과 후 연장은 처리한 확인을 이관하지 않고 새 안내 open", async () => {
    await claimed();
    await success(await decide());
    await success(await voidPayment());
    const at = new Date(+now + 60000);
    await expire(at);
    // 주문 revision 4: 확정, 확인 취소, 기한 경과.
    const response = await overdueDecision(at, "wait", "4");
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({ paymentRequest: { status: "open", claimedAt: null } });
  });
  it("확인 취소: 장부 실행 대기 원본을 보존하며 두 이벤트 모두 최신 결제/주문 상태로 읽음", async () => {
    await success(await decide());
    await success(await voidPayment("2", newRequestKey(), { at: new Date(+now + 1) }));
    expect((await isolated.db.query("SELECT ledger_write_enabled FROM shops WHERE id=$1", [shop.shopId])).rows).toEqual(
      [{ ledger_write_enabled: false }],
    );
    const writes = (
      await isolated.db.query<{ id: string; event_kind: string; status: string }>(
        "SELECT id,event_kind,status FROM ledger_writes WHERE shop_id=$1 ORDER BY created_at,id",
        [shop.shopId],
      )
    ).rows;
    expect(writes).toMatchObject([
      { event_kind: "confirmed", status: "pending" },
      { event_kind: "payment_voided", status: "pending" },
    ]);
    // 외부 호출 없이 합성 데이터베이스의 읽기/쓰기 임대만 확인하고 설정을 원복한다.
    await isolated.db
      .transaction(async (tx) => {
        await tx.query("UPDATE shops SET ledger_write_enabled=true WHERE id=$1", [shop.shopId]);
        const lease = new Date(Date.now() + 120000);
        const first = await tx.query<{ row_values: unknown[] }>(
          "SELECT row_values FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)",
          [shop.shopId, writes[0]?.id, lease],
        );
        expect(first.rows[0]?.row_values.slice(7, 9)).toEqual(["미확인", "결제 기다림"]);
        await tx.query(
          "UPDATE ledger_writes SET status='written',written_at=now(),write_in_flight=false,next_attempt_at=NULL WHERE id=$1",
          [writes[0]?.id],
        );
        await tx.query("UPDATE ledger_links SET write_lease_id=NULL,write_lease_until=NULL WHERE shop_id=$1", [
          shop.shopId,
        ]);
        const second = await tx.query<{ row_values: unknown[] }>(
          "SELECT row_values FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)",
          [shop.shopId, writes[1]?.id, lease],
        );
        expect(second.rows[0]?.row_values.slice(7, 9)).toEqual(["미확인", "결제 기다림"]);
        throw new Error("synthetic ledger rollback");
      })
      .catch((error) => {
        if (!(error instanceof Error) || error.message !== "synthetic ledger rollback") throw error;
      });
    expect((await isolated.db.query("SELECT ledger_write_enabled FROM shops WHERE id=$1", [shop.shopId])).rows).toEqual(
      [{ ledger_write_enabled: false }],
    );
  });
  it("확인 취소: 손님 확인 카드와 기한 실행기가 경합해도 옛 카드로 재요청되지 않는다", async () => {
    const card = await showClaim(now);
    await success(await decide());
    const at = new Date(+now + 60000);
    const [cancel, claim] = await Promise.all([
      voidPayment("2", newRequestKey(), { at }),
      skill("card", at, { cardKey: card.cardKey }),
      expire(at),
    ]);
    await success(cancel);
    expect(claim.status).toBe(200);
    expect(claim.headers.get("Siljang-Outcome")).not.toBe("payment_claimed");
    await expire(at);
    expect(await state()).toMatchObject({
      status: "payment_overdue",
      payment_status: "expired",
      payments: 0,
      hold_status: "released",
      answered: 0,
    });
    expect(await voidEffects()).toEqual({ voids: 1, corrections: 1, void_writes: 1 });
  });
  it("확인 취소: 콜백 선점된 옛 확정 안내는 선점을 보존하고 재확정 뒤에도 다시 내보내지 않는다", async () => {
    await linkTestChannel(isolated.db, shop.channelId);
    await success(await decide());
    const claim = newUuid(),
      until = new Date(+now + 30000);
    const old = (
      await isolated.db.query<{ id: string }>(
        "UPDATE notifications SET reply_claim_id=$2,reply_claim_until=$3 WHERE order_id=$1 AND kind='order_confirmed' RETURNING id",
        [shop.orderId, claim, until],
      )
    ).rows[0];
    await success(await voidPayment());
    expect(
      (
        await isolated.db.query("SELECT status,reply_claim_id,reply_claim_until FROM notifications WHERE id=$1", [
          old?.id,
        ])
      ).rows,
    ).toEqual([{ status: "deferred", reply_claim_id: claim, reply_claim_until: until }]);
    await success(await decide("received", "3"));
    if (!old) throw new Error("synthetic notice missing");
    expect((await skill("event", new Date(+now + 31000), { noticeId: old.id })).headers.get("Siljang-Outcome")).toBe(
      "notice_gone",
    );
    expect(await state()).toMatchObject({ notices: 2, payments: 1 });
    expect(await voidEffects()).toEqual({ voids: 1, corrections: 1, void_writes: 1 });
  });
  it("확인 취소: 장부 임대와 경합할 때도 원본 기록과 정정 기록은 각각 하나", async () => {
    await success(await decide());
    const write = (
      await isolated.db.query<{ id: string }>(
        "SELECT id FROM ledger_writes WHERE shop_id=$1 AND event_kind='confirmed'",
        [shop.shopId],
      )
    ).rows[0];
    await isolated.db.query("UPDATE shops SET ledger_write_enabled=true WHERE id=$1", [shop.shopId]);
    try {
      const other = isolated.connect();
      try {
        const [cancel, lease] = await Promise.all([
          voidPayment("2", newRequestKey(), { at: new Date(+now + 1) }),
          other.query<{ row_values: unknown[] }>(
            "SELECT row_values FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)",
            [shop.shopId, write?.id, new Date(Date.now() + 120000)],
          ),
        ]);
        await success(cancel);
        expect(lease.rowCount).toBe(1);
        expect(["확정됨", "결제 기다림"]).toContain(lease.rows[0]?.row_values[8]);
      } finally {
        await other.close();
      }
      expect(await voidEffects()).toEqual({ voids: 1, corrections: 1, void_writes: 1 });
      expect(await state()).toMatchObject({ writes: 1, payments: 0 });
    } finally {
      await isolated.db.query("UPDATE shops SET ledger_write_enabled=false WHERE id=$1", [shop.shopId]);
    }
  });
  it("확인 취소: 제한 함수는 현재 가게/주문/안내와 revision, 1~200자 사유에만 허용", async () => {
    await success(await decide());
    const other = await createShop(isolated.db, "다른 합성 가게");
    const before = await state();
    const runtime = connect();
    try {
      const args = [shop.shopId, shop.orderId, shop.paymentRequestId, 2, now, "합성 사유"] as const;
      for (const invalid of [
        [other.shopId, ...args.slice(1)],
        [args[0], other.orderId, ...args.slice(2)],
        [...args.slice(0, 2), other.paymentRequestId, ...args.slice(3)],
        [...args.slice(0, 3), 1, ...args.slice(4)],
        [...args.slice(0, 5), ""],
        [...args.slice(0, 5), "가".repeat(201)],
      ])
        expect(
          (await runtime.query("SELECT public.void_first_payment($1,$2,$3,$4,$5,$6) AS id", invalid)).rows,
        ).toEqual([{ id: null }]);
      await expect(
        runtime.query("UPDATE payments SET voided_at=$2,void_reason='합성' WHERE order_id=$1", [shop.orderId, now]),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(runtime.query("DELETE FROM productions WHERE order_id=$1", [shop.orderId])).rejects.toMatchObject({
        code: "42501",
      });
    } finally {
      await runtime.close();
    }
    expect(await state()).toEqual(before);
    expect(await voidEffects()).toEqual({ voids: 0, corrections: 0, void_writes: 0 });
    await expectProblem(
      await request(`/${other.paymentRequestId}/reconciliation`, {
        baseRevision: "1",
        result: "void",
        voidReason: "합성",
      }),
      "not_found",
    );
  });
  it("확인 취소: 모자란 금액 대조 완료는 금액 불일치도 지우고 같은 안내를 다시 확인", async () => {
    await success(await mismatch(34000));
    await success(await resolve("shortfall_paid", "2"));
    expect(await success(await voidPayment("3"))).toMatchObject({
      paymentRequest: { status: "open", mismatchAmount: null, arrivedAmount: null },
      payment: { resolution: "shortfall_paid", voidedAt: expect.any(String) },
    });
    await success(await decide("received", "4"));
    expect(await state()).toMatchObject({ payments: 1, productions: 1, writes: 2, notices: 2 });
  });
  it("확인 취소: 다시 낸 결제 안내도 취소하고 재확정", async () => {
    const at = new Date(+now + 60000);
    await expire(at);
    const response = await overdueDecision(at, "wait");
    expect(response.status, await response.clone().text()).toBe(200);
    const body = (await response.json()) as {
      paymentRequest: { paymentRequestId: string; revision: string; kind: string };
    };
    const id = body.paymentRequest.paymentRequestId;
    expect(body.paymentRequest.kind).toBe("reissue");
    await success(await decideId(id, "received", body.paymentRequest.revision, newRequestKey(), at));
    expect(
      await success(
        await request(
          `/${id}/reconciliation`,
          { baseRevision: String(Number(body.paymentRequest.revision) + 1), result: "void", voidReason: "합성 사유" },
          newRequestKey(),
          { at },
        ),
      ),
    ).toMatchObject({ paymentRequest: { kind: "reissue", status: "open" }, order: { status: "awaiting_payment" } });
    await success(
      await decideId(id, "received", String(Number(body.paymentRequest.revision) + 2), newRequestKey(), at),
    );
    expect(await voidEffects()).toEqual({ voids: 1, corrections: 1, void_writes: 1 });
  });
  it("확인 취소: 취소된 결제로 답한 확인 요청은 나중에 손님 취소 뒤의 입금 원인이 아니다", async () => {
    await claimed();
    await success(await decide());
    await success(await voidPayment());
    // 후속 손님 취소 API는 이 작업 범위 밖이므로 해당 상태를 합성 데이터에만 준비한다.
    const at = new Date(+now + 1000);
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=$2,updated_at=$2 WHERE id=$1",
        [shop.orderId, at],
      );
      await tx.query(
        "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='order_cancelled',version=version+1 WHERE id=$1",
        [shop.paymentRequestId, at],
      );
      await tx.query(
        "UPDATE slot_holds SET status='released',released_at=$2,release_reason='order_cancelled' WHERE order_id=$1",
        [shop.orderId, at],
      );
    });
    const causes = await scoped().transaction(async (tx) =>
      (await readRefundPaymentFacts(tx, shop.orderId)).map(paymentRefundCause),
    );
    expect(causes).toEqual(["paid_after_cancel"]);
    await success(await arrived(1000, "4", newRequestKey(), shop.paymentRequestId, at));
    expect(await previewIncoming("paid_after_cancel")).toMatchObject({ calculatedAmount: 1000 });
    expect(await openRefundTasks()).toMatchObject([{ detail: { cause: "paid_after_cancel" } }]);
  });
  it("확인 취소: 이미 접수된 확정 안내는 모의 전달 결과를 기록하고 추가 발신하지 않는다", async () => {
    await linkTestChannel(isolated.db, shop.channelId);
    await isolated.db.query("UPDATE customers SET channel_friend=true WHERE id=$1", [shop.customerId]);
    await isolated.db.query("UPDATE kakao_channels SET event_status='ready',event_checked_at=$2 WHERE id=$1", [
      shop.channelId,
      now,
    ]);
    await success(await decide());
    const taskId = newUuid();
    const old = (
      await isolated.db.query<{ id: string }>(
        "UPDATE notifications SET status='confirming',kakao_task_id=$2,requested_at=$3,attempts=1 WHERE order_id=$1 AND kind='order_confirmed' RETURNING id",
        [shop.orderId, taskId, now],
      )
    ).rows[0];
    if (!old) throw new Error("synthetic confirmation notice missing");
    await success(await voidPayment());
    expect((await isolated.db.query("SELECT status FROM notifications WHERE id=$1", [old.id])).rows).toEqual([
      { status: "confirming" },
    ]);
    const at = new Date(+now + 60000);
    const events = {
      requestNotice: vi.fn<KakaoEvents["requestNotice"]>(async () => {
        throw new Error("unexpected new synthetic send");
      }),
      checkDelivery: vi.fn<KakaoEvents["checkDelivery"]>(async () => ({ kind: "delivered" as const })),
    };
    const db = connect();
    try {
      await runDueJobs({
        db,
        now: at,
        jobs: [
          {
            name: "customer_notice",
            every: "minute",
            sources: ["notification_send", "notification_check"],
            handler: createCustomerNoticeHandler({ enabled: true, now: () => at, events: () => events }),
          },
        ],
        log: () => {},
        clock: () => 0,
      });
    } finally {
      await db.close();
    }
    expect(events.requestNotice).not.toHaveBeenCalled();
    expect(events.checkDelivery).toHaveBeenCalledWith(taskId, { type: "botUserKey", id: shop.userKey });
    expect((await isolated.db.query("SELECT status,sent_at FROM notifications WHERE id=$1", [old.id])).rows).toEqual([
      { status: "sent", sent_at: at },
    ]);
  });
  it("확인 취소: 같은 시각의 두 번째 확정 취소도 마지막 취소 직전 revision만 반복 허용", async () => {
    await success(await decide());
    await success(await voidPayment());
    await success(await decide("received", "3"));
    const second = await success<{ payment: { paymentId: string } }>(await voidPayment("4"));
    expect(await success(await voidPayment("4"))).toMatchObject({
      outcome: "unchanged",
      payment: { paymentId: second.payment.paymentId },
    });
    await expectProblem(await voidPayment("2"), "version_conflict");
    expect(await voidEffects()).toEqual({ voids: 2, corrections: 2, void_writes: 2 });
  });
  async function firstClaimAndVoid(rejected = false) {
    const first = await showClaim(now);
    expect((await skill("card", now, { cardKey: first.cardKey })).headers.get("Siljang-Outcome")).toBe(
      "payment_claimed",
    );
    if (rejected) {
      await isolated.db.query("UPDATE owner_tasks SET detail=$2::jsonb WHERE order_id=$1 AND kind='payment_claim'", [
        shop.orderId,
        JSON.stringify({ cause: "synthetic_internal_marker" }),
      ]);
      await success(await decide("not_received", "2", newRequestKey(), { at: new Date(+now + 1000) }));
      await expect(showClaim(new Date(+now + 1500))).rejects.toThrow("card source unavailable");
    }
    const paid = await success<{ payment: { paymentId: string } }>(
      await decide("received", rejected ? "3" : "2", newRequestKey(), { at: new Date(+now + 2000) }),
    );
    await success(await voidPayment(rejected ? "4" : "3", newRequestKey(), { at: new Date(+now + 3000) }));
    return { first, voidId: paid.payment.paymentId };
  }
  async function claimTasks() {
    return (
      await isolated.db.query(
        "SELECT t.id,t.event_key,t.opened_at,t.closed_at,t.wait_status,t.detail,(SELECT count(*)::int FROM owner_alerts a WHERE a.owner_task_id=t.id AND a.kind='new_task') AS alerts FROM owner_tasks t WHERE t.order_id=$1 AND t.kind='payment_claim' ORDER BY t.opened_at,t.id",
        [shop.orderId],
      )
    ).rows;
  }
  it("항목 539: 확인 취소 후 새 카드는 다시 한 번만 요청하고 처음의 닫힌 업무는 보존", async () => {
    const { first, voidId } = await firstClaimAndVoid();
    const old = await claimTasks();
    expect(old).toMatchObject([
      { event_key: eventKeys.task("payment_claim", shop.paymentRequestId), wait_status: "answered", alerts: 1 },
    ]);
    const at = new Date(+now + 4000);
    const fresh = await showClaim(at);
    expect(fresh.cardKey).not.toBe(first.cardKey);
    const oldReplay = await skill("card", at, { cardKey: first.cardKey });
    expect(oldReplay.headers.get("Siljang-Outcome")).not.toBe("payment_claimed");
    const [a, b] = await Promise.all([
      skill("card", at, { cardKey: fresh.cardKey }),
      skill("card", at, { cardKey: fresh.cardKey }),
    ]);
    expect([a.headers.get("Siljang-Outcome"), b.headers.get("Siljang-Outcome")].sort()).toEqual([
      "card_used",
      "payment_claimed",
    ]);
    const list = await claimTasks();
    expect(list).toHaveLength(2);
    expect(list[0]).toEqual(old[0]);
    expect(list[1]).toMatchObject({
      event_key: eventKeys.task("payment_claim", voidId),
      wait_status: "waiting",
      opened_at: at,
      closed_at: null,
      alerts: 1,
    });
    expect(await state()).toMatchObject({ payment_status: "claimed", version: 5, hold_status: "held", answered: 1 });
    await expect(showClaim(new Date(+at + 1))).rejects.toThrow("card source unavailable");
    await finishCurrentClaim(new Date(+at + 2));
  });
  it("항목 539: 미입금 뒤 실제 확인/취소에서도 거절 이력을 보존하고 다시 한 번 요청", async () => {
    const { first, voidId } = await firstClaimAndVoid(true);
    const old = await claimTasks();
    expect(old).toMatchObject([
      {
        wait_status: "answered",
        closed_at: new Date(+now + 1000),
        detail: { result: "not_received", cause: "synthetic_internal_marker" },
      },
    ]);
    const at = new Date(+now + 4000),
      fresh = await showClaim(at);
    expect((await skill("card", at, { cardKey: fresh.cardKey })).headers.get("Siljang-Outcome")).toBe(
      "payment_claimed",
    );
    expect(await state()).toMatchObject({ payment_status: "claimed", claim_rejected_at: null });
    expect(await claimTasks()).toMatchObject([
      old[0],
      { event_key: eventKeys.task("payment_claim", voidId), wait_status: "waiting", alerts: 1 },
    ]);
    const replay = await skill("card", at, { cardKey: first.cardKey });
    expect(JSON.stringify(await replay.json())).not.toMatch(/not_received|synthetic_internal_marker/);
    await finishCurrentClaim(new Date(+at + 2));
  });
  async function aiClaim(at: Date) {
    return scoped().transaction((tx) =>
      prepareAiConfirmCard(
        tx,
        { kind: "payment_claim" },
        {
          customerId: shop.customerId,
          consultationId: shop.consultationId,
          sourceMessageId: shop.messageId,
          now: at,
        },
        { kind: "none" },
      ),
    );
  }
  it("항목 539: AI 카드도 같은 조건, 취소 시각과 같은 시각 및 옛 미사용 카드는 제출 불가", async () => {
    const unused = await showClaim(now);
    await firstClaimAndVoid(true);
    await expect(showClaim(new Date(+now + 3000))).rejects.toThrow("card source unavailable");
    const at = new Date(+now + 4000);
    const ai = await aiClaim(at);
    expect(ai).toBeTruthy();
    expect(JSON.stringify(ai)).not.toMatch(/not_received|synthetic_internal_marker/);
    const old = await skill("card", at, { cardKey: unused.cardKey });
    expect(old.headers.get("Siljang-Outcome")).toBe("card_stale");
    expect(await claimTasks()).toHaveLength(1);
    const fresh = await showClaim(at);
    expect((await skill("card", at, { cardKey: fresh.cardKey })).headers.get("Siljang-Outcome")).toBe(
      "payment_claimed",
    );
    const denied = await aiClaim(new Date(+at + 1));
    expect(JSON.stringify(denied)).toContain("이미 사장님께 알렸어요");
    expect(JSON.stringify(denied)).not.toMatch(/not_received|synthetic_internal_marker/);
    await finishCurrentClaim(new Date(+at + 2));
  });
  it("항목 539: 서로 다른 카드와 이전 취소 반복이 경합해도 새 업무 하나, 두 번째 취소 뒤 다시 한 번", async () => {
    const { voidId } = await firstClaimAndVoid();
    const at = new Date(+now + 4000);
    const a = await showClaim(at),
      b = await showClaim(at);
    expect(a.cardKey).not.toBe(b.cardKey);
    const responses = await Promise.all([
      skill("card", at, { cardKey: a.cardKey }),
      skill("card", at, { cardKey: b.cardKey }),
      voidPayment("3", newRequestKey(), { at }),
    ]);
    expect(responses.slice(0, 2).filter((r) => r.headers.get("Siljang-Outcome") === "payment_claimed")).toHaveLength(1);
    expect([200, 409]).toContain(responses[2]?.status);
    expect(await claimTasks()).toHaveLength(2);
    const paid = await success<{ payment: { paymentId: string } }>(
      await decide("received", "5", newRequestKey(), { at: new Date(+now + 5000) }),
    );
    await success(await voidPayment("6", newRequestKey(), { at: new Date(+now + 6000) }));
    const next = new Date(+now + 7000),
      fresh = await showClaim(next);
    expect((await skill("card", next, { cardKey: fresh.cardKey })).headers.get("Siljang-Outcome")).toBe(
      "payment_claimed",
    );
    expect(await claimTasks()).toMatchObject([
      { event_key: eventKeys.task("payment_claim", shop.paymentRequestId), wait_status: "answered", alerts: 1 },
      { event_key: eventKeys.task("payment_claim", voidId), wait_status: "answered", alerts: 1 },
      { event_key: eventKeys.task("payment_claim", paid.payment.paymentId), wait_status: "waiting", alerts: 1 },
    ]);
    expect(await voidEffects()).toEqual({ voids: 2, corrections: 2, void_writes: 2 });
    await finishCurrentClaim(new Date(+next + 2));
  });
  it("항목 539: 실제 두 번째 확인 취소와 첫 취소 뒤 카드가 경합하면 옛 카드는 새 요청을 만들지 않음", async () => {
    await firstClaimAndVoid();
    const old = await showClaim(new Date(+now + 4000));
    const second = await success<{ payment: { paymentId: string } }>(
      await decide("received", "4", newRequestKey(), { at: new Date(+now + 5000) }),
    );
    const at = new Date(+now + 6000);
    const [cancel, oldPress] = await Promise.all([
      voidPayment("5", newRequestKey(), { at }),
      skill("card", at, { cardKey: old.cardKey }),
    ]);
    await success(cancel);
    expect(oldPress.headers.get("Siljang-Outcome")).not.toBe("payment_claimed");
    expect(await claimTasks()).toHaveLength(1);
    const next = new Date(+at + 1),
      card = await showClaim(next);
    expect((await skill("card", next, { cardKey: card.cardKey })).headers.get("Siljang-Outcome")).toBe(
      "payment_claimed",
    );
    expect(await claimTasks()).toMatchObject([
      { wait_status: "answered" },
      { event_key: eventKeys.task("payment_claim", second.payment.paymentId), alerts: 1, wait_status: "waiting" },
    ]);
    await finishCurrentClaim(new Date(+next + 1));
  });
  it("항목 539: 두 금액 불일치 업무와 안내는 다른 키, 대조 완료 뒤 새 안내도 닫힘", async () => {
    await linkTestChannel(isolated.db, shop.channelId);
    const card = await showClaim(now);
    await skill("card", now, { cardKey: card.cardKey });
    await success(await mismatch(30000, "2", newRequestKey(), { at: new Date(+now + 1000) }));
    const paid = await success<{ payment: { paymentId: string } }>(
      await resolve("shortfall_paid", "3", newRequestKey(), { at: new Date(+now + 2000) }),
    );
    await success(await voidPayment("4", newRequestKey(), { at: new Date(+now + 3000) }));
    const at = new Date(+now + 4000),
      fresh = await showClaim(at);
    expect((await skill("card", at, { cardKey: fresh.cardKey })).headers.get("Siljang-Outcome")).toBe(
      "payment_claimed",
    );
    await success(await mismatch(31000, "6", newRequestKey(), { at: new Date(+now + 5000) }));
    const tasks = (await relatedTasks()).filter((t) => t.kind === "payment_mismatch");
    expect(tasks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          event_key: eventKeys.task("payment_mismatch", shop.paymentRequestId),
          wait_status: "answered",
        }),
        expect.objectContaining({
          event_key: eventKeys.task("payment_mismatch", paid.payment.paymentId),
          wait_status: "waiting",
        }),
      ]),
    );
    expect(tasks).toHaveLength(2);
    const notices = async () =>
      (
        await isolated.db.query(
          "SELECT event_key,status FROM notifications WHERE order_id=$1 AND kind='payment_mismatch' ORDER BY created_at",
          [shop.orderId],
        )
      ).rows;
    expect(await notices()).toMatchObject([
      { event_key: eventKeys.notice(shop.paymentRequestId, "payment_mismatch"), status: "dropped" },
      { event_key: eventKeys.notice(paid.payment.paymentId, "payment_mismatch"), status: "deferred" },
    ]);
    await success(await resolve("shortfall_paid", "7", newRequestKey(), { at: new Date(+now + 6000) }));
    expect((await notices()).map((n) => n.status)).toEqual(["dropped", "dropped"]);
  });
  it.each(["submit", "job", "race"])(
    "항목 539: 기한 지남 (%s)에도 새 요청 한 번, 자리 되살리지 않음, 늦은 미입금",
    async (mode) => {
      await firstClaimAndVoid();
      await isolated.db.query("UPDATE payment_requests SET due_at=$2 WHERE id=$1", [
        shop.paymentRequestId,
        new Date(+now + 4000),
      ]);
      const at = new Date(+now + 5000);
      if (mode === "job") await expire(at);
      const card = await showClaim(at);
      const res =
        mode === "race"
          ? (await Promise.all([skill("card", at, { cardKey: card.cardKey }), expire(at)]))[0]
          : await skill("card", at, { cardKey: card.cardKey });
      if (["card_stale", "retry_needed"].includes(res.headers.get("Siljang-Outcome") ?? "")) {
        const next = await showClaim(new Date(+at + 1));
        expect((await skill("card", new Date(+at + 1), { cardKey: next.cardKey })).headers.get("Siljang-Outcome")).toBe(
          "payment_claimed",
        );
      } else expect(res.headers.get("Siljang-Outcome")).toBe("payment_claimed");
      expect(await state()).toMatchObject({
        status: "payment_overdue",
        payment_status: "claimed",
        hold_status: "released",
        overdue: 1,
        version: 6,
      });
      await success(await decide("not_received", "6", newRequestKey(), { at: new Date(+at + 1000) }));
      expect(await state()).toMatchObject({
        status: "payment_overdue",
        payment_status: "expired",
        hold_status: "released",
        overdue: 1,
        version: 7,
      });
      expect(await claimTasks()).toMatchObject([
        { wait_status: "answered" },
        { wait_status: "answered", detail: { result: "not_received" } },
      ]);
      await expect(showClaim(new Date(+at + 2000))).rejects.toThrow("card source unavailable");
    },
  );
  it.each(["wait", "cancel"] as const)(
    "항목 539: 상한 만료 후 %s에서 새 요청을 이전 답으로 오해하지 않음",
    async (decision) => {
      await firstClaimAndVoid();
      const at = new Date(+now + 4000),
        fresh = await showClaim(at);
      expect((await skill("card", at, { cardKey: fresh.cardKey })).headers.get("Siljang-Outcome")).toBe(
        "payment_claimed",
      );
      const cap = new Date(+now + 90000);
      await isolated.db.query("UPDATE payment_requests SET due_cap_at=$2 WHERE id=$1", [shop.paymentRequestId, cap]);
      await waitAndDue(cap);
      expect(await state()).toMatchObject({
        status: "payment_overdue",
        hold_status: "released",
        overdue: 1,
        payment_status: "expired",
      });
      await expect(showClaim(cap)).rejects.toThrow("card source unavailable");
      const revision = String((await state())?.lock_version);
      const result = await success<{ paymentRequest: { paymentRequestId: string; revision: string } | null }>(
        await overdueDecision(new Date(+cap + 1), decision, revision),
        "OrderCommandResult",
      );
      if (decision === "wait") {
        expect(result).toMatchObject({
          order: { status: "awaiting_payment" },
          paymentRequest: { status: "claimed", kind: "reissue" },
        });
        if (!result.paymentRequest) throw new Error("reissue missing");
        await success(
          await decideId(
            result.paymentRequest.paymentRequestId,
            "not_received",
            result.paymentRequest.revision,
            newRequestKey(),
            new Date(+cap + 2),
          ),
        );
      } else {
        expect(result).toMatchObject({ order: { status: "cancelled" } });
        expect(await relatedTasks()).toEqual(
          expect.arrayContaining([expect.objectContaining({ kind: "arrival_check", closed_at: null })]),
        );
      }
    },
  );
  it("항목 539: 개인정보 삭제와 경합해도 활성 주문은 삭제하지 않으며 요청은 한 번", async () => {
    await firstClaimAndVoid();
    const at = new Date(+now + 4000),
      card = await showClaim(at);
    const purgeDb = roleConnection(isolated.connect(), purgeRole);
    try {
      const [claim, deleted] = await Promise.all([
        skill("card", at, { cardKey: card.cardKey }),
        shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), purgeDb).transaction((tx) =>
          purgeOrder(tx, shop.orderId, new Date(+at + 31 * 86400000)),
        ),
      ]);
      expect(deleted).toBe(0);
      expect(claim.headers.get("Siljang-Outcome")).toBe("payment_claimed");
      expect(await claimTasks()).toHaveLength(2);
      await finishCurrentClaim(new Date(+at + 2));
    } finally {
      await purgeDb.close();
    }
  });
  it("항목 539: 새 금액 실제 확인은 유지되어 취소 뒤 새 결제 확인 요청 가능", async () => {
    const notice = await makeAmountNotice();
    expect((await skill("event", now, { noticeId: notice })).headers.get("Siljang-Outcome")).toBe("notice_shown");
    const row = (
      await isolated.db.query<{ card_key: string }>(
        "SELECT c.card_key FROM confirm_cards c JOIN payment_requests p ON p.amount_card_id=c.id WHERE p.id=$1",
        [shop.paymentRequestId],
      )
    ).rows[0];
    if (!row) throw new Error("synthetic amount card missing");
    expect((await skill("card", now, { cardKey: row.card_key })).headers.get("Siljang-Outcome")).toBe(
      "amount_confirmed",
    );
    const at = new Date(+now + 1000),
      first = await showClaim(at);
    expect((await skill("card", at, { cardKey: first.cardKey })).headers.get("Siljang-Outcome")).toBe(
      "payment_claimed",
    );
    const rev = Number((await state())?.version);
    await success(await decide("received", String(rev), newRequestKey(), { at: new Date(+now + 2000) }));
    await success(await voidPayment(String(rev + 1), newRequestKey(), { at: new Date(+now + 3000) }));
    const next = new Date(+now + 4000),
      fresh = await showClaim(next);
    expect((await skill("card", next, { cardKey: fresh.cardKey })).headers.get("Siljang-Outcome")).toBe(
      "payment_claimed",
    );
    expect(await claimTasks()).toHaveLength(2);
    await finishCurrentClaim(new Date(+next + 2));
  });
  it("항목 539: 손님 확정 전 사장님이 확인했다 취소한 새 금액은 먼저 다시 확인", async () => {
    const notice = await makeAmountNotice();
    expect(await showClaim(now)).toMatchObject({ amountConfirmation: { state: "amount-confirm" } });
    const rev = Number((await state())?.version);
    const paid = await success<{ payment: { paymentId: string } }>(
      await decide("received", String(rev), newRequestKey(), { at: new Date(+now + 1000) }),
    );
    await success(await voidPayment(String(rev + 1), newRequestKey(), { at: new Date(+now + 2000) }));
    const at = new Date(+now + 3000);
    expect(await showClaim(at)).toMatchObject({ amountConfirmation: { state: "amount-confirm" } });
    expect(await claimTasks()).toHaveLength(0);
    expect((await skill("event", at, { noticeId: notice })).headers.get("Siljang-Outcome")).toBe("notice_shown");
    const row = (
      await isolated.db.query<{ card_key: string }>(
        "SELECT c.card_key FROM confirm_cards c JOIN payment_requests p ON p.amount_card_id=c.id WHERE p.id=$1",
        [shop.paymentRequestId],
      )
    ).rows[0];
    if (!row) throw new Error("synthetic amount card missing");
    expect((await skill("card", at, { cardKey: row.card_key })).headers.get("Siljang-Outcome")).toBe(
      "amount_confirmed",
    );
    const next = new Date(+now + 4000),
      card = await showClaim(next);
    expect((await skill("card", next, { cardKey: card.cardKey })).headers.get("Siljang-Outcome")).toBe(
      "payment_claimed",
    );
    expect(await claimTasks()).toMatchObject([
      { event_key: eventKeys.task("payment_claim", paid.payment.paymentId), wait_status: "waiting", alerts: 1 },
    ]);
    await finishCurrentClaim(new Date(+next + 2));
  });
  it("항목 539: 제한 역할은 취소 경계·카드·안내·가게·revision이 틀리면 변경하지 않음", async () => {
    const { voidId, first } = await firstClaimAndVoid(true);
    const at = new Date(+now + 4000),
      card = await showClaim(at);
    const ids = (
      await isolated.db.query<{ id: string; card_key: string }>(
        "SELECT id,card_key FROM confirm_cards WHERE card_key IN ($1,$2)",
        [first.cardKey, card.cardKey],
      )
    ).rows;
    const fresh = ids.find((r) => r.card_key === card.cardKey),
      old = ids.find((r) => r.card_key === first.cardKey);
    if (!fresh || !old) throw new Error("synthetic cards missing");
    const db = connect(),
      before = await state(),
      tasks = await claimTasks();
    const args = [shop.shopId, shop.orderId, shop.paymentRequestId, 5, voidId, fresh.id, at, "합성 입금자", false];
    try {
      await expect(
        db.query("UPDATE payment_requests SET claim_rejected_at=NULL WHERE id=$1", [shop.paymentRequestId]),
      ).rejects.toMatchObject({ code: "42501" });
      for (const [i, value] of [
        [0, newUuid()],
        [1, newUuid()],
        [2, newUuid()],
        [3, 4],
        [4, newUuid()],
        [5, old.id],
        [6, new Date(+now + 3000)],
        [7, ""],
        [8, true],
      ] as const) {
        const bad = [...args];
        bad[i] = value;
        expect(
          (await db.query("SELECT public.reclaim_payment_claim($1,$2,$3,$4,$5,$6,$7,$8,$9) AS allowed", bad)).rows,
        ).toEqual([{ allowed: false }]);
        expect(await state()).toEqual(before);
        expect(await claimTasks()).toEqual(tasks);
      }
    } finally {
      await db.close();
    }
    expect((await skill("card", at, { cardKey: card.cardKey })).headers.get("Siljang-Outcome")).toBe("payment_claimed");
    await finishCurrentClaim(new Date(+at + 2));
  });
  it("항목 539: 실제 삭제된 합성 주문의 옛 새 카드는 확인 요청을 다시 만들지 않음", async () => {
    await firstClaimAndVoid();
    const at = new Date(+now + 4000),
      card = await showClaim(at);
    await expire(new Date(+now + 60001));
    await success(
      await overdueDecision(new Date(+now + 60002), "cancel", String((await state())?.lock_version)),
      "OrderCommandResult",
    );
    const purgeDb = roleConnection(isolated.connect(), purgeRole);
    const due = new Date(+now + 32 * 86400000);
    const locked = latch(),
      release = latch(),
      cardAttempt = latch();
    const purge = shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), purgeDb).transaction(
      async (tx) => {
        const deleted = await purgeOrder(tx, shop.orderId, due);
        locked.release();
        await release.ready;
        return deleted;
      },
    );
    let press: Promise<Response> | undefined;
    try {
      await Promise.race([
        locked.ready,
        purge.then(() => {
          throw new Error("purge not locked");
        }),
      ]);
      press = skill("card", due, {
        cardKey: card.cardKey,
        connector: gatedConnector(
          "SELECT * FROM confirm_cards WHERE shop_id=$1 AND id=$2 FOR UPDATE",
          cardAttempt.release,
        ),
      });
      // 삭제가 아직 커밋하지 않은 동안 옛 카드의 잠금 시도까지 시작시킨다.
      await Promise.race([
        cardAttempt.ready,
        press.then(() => {
          throw new Error("card did not reach lock");
        }),
      ]);
    } finally {
      release.release();
      await purge;
      await purgeDb.close();
    }
    expect(await purge).toBe(1);
    expect((await press)?.headers.get("Siljang-Outcome")).not.toBe("payment_claimed");
    expect(await claimTasks()).toHaveLength(1);
  });
  // 같은 합성 DB에서 뒤 시험은 50일 뒤 실행기를 돌린다. 이 시험의 마지막 요청은 정상 접수로 답해 둔다.
  async function finishCurrentClaim(at: Date) {
    await success(await decide("received", String((await state())?.version), newRequestKey(), { at }));
  }
  function decideId(id: string, result: string, revision: string, key = newRequestKey(), at = now) {
    return request(`/${id}/reconciliation`, { baseRevision: revision, result }, key, { at });
  }
  function scoped() {
    return shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "reconcile_test" }), isolated.db);
  }
  async function skill(
    path: "event" | "card" | "message",
    at: Date,
    opts: { cardKey?: string; choice?: string; noticeId?: string; connector?: DbConnector } = {},
  ) {
    const key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    return createApp({
      connect: opts.connector ?? connect,
      services: { now: () => at, fieldCrypto: fc },
      logSink: (line) => logs.push(line),
    }).request(
      `/api/kakao/skills/${path}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "Siljang-Skill-Key": key },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "합성 카드",
            block: { id: path === "card" ? "blk-card" : "conversation" },
            user: { id: shop.userKey, type: "botUserKey" },
            ...(path === "event" ? { params: { noticeKey: opts.noticeId } } : {}),
          },
          action: {
            id: "synthetic",
            params: {},
            ...(opts.cardKey ? { clientExtra: { cardKey: opts.cardKey, choice: opts.choice ?? "confirm" } } : {}),
          },
        }),
      },
      testEnv({ FIELD_KEY_CURRENT: "1", FIELD_KEY_V1: keys.get(1) ?? "" }),
    );
  }
  async function showClaim(at = now) {
    await linkTestChannel(isolated.db, shop.channelId);
    return showConfirmCard(scoped(), {
      kind: "payment_claim",
      customerId: shop.customerId,
      consultationId: shop.consultationId,
      orderId: shop.orderId,
      now: at,
    });
  }
  async function oldLateClaim(at: Date) {
    await isolated.db.query(
      "UPDATE payment_requests SET issued_at=$2,delivered_at=$2,due_at=$3,due_cap_at=$4 WHERE id=$1",
      [shop.paymentRequestId, new Date(+at - 3600000), at, new Date(+at + 3600000)],
    );
    await expire(at);
    const card = await showClaim(at);
    const response = await skill("card", at, { cardKey: card.cardKey });
    expect(response.headers.get("Siljang-Outcome")).toBe("payment_claimed");
    expect(await state()).toMatchObject({
      status: "payment_overdue",
      payment_status: "claimed",
      hold_status: "released",
      overdue: 1,
    });
    return card;
  }
  async function overdueDecision(at: Date, decision: "wait" | "cancel", revision = "2") {
    return createApp({
      connect,
      scopes: { owner: async () => createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }) },
      services: { now: () => at, fieldCrypto: fc },
      logSink: (line) => logs.push(line),
    }).request(
      `/api/owner/orders/${shop.orderId}/overdue-decision`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": newRequestKey(),
          "cf-connecting-ip": "203.0.113.24",
        },
        body: JSON.stringify({ baseRevision: revision, decision }),
      },
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );
  }
  async function reissue(at: Date) {
    const response = await overdueDecision(at, "wait");
    expect(response.status, (await response.clone().text()) + JSON.stringify(logs)).toBe(200);
    const body = (await response.json()) as {
      paymentRequest: { paymentRequestId: string; revision: string; status: string };
    };
    expect(body.paymentRequest.status).toBe("claimed");
    return body.paymentRequest;
  }
  async function makeAmountNotice() {
    await linkTestChannel(isolated.db, shop.channelId);
    const sealed = await sealAccountNumber(fc, "123456789012", "payment_accounts.account_number", shop.shopId);
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE payment_accounts SET account_number_enc=$2,account_last4=$3 WHERE id=$1", [
        shop.paymentAccountId,
        sealed.enc,
        sealed.last4,
      ]);
      await tx.query("UPDATE quotes SET amount=25000,order_kind='custom' WHERE id=$1", [shop.quoteId]);
      await tx.query("UPDATE order_details SET amount=25000 WHERE order_id=$1 AND version=1", [shop.orderId]);
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,quote_id,price_list_id,pickup_at,allergy_consent,allergy_consent_version,allergy_consent_at,customer_name,customer_phone,amount,amount_change_reason)
      SELECT shop_id,order_id,2,'owner_amount_change',quote_id,price_list_id,pickup_at,allergy_consent,allergy_consent_version,allergy_consent_at,customer_name,customer_phone,35000,'합성 추가 장식' FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId],
      );
      await tx.query("UPDATE orders SET version=2,kind='custom',accepted_at=$2,accepted_version=2 WHERE id=$1", [
        shop.orderId,
        new Date(+now - 3600000),
      ]);
      await tx.query(
        "UPDATE payment_requests SET requested_amount=25000,needs_amount_confirm=true,delivered_at=NULL,due_at=due_cap_at WHERE id=$1",
        [shop.paymentRequestId],
      );
      await tx.query(
        "INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text) VALUES($1,$2,'custom',1,'합성 취소 규정','제작 전','합성 환불 안내') ON CONFLICT(operating_rules_id,position) DO NOTHING",
        [shop.shopId, shop.operatingRulesId],
      );
    });
    const notice = await scoped().transaction((tx) => createPaymentRequestNotice(tx, shop.paymentRequestId, now));
    if (!notice) throw new Error("synthetic payment notice missing");
    return notice.id;
  }
  function mismatch(amount = 30000, revision = "1", key = newRequestKey(), opts = {}) {
    return request(
      `/${shop.paymentRequestId}/reconciliation`,
      { baseRevision: revision, result: "mismatch", mismatchAmount: amount },
      key,
      opts,
    );
  }
  function resolve(resolution = "shortfall_paid", revision = "2", key = newRequestKey(), opts = {}) {
    return request(
      `/${shop.paymentRequestId}/reconciliation`,
      { baseRevision: revision, result: "resolved", resolution },
      key,
      opts,
    );
  }
  async function relatedTasks() {
    return (
      await isolated.db.query<{
        id: string;
        kind: string;
        event_key: string;
        wait_status: string | null;
        wait_due_at: Date | null;
        closed_at: Date | null;
        detail: unknown;
        payment_request_id: string | null;
      }>(
        `SELECT id,kind,event_key,wait_status,wait_due_at,closed_at,detail,payment_request_id
        FROM owner_tasks WHERE shop_id=$1 AND order_id=$2 ORDER BY kind`,
        [shop.shopId, shop.orderId],
      )
    ).rows;
  }
  async function waitAndDue(at: Date) {
    const db = connect();
    const errors: unknown[] = [];
    await runDueJobs({
      db,
      jobs: runnableJobs().filter((j) => ["owner_wait", "payment_due"].includes(j.name)),
      now: at,
      log: (level, fields) => {
        if (level === "error") errors.push(fields);
      },
    }).finally(() => db.close());
    expect(errors).toEqual([]);
  }
  it("SPEC-035 #1·4 / SPEC-024: 맞추는 중은 자리·기한을 유지하고 지연 안내와 재알림 한 번", async () => {
    await linkTestChannel(isolated.db, shop.channelId);
    await claimed();
    const key = newRequestKey();
    const first = await mismatch(30001, "1", key);
    expect(await success(first)).toMatchObject({
      outcome: "done",
      order: { status: "awaiting_payment" },
      paymentRequest: { status: "mismatch", arrivedAmount: 30001, mismatchAmount: 30001 },
      payment: null,
    });
    const replay = await mismatch(30001, "1", key);
    expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
    expect(await success(replay)).toMatchObject({ outcome: "done" });
    await expectProblem(await mismatch(30002, "1", key), "idempotency_key_reused");
    expect(await success(await mismatch(30001))).toMatchObject({ outcome: "unchanged" });
    await expectProblem(await mismatch(30002, "2"), "already_decided");
    await expectProblem(await decide("received", "2"), "already_decided");
    await expectProblem(await decide("not_received", "2"), "already_decided");
    expect(await state()).toMatchObject({
      status: "awaiting_payment",
      hold_status: "held",
      payment_status: "mismatch",
      payments: 0,
      writes: 0,
      answered: 1,
    });
    const tasks = await relatedTasks();
    expect(tasks).toHaveLength(2);
    expect(tasks[0]).toMatchObject({ kind: "payment_claim", wait_status: "answered" });
    const task = tasks[1];
    if (!task?.wait_due_at) throw new Error("mismatch wait due missing");
    expect(task).toMatchObject({
      kind: "payment_mismatch",
      wait_status: "waiting",
      payment_request_id: shop.paymentRequestId,
    });
    expect(+task.wait_due_at).toBeGreaterThan(+now);
    const mismatchNotice = (
      await isolated.db.query<{ id: string }>(
        "SELECT id FROM notifications WHERE order_id=$1 AND kind='payment_mismatch'",
        [shop.orderId],
      )
    ).rows[0];
    if (!mismatchNotice) throw new Error("synthetic mismatch notice missing");
    const customer = await skill("event", now, { noticeId: mismatchNotice.id });
    expect(customer.status).toBe(200);
    const shown = await customer.json();
    expectSchema("SkillTemplateResponse", shown);
    expect(JSON.stringify(shown)).toContain("보내신 금액이 안내와 달라 사장님이 연락드릴게요");
    expect(JSON.stringify(shown)).not.toMatch(/30001|30,001/);

    await waitAndDue(new Date(+task.wait_due_at - 1));
    expect((await relatedTasks())[1]).toMatchObject({ wait_status: "waiting" });
    await waitAndDue(task.wait_due_at);
    await waitAndDue(new Date(+task.wait_due_at + 50 * 86400000));
    expect(await state()).toMatchObject({
      status: "awaiting_payment",
      hold_status: "held",
      payment_status: "mismatch",
      payments: 0,
      overdue: 0,
    });
    expect((await relatedTasks())[1]).toMatchObject({ wait_status: "late", closed_at: null });
    const notices = (
      await isolated.db.query("SELECT kind,body FROM notifications WHERE order_id=$1 ORDER BY kind", [shop.orderId])
    ).rows;
    expect(notices.map((row) => row.kind)).toEqual(["delay_notice", "payment_mismatch"]);
    expect(JSON.stringify(notices)).not.toMatch(/30001|30,001/);
    expect(JSON.stringify(logs)).not.toContain("30001");
    expect(
      (await isolated.db.query("SELECT kind FROM owner_alerts WHERE owner_task_id=$1 ORDER BY kind", [task.id])).rows,
    ).toEqual([{ kind: "new_task" }, { kind: "task_realert" }]);
  });
  it("SPEC-035 #2·#3: 모자란 금액과 더 들어온 금액의 단일 확정 경로", async () => {
    await success(await mismatch(30000));
    await expectProblem(await resolve("excess_returned"), "validation_failed");
    const at = new Date(+now + 120000);
    await waitAndDue(at);
    const results = await Promise.all([
      resolve("shortfall_paid", "2", newRequestKey(), { at }),
      resolve("shortfall_paid", "2", newRequestKey(), { at }),
    ]);
    const bodies = await Promise.all(results.map((r) => success(r)));
    expect(bodies.map((r) => r.outcome).sort()).toEqual(["done", "unchanged"]);
    expect(bodies[0]).toMatchObject({
      paymentRequest: { status: "paid", arrivedAmount: 35000, mismatchAmount: 30000 },
      payment: { amount: 35000, resolution: "shortfall_paid" },
    });
    expect(await state()).toMatchObject({
      status: "confirmed",
      hold_status: "fixed",
      payments: 1,
      notices: 1,
      writes: 1,
      productions: 1,
    });
    expect(await relatedTasks()).toMatchObject([{ kind: "payment_mismatch", wait_status: "answered" }]);
    await expectProblem(await resolve("excess_returned"), "already_decided");
  });
  it.each([false, true])("결제 기한 및 픽업 일시 뒤에도 맞추는 중 결제를 확인한다(확인 요청=%s)", async (claim) => {
    const pickup = new Date(+now + 1000);
    const at = new Date(+now + 2000);
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE order_details SET pickup_at=$2 WHERE order_id=$1", [shop.orderId, pickup]);
      const changed = await tx.query<{ day: string }>(
        "UPDATE orders SET pickup_at=$2,pickup_day=($2::timestamptz AT TIME ZONE 'Asia/Seoul')::date WHERE id=$1 RETURNING pickup_day::text AS day",
        [shop.orderId, pickup],
      );
      const day = changed.rows[0]?.day;
      await tx.query("INSERT INTO calendar_days(shop_id,day) VALUES($1,$2) ON CONFLICT DO NOTHING", [shop.shopId, day]);
      await tx.query("UPDATE slot_holds SET day=$2 WHERE order_id=$1", [shop.orderId, day]);
      await tx.query("UPDATE payment_requests SET due_at=$2,due_cap_at=$2 WHERE id=$1", [
        shop.paymentRequestId,
        pickup,
      ]);
    });
    if (claim) await claimed();
    await success(await mismatch());
    await waitAndDue(at);
    expect(await state()).toMatchObject({
      status: "awaiting_payment",
      payment_status: "mismatch",
      hold_status: "held",
      overdue: 0,
    });
    await success(await resolve("shortfall_paid", "2", newRequestKey(), { at }));
    expect(await state()).toMatchObject({
      status: "confirmed",
      payment_status: "paid",
      hold_status: "fixed",
      payments: 1,
    });
  });
  it.each([false, true])(
    "입금됨과 같은 기한 경계에서 실행기보다 금액 불일치가 먼저면 자리 유지(확인 요청=%s)",
    async (claim) => {
      if (claim) await claimed();
      const at = new Date(+now + 120000);
      await success(await mismatch(30000, "1", newRequestKey(), { at }));
      await waitAndDue(at);
      expect(await state()).toMatchObject({
        status: "awaiting_payment",
        payment_status: "mismatch",
        hold_status: "held",
      });
    },
  );
  it("답하는 시간 밖으로 넘어가는 대기 기한을 저장한다", async () => {
    const start = new Date("2026-11-25T11:30:00Z"); // 20:30 KST
    await isolated.db.query("UPDATE business_calendars SET reply_start='09:00',reply_end='21:00' WHERE shop_id=$1", [
      shop.shopId,
    ]);
    await isolated.db.query("UPDATE shops SET owner_wait_minutes=120 WHERE id=$1", [shop.shopId]);
    await isolated.db.query(
      "UPDATE payment_requests SET issued_at=$2,delivered_at=$2,due_at=$3,due_cap_at=$3 WHERE id=$1",
      [shop.paymentRequestId, new Date(+start - 3600000), new Date(+start + 86400000)],
    );
    await success(await mismatch(30000, "1", newRequestKey(), { at: start }));
    expect((await relatedTasks())[0]?.wait_due_at).toEqual(new Date("2026-11-26T01:30:00Z"));
  });
  it("SPEC-035 #3 / A29: 초과 입금 보존, 환불 결정 업무와 계산값(미결정 상태)", async () => {
    await makeAmountNotice();
    await success(await mismatch(40000));
    const key = newRequestKey();
    const [first, second] = await Promise.all([
      Promise.resolve(resolve("excess_returned", "2", key)).then((response) => success(response)),
      Promise.resolve(resolve("excess_returned", "2")).then((response) => success(response)),
    ]);
    expect([first.outcome, second.outcome].sort()).toEqual(["done", "unchanged"]);
    expect(first).toMatchObject({
      paymentRequest: {
        status: "paid",
        arrivedAmount: 40000,
        mismatchAmount: 40000,
        amountConfirmedAt: expect.any(String),
      },
      payment: { amount: 35000, resolution: "excess_returned" },
      order: { status: "confirmed", refunds: [] },
    });
    expect(await success(await resolve("excess_returned", "2", key))).toMatchObject({ outcome: first.outcome });
    expect(await success(await resolve("excess_returned"))).toMatchObject({ outcome: "unchanged" });
    const tasks = await relatedTasks();
    expect(tasks).toHaveLength(2);
    expect(tasks[1]).toMatchObject({
      kind: "refund_decision",
      detail: { cause: "over_received" },
      payment_request_id: shop.paymentRequestId,
      wait_status: "waiting",
      closed_at: null,
      event_key: eventKeys.task("refund_decision", shop.paymentRequestId),
    });
    expect(await state()).toMatchObject({ payments: 1, notices: 1, writes: 1, productions: 1, arrived_amount: 40000 });
    expect(
      (
        await isolated.db.query(
          "SELECT amount_confirmed_at,delivered_at,amount_card_id FROM payment_requests WHERE id=$1",
          [shop.paymentRequestId],
        )
      ).rows,
    ).toEqual([{ amount_confirmed_at: now, delivered_at: now, amount_card_id: null }]);
    const noticeRows = (
      await isolated.db.query("SELECT body FROM notifications WHERE order_id=$1 AND kind='order_confirmed'", [
        shop.orderId,
      ])
    ).rows;
    expect(JSON.stringify(noticeRows)).not.toMatch(/40000|40,000/);

    const app = createApp({
      connect,
      scopes: { owner: async () => createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }) },
      services: { now: () => now, fieldCrypto: fc },
      logSink: () => {},
    });
    const preview = await app.request(
      `/api/owner/orders/${shop.orderId}/refund-preview?cause=over_received&paymentRequestId=${shop.paymentRequestId}`,
      { headers: { "cf-connecting-ip": "203.0.113.24" } },
      testEnv(),
    );
    expect(preview.status, await preview.clone().text()).toBe(200);
    expect(await preview.json()).toMatchObject({
      receivedAmount: 40000,
      confirmedAmount: 35000,
      calculatedAmount: 5000,
    });
    const refundTask = tasks[1];
    if (!refundTask?.wait_due_at) throw new Error("refund wait due missing");
    await waitAndDue(refundTask.wait_due_at);
    expect((await relatedTasks())[1]).toMatchObject({
      wait_status: "late",
      closed_at: null,
      detail: { cause: "over_received" },
    });
    expect((await isolated.db.query("SELECT finished_at FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
      { finished_at: null },
    ]);
    expect((await isolated.db.query("SELECT id FROM refunds WHERE order_id=$1", [shop.orderId])).rows).toEqual([]);
    // TASK-102 없이 A29의 입력만 합성으로 늘려도 같은 미결정 업무·사유가 유지되고 계산값을 다시 읽는다.
    await isolated.db.query("UPDATE payment_requests SET arrived_amount=42000, arrived_at=$2 WHERE id=$1", [
      shop.paymentRequestId,
      now,
    ]);
    const next = await app.request(
      `/api/owner/orders/${shop.orderId}/refund-preview?cause=over_received&paymentRequestId=${shop.paymentRequestId}`,
      { headers: { "cf-connecting-ip": "203.0.113.24" } },
      testEnv(),
    );
    expect(next.status).toBe(200);
    expect(await next.json()).toMatchObject({ receivedAmount: 42000, confirmedAmount: 35000, calculatedAmount: 7000 });
    expect((await relatedTasks())[1]).toMatchObject({
      id: refundTask.id,
      detail: { cause: "over_received" },
      closed_at: null,
    });
  });
  it("계약 오류와 요청 키의 재사용: 동액·0·10배 초과·옛 revision·401·404", async () => {
    const before = await state();
    const key = newRequestKey();
    for (const amount of [35000, 0, 350001]) await expectProblem(await mismatch(amount, "1", key), "validation_failed");
    await expectProblem(await mismatch(30000, "2", key), "version_conflict");
    await expectProblem(await mismatch(30000, "1", newRequestKey(), { login: false }), "unauthenticated");
    const other = await createShop(isolated.db, "합성 다른 가게");
    await expectProblem(
      await request(`/${other.paymentRequestId}/reconciliation`, {
        baseRevision: "1",
        result: "mismatch",
        mismatchAmount: 30000,
      }),
      "not_found",
    );
    await expectProblem(await decide("close_change"), "invalid_state");
    expect(await state()).toEqual(before);
    await success(await mismatch(30000));
  });
  it("A22: 미결정 환불 할 일이 남은 기한 지남 주문의 취소는 finished_at을 쓰지 않는다", async () => {
    const at = new Date(+now + 120000);
    await expire(at);
    await isolated.db.query(
      "INSERT INTO owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,wait_status,wait_due_at,opened_at,detail) VALUES($1,$2,$3,$4,'refund_decision','waiting',$5,$6,$7)",
      [
        shop.shopId,
        eventKeys.task("refund_decision", shop.paymentRequestId),
        shop.orderId,
        shop.paymentRequestId,
        new Date(+now + 3600000),
        now,
        { cause: "over_received" },
      ],
    );
    // 합성 업무로 기존 취소 제한 함수의 A22 검사(인도·가게 취소 API는 아직 없음)를 확인한다.
    const response = await overdueDecision(at, "cancel");
    expect(response.status, await response.clone().text()).toBe(200);
    expect((await isolated.db.query("SELECT status,finished_at FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual(
      [{ status: "cancelled", finished_at: null }],
    );
    expect((await relatedTasks()).find((t) => t.kind === "refund_decision")).toMatchObject({
      closed_at: null,
      detail: { cause: "over_received" },
    });
  });
  it("SQL 이행 후 기존 5인자 입금됨 호출은 정확한 결제 하나만 만든다", async () => {
    const db = connect();
    try {
      const args = [shop.shopId, shop.orderId, shop.paymentRequestId, 1, now];
      expect((await db.query("SELECT public.confirm_first_payment($1,$2,$3,$4,$5) AS id", args)).rows).toEqual([
        { id: expect.any(String) },
      ]);
      expect((await db.query("SELECT public.confirm_first_payment($1,$2,$3,$4,$5) AS id", args)).rows).toEqual([
        { id: null },
      ]);
      expect(
        (await isolated.db.query("SELECT resolution,amount FROM payments WHERE order_id=$1", [shop.orderId])).rows,
      ).toEqual([{ resolution: "exact", amount: 35000 }]);
      expect(await state()).toMatchObject({ status: "confirmed", payments: 1, hold_status: "fixed", writes: 1 });
    } finally {
      await db.close();
    }
  });
  it("0072는 다른 결제 안내의 업무 또는 다른 종류의 업무를 닫지 않는다", async () => {
    const old = newUuid();
    await isolated.db.query(
      `INSERT INTO payment_requests(id,shop_id,order_id,kind,event_key,status,amount,payment_account_id,issued_at,due_at,due_cap_at,expired_at)
      SELECT $2,shop_id,order_id,'reissue',$3,'expired',amount,payment_account_id,issued_at-interval '2 hours',due_at-interval '2 hours',due_at-interval '2 hours',$4 FROM payment_requests WHERE id=$1`,
      [shop.paymentRequestId, old, eventKeys.pay(shop.paymentRequestId, "reissue"), now],
    );
    for (const [kind, id] of [
      ["payment_claim", old],
      ["payment_mismatch", old],
      ["refund_decision", shop.paymentRequestId],
    ] as const)
      await isolated.db.query(
        `INSERT INTO owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,wait_status,wait_due_at,opened_at)
        VALUES($1,$2,$3,$4,$5,'waiting',$6,$7)`,
        [shop.shopId, eventKeys.task(kind, id), shop.orderId, id, kind, new Date(+now + 3600000), now],
      );
    await claimed();
    await success(await mismatch());
    await success(await resolve());
    expect(
      (await relatedTasks()).filter((t) => t.closed_at === null).map((t) => [t.kind, t.payment_request_id]),
    ).toEqual([
      ["payment_claim", old],
      ["payment_mismatch", old],
      ["refund_decision", shop.paymentRequestId],
    ]);
  });
  it("제한 함수의 유형·금액·revision·가게 경계와 이전 앱의 5인자 호환", async () => {
    const db = connect();
    try {
      const invoke = (resolution: string | null, version = 1) =>
        db.query("SELECT public.confirm_first_payment($1,$2,$3,$4,$5,$6) AS id", [
          shop.shopId,
          shop.orderId,
          shop.paymentRequestId,
          version,
          now,
          resolution,
        ]);
      const mark = (amount: number, version = 1, shopId = shop.shopId) =>
        db.query("SELECT public.mark_payment_mismatch($1,$2,$3,$4,$5,$6) AS allowed", [
          shopId,
          shop.orderId,
          shop.paymentRequestId,
          version,
          now,
          amount,
        ]);
      const before = await state();
      for (const resolution of [null, "bad", "shortfall_paid", "excess_returned"])
        expect((await invoke(resolution)).rows).toEqual([{ id: null }]);
      for (const amount of [0, 35000, 350001]) expect((await mark(amount)).rows).toEqual([{ allowed: false }]);
      expect((await mark(30000, 2)).rows).toEqual([{ allowed: false }]);
      expect((await mark(30000, 1, newUuid())).rows).toEqual([{ allowed: false }]);
      expect(await state()).toEqual(before);
      await success(await mismatch());
      const waiting = await state();
      for (const resolution of ["exact", "excess_returned", "bad", null])
        expect((await invoke(resolution, 2)).rows).toEqual([{ id: null }]);
      expect((await invoke("shortfall_paid")).rows).toEqual([{ id: null }]);
      expect(
        (
          await db.query("SELECT public.confirm_first_payment($1,$2,$3,$4,$5) AS id", [
            shop.shopId,
            shop.orderId,
            shop.paymentRequestId,
            2,
            now,
          ])
        ).rows,
      ).toEqual([{ id: null }]);
      expect(await state()).toEqual(waiting);
      await success(await resolve());
    } finally {
      await db.close();
    }
  });
  it("SQL 변경 뒤 업무 쓰기 실패는 모두 롤백된다", async () => {
    const before = await state();
    // 앱 역할의 owner_tasks INSERT 실패를 합성 DB에서 재현한다.
    await isolated.db.query(`REVOKE INSERT ON owner_tasks FROM "${role}"`);
    try {
      await expectProblem(await mismatch(), "internal");
      expect(await state()).toEqual(before);
      expect(await relatedTasks()).toEqual([]);
    } finally {
      await isolated.db.query(`GRANT INSERT ON owner_tasks TO "${role}"`);
    }
    await success(await mismatch(40000));
    const waiting = await state();
    await isolated.db.query(`REVOKE INSERT ON owner_tasks FROM "${role}"`);
    try {
      await expectProblem(await resolve("excess_returned"), "internal");
      expect(await state()).toEqual(waiting);
      expect(await relatedTasks()).toMatchObject([{ kind: "payment_mismatch", wait_status: "waiting" }]);
    } finally {
      await isolated.db.query(`GRANT INSERT ON owner_tasks TO "${role}"`);
    }
    await success(await resolve("excess_returned"));
  });
  it.each(["received", "not_received"])("금액 불일치와 %s 경합: 열린 결정 하나만 남는다", async (result) => {
    await claimed();
    const [m, r] = await Promise.all([mismatch(), decide(result)]);
    expect([m.status, r.status].sort()).toEqual([200, 409]);
    if (m.status === 200) {
      await success(m);
      await expectProblem(r, "already_decided");
      expect(await state()).toMatchObject({ payment_status: "mismatch", hold_status: "held", payments: 0 });
    } else {
      await success(r);
      await expectProblem(m, result === "received" ? "already_decided" : "version_conflict");
      expect(await state()).toMatchObject({ payment_status: result === "received" ? "paid" : "open" });
    }
  });
  it("같은 키·다른 키 금액 불일치 경합과 기한 실행기 경합", async () => {
    const key = newRequestKey();
    const results = await Promise.all([mismatch(30000, "1", key), mismatch(30000, "1", key), mismatch()]);
    for (const r of results) {
      if (r.status === 409) await expectProblem(r, "request_in_progress");
      else await success(r);
    }
    expect(await relatedTasks()).toHaveLength(1);
    await waitAndDue(new Date(+now + 120000));
    expect(await state()).toMatchObject({ payment_status: "mismatch", hold_status: "held", payments: 0, overdue: 0 });
  });
  it("금액 불일치와 실제 기한 실행기 경합: 자리 유무와 입금 기록이 일치한다", async () => {
    const at = new Date(+now + 60000);
    const [r] = await Promise.all([mismatch(30000, "1", newRequestKey(), { at }), expire(at)]);
    if (r.status === 200) {
      await success(r);
      expect(await state()).toMatchObject({
        payment_status: "mismatch",
        hold_status: "held",
        arrived_amount: 30000,
        overdue: 0,
      });
    } else {
      await expectProblem(r, "slot_released");
      expect(await state()).toMatchObject({
        payment_status: "expired",
        hold_status: "released",
        arrived_amount: null,
        overdue: 1,
      });
    }
  });
  it("손님 확인 요청과 금액 불일치가 경합해도 열린 업무는 하나", async () => {
    const card = await showClaim();
    const [m, c] = await Promise.all([mismatch(), skill("card", now, { cardKey: card.cardKey })]);
    expect(c.status).toBe(200);
    if (m.status === 409) {
      await expectProblem(m, "version_conflict");
      const read = await success<Record<string, unknown>>(await request(`/${shop.paymentRequestId}`), "PaymentRequest");
      await success(await mismatch(30000, String(read.revision)));
    } else await success(m);
    expect((await relatedTasks()).filter((t) => t.closed_at === null)).toMatchObject([{ kind: "payment_mismatch" }]);
    expect(await state()).toMatchObject({ payment_status: "mismatch", hold_status: "held", payments: 0 });
  });
  it("API-059 같은 키 경합은 완료된 첫 응답을 재생하고 저장 횟수는 한 번이다", async () => {
    const key = newRequestKey();
    const replies = await Promise.all([decide("received", "1", key), decide("received", "1", key)]);
    for (const r of replies) {
      if (r.status === 409) await expectProblem(r, "request_in_progress");
      else expect(await success(r)).toMatchObject({ outcome: "done" });
    }
    expect(await success(await decide("received", "1", key))).toMatchObject({ outcome: "done" });
    expect(await state()).toMatchObject({ payments: 1, notices: 1, writes: 1 });
  });
  it("아직 확인하지 않은 새 금액은 입금 시각으로 확인되고 API-073에서 확정 금액·상호·대표자·규정을 전한다", async () => {
    const oldNotice = await makeAmountNotice();
    await success(await decide());
    const paid = (
      await isolated.db.query("SELECT amount_confirmed_at,delivered_at FROM payment_requests WHERE id=$1", [
        shop.paymentRequestId,
      ])
    ).rows[0];
    expect(paid).toEqual({ amount_confirmed_at: now, delivered_at: now });
    const notice = (
      await isolated.db.query<{ id: string; body: string }>(
        "SELECT id,body FROM notifications WHERE order_id=$1 AND kind='order_confirmed'",
        [shop.orderId],
      )
    ).rows[0];
    if (!notice) throw new Error("synthetic confirmation notice missing");
    const shown = await skill("event", now, { noticeId: notice.id });
    expect(shown.status).toBe(200);
    const body = await shown.json();
    expectSchema("SkillTemplateResponse", body);
    const rendered = JSON.stringify(body);
    for (const word of [
      "35,000원",
      "달빛케이크",
      "시험사장",
      "서울 시험로 1",
      "010-1234-5678",
      "합성 취소 규정",
      "주문 내용",
    ])
      expect(rendered).toContain(word);
    expect(rendered).not.toContain("25,000원");
    expect(await (await skill("event", now, { noticeId: oldNotice })).headers.get("Siljang-Outcome")).toBe(
      "notice_gone",
    );
    expect(await state()).toMatchObject({ status: "confirmed", payments: 1, notices: 1, writes: 1, productions: 1 });
  });
  it("입금자 이름과 들어온 금액은 접속기록이나 손님 안내에 넣지 않고 사장님 응답에만 둔다", async () => {
    await linkTestChannel(isolated.db, shop.channelId);
    const notice = await scoped().transaction((tx) => createPaymentRequestNotice(tx, shop.paymentRequestId, now));
    await claimed();
    const task = (
      await isolated.db.query<{ id: string }>("SELECT id FROM owner_tasks WHERE order_id=$1 AND kind='payment_claim'", [
        shop.orderId,
      ])
    ).rows[0];
    if (!task || !notice) throw new Error("synthetic task or notice missing");
    const delay = newUuid();
    await isolated.db.query("UPDATE owner_tasks SET wait_status='late',late_notice_at=$2,realerted_at=$2 WHERE id=$1", [
      task.id,
      now,
    ]);
    await isolated.db.query(
      "INSERT INTO notifications(id,shop_id,customer_id,consultation_id,order_id,kind,event_key,template_key,body,status) VALUES($1,$2,$3,$4,$5,'delay_notice',$6,'delay_notice:wait:v1','합성 지연 안내','deferred')",
      [
        delay,
        shop.shopId,
        shop.customerId,
        shop.consultationId,
        shop.orderId,
        eventKeys.notice(task.id, "delay_notice"),
      ],
    );
    const body = await success(await decide());
    expect(body).toMatchObject({ paymentRequest: { depositorName: "합성입금자", arrivedAmount: 35000 } });
    const access = (
      await isolated.db.query("SELECT api_id,subject_ids,action FROM access_logs WHERE shop_id=$1", [shop.shopId])
    ).rows;
    expect(access).toContainEqual({ api_id: "API-059", subject_ids: [shop.customerId], action: "change" });
    expect(JSON.stringify(access)).not.toContain("합성입금자");
    expect(JSON.stringify(logs)).not.toContain("합성입금자");
    expect(JSON.stringify(logs)).not.toContain("35000");
    expect(
      (
        await isolated.db.query("SELECT status FROM notifications WHERE id=ANY($1::uuid[]) ORDER BY id", [
          [delay, notice?.id],
        ])
      ).rows,
    ).toEqual([{ status: "dropped" }, { status: "dropped" }]);
    for (const id of [delay, notice.id])
      expect((await skill("event", now, { noticeId: id })).headers.get("Siljang-Outcome")).toBe("notice_gone");
    expect(
      JSON.stringify(
        (
          await isolated.db.query("SELECT body FROM notifications WHERE order_id=$1 AND kind='order_confirmed'", [
            shop.orderId,
          ])
        ).rows,
      ),
    ).not.toContain("합성입금자");
  });
  it("미입금 뒤 같은 손님은 기존 거절 문구를 받는다", async () => {
    const card = await showClaim();
    expect((await skill("card", now, { cardKey: card.cardKey })).headers.get("Siljang-Outcome")).toBe(
      "payment_claimed",
    );
    const read = await success<Record<string, unknown>>(await request(`/${shop.paymentRequestId}`), "PaymentRequest");
    await success(await decide("not_received", String(read.revision)));
    const source = await scoped().transaction((tx) =>
      readPaymentClaimSource(tx, {
        orderId: shop.orderId,
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        now,
      }),
    );
    expect(source).toEqual({ available: false, text: rejectedClaimText("010-1234-5678") });
    const replay = await skill("card", now, { cardKey: card.cardKey });
    expect(JSON.stringify(await replay.json())).toContain("사장님이 아직 들어온 입금을 찾지 못했어요");
  });
  it("기한 뒤 확인 요청을 미입금으로 지우면 자리 재확보 없이 기존 기한 지남 할 일 하나만 남는다", async () => {
    await oldLateClaim(now);
    const read = await success<Record<string, unknown>>(await request(`/${shop.paymentRequestId}`), "PaymentRequest");
    await expectProblem(await decide("received", String(read.revision)), "slot_released");
    await success(await decide("not_received", String(read.revision)));
    expect(await state()).toMatchObject({
      status: "payment_overdue",
      payment_status: "expired",
      hold_status: "released",
      answered: 1,
      overdue: 1,
      payments: 0,
      notices: 0,
      writes: 0,
    });
    const alerts = (
      await isolated.db.query(
        "SELECT count(*)::int AS n FROM owner_alerts a JOIN owner_tasks t ON t.id=a.owner_task_id WHERE t.order_id=$1 AND t.kind='payment_overdue'",
        [shop.orderId],
      )
    ).rows;
    expect(alerts).toEqual([{ n: 1 }]);
  });
  it.each([false, true])(
    "이관된 확인 요청의 입금됨: 전달 후=%s, 이전 안내는 중복 계상하지 않는다",
    async (delivered) => {
      const earlier = new Date(+now - 24 * 3600000);
      await oldLateClaim(earlier);
      const renewed = await reissue(new Date(+earlier + 1000));
      if (delivered) {
        const notice = (
          await isolated.db.query<{ id: string }>("SELECT id FROM notifications WHERE event_key=$1", [
            eventKeys.notice(renewed.paymentRequestId, "payment_request"),
          ])
        ).rows[0];
        if (!notice) throw new Error("synthetic reissue notice missing");
        const at = new Date(+earlier + 2000);
        await scoped().transaction(async (tx) => {
          await tx.run("UPDATE notifications SET status='delivered_on_reply',sent_at=$3 WHERE shop_id=$1 AND id=$2", [
            notice.id,
            at,
          ]);
          expect(await recordPaymentNoticeDelivery(tx, notice.id, shop.customerId, at)).toBe(true);
        });
      }
      await expectProblem(await decide("received", "3"), "invalid_state");
      const read = await success<Record<string, unknown>>(
        await request(`/${renewed.paymentRequestId}`),
        "PaymentRequest",
      );
      expect(await success(await decideId(renewed.paymentRequestId, "received", String(read.revision)))).toMatchObject({
        outcome: "done",
      });
      const paid = (
        await isolated.db.query("SELECT payment_request_id,amount FROM payments WHERE order_id=$1", [shop.orderId])
      ).rows;
      expect(paid).toEqual([{ payment_request_id: renewed.paymentRequestId, amount: 35000 }]);
      expect(
        (
          await isolated.db.query("SELECT status,arrived_amount FROM payment_requests WHERE id=$1", [
            shop.paymentRequestId,
          ])
        ).rows,
      ).toEqual([{ status: "closed", arrived_amount: null }]);
    },
  );
  it.each([false, true])("이관된 확인 요청의 미입금: 전달 후=%s", async (delivered) => {
    const earlier = new Date(+now - 24 * 3600000);
    await oldLateClaim(earlier);
    const renewed = await reissue(new Date(+earlier + 1000));
    if (delivered) {
      const notice = (
        await isolated.db.query<{ id: string }>("SELECT id FROM notifications WHERE event_key=$1", [
          eventKeys.notice(renewed.paymentRequestId, "payment_request"),
        ])
      ).rows[0];
      if (!notice) throw new Error("synthetic reissue notice missing");
      const at = new Date(+earlier + 2000);
      await scoped().transaction(async (tx) => {
        await tx.run("UPDATE notifications SET status='delivered_on_reply',sent_at=$3 WHERE shop_id=$1 AND id=$2", [
          notice.id,
          at,
        ]);
        expect(await recordPaymentNoticeDelivery(tx, notice.id, shop.customerId, at)).toBe(true);
      });
    }
    const read = await success<Record<string, unknown>>(
      await request(`/${renewed.paymentRequestId}`),
      "PaymentRequest",
    );
    expect(
      await success(await decideId(renewed.paymentRequestId, "not_received", String(read.revision))),
    ).toMatchObject({
      paymentRequest: { status: delivered ? "expired" : "open" },
      order: { status: delivered ? "payment_overdue" : "awaiting_payment" },
    });
    const holds = (
      await isolated.db.query("SELECT status FROM slot_holds WHERE payment_request_id=$1", [renewed.paymentRequestId])
    ).rows;
    expect(holds).toEqual([{ status: delivered ? "released" : "held" }]);
  });
  it("제한 함수는 다른 가게·주문·결제·옛 버전·자리 불일치 및 중복 호출을 거절하고 행을 바꾸지 않는다", async () => {
    const other = await createShop(isolated.db, "별도 합성 가게");
    const db = connect();
    try {
      const invoke = (s: string, o: string, p: string, v: number) =>
        db.query("SELECT public.confirm_first_payment($1,$2,$3,$4,$5) AS id", [s, o, p, v, now]);
      const initial = await state();
      for (const a of [
        [other.shopId, shop.orderId, shop.paymentRequestId, 1],
        [shop.shopId, other.orderId, shop.paymentRequestId, 1],
        [shop.shopId, shop.orderId, other.paymentRequestId, 1],
        [shop.shopId, shop.orderId, shop.paymentRequestId, 2],
      ] as const) {
        expect((await invoke(a[0], a[1], a[2], a[3])).rows).toEqual([{ id: null }]);
        expect(await state()).toEqual(initial);
      }
      await isolated.db.query(
        "INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day+1 FROM orders WHERE id=$1",
        [shop.orderId],
      );
      await isolated.db.query("UPDATE slot_holds h SET day=day+1 WHERE order_id=$1", [shop.orderId]);
      const wrongDay = await state();
      expect((await invoke(shop.shopId, shop.orderId, shop.paymentRequestId, 1)).rows).toEqual([{ id: null }]);
      await expectProblem(await decide(), "internal");
      expect(await state()).toEqual(wrongDay);
      await isolated.db.query("UPDATE slot_holds SET day=day-1 WHERE order_id=$1", [shop.orderId]);
      await isolated.db.query(
        "UPDATE slot_holds SET status='released',released_at=$2,release_reason='payment_overdue' WHERE order_id=$1",
        [shop.orderId, now],
      );
      const missing = await state();
      expect((await invoke(shop.shopId, shop.orderId, shop.paymentRequestId, 1)).rows).toEqual([{ id: null }]);
      expect(await state()).toEqual(missing);
      await expectProblem(await decide(), "slot_released");
    } finally {
      await db.close();
    }
  });
  it("목록의 정렬·커서 필터 및 보관 경계, 상세/쓰기의 없는 주문 응답을 확인한다", async () => {
    const extra = newUuid();
    await isolated.db.query(
      `INSERT INTO payment_requests(id,shop_id,order_id,kind,event_key,status,amount,payment_account_id,issued_at,due_at,due_cap_at,expired_at)
      SELECT $2,shop_id,order_id,'reissue',$3,'expired',amount,payment_account_id,issued_at-interval '2 hours',due_at-interval '2 hours',due_at-interval '2 hours',$4
      FROM payment_requests WHERE id=$1`,
      [shop.paymentRequestId, extra, eventKeys.pay(shop.paymentRequestId, "reissue"), now],
    );
    const first = await success<{ items: { paymentRequestId: string }[]; nextCursor: string }>(
      await request("?limit=1"),
      "PaymentRequestList",
    );
    expect(first.items.map((x) => x.paymentRequestId)).toEqual([extra]);
    const second = await success<{ items: { paymentRequestId: string }[]; nextCursor: string | null }>(
      await request(`?limit=1&cursor=${first.nextCursor}`),
      "PaymentRequestList",
    );
    expect(second.items.map((x) => x.paymentRequestId)).toEqual([shop.paymentRequestId]);
    expect(second.nextCursor).toBeNull();
    await expectProblem(await request(`?status=open&cursor=${first.nextCursor}`), "validation_failed");
    await expectProblem(await request("?limit=0"), "validation_failed");
    await expectProblem(await request("", undefined, undefined, { unregistered: true }), "shop_not_registered");
    // 보존 기한은 실제 삭제 실행기 전에도 조회하지 않는다.
    await isolated.db.query(
      "UPDATE orders SET status='cancelled',cancel_kind='no_payment',cancelled_at=$2,finished_at=$2 WHERE id=$1",
      [shop.orderId, new Date(+now - 30 * 86400000)],
    );
    expect(await success(await request(""), "PaymentRequestList")).toEqual({ items: [], nextCursor: null });
    await expectProblem(await request(`/${shop.paymentRequestId}`), "not_found");
    await expectProblem(await decide(), "not_found");
  });
  it("실제 기한 실행기와 동시에 입금됨: 하나의 상태만 커밋된다", async () => {
    const at = new Date(+now + 60000);
    const [response] = await Promise.all([decide("received", "1", newRequestKey(), { at }), expire(at)]);
    if (response.status === 200) {
      await success(response);
      expect(await state()).toMatchObject({
        status: "confirmed",
        payments: 1,
        notices: 1,
        writes: 1,
        hold_status: "fixed",
      });
    } else {
      await expectProblem(response, "slot_released");
      expect(await state()).toMatchObject({
        status: "payment_overdue",
        payments: 0,
        notices: 0,
        writes: 0,
        hold_status: "released",
      });
    }
  });
  it("손님의 입금 알리기와 입금됨 경합: 최신 revision으로 확정하고 중복 계상하지 않는다", async () => {
    const card = await showClaim();
    const [received, pressed] = await Promise.all([decide(), skill("card", now, { cardKey: card.cardKey })]);
    expect(pressed.status).toBe(200);
    if (received.status === 409) {
      await expectProblem(received, "version_conflict");
      expect(pressed.headers.get("Siljang-Outcome")).toBe("payment_claimed");
      const read = await success<Record<string, unknown>>(await request(`/${shop.paymentRequestId}`), "PaymentRequest");
      await success(await decide("received", String(read.revision)));
    } else await success(received);
    expect(await state()).toMatchObject({
      status: "confirmed",
      payments: 1,
      notices: 1,
      writes: 1,
      productions: 1,
      hold_status: "fixed",
    });
  });
  it("손님의 새 금액 거절과 입금됨 경합: 취소 후 확정은 없다", async () => {
    const oldNotice = await makeAmountNotice();
    const shown = await skill("event", now, { noticeId: oldNotice });
    expect(shown.status).toBe(200);
    const card = (
      await isolated.db.query<{ card_key: string }>(
        "SELECT c.card_key FROM payment_requests p JOIN confirm_cards c ON c.id=p.amount_card_id WHERE p.id=$1",
        [shop.paymentRequestId],
      )
    ).rows[0];
    if (!card) throw new Error("synthetic amount card missing");
    const read = await success<Record<string, unknown>>(await request(`/${shop.paymentRequestId}`), "PaymentRequest");
    const [received, declined] = await Promise.all([
      decide("received", String(read.revision)),
      skill("card", now, { cardKey: card.card_key, choice: "decline" }),
    ]);
    expect(declined.status).toBe(200);
    if (received.status === 200) {
      await success(received);
      expect(await state()).toMatchObject({
        status: "confirmed",
        payments: 1,
        notices: 1,
        writes: 1,
        hold_status: "fixed",
      });
    } else {
      await expectProblem(received, "invalid_state");
      expect(await state()).toMatchObject({
        status: "cancelled",
        payments: 0,
        notices: 0,
        writes: 0,
        hold_status: "released",
      });
    }
  });
  it.each(["wait", "cancel"] as const)(
    "기한 지난 결제의 입금됨과 사장님 %s 경합: 옛 안내의 결제 확정은 없다",
    async (decision) => {
      await oldLateClaim(now);
      const [received, choice] = await Promise.all([
        decide("received", "3"),
        overdueDecision(new Date(+now + 1), decision),
      ]);
      expect(choice.status, await choice.clone().text()).toBe(200);
      expect(received.status).toBe(409);
      expect(["slot_released", "invalid_state"]).toContain(((await received.json()) as { code: string }).code);
      expect(
        (await isolated.db.query("SELECT count(*)::int AS n FROM payments WHERE order_id=$1", [shop.orderId])).rows,
      ).toEqual([{ n: 0 }]);
      expect(
        (
          await isolated.db.query(
            "SELECT count(*)::int AS n FROM notifications WHERE order_id=$1 AND kind='order_confirmed'",
            [shop.orderId],
          )
        ).rows,
      ).toEqual([{ n: 0 }]);
    },
  );
  it("픽업 직전 기한과 입금됨·자동 취소 경합: 확정 또는 결제 없어 취소", async () => {
    const at = new Date(+now + 1000);
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE order_details SET pickup_at=$2 WHERE order_id=$1", [shop.orderId, at]);
      const changed = await tx.query<{ day: string }>(
        "UPDATE orders SET pickup_at=$2,pickup_day=($2::timestamptz AT TIME ZONE 'Asia/Seoul')::date WHERE id=$1 RETURNING pickup_day::text AS day",
        [shop.orderId, at],
      );
      const day = changed.rows[0]?.day;
      await tx.query("INSERT INTO calendar_days(shop_id,day) VALUES($1,$2) ON CONFLICT DO NOTHING", [shop.shopId, day]);
      await tx.query("UPDATE slot_holds SET day=$2 WHERE order_id=$1", [shop.orderId, day]);
      await tx.query("UPDATE payment_requests SET due_at=$2,due_cap_at=$2 WHERE id=$1", [shop.paymentRequestId, at]);
    });
    const [received] = await Promise.all([decide("received", "1", newRequestKey(), { at }), expire(at)]);
    await expire(at);
    if (received.status === 200) {
      await success(received);
      expect(await state()).toMatchObject({ status: "confirmed", payments: 1, notices: 1, writes: 1 });
    } else {
      expect(received.status).toBe(409);
      expect(await state()).toMatchObject({ status: "cancelled", payments: 0, notices: 0, writes: 0 });
    }
  });
  it("지연 실행기와 입금됨 경합: 뒤늦은 지연 안내를 전하지 않는다", async () => {
    await claimed();
    await isolated.db.query("UPDATE owner_tasks SET wait_due_at=$2 WHERE order_id=$1 AND kind='payment_claim'", [
      shop.orderId,
      new Date(+now - 1),
    ]);
    const db = connect(),
      errors: unknown[] = [];
    const [received] = await Promise.all([
      decide(),
      runDueJobs({
        db,
        jobs: runnableJobs().filter((j) => j.name === "owner_wait"),
        now,
        log: (level, fields) => {
          if (level === "error") errors.push(fields);
        },
      }).finally(() => db.close()),
    ]);
    expect(errors).toEqual([]);
    await success(received);
    const notices = (
      await isolated.db.query("SELECT status FROM notifications WHERE order_id=$1 AND kind='delay_notice'", [
        shop.orderId,
      ])
    ).rows;
    expect(notices.length).toBeLessThanOrEqual(1);
    for (const notice of notices) expect(notice.status).toBe("dropped");
    expect(await state()).toMatchObject({ status: "confirmed", payments: 1, notices: 1, writes: 1, answered: 1 });
  });
  it("제한 함수 재호출·다른 결정은 확정 뒤 어떤 행도 늘리지 않는다", async () => {
    await success(await decide());
    const initial = await state(),
      db = connect();
    try {
      const args = [shop.shopId, shop.orderId, shop.paymentRequestId, 2, now];
      expect((await db.query("SELECT public.confirm_first_payment($1,$2,$3,$4,$5) AS id", args)).rows).toEqual([
        { id: null },
      ]);
      expect((await db.query("SELECT public.reject_payment_claim($1,$2,$3,$4,$5) AS allowed", args)).rows).toEqual([
        { allowed: false },
      ]);
      expect(await state()).toEqual(initial);
      const result = (
        await isolated.db.query(
          "SELECT w.event_key FROM ledger_writes w JOIN ledger_rows l ON l.id=w.ledger_row_id WHERE l.order_id=$1",
          [shop.orderId],
        )
      ).rows;
      expect(result).toEqual([{ event_key: eventKeys.ledger(String(initial?.confirmed_payment_id), "confirmed") }]);
    } finally {
      await db.close();
    }
  });
  it("API-057/058/059 계약의 인증·기본 오류·입력 오류는 업무 변경 없이 돌려준다", async () => {
    const path = `/${shop.paymentRequestId}`,
      before = await state();
    for (const target of ["", path]) {
      await expectProblem(await request(target, undefined, undefined, { login: false }), "unauthenticated");
      await expectProblem(await request(target, undefined, undefined, { failLog: true }), "internal");
    }
    await expectProblem(await request(path, undefined, undefined, { unregistered: true }), "shop_not_registered");
    await expectProblem(
      await request(`${path}/reconciliation`, { baseRevision: "1", result: "received" }, newRequestKey(), {
        login: false,
      }),
      "unauthenticated",
    );
    for (const body of [
      { baseRevision: "?", result: "received" },
      { baseRevision: "1", result: "unsupported" },
      { baseRevision: "1", result: "mismatch" },
      { baseRevision: "1", result: "received", mismatchAmount: 1 },
      { baseRevision: "1", result: "mismatch", mismatchAmount: 350001 },
      { baseRevision: "1", result: "resolved", resolution: ["shortfall_paid"] },
      { baseRevision: "1", result: "arrived", arrivedAmount: 350001 },
      { baseRevision: "1", result: "void", voidReason: "" },
    ])
      await expectProblem(await request(`${path}/reconciliation`, body), "validation_failed");
    await expectProblem(await decide("not_received"), "invalid_state");
    expect(await state()).toEqual(before);
    await expectProblem(await resolve("shortfall_paid", "1"), "invalid_state");
    const key = newRequestKey();
    await expectProblem(await arrived(1), "invalid_state");
    await expectProblem(
      await request(`${path}/reconciliation`, { baseRevision: "1", result: "void", voidReason: "합성 사유" }),
      "invalid_state",
    );
    await expectProblem(
      await request(`${path}/reconciliation`, { baseRevision: "1", result: "close_change" }, key),
      "invalid_state",
    );
    await success(await decide("received", "1", key));
  });
  it("차액 결제는 받는 결정 값도 지원 범위 밖이며 요청 키를 소비하지 않는다", async () => {
    await success(await decide());
    const diff = newUuid(),
      change = newUuid(),
      card = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at) VALUES($1,$2,$3,$4,$5,'change_request',$6,1,'{}',$7,$8)",
        [
          card,
          shop.shopId,
          shop.consultationId,
          shop.customerId,
          `ck_${card}`,
          shop.orderId,
          now,
          new Date(+now + 1800000),
        ],
      );
      await tx.query(
        `INSERT INTO change_requests(id,shop_id,order_id,card_id,base_version,changes,status,amount_delta,decided_at)
        VALUES($1,$2,$3,$4,1,'{"lettering":"합성 변경 문구"}','awaiting_difference',10000,$5)`,
        [change, shop.shopId, shop.orderId, card, now],
      );
      await tx.query(
        `INSERT INTO payment_requests(shop_id,id,order_id,kind,change_request_id,event_key,amount,needs_amount_confirm,payment_account_id,issued_at,due_at,due_cap_at)
        VALUES($1,$2,$3,'difference',$4,$5,10000,true,$6,$7,$8,$8)`,
        [
          shop.shopId,
          diff,
          shop.orderId,
          change,
          eventKeys.pay(change, "difference"),
          shop.paymentAccountId,
          now,
          new Date(+now + 60000),
        ],
      );
    });
    const key = newRequestKey();
    await expectProblem(await decideId(diff, "received", "1", key), "invalid_state");
    await expectProblem(await decideId(diff, "not_received", "1", key), "invalid_state");
    expect(
      (await isolated.db.query("SELECT status,arrived_amount FROM payment_requests WHERE id=$1", [diff])).rows,
    ).toEqual([{ status: "open", arrived_amount: null }]);
    await expectProblem(
      await request(`/${diff}/reconciliation`, { baseRevision: "1", result: "mismatch", mismatchAmount: 5000 }, key),
      "invalid_state",
    );
    await isolated.db.query(
      "UPDATE payment_requests SET status='mismatch',mismatch_amount=5000,arrived_amount=5000,mismatch_at=$2,arrived_at=$2 WHERE id=$1",
      [diff, now],
    );
    await expectProblem(await decideId(diff, "close_change", "1", key), "invalid_state");
    await expectProblem(
      await request(
        `/${diff}/reconciliation`,
        { baseRevision: "1", result: "resolved", resolution: "shortfall_paid" },
        key,
      ),
      "invalid_state",
    );
    await waitAndDue(new Date(+now + 120000));
    expect(
      (await isolated.db.query("SELECT status,arrived_amount FROM payment_requests WHERE id=$1", [diff])).rows,
    ).toEqual([{ status: "mismatch", arrived_amount: 5000 }]);
    expect(
      (await isolated.db.query("SELECT count(*)::int AS n FROM payments WHERE order_id=$1", [shop.orderId])).rows,
    ).toEqual([{ n: 1 }]);
  });
  it("열린 확인 요청 할 일이 이미 없어도 미입금이 되며, 모순된 기한 지남 주문은 거절한다", async () => {
    await claimed();
    await isolated.db.query("DELETE FROM owner_tasks WHERE order_id=$1", [shop.orderId]);
    await success(await decide("not_received"));
    expect(await state()).toMatchObject({ payment_status: "open", hold_status: "held", payments: 0 });
  });
  it("잘못 연결된 늦은 claimed는 미입금 함수에서 거절하고 행이 그대로다", async () => {
    await claimed();
    await isolated.db.query("UPDATE orders SET status='payment_overdue' WHERE id=$1", [shop.orderId]);
    const before = await state(),
      db = connect();
    try {
      const args = [shop.shopId, shop.orderId, shop.paymentRequestId, 1, now];
      expect((await db.query("SELECT public.reject_payment_claim($1,$2,$3,$4,$5) AS allowed", args)).rows).toEqual([
        { allowed: false },
      ]);
      await expectProblem(await decide("not_received"), "invalid_state");
      expect(await state()).toEqual(before);
      await isolated.db.query("UPDATE payment_requests SET due_at=$2,expired_at=$2,claimed_at=$2 WHERE id=$1", [
        shop.paymentRequestId,
        now,
      ]);
      const stillHeld = await state();
      expect((await db.query("SELECT public.reject_payment_claim($1,$2,$3,$4,$5) AS allowed", args)).rows).toEqual([
        { allowed: false },
      ]);
      await expectProblem(await decide("not_received"), "invalid_state");
      expect(await state()).toEqual(stillHeld);
    } finally {
      await db.close();
    }
  });
  async function syntheticOrderAmount(amount: number) {
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE quotes SET amount=$2 WHERE id=$1", [shop.quoteId, amount]);
      await tx.query("UPDATE order_details SET amount=$2 WHERE order_id=$1", [shop.orderId, amount]);
      await tx.query("UPDATE orders SET amount=$2 WHERE id=$1", [shop.orderId, amount]);
      await tx.query("UPDATE payment_requests SET amount=$2 WHERE id=$1", [shop.paymentRequestId, amount]);
    });
  }
  // SPEC-071: 취소와 환불 결정 API는 아직 이 범위 밖이므로 앞 상태만 합성한다.
  async function cancelledIncoming(
    kind: "customer" | "shop" | "no_payment",
    options: { claim?: boolean; mismatch?: number; finished?: Date; expired?: boolean } = {},
  ) {
    const at = now;
    if (options.claim) await claimed();
    if (options.mismatch !== undefined)
      await isolated.db.query(
        "UPDATE payment_requests SET status='mismatch',mismatch_amount=$2,mismatch_at=$3,arrived_amount=$2,arrived_at=$3 WHERE id=$1",
        [shop.paymentRequestId, options.mismatch, at],
      );
    await isolated.db.transaction(async (tx) => {
      await tx.query(`UPDATE payment_requests SET status=$2,closed_at=$3,close_reason=$4,expired_at=$5 WHERE id=$1`, [
        shop.paymentRequestId,
        options.expired ? "expired" : "closed",
        options.expired ? null : at,
        options.expired ? null : "order_cancelled",
        options.expired ? at : null,
      ]);
      await tx.query(
        "UPDATE orders SET status='cancelled',cancel_kind=$2,cancel_reason=$3,cancelled_at=$4,finished_at=$5 WHERE id=$1",
        [shop.orderId, kind, kind === "shop" ? "합성 취소 사유" : null, at, options.finished ?? null],
      );
      await tx.query(
        "UPDATE slot_holds SET status='released',released_at=$2,release_reason='order_cancelled' WHERE order_id=$1",
        [shop.orderId, at],
      );
      if (options.claim) {
        await tx.query("UPDATE owner_tasks SET closed_at=$2,wait_status='answered' WHERE order_id=$1", [
          shop.orderId,
          now,
        ]);
        await tx.query(
          "INSERT INTO owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,opened_at) VALUES($1,$2,$3,$4,'arrival_check',$5)",
          [
            shop.shopId,
            eventKeys.task("arrival_check", shop.paymentRequestId),
            shop.orderId,
            shop.paymentRequestId,
            now,
          ],
        );
      }
    });
  }
  function arrived(amount: number, revision = "1", key = newRequestKey(), id = shop.paymentRequestId, at = now) {
    return request(`/${id}/reconciliation`, { baseRevision: revision, result: "arrived", arrivedAmount: amount }, key, {
      at,
    });
  }
  async function previewIncoming(cause: string, id = shop.paymentRequestId) {
    return success<Record<string, unknown>>(
      await request(`/api/owner/orders/${shop.orderId}/refund-preview?cause=${cause}&paymentRequestId=${id}`),
      "RefundPreview",
    );
  }
  async function openRefundTasks() {
    return (
      await isolated.db.query(
        "SELECT id,event_key,payment_request_id,detail,wait_status,wait_due_at FROM owner_tasks WHERE order_id=$1 AND kind='refund_decision' AND closed_at IS NULL ORDER BY event_key",
        [shop.orderId],
      )
    ).rows;
  }
  async function syntheticRefund(
    cause: "paid_after_cancel" | "over_received" | "customer_cancel" | "shop_cancel",
    amount: number,
    sum: number,
    id = shop.paymentRequestId,
  ) {
    const cancel = cause === "customer_cancel" || cause === "shop_cancel";
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO refunds(shop_id,order_id,cause,payment_request_id,cancelled_order_id,event_key,decision,amount,calculated_amount,calc_basis,decided_at)
         VALUES($1,$2,$3,$4,$5,$6,'full',$7,$7,'{}',$8)`,
        [
          shop.shopId,
          shop.orderId,
          cause,
          id,
          cancel ? shop.orderId : null,
          cancel ? eventKeys.refund(shop.orderId, cause) : eventKeys.refund(id, cause, sum),
          amount,
          now,
        ],
      );
      await tx.query(
        "UPDATE owner_tasks SET wait_status='answered',closed_at=$2 WHERE order_id=$1 AND kind='refund_decision' AND payment_request_id=$3 AND closed_at IS NULL",
        [shop.orderId, now, id],
      );
    });
  }
  async function closedDifference(status: "closed" | "expired", changeClosed = true) {
    const change = newUuid(),
      card = newUuid(),
      id = newUuid(),
      at = new Date(+now - 1000);
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at) VALUES($1,$2,$3,$4,$5,'change_request',$6,1,'{}',$7,$8)",
        [
          card,
          shop.shopId,
          shop.consultationId,
          shop.customerId,
          `ck_${card}`,
          shop.orderId,
          new Date(+now - 60000),
          new Date(+now + 60000),
        ],
      );
      await tx.query(
        "INSERT INTO change_requests(id,shop_id,order_id,card_id,base_version,changes,status,amount_delta,decided_at,closed_at) VALUES($1,$2,$3,$4,1,'{}',$5,10000,$6,$7)",
        [
          change,
          shop.shopId,
          shop.orderId,
          card,
          changeClosed ? "closed_no_difference" : "awaiting_difference",
          at,
          changeClosed ? at : null,
        ],
      );
      await tx.query(
        `INSERT INTO payment_requests(id,shop_id,order_id,kind,change_request_id,event_key,status,amount,needs_amount_confirm,payment_account_id,issued_at,due_at,due_cap_at,closed_at,close_reason,expired_at)
        VALUES($1,$2,$3,'difference',$4,$5,$6,10000,true,$7,$8,$9,$9,$10,$11,$12)`,
        [
          id,
          shop.shopId,
          shop.orderId,
          change,
          eventKeys.pay(change, "difference"),
          status,
          shop.paymentAccountId,
          new Date(+now - 3600000),
          at,
          status === "closed" ? at : null,
          status === "closed" ? "change_closed" : null,
          status === "expired" ? at : null,
        ],
      );
    });
    return { id, change };
  }
  it("SPEC-071 #1: 확인 요청 중 손님 취소의 입금은 같은 취소 환불 한 건", async () => {
    await syntheticOrderAmount(50000);
    await cancelledIncoming("customer", { claim: true });
    const body = await success(await arrived(50000));
    expect(body).toMatchObject({
      paymentRequest: { status: "closed", amount: 50000, arrivedAmount: 50000, revision: "2" },
      payment: null,
      order: { status: "cancelled", amount: 50000 },
    });
    const tasks = await openRefundTasks();
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      payment_request_id: shop.paymentRequestId,
      detail: { cause: "customer_cancel" },
      wait_status: "waiting",
    });
    expect(await previewIncoming("customer_cancel")).toMatchObject({ receivedAmount: 50000, calculatedAmount: 50000 });
    expect(
      (
        await isolated.db.query(
          "SELECT closed_at FROM owner_tasks WHERE payment_request_id=$1 AND kind='arrival_check'",
          [shop.paymentRequestId],
        )
      ).rows,
    ).toEqual([{ closed_at: now }]);
    expect(await state()).toMatchObject({ payments: 0, notices: 0, writes: 0, productions: 0 });
    expect(
      (await isolated.db.query("SELECT count(*)::int AS n FROM refunds WHERE order_id=$1", [shop.orderId])).rows,
    ).toEqual([{ n: 0 }]);
    await expectProblem(
      await request(
        `/api/owner/orders/${shop.orderId}/refund-preview?cause=shop_cancel&paymentRequestId=${shop.paymentRequestId}`,
      ),
      "validation_failed",
    );
  });
  it("결제 없어 취소에서 남은 대조 할 일의 입금은 취소 뒤 입금 환불 미리보기로 이어진다", async () => {
    await oldLateClaim(now);
    const cancelled = await overdueDecision(new Date(+now + 1), "cancel");
    expect(cancelled.status).toBe(200);
    const saved = await success<Record<string, unknown>>(await request(`/${shop.paymentRequestId}`), "PaymentRequest");
    await success(
      await arrived(20000, String(saved.revision), newRequestKey(), shop.paymentRequestId, new Date(+now + 2)),
    );
    expect(await openRefundTasks()).toMatchObject([{ detail: { cause: "paid_after_cancel" } }]);
    expect(await previewIncoming("paid_after_cancel")).toMatchObject({
      receivedAmount: 20000,
      calculatedAmount: 20000,
    });
    await expectProblem(
      await request(
        `/api/owner/orders/${shop.orderId}/refund-preview?cause=over_received&paymentRequestId=${shop.paymentRequestId}`,
      ),
      "validation_failed",
    );
    expect(
      await success(
        await request(`/api/owner/orders/${shop.orderId}/refund-preview?cause=customer_cancel`),
        "RefundPreview",
      ),
    ).toMatchObject({ receivedAmount: 20000, calculatedAmount: 0, basis: { excludedAmount: 20000 } });
    // refunds_unconfirmed가 같은 안내의 입금 합계를 셈해 paid_after_cancel 행을 받아 준다.
    await syntheticRefund("paid_after_cancel", 20000, 20000);
    expect(
      (
        await isolated.db.query("SELECT cause,counted_arrived_amount,amount FROM refunds WHERE payment_request_id=$1", [
          shop.paymentRequestId,
        ])
      ).rows,
    ).toEqual([{ cause: "paid_after_cancel", counted_arrived_amount: 20000, amount: 20000 }]);
  });
  it("SPEC-071 #2·3: 취소 뒤 입금과 이미 정한 환불 뒤 새 몫", async () => {
    await cancelledIncoming("no_payment");
    await success(await arrived(40000));
    expect(await openRefundTasks()).toMatchObject([
      {
        event_key: eventKeys.task("refund_decision", shop.paymentRequestId, 40000),
        detail: { cause: "paid_after_cancel" },
      },
    ]);
    expect(await previewIncoming("paid_after_cancel")).toMatchObject({
      receivedAmount: 40000,
      calculatedAmount: 40000,
    });
    await syntheticRefund("paid_after_cancel", 40000, 40000);
    await success(await arrived(40000, "2"));
    expect(await openRefundTasks()).toMatchObject([
      {
        event_key: eventKeys.task("refund_decision", shop.paymentRequestId, 80000),
        detail: { cause: "over_received" },
      },
    ]);
    expect(await previewIncoming("over_received")).toMatchObject({
      receivedAmount: 80000,
      refundedAmount: 40000,
      calculatedAmount: 40000,
    });
  });
  it("SPEC-071 #4: 확인된 결제는 유지하고 추가 입금 때 주문 revision을 올림", async () => {
    await syntheticOrderAmount(36000);
    await success(await decide());
    const key = newRequestKey();
    const orderBefore = (
      await isolated.db.query<{ lock_version: number; updated_at: Date }>(
        "SELECT lock_version,updated_at FROM orders WHERE id=$1",
        [shop.orderId],
      )
    ).rows;
    if (!orderBefore[0]) throw new Error("합성 주문 없음");
    await success(await arrived(36000, "2", key, shop.paymentRequestId, new Date(+now + 1)));
    const task = (await openRefundTasks())[0];
    expect(task).toMatchObject({ detail: { cause: "over_received" }, payment_request_id: shop.paymentRequestId });
    const replay = await arrived(36000, "2", key);
    expect(replay.headers.get("idempotency-replayed")).toBe("true");
    expect(await success(replay)).toMatchObject({ outcome: "done", paymentRequest: { arrivedAmount: 72000 } });
    expect(await previewIncoming("over_received")).toMatchObject({
      receivedAmount: 72000,
      confirmedAmount: 36000,
      calculatedAmount: 36000,
    });
    await expectProblem(await arrived(1, "2"), "version_conflict");
    await success(await arrived(1000, "3", newRequestKey(), shop.paymentRequestId, new Date(+now + 2)));
    expect(await openRefundTasks()).toEqual([task]);
    expect(await previewIncoming("over_received")).toMatchObject({ calculatedAmount: 37000 });
    expect(await state()).toMatchObject({ lock_version: 4, payments: 1, notices: 1, writes: 1, arrived_amount: 73000 });
    expect(await success(await arrived(36000, "2", key))).toMatchObject({
      outcome: "done",
      paymentRequest: { arrivedAmount: 73000, revision: "4" },
    });
    expect(
      (
        await isolated.db.query(
          "SELECT count(*)::int AS n FROM owner_alerts a JOIN owner_tasks t ON t.id=a.owner_task_id WHERE t.order_id=$1 AND t.kind='refund_decision'",
          [shop.orderId],
        )
      ).rows,
    ).toEqual([{ n: 1 }]);
    expect(
      (await isolated.db.query("SELECT lock_version,updated_at FROM orders WHERE id=$1", [shop.orderId])).rows,
    ).toEqual([{ lock_version: orderBefore[0].lock_version + 2, updated_at: new Date(+now + 2) }]);
    expect(
      (await isolated.db.query("SELECT arrived_at FROM payment_requests WHERE id=$1", [shop.paymentRequestId])).rows,
    ).toEqual([{ arrived_at: new Date(+now + 2) }]);
  });
  it("SPEC-071 #5: 불일치 취소 환불 뒤 추가 입금은 새 초과 몫", async () => {
    await syntheticOrderAmount(50000);
    await cancelledIncoming("shop", { mismatch: 30000 });
    await syntheticRefund("shop_cancel", 30000, 30000);
    await success(await arrived(20000));
    expect(await openRefundTasks()).toMatchObject([{ detail: { cause: "over_received" } }]);
    expect(await previewIncoming("over_received")).toMatchObject({
      receivedAmount: 50000,
      refundedAmount: 30000,
      calculatedAmount: 20000,
    });
  });
  it("주문에만 연결된 열린 취소 환불은 해당 안내에 연결하고 또 들어와도 사유·일을 유지", async () => {
    await cancelledIncoming("customer", { claim: true });
    const taskId = newUuid();
    await isolated.db.query(
      `INSERT INTO owner_tasks(id,shop_id,event_key,order_id,kind,wait_status,wait_due_at,opened_at,detail)
      VALUES($1,$2,$3,$4,'refund_decision','waiting',$5,$6,'{"cause":"customer_cancel","reason":"합성 사유"}')`,
      [taskId, shop.shopId, eventKeys.task("refund_decision", shop.orderId), shop.orderId, new Date(+now + 60000), now],
    );
    await success(await arrived(15000));
    await success(await arrived(1000, "2"));
    expect(await openRefundTasks()).toMatchObject([
      {
        id: taskId,
        payment_request_id: shop.paymentRequestId,
        detail: { cause: "customer_cancel", reason: "합성 사유" },
      },
    ]);
    expect(await previewIncoming("customer_cancel")).toMatchObject({ receivedAmount: 16000, calculatedAmount: 16000 });
    await expectProblem(
      await request(
        `/api/owner/orders/${shop.orderId}/refund-preview?cause=paid_after_cancel&paymentRequestId=${shop.paymentRequestId}`,
      ),
      "validation_failed",
    );
  });
  it("기한 지난 진행 주문 거절, 취소된 만료 안내 허용 및 금액 합계 한도", async () => {
    await expire(new Date(+now + 120000));
    const revision = String((await state())?.version);
    await expectProblem(await arrived(1000, revision), "slot_released");
    await cancelledIncoming("no_payment", { expired: true });
    await success(await arrived(350000, revision));
    await expectProblem(await arrived(1, String(Number(revision) + 1)), "validation_failed");
    expect(await state()).toMatchObject({ arrived_amount: 350000 });
  });
  it("TASK-102 WBS: 취소 전 닫힌 차액 15,000원과 취소 뒤 1,000원의 사유·계산값 유지", async () => {
    await success(await decide());
    const { id } = await closedDifference("closed");
    await success(await arrived(15000, "1", newRequestKey(), id));
    const task = (await openRefundTasks())[0];
    expect(task).toMatchObject({ payment_request_id: id, detail: { cause: "over_received" } });
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=$2 WHERE id=$1", [
        shop.orderId,
        new Date(+now + 1),
      ]);
      await tx.query(
        "UPDATE slot_holds SET status='released',released_at=$2,release_reason='order_cancelled' WHERE order_id=$1",
        [shop.orderId, new Date(+now + 1)],
      );
    });
    await success(await arrived(1000, "2", newRequestKey(), id, new Date(+now + 2)));
    expect(await openRefundTasks()).toEqual([task]);
    expect(await previewIncoming("over_received", id)).toMatchObject({
      receivedAmount: 51000,
      calculatedAmount: 16000,
    });
    expect(
      await success(
        await request(`/api/owner/orders/${shop.orderId}/refund-preview?cause=customer_cancel`),
        "RefundPreview",
      ),
    ).toMatchObject({ receivedAmount: 51000, calculatedAmount: 35000, basis: { excludedAmount: 16000 } });
    await expectProblem(
      await request(`/api/owner/orders/${shop.orderId}/refund-preview?cause=paid_after_cancel&paymentRequestId=${id}`),
      "validation_failed",
    );
  });
  it("진행 주문의 만료 차액은 변경 요청이 차액 없어 닫혔을 때만 기록", async () => {
    await success(await decide());
    const { id, change } = await closedDifference("expired", false);
    await expectProblem(await arrived(1000, "1", newRequestKey(), id), "invalid_state");
    await isolated.db.query("UPDATE change_requests SET status='closed_no_difference',closed_at=$2 WHERE id=$1", [
      change,
      now,
    ]);
    await success(await arrived(1000, "1", newRequestKey(), id));
    expect(await previewIncoming("over_received", id)).toMatchObject({ receivedAmount: 36000, calculatedAmount: 1000 });
    expect(await state()).toMatchObject({ status: "confirmed", lock_version: 3, payments: 1 });
  });
  it("384에서 만든 열린 초과 환불 업무를 그대로 재사용", async () => {
    await success(
      await request(`/${shop.paymentRequestId}/reconciliation`, {
        baseRevision: "1",
        result: "mismatch",
        mismatchAmount: 40000,
      }),
    );
    await success(await resolve("excess_returned", "2"));
    const task = (await openRefundTasks())[0];
    expect(task).toMatchObject({
      event_key: eventKeys.task("refund_decision", shop.paymentRequestId),
      detail: { cause: "over_received" },
    });
    await success(await arrived(1234, "3"));
    expect(await openRefundTasks()).toEqual([task]);
    expect(await previewIncoming("over_received")).toMatchObject({ receivedAmount: 41234, calculatedAmount: 6234 });
  });
  it("API-059 들어옴 인증·가게·상태·입력과 비공개 금액", async () => {
    await claimed();
    await expectProblem(await arrived(1), "invalid_state");
    await cancelledIncoming("no_payment");
    await isolated.db.query(
      "UPDATE owner_tasks SET closed_at=$2,wait_status='answered' WHERE order_id=$1 AND kind='payment_claim'",
      [shop.orderId, now],
    );
    const other = await createShop(isolated.db, "다른 합성 가게");
    await expectProblem(await arrived(12345, "1", newRequestKey(), other.paymentRequestId), "not_found");
    await expectProblem(
      await request(
        `/${shop.paymentRequestId}/reconciliation`,
        { baseRevision: "1", result: "arrived", arrivedAmount: 1 },
        newRequestKey(),
        { login: false },
      ),
      "unauthenticated",
    );
    for (const amount of [0, -1, 1.5, 100000001]) await expectProblem(await arrived(amount), "validation_failed");
    await success(await arrived(29123));
    const notices = await isolated.db.query("SELECT body FROM notifications WHERE order_id=$1", [shop.orderId]);
    const access = await isolated.db.query("SELECT to_jsonb(a) AS record FROM access_logs a WHERE shop_id=$1", [
      shop.shopId,
    ]);
    const keys = await isolated.db.query(
      "SELECT response_ref FROM request_keys WHERE actor_kind='owner' AND actor_id=$1",
      [shop.ownerId],
    );
    expect(JSON.stringify([logs, notices.rows, access.rows, keys.rows])).not.toMatch(/29123|합성입금자/);
    expect(
      (await isolated.db.query("SELECT count(*)::int AS n FROM operator_demo_deposits WHERE shop_id=$1", [shop.shopId]))
        .rows,
    ).toEqual([{ n: 0 }]);
    for (const table of ["ai_calls", "ai_tool_calls"])
      expect(
        (await isolated.db.query(`SELECT count(*)::int AS n FROM ${table} WHERE shop_id=$1`, [shop.shopId])).rows,
      ).toEqual([{ n: 0 }]);
  });
  it.each(["wait", "cancel"] as const)(
    "들어옴과 기한 지남 %s 경합: 옛 안내를 결제로 확인하지 않음",
    async (decision) => {
      await oldLateClaim(now);
      const [entry, choice] = await Promise.all([arrived(1500, "3"), overdueDecision(new Date(+now + 1), decision)]);
      expect(choice.status, await choice.clone().text()).toBe(200);
      expect(entry.status).toBe(409);
      const saved = await success<Record<string, unknown>>(
        await request(`/${shop.paymentRequestId}`),
        "PaymentRequest",
      );
      expect(saved).toMatchObject({ status: "closed", arrivedAmount: null });
      await success(
        await arrived(1500, String(saved.revision), newRequestKey(), shop.paymentRequestId, new Date(+now + 2)),
      );
      expect(
        (await isolated.db.query("SELECT arrived_amount FROM payment_requests WHERE id=$1", [shop.paymentRequestId]))
          .rows,
      ).toEqual([{ arrived_amount: 1500 }]);
      expect(
        (await isolated.db.query("SELECT count(*)::int AS n FROM payments WHERE order_id=$1", [shop.orderId])).rows,
      ).toEqual([{ n: 0 }]);
    },
  );
  it("같은 버전의 들어옴 두 번 중 하나만 쓰고 접속기록 실패는 롤백", async () => {
    await cancelledIncoming("no_payment");
    const before = await state();
    await expectProblem(
      await request(
        `/${shop.paymentRequestId}/reconciliation`,
        { baseRevision: "1", result: "arrived", arrivedAmount: 20000 },
        newRequestKey(),
        { failLog: true },
      ),
      "internal",
    );
    expect(await state()).toEqual(before);
    expect(await openRefundTasks()).toEqual([]);
    const results = await Promise.all([arrived(20000), arrived(20000)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await state()).toMatchObject({ arrived_amount: 20000, version: 2 });
    expect(await openRefundTasks()).toHaveLength(1);
  });
  it("같은 요청 키의 동시 들어옴과 재생은 한 번만 계상한다", async () => {
    await cancelledIncoming("no_payment");
    const key = newRequestKey();
    const [first, second] = await Promise.all([arrived(20000, "1", key), arrived(20000, "1", key)]);
    expect([first.status, second.status]).toContain(200);
    for (const response of [first, second]) {
      if (response.status === 200) await success(response);
      else await expectProblem(response, "request_in_progress");
    }
    const replay = await arrived(20000, "1", key);
    expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
    expect(await success(replay)).toMatchObject({ paymentRequest: { arrivedAmount: 20000, revision: "2" } });
    expect(await openRefundTasks()).toHaveLength(1);
    await expectProblem(await arrived(21000, "1", key), "idempotency_key_reused");
  });
  it("제한 역할은 직접 금액·보존 시각 열을 쓰지 않고 함수는 잘못된 상태·가게·버전을 거절", async () => {
    const runtime = connect();
    try {
      const fn = "public.record_unmatched_payment";
      const result = await runtime.query(
        "SELECT has_column_privilege(current_user,'payment_requests','arrived_amount','UPDATE') AS amount,has_column_privilege(current_user,'orders','finished_at','UPDATE') AS finished",
      );
      expect(result.rows).toEqual([{ amount: false, finished: false }]);
      const call = (args: readonly unknown[]) => runtime.query(`SELECT ${fn}($1,$2,$3,$4,$5,$6,$7) AS allowed`, args);
      const args = [shop.shopId, shop.orderId, shop.paymentRequestId, 1, now, 1000, new Date(+now + 60000)] as const;
      expect((await call(args)).rows).toEqual([{ allowed: false }]); // open
      await cancelledIncoming("no_payment");
      const other = await createShop(isolated.db, "다른 합성 가게");
      for (const invalid of [
        [other.shopId, ...args.slice(1)],
        [args[0], other.orderId, ...args.slice(2)],
        [args[0], args[1], other.paymentRequestId, ...args.slice(3)],
        [...args.slice(0, 3), 0, ...args.slice(4)],
        [...args.slice(0, 5), 350001, args[6]],
        [...args.slice(0, 6), new Date(+now - 1000)],
        [...args.slice(0, 5), null, null],
      ])
        expect((await call(invalid)).rows).toEqual([{ allowed: false }]);
      expect(await state()).toMatchObject({ arrived_amount: null, version: 1 });
      expect(await openRefundTasks()).toEqual([]);
    } finally {
      await runtime.close();
    }
  });
  function latch() {
    let release = () => {};
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { ready, release };
  }
  function gatedConnector(match: string, reached: () => void, after?: Promise<void>): DbConnector {
    return () => {
      const db = connect();
      return {
        query: (sql, params) => db.query(sql, params),
        transaction: (fn) =>
          db.transaction((tx) =>
            fn({
              query: async <R = Record<string, unknown>>(sql: string, params?: readonly unknown[]) => {
                if (sql.includes(match) && after === undefined) reached();
                const result = await tx.query<R>(sql, params);
                if (sql.includes(match) && after !== undefined) {
                  reached();
                  await after;
                }
                return result;
              },
            }),
          ),
        abort: () => db.abort(),
        close: () => db.close(),
      };
    };
  }
  it("들어옴이 정기 삭제보다 먼저 잠그면 삭제를 건너뛰고 보존 시계가 비워진다", async () => {
    const finished = new Date(+now - 29 * 86400000);
    const due = new Date(+now + 2 * 86400000);
    await cancelledIncoming("no_payment", { finished });
    const locked = latch(),
      release = latch();
    const connector = gatedConnector("public.record_unmatched_payment", locked.release, release.ready);
    const entry = request(
      `/${shop.paymentRequestId}/reconciliation`,
      { baseRevision: "1", result: "arrived", arrivedAmount: 1000 },
      newRequestKey(),
      { connector },
    );
    const purgeDb = roleConnection(isolated.connect(), purgeRole);
    try {
      // 커밋 전 실제 제한 함수가 잠근 주문에 정기 삭제의 단건 처리기가 접근한다.
      await Promise.race([
        locked.ready,
        entry.then((r) => {
          throw new Error(`입금 함수 미도달 ${r.status}`);
        }),
      ]);
      expect(
        await shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), purgeDb).transaction((tx) =>
          purgeOrder(tx, shop.orderId, due),
        ),
      ).toBe(0);
    } finally {
      release.release();
      await purgeDb.close();
    }
    await success(await entry);
    expect(
      (
        await isolated.db.query("SELECT finished_at,personal_data_purged_at,lock_version FROM orders WHERE id=$1", [
          shop.orderId,
        ])
      ).rows,
    ).toEqual([{ finished_at: null, personal_data_purged_at: null, lock_version: 2 }]);
    expect(await openRefundTasks()).toHaveLength(1);
    const after = roleConnection(isolated.connect(), purgeRole);
    try {
      expect(
        await shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), after).transaction((tx) =>
          purgeOrder(tx, shop.orderId, due),
        ),
      ).toBe(0);
    } finally {
      await after.close();
    }
  });
  it("정기 삭제가 먼저 잠그면 들어옴은 삭제 커밋 뒤 404이며 새 기록은 없다", async () => {
    const finished = new Date(+now - 29 * 86400000);
    const due = new Date(+now + 2 * 86400000);
    await cancelledIncoming("no_payment", { finished });
    const locked = latch(),
      release = latch(),
      entryAttempt = latch();
    const purgeDb = roleConnection(isolated.connect(), purgeRole);
    const purge = shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), purgeDb).transaction(
      async (tx) => {
        const n = await purgeOrder(tx, shop.orderId, due);
        locked.release();
        await release.ready;
        return n;
      },
    );
    let entry: Promise<Response> | undefined;
    try {
      await Promise.race([
        locked.ready,
        purge.then((n) => {
          throw new Error(`삭제 잠금 미도달 ${n}`);
        }),
      ]);
      entry = request(
        `/${shop.paymentRequestId}/reconciliation`,
        { baseRevision: "1", result: "arrived", arrivedAmount: 1000 },
        newRequestKey(),
        { connector: gatedConnector("FOR UPDATE OF o", entryAttempt.release) },
      );
      await Promise.race([
        entryAttempt.ready,
        entry.then((r) => {
          throw new Error(`주문 잠금 미도달 ${r.status}`);
        }),
      ]);
    } finally {
      release.release();
    }
    try {
      expect(await purge).toBe(1);
    } finally {
      await purgeDb.close();
    }
    if (!entry) throw new Error("입금 요청 없음");
    await expectProblem(await entry, "not_found");
    expect(await openRefundTasks()).toEqual([]);
    expect(
      (await isolated.db.query("SELECT arrived_amount FROM payment_requests WHERE id=$1", [shop.paymentRequestId]))
        .rows,
    ).toEqual([{ arrived_amount: null }]);
  });
  it("보존 30일 경계가 지난 미삭제 주문도 404로 유지", async () => {
    await cancelledIncoming("no_payment", { finished: new Date(+now - 30 * 86400000) });
    await expectProblem(await arrived(1000), "not_found");
    expect(await openRefundTasks()).toEqual([]);
  });
  it("미입금은 현재 안내의 대조만 닫고 정기 복구가 실제 종료 시각을 기록", async () => {
    await cancelledIncoming("no_payment", { claim: true });
    const other = newUuid();
    await isolated.db.query(
      `INSERT INTO payment_requests(id,shop_id,order_id,kind,event_key,status,amount,payment_account_id,issued_at,delivered_at,due_at,due_cap_at,closed_at,close_reason)
      SELECT $2,shop_id,order_id,'reissue',$3,'closed',amount,payment_account_id,issued_at,delivered_at,due_at,due_cap_at,$4,'order_cancelled' FROM payment_requests WHERE id=$1`,
      [shop.paymentRequestId, other, eventKeys.pay(shop.paymentRequestId, "reissue"), now],
    );
    await isolated.db.query(
      "INSERT INTO owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,opened_at) VALUES($1,$2,$3,$4,'arrival_check',$5)",
      [shop.shopId, eventKeys.task("arrival_check", other), shop.orderId, other, now],
    );
    await success(await decide("not_received"));
    expect(
      (
        await isolated.db.query(
          "SELECT payment_request_id,closed_at FROM owner_tasks WHERE order_id=$1 AND kind='arrival_check' ORDER BY payment_request_id",
          [shop.orderId],
        )
      ).rows,
    ).toEqual(
      expect.arrayContaining([
        { payment_request_id: shop.paymentRequestId, closed_at: now },
        { payment_request_id: other, closed_at: null },
      ]),
    );
    const finish = () =>
      isolated.db.query("SELECT public.finish_settled_order($1,$2,$3) AS finished", [shop.shopId, shop.orderId, now]);
    expect((await finish()).rows).toEqual([{ finished: false }]);
    await success(await decideId(other, "not_received", "1"));
    expect(
      (
        await isolated.db.query("SELECT arrived_amount,arrived_at,version FROM payment_requests WHERE id=$1", [
          shop.paymentRequestId,
        ])
      ).rows,
    ).toEqual([{ arrived_amount: null, arrived_at: null, version: 2 }]);
    expect(
      (
        await isolated.db.query(
          "SELECT detail->>'result' AS result FROM owner_tasks WHERE payment_request_id=$1 AND kind='arrival_check'",
          [shop.paymentRequestId],
        )
      ).rows,
    ).toEqual([{ result: "not_received" }]);
    const purgeDb = roleConnection(isolated.connect(), purgeRole);
    try {
      const tally = await runPurge(purgeDb, { now, storage: () => new MemoryStore(), log: () => {} });
      expect(tally.failed).toBe(0);
    } finally {
      await purgeDb.close();
    }
    expect((await isolated.db.query("SELECT finished_at FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
      { finished_at: now },
    ]);
    expect(await openRefundTasks()).toEqual([]);
  });
});
