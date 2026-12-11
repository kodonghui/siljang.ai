import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { sealAccountNumber } from "../src/account-number";
import { createApp } from "../src/app";
import { shiftDate } from "../src/calendar-input";
import { showConfirmCard } from "../src/confirm-card-store";
import { customerNoticeContents } from "../src/customer-notice-content";
import { recordPaymentNoticeDelivery } from "../src/customer-notice-store";
import { createCustomerNoticeHandler } from "../src/customer-notices";
import { pgConnector } from "../src/db";
import { eventKeys } from "../src/event-keys";
import { runDueJobs } from "../src/job-runner";
import { runnableJobs } from "../src/jobs";
import { deferredKakaoMessages } from "../src/kakao-deferred";
import type { KakaoEvents } from "../src/kakao-event";
import { kakaoPaymentMessage } from "../src/kakao-payment-message";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { ApiError } from "../src/problem";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { expireOrderSlotInTransaction, holdOrderSlot } from "../src/slot-holds";
import { shopLocalToUtc, toShopLocal } from "../src/time";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newRequestKey, newUuid, TEST_DATABASE_URL, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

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
      "INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status,created_at) SELECT shop_id,pickup_day,id,$2,$3,'held',$4 FROM orders WHERE id=$1",
      [
        shop.orderId,
        shop.paymentRequestId,
        eventKeys.hold(shop.orderId, shop.paymentRequestId),
        new Date(+now - 13 * 3600000),
      ],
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
    opts: { login?: boolean; failLog?: boolean; at?: Date; sendEnabled?: boolean } = {},
  ) {
    const app = createApp({
      connect: opts.failLog ? failingAccessInsert(connect) : connect,
      scopes: {
        owner: async () => {
          if (opts.login === false) throw new ApiError("unauthenticated");
          return createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId });
        },
      },
      services: { now: () => opts.at ?? now, fieldCrypto: fc, customerNoticeSendEnabled: opts.sendEnabled ?? false },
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
    } = await isolated.db.query<{ status: string; lock_version: number; pickup_at: Date; finished_at: Date | null }>(
      "SELECT status, lock_version, pickup_at, finished_at FROM orders WHERE id=$1",
      [id],
    );
    if (!order) throw new Error("synthetic order missing");
    const { rows: payments } = await isolated.db.query<{
      id: string;
      kind: string;
      status: string;
      event_key: string;
      amount: number;
      requested_amount: number | null;
      needs_amount_confirm: boolean;
      amount_confirmed_at: Date | null;
      payment_account_id: string;
      delivered_at: Date | null;
      due_at: Date;
      due_cap_at: Date;
      claimed_at: Date | null;
      depositor_name: string | null;
      claim_card_id: string | null;
      close_reason: string | null;
      closed_at: Date | null;
    }>(
      "SELECT id,kind,status,event_key,amount,requested_amount,needs_amount_confirm,amount_confirmed_at,payment_account_id,delivered_at,due_at,due_cap_at,claimed_at,depositor_name,claim_card_id,close_reason,closed_at FROM payment_requests WHERE order_id=$1 ORDER BY issued_at,id",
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

  async function sibling(): Promise<{ orderId: string; paymentRequestId: string }> {
    const draftId = newUuid(),
      quoteId = newUuid(),
      orderId = newUuid(),
      detailId = newUuid(),
      paymentRequestId = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query("SET CONSTRAINTS ALL DEFERRED");
      await tx.query(
        "INSERT INTO order_drafts SELECT(jsonb_populate_record(NULL::order_drafts,to_jsonb(d)||$2::jsonb)).* FROM order_drafts d WHERE d.id=$1",
        [shop.draftId, JSON.stringify({ id: draftId })],
      );
      await tx.query(
        "INSERT INTO quotes SELECT(jsonb_populate_record(NULL::quotes,to_jsonb(q)||$2::jsonb)).* FROM quotes q WHERE q.id=$1",
        [shop.quoteId, JSON.stringify({ id: quoteId, draft_id: draftId })],
      );
      await tx.query(
        "INSERT INTO orders SELECT(jsonb_populate_record(NULL::orders,to_jsonb(o)||$2::jsonb)).* FROM orders o WHERE o.id=$1",
        [
          shop.orderId,
          JSON.stringify({
            id: orderId,
            order_no: orderId.replaceAll("-", "").slice(0, 8).toUpperCase(),
            draft_id: draftId,
            lock_version: 1,
          }),
        ],
      );
      await tx.query(
        "INSERT INTO order_details SELECT(jsonb_populate_record(NULL::order_details,to_jsonb(d)||$2::jsonb)).* FROM order_details d WHERE d.order_id=$1 AND d.version=1",
        [shop.orderId, JSON.stringify({ id: detailId, order_id: orderId, quote_id: quoteId })],
      );
      await tx.query(
        "INSERT INTO payment_requests SELECT(jsonb_populate_record(NULL::payment_requests,to_jsonb(p)||$2::jsonb)).* FROM payment_requests p WHERE p.id=$1",
        [
          shop.paymentRequestId,
          JSON.stringify({ id: paymentRequestId, order_id: orderId, event_key: `pay:${orderId}:first` }),
        ],
      );
    });
    await isolated.db.query("UPDATE payment_requests SET due_at=$2,due_cap_at=$3 WHERE id=$1", [
      paymentRequestId,
      new Date(+now + 60000),
      new Date(+now + 120000),
    ]);
    return { orderId, paymentRequestId };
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
    if (!payment) throw new Error("reissued payment missing");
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
    const cutoff = shopLocalToUtc(
      shiftDate(toShopLocal(state.order.pickup_at, "Asia/Seoul").date, -2),
      "18:00",
      "Asia/Seoul",
    );
    expect(payment.due_cap_at).toEqual(cutoff);
    expect(state.tasks).toEqual([{ payment_request_id: shop.paymentRequestId, closed_at: now }]);
    expect(state.notices).toEqual([
      { event_key: eventKeys.notice(payment.id, "payment_request"), kind: "payment_request", status: "deferred" },
    ]);
    const repeated = await call(undefined, key);
    expect(repeated.headers.get("Idempotency-Replayed")).toBe("true");
    expect(await success(repeated)).toEqual(response);
    await expectProblem(await call({ baseRevision: "3", decision: "cancel" }, key), "idempotency_key_reused");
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
    expect(result.confirm).toEqual([expect.objectContaining({ kind: "past_cutoff" })]);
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

  it("남은 자리 0·휴무·마감 지난 날: 확인 세 가지를 각각 요구하고 past_cutoff만 확인하면 저장하지 않는다", async () => {
    const pickup = new Date(+now + 24 * 3600000);
    await nearPickup(pickup);
    const other = await sibling();
    await run();
    await isolated.db.query(
      "INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status) SELECT shop_id,pickup_day,id,$2,$3,'held' FROM orders WHERE id=$1",
      [other.orderId, other.paymentRequestId, eventKeys.hold(other.orderId, other.paymentRequestId)],
    );
    await isolated.db.query("UPDATE calendar_days SET closed=true WHERE shop_id=$1", [shop.shopId]);
    const before = await snapshot();
    const required = await expectProblem(await call(), "confirmation_required");
    expect(required.confirm).toEqual(
      expect.arrayContaining(
        ["closed_day", "overbooking", "past_cutoff"].map((kind) => expect.objectContaining({ kind })),
      ),
    );
    expect(required.confirm).toHaveLength(3);
    const cutoffOnly = await expectProblem(
      await call({ baseRevision: "2", decision: "wait", confirm: ["past_cutoff"] }),
      "confirmation_required",
    );
    expect(cutoffOnly.confirm).toEqual([
      expect.objectContaining({ kind: "closed_day" }),
      expect.objectContaining({ kind: "overbooking" }),
    ]);
    expect(await snapshot()).toEqual(before);
    const remaining = await expectProblem(
      await call({ baseRevision: "2", decision: "wait", confirm: ["past_cutoff", "closed_day"] }),
      "confirmation_required",
    );
    expect(remaining.confirm).toEqual([expect.objectContaining({ kind: "overbooking" })]);
    expect(await snapshot()).toEqual(before);
    await success(
      await call({ baseRevision: "2", decision: "wait", confirm: ["past_cutoff", "closed_day", "overbooking"] }),
    );
    expect((await snapshot()).holds[1]).toMatchObject({ status: "held", overbooked: true });
  });

  it("SPEC-038 #2·#4: 실제 남은 자리 0인 날은 추가 수락 확인 없이는 연장하지 않는다", async () => {
    const other = await sibling();
    await run();
    await isolated.db.query(
      "INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status) SELECT shop_id,pickup_day,id,$2,$3,'held' FROM orders WHERE id=$1",
      [other.orderId, other.paymentRequestId, eventKeys.hold(other.orderId, other.paymentRequestId)],
    );
    const before = await snapshot();
    const result = await expectProblem(await call(), "confirmation_required");
    expect(result.confirm).toEqual([expect.objectContaining({ kind: "overbooking" })]);
    expect(await snapshot()).toEqual(before);
    await success(await call({ baseRevision: "2", decision: "wait", confirm: ["overbooking"] }));
    expect((await snapshot()).holds[1]).toMatchObject({ status: "held", overbooked: true });
    expect(
      (
        await isolated.db.query("SELECT count(*)::int AS n FROM slot_holds WHERE shop_id=$1 AND status='held'", [
          shop.shopId,
        ])
      ).rows,
    ).toEqual([{ n: 2 }]);
  });

  it("마지막 자리 경쟁: 연장과 다른 주문의 자리 잡기 중 하나만 추가 확인 없이 성공한다", async () => {
    const other = await sibling();
    await run();
    const db = connect();
    try {
      const [response, hold] = await Promise.all([
        call(),
        holdOrderSlot(shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "task099_capacity" }), db), {
          ...other,
          now,
        }),
      ]);
      if (response.status === 200) {
        await success(response);
        expect(hold.kind).toBe("day_full");
      } else {
        const problem = await expectProblem(response, "confirmation_required");
        expect(problem.confirm).toEqual([expect.objectContaining({ kind: "overbooking" })]);
        expect(hold.kind).toBe("held");
        expect((await snapshot()).payments).toHaveLength(1);
      }
      expect(
        (
          await isolated.db.query("SELECT count(*)::int AS n FROM slot_holds WHERE shop_id=$1 AND status='held'", [
            shop.shopId,
          ])
        ).rows,
      ).toEqual([{ n: 1 }]);
    } finally {
      await db.close();
    }
  });

  it.each([true, false])(
    "두 연장 요청의 경합(같은 키=%s): 새 안내·자리 하나와 기존 할 일 닫기 한 번",
    async (sameKey) => {
      await run();
      const key = newRequestKey();
      const responses = await Promise.all([call(undefined, key), call(undefined, sameKey ? key : newRequestKey())]);
      expect(responses.some((response) => response.status === 200)).toBe(true);
      for (const response of responses) {
        if (response.status === 200) await success(response);
        else await expectProblem(response, sameKey ? "request_in_progress" : "version_conflict");
      }
      const state = await snapshot();
      expect(state.payments).toHaveLength(2);
      expect(state.holds.filter((h) => h.status === "held")).toHaveLength(1);
      expect(state.tasks).toEqual([{ payment_request_id: shop.paymentRequestId, closed_at: now }]);
      expect(state.notices).toHaveLength(1);
    },
  );

  it("픽업 자동 취소와 연장 경합은 취소 뒤 새 안내를 만들지 않는다", async () => {
    const pickup = new Date(+now + 1000);
    await nearPickup(pickup);
    await run();
    const [response] = await Promise.all([
      call({ baseRevision: "2", decision: "wait", confirm: ["past_cutoff"] }),
      run(pickup),
    ]);
    if (response.status === 200) await success(response);
    else await expectProblem(response, "invalid_state");
    // 실행기의 분별 작업 순서에 따라 만료를 먼저 기록한 다음 실행에서 취소한다.
    await run(pickup);
    await run(pickup);
    const state = await snapshot();
    expect(state.order.status).toBe("cancelled");
    expect(state.holds.filter((h) => h.status === "held")).toHaveLength(0);
    expect(state.notices.filter((n) => n.kind === "cancelled")).toHaveLength(1);
    expect(state.payments.filter((p) => p.status === "open")).toHaveLength(0);
    await expectProblem(
      await call(
        { baseRevision: String(state.order.lock_version), decision: "wait", confirm: ["past_cutoff"] },
        newRequestKey(),
        shop.orderId,
        { at: pickup },
      ),
      "invalid_state",
    );
  });

  it("다시 낸 결제가 또 기한 지남이면 새 할 일과 새 안내 한 건이 이어진다", async () => {
    await run();
    await success(await call());
    const state = await snapshot();
    const first = state.payments[1];
    if (!first) throw new Error("reissued payment missing");
    const at = new Date(+now + 1000);
    await isolated.db.query("UPDATE payment_requests SET delivered_at=$2,due_at=$3 WHERE id=$1", [first.id, now, at]);
    await Promise.all([run(at), run(at)]);
    const overdue = await snapshot();
    expect(overdue.order.status).toBe("payment_overdue");
    expect(overdue.tasks).toEqual([
      { payment_request_id: shop.paymentRequestId, closed_at: now },
      { payment_request_id: first.id, closed_at: null },
    ]);
    await success(await call({ baseRevision: "4", decision: "wait" }, newRequestKey(), shop.orderId, { at }));
    const result = await snapshot();
    expect(result.payments).toHaveLength(3);
    expect(result.payments[2]).toMatchObject({ status: "open", event_key: eventKeys.pay(first.id, "reissue") });
    expect(result.tasks).toEqual([
      { payment_request_id: shop.paymentRequestId, closed_at: now },
      { payment_request_id: first.id, closed_at: at },
    ]);
    expect(result.notices).toHaveLength(2);
  });

  it.each([true, false])(
    "SPEC-076: 옛 안내의 새 금액 미확인=%s, 같은 금액·요청 견적과 현재 계좌를 사용한다",
    async (unconfirmed) => {
      await isolated.db.transaction(async (tx) => {
        await tx.query("UPDATE quotes SET amount=25000,order_kind='custom' WHERE id=$1", [shop.quoteId]);
        await tx.query("UPDATE order_details SET amount=25000 WHERE order_id=$1 AND version=1", [shop.orderId]);
        await tx.query(
          `INSERT INTO order_details(shop_id,order_id,version,source,quote_id,price_list_id,pickup_at,allergy_consent,allergy_consent_version,allergy_consent_at,amount,amount_change_reason)
        SELECT shop_id,order_id,2,'owner_amount_change',quote_id,price_list_id,pickup_at,allergy_consent,allergy_consent_version,allergy_consent_at,35000,'합성 추가 장식' FROM order_details WHERE order_id=$1 AND version=1`,
          [shop.orderId],
        );
        await tx.query(
          "UPDATE orders SET version=2,kind='custom',accepted_at=requested_at,accepted_version=2 WHERE id=$1",
          [shop.orderId],
        );
        await tx.query(
          "UPDATE payment_requests SET requested_amount=25000,needs_amount_confirm=true,amount_confirmed_at=CASE WHEN $2 THEN NULL ELSE delivered_at END,delivered_at=CASE WHEN $2 THEN NULL ELSE delivered_at END,due_cap_at=CASE WHEN $2 THEN due_at ELSE due_cap_at END WHERE id=$1",
          [shop.paymentRequestId, unconfirmed],
        );
      });
      await run();
      const account = newUuid();
      const syntheticNumber = "123456789012";
      const sealed = await sealAccountNumber(fc, syntheticNumber, "payment_accounts.account_number", shop.shopId);
      await isolated.db.transaction(async (tx) => {
        await tx.query("UPDATE payment_accounts SET retired_at=$2 WHERE id=$1", [shop.paymentAccountId, now]);
        await tx.query(
          "INSERT INTO payment_accounts (id,shop_id,bank_name,account_number_enc,account_last4,holder_name,card_payment_url) VALUES($1,$2,'시험은행',$3,$4,'시험사장','https://pay.example/new')",
          [account, shop.shopId, sealed.enc, sealed.last4],
        );
      });
      await linkTestChannel(isolated.db, shop.channelId);
      await isolated.db.query("UPDATE customers SET channel_friend=true WHERE id=$1", [shop.customerId]);
      await isolated.db.query("UPDATE kakao_channels SET event_status='ready',event_checked_at=$2 WHERE id=$1", [
        shop.channelId,
        now,
      ]);
      const response = await success(await call(undefined, newRequestKey(), shop.orderId, { sendEnabled: true }));
      expect(response).toMatchObject({ paymentRequest: { amount: 35000, needsAmountConfirm: unconfirmed } });
      const state = await snapshot();
      const payment = state.payments[1];
      if (!payment) throw new Error("reissued payment missing");
      expect(state.notices).toEqual([
        { event_key: eventKeys.notice(payment.id, "payment_request"), kind: "payment_request", status: "pending" },
      ]);
      expect(state.payments[1]).toMatchObject({
        amount: 35000,
        requested_amount: 25000,
        needs_amount_confirm: unconfirmed,
        amount_confirmed_at: null,
        payment_account_id: account,
        delivered_at: null,
      });
      const db = connect();
      try {
        const contents = await shopRequestDb(
          createShopScope(shop.shopId, { kind: "job", job: "task099_notice" }),
          db,
        ).transaction(async (tx) => {
          const notice = await tx.found<{ id: string; body: string }>(
            "SELECT id,body FROM notifications WHERE shop_id=$1 AND event_key=$2",
            [eventKeys.notice(payment.id, "payment_request")],
          );
          return customerNoticeContents(
            tx,
            { id: notice.id, customerId: shop.customerId, kind: "payment_request", body: notice.body },
            now,
            () => {
              if (unconfirmed) throw new Error("must not decrypt account before amount confirm");
              return fc;
            },
          );
        });
        if (unconfirmed) {
          expect(contents).toEqual([
            expect.objectContaining({
              kind: "payment_notice",
              view: expect.objectContaining({
                state: "amount-confirm",
                amount: 35000,
                requestedQuote: expect.objectContaining({ amount: 25000 }),
              }),
            }),
          ]);
          expect(JSON.stringify(contents)).not.toContain(syntheticNumber);
          expect(JSON.stringify(contents)).not.toContain("https://pay.example/new");
        } else {
          expect(contents).toEqual([
            expect.objectContaining({
              kind: "payment_notice",
              view: expect.objectContaining({
                state: "normal",
                kind: "reissue",
                amount: 35000,
                account: expect.objectContaining({ number: syntheticNumber }),
                cardPaymentUrl: "https://pay.example/new",
              }),
            }),
          ]);
        }
      } finally {
        await db.close();
      }
    },
  );

  async function pressClaimCard(cardKey: string, at = now): Promise<Response> {
    const key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    return createApp({ connect, services: { now: () => at }, logSink: () => {} }).request(
      "/api/kakao/skills/card",
      {
        method: "POST",
        headers: { "content-type": "application/json", "Siljang-Skill-Key": key },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "합성 카드 입력",
            block: { id: "blk-card" },
            user: { id: shop.userKey, type: "botUserKey" },
          },
          action: { id: "synthetic-card", params: {}, clientExtra: { cardKey, choice: "confirm" } },
        }),
      },
      testEnv(),
    );
  }

  it("옛 결제 안내가 기한 지남일 때 만든 입금 알리기 카드는 연장 뒤 사용하지 못한다", async () => {
    await linkTestChannel(isolated.db, shop.channelId);
    await run();
    const card = await showConfirmCard(
      shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "task099_claim" }), isolated.db),
      {
        kind: "payment_claim",
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        orderId: shop.orderId,
        now,
      },
    );
    await success(await call());
    const before = await snapshot();
    const response = await pressClaimCard(card.cardKey);
    expect(response.status).toBe(200);
    expect(response.headers.get("Siljang-Outcome")).toBe("card_stale");
    expect(await snapshot()).toEqual(before);
    expect(
      (
        await isolated.db.query("SELECT kind FROM owner_tasks WHERE order_id=$1 AND kind='payment_claim'", [
          shop.orderId,
        ])
      ).rows,
    ).toEqual([]);
  });

  async function claimCard(at = now) {
    await linkTestChannel(isolated.db, shop.channelId);
    return showConfirmCard(
      shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "task099_claim" }), isolated.db),
      {
        kind: "payment_claim",
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        orderId: shop.orderId,
        now: at,
      },
    );
  }

  const waits = async () =>
    (
      await isolated.db.query(
        "SELECT payment_request_id,kind,wait_status,closed_at FROM owner_tasks WHERE order_id=$1 ORDER BY kind,payment_request_id",
        [shop.orderId],
      )
    ).rows;
  const alertKinds = async () =>
    (
      await isolated.db.query(
        "SELECT t.kind,a.kind AS alert_kind FROM owner_alerts a JOIN owner_tasks t ON a.owner_task_id=t.id WHERE t.order_id=$1 ORDER BY t.kind,a.kind",
        [shop.orderId],
      )
    ).rows;

  async function lateClaim(runFirst: boolean) {
    if (runFirst) await run();
    const card = await claimCard();
    const response = await pressClaimCard(card.cardKey);
    expect(response.status).toBe(200);
    expect(response.headers.get("Siljang-Outcome")).toBe("payment_claimed");
    const state = await snapshot();
    expect(state.order).toMatchObject({ status: "payment_overdue", lock_version: 2 });
    expect(state.payments[0]).toMatchObject({ status: "claimed", claimed_at: now, id: shop.paymentRequestId });
    expect(state.holds[0]).toMatchObject({ status: "released" });
    expect(await waits()).toEqual([
      { payment_request_id: shop.paymentRequestId, kind: "payment_claim", wait_status: "waiting", closed_at: null },
      { payment_request_id: shop.paymentRequestId, kind: "payment_overdue", wait_status: null, closed_at: null },
    ]);
    expect(await alertKinds()).toEqual([
      { kind: "payment_claim", alert_kind: "new_task" },
      { kind: "payment_overdue", alert_kind: "new_task" },
    ]);
    return state;
  }

  it.each([true, false])("SPEC-033·038: 기한 뒤 확인 요청(실행기 먼저=%s)을 연장 안내로 이관한다", async (runFirst) => {
    if (!runFirst)
      await isolated.db.query("UPDATE payment_requests SET due_at=$2 WHERE id=$1", [
        shop.paymentRequestId,
        new Date(+now - 1),
      ]);
    const before = await lateClaim(runFirst);
    const original = before.payments[0];
    const renewal = new Date(+now + 1000);
    const sealed = await sealAccountNumber(fc, "123456789012", "payment_accounts.account_number", shop.shopId);
    await isolated.db.query(
      "UPDATE payment_accounts SET account_number_enc=$2,account_last4=$3,card_payment_url='https://pay.example/reissue' WHERE id=$1",
      [shop.paymentAccountId, sealed.enc, sealed.last4],
    );
    await success(await call({ baseRevision: "2", decision: "wait" }, newRequestKey(), shop.orderId, { at: renewal }));
    const state = await snapshot();
    const payment = state.payments[1];
    if (!payment || !original) throw new Error("missing payment");
    expect(state.order).toMatchObject({ status: "awaiting_payment", lock_version: 3 });
    expect(state.payments[0]).toMatchObject({
      status: "closed",
      close_reason: "superseded",
      closed_at: renewal,
      claimed_at: now,
      depositor_name: original.depositor_name,
      claim_card_id: original.claim_card_id,
    });
    expect(payment).toMatchObject({
      status: "claimed",
      claimed_at: renewal,
      depositor_name: original.depositor_name,
      claim_card_id: null,
      event_key: eventKeys.pay(original.id, "reissue"),
      due_at: payment.due_cap_at,
      delivered_at: null,
    });
    expect(+payment.claimed_at!).toBeLessThan(+payment.due_at);
    expect(state.holds.filter((h) => h.status === "held")).toEqual([
      expect.objectContaining({ payment_request_id: payment.id }),
    ]);
    expect(await waits()).toEqual(
      expect.arrayContaining([
        { payment_request_id: original.id, kind: "payment_claim", wait_status: "answered", closed_at: renewal },
        { payment_request_id: original.id, kind: "payment_overdue", wait_status: null, closed_at: renewal },
        { payment_request_id: payment.id, kind: "payment_claim", wait_status: "waiting", closed_at: null },
      ]),
    );
    expect(await waits()).toHaveLength(3);
    expect(await alertKinds()).toHaveLength(3);
    // 전달 전과 뒤 모두 원래 확인 요청을 이어 가며 손님에게 중복 결제를 권하지 않는다.
    await run(new Date(+renewal + 1));
    const db = connect();
    const at = new Date(+renewal + 2000);
    try {
      await shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "claim_reissue_delivery" }), db).transaction(
        async (tx) => {
          const notice = await tx.found<{ id: string; body: string }>(
            "SELECT id,body FROM notifications WHERE shop_id=$1 AND event_key=$2",
            [eventKeys.notice(payment.id, "payment_request")],
          );
          const assertInheritedNotice = async (readAt: Date) => {
            const contents = await customerNoticeContents(
              tx,
              { id: notice.id, customerId: shop.customerId, kind: "payment_request", body: notice.body },
              readAt,
              () => fc,
            );
            const content = contents?.[0];
            if (!content || typeof content === "string" || content.kind !== "payment_notice")
              throw new Error("missing reissue notice");
            const message = JSON.stringify(kakaoPaymentMessage(content.view));
            const cap = toShopLocal(payment.due_cap_at, "Asia/Seoul");
            expect(message).toContain(`확인 기한 ${cap.date} ${cap.time}`);
            expect(message).not.toContain("12시간");
            expect(message).not.toContain("보내 주세요");
            expect(message).toContain("이미 입금하셨다면 다시 보내지 마세요");
            expect(message).not.toContain("카드로 결제");
            expect(content.view).toMatchObject({
              state: "normal",
              dueAt: payment.due_cap_at.toISOString(),
              inheritedClaim: true,
            });
            expect(content.view).not.toHaveProperty("deliveryWindow");
          };
          await assertInheritedNotice(at); // 전달 전
          await tx.run("UPDATE notifications SET status='delivered_on_reply',sent_at=$3 WHERE shop_id=$1 AND id=$2", [
            notice.id,
            at,
          ]);
          expect(await recordPaymentNoticeDelivery(tx, notice.id, shop.customerId, at)).toBe(true);
          await assertInheritedNotice(new Date(+at + 1)); // 전달 뒤
          await assertInheritedNotice(new Date(+at + 12 * 3600000 + 1)); // 일반 결제 기한 뒤, 상한 전
        },
      );
    } finally {
      await db.close();
    }
    const delivered = (await snapshot()).payments[1]!;
    expect(delivered.delivered_at).toEqual(at);
    expect(delivered.due_at).toEqual(new Date(+at + 12 * 3600000));
    expect(+delivered.claimed_at!).toBeLessThan(+delivered.due_at);
    const expiry = connect();
    try {
      const result = await shopRequestDb(
        createShopScope(shop.shopId, { kind: "job", job: "claimed_hold" }),
        expiry,
      ).transaction((tx) =>
        expireOrderSlotInTransaction(tx, {
          orderId: shop.orderId,
          paymentRequestId: delivered.id,
          now: delivered.due_at,
        }),
      );
      expect(result.kind).toBe("protected");
    } finally {
      await expiry.close();
    }
    expect((await snapshot()).holds.filter((h) => h.status === "held")).toHaveLength(1);
  });

  it("이관된 확인 요청의 새 상한에서만 자리를 풀고 새 기한 지남 할 일/알림 하나를 남긴다", async () => {
    const pickup = new Date(+now + 90_000),
      renewal = new Date(+now + 1000);
    await nearPickup(pickup);
    await lateClaim(true);
    await success(
      await call({ baseRevision: "2", decision: "wait", confirm: ["past_cutoff"] }, newRequestKey(), shop.orderId, {
        at: renewal,
      }),
    );
    const payment = (await snapshot()).payments[1]!;
    expect(payment).toMatchObject({ status: "claimed", due_cap_at: pickup, claimed_at: renewal });
    await run(new Date(+pickup - 1));
    expect((await snapshot()).holds.filter((h) => h.status === "held")).toHaveLength(1);
    // 픽업 자동 취소도 같은 상한에 실행될 수 있으므로 새 안내의 전이와 할 일을 따로 확인한다.
    await Promise.all([run(pickup), run(pickup)]);
    await run(pickup);
    const after = await snapshot();
    expect(after.holds.filter((h) => h.status === "held")).toHaveLength(0);
    expect(after.payments[1]?.status).toBe("closed");
    expect(after.tasks).toEqual(
      expect.arrayContaining([
        { payment_request_id: payment.id, closed_at: pickup },
        { payment_request_id: shop.paymentRequestId, closed_at: renewal },
      ]),
    );
    expect(after.tasks).toHaveLength(2);
    expect(await alertKinds()).toEqual(
      expect.arrayContaining([
        { kind: "arrival_check", alert_kind: "new_task" },
        { kind: "payment_claim", alert_kind: "new_task" },
        { kind: "payment_overdue", alert_kind: "new_task" },
      ]),
    );
    expect((await alertKinds()).filter((a) => a.kind === "payment_overdue")).toHaveLength(2);
  });

  it("미입금으로 답한 뒤 전달되는 이관 안내는 일반 결제 안내로 보인다", async () => {
    await lateClaim(true);
    const sealed = await sealAccountNumber(fc, "123456789012", "payment_accounts.account_number", shop.shopId);
    await isolated.db.query(
      "UPDATE payment_accounts SET account_number_enc=$2,account_last4=$3,card_payment_url='https://pay.example/reissue' WHERE id=$1",
      [shop.paymentAccountId, sealed.enc, sealed.last4],
    );
    await success(await call());
    const payment = (await snapshot()).payments[1]!;
    // API-059는 아직 미구현. 해당 명령의 최종 행을 합성하고 실제 안내 읽기·표시를 확인한다.
    await isolated.db.query("UPDATE payment_requests SET status='open',claim_rejected_at=$2 WHERE id=$1", [
      payment.id,
      now,
    ]);
    await isolated.db.query(
      "UPDATE owner_tasks SET wait_status='answered',closed_at=$2 WHERE payment_request_id=$1 AND kind='payment_claim'",
      [payment.id, now],
    );
    const db = connect();
    try {
      await shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "claim_reissue_delivery" }), db).transaction(
        async (tx) => {
          const notice = await tx.found<{ id: string; body: string }>(
            "SELECT id,body FROM notifications WHERE shop_id=$1 AND event_key=$2",
            [eventKeys.notice(payment.id, "payment_request")],
          );
          const contents = await customerNoticeContents(
            tx,
            { id: notice.id, customerId: shop.customerId, kind: "payment_request", body: notice.body },
            now,
            () => fc,
          );
          const content = contents?.[0];
          if (!content || typeof content === "string" || content.kind !== "payment_notice")
            throw new Error("missing payment notice");
          const message = JSON.stringify(kakaoPaymentMessage(content.view));
          expect(message).not.toContain("이미 입금하셨다면 다시 보내지 마세요");
          expect(message).toContain("카드로 결제");
        },
      );
    } finally {
      await db.close();
    }
  });

  it("거절된 기한 지남 확인 요청은 이관하지 않고 새 열린 안내만 낸다", async () => {
    await lateClaim(true);
    await isolated.db.query("UPDATE payment_requests SET status='expired',claim_rejected_at=$2 WHERE id=$1", [
      shop.paymentRequestId,
      now,
    ]);
    await isolated.db.query(
      "UPDATE owner_tasks SET wait_status='answered',closed_at=$2 WHERE payment_request_id=$1 AND kind='payment_claim'",
      [shop.paymentRequestId, now],
    );
    await success(await call());
    const state = await snapshot();
    expect(state.payments[0]).toMatchObject({ status: "expired", closed_at: null });
    expect(state.payments[1]).toMatchObject({ status: "open", claimed_at: null, depositor_name: null });
    expect(await waits()).toHaveLength(2);
    expect(await alertKinds()).toHaveLength(2);
  });

  it("늦은 입금 알리기와 연장·실행기 경합: 이긴 결정만 남고 이전 안내에는 다시 요청할 수 없다", async () => {
    await run();
    const card = await claimCard();
    const [pressed, response] = await Promise.all([
      pressClaimCard(card.cardKey),
      call({ baseRevision: "2", decision: "wait" }),
      run(),
    ]);
    await success(response);
    const result = await snapshot();
    expect(result.payments).toHaveLength(2);
    expect(result.holds.filter((h) => h.status === "held")).toHaveLength(1);
    expect(["payment_claimed", "card_stale", "retry_needed", "not_allowed_now"]).toContain(
      pressed.headers.get("Siljang-Outcome"),
    );
    const oldClaim = result.payments[0]?.claimed_at;
    expect(result.payments[1]?.status).toBe(oldClaim ? "claimed" : "open");
    expect((await waits()).filter((t) => t.kind === "payment_claim" && t.closed_at === null)).toHaveLength(
      oldClaim ? 1 : 0,
    );
  });

  it("늦은 입금 알리기와 사장님 취소 경합: 먼저 유효했던 요청에만 arrival_check가 남는다", async () => {
    await run();
    const card = await claimCard();
    const [pressed, response] = await Promise.all([
      pressClaimCard(card.cardKey),
      call({ baseRevision: "2", decision: "cancel" }),
    ]);
    await success(response);
    const result = await snapshot();
    expect(result.order.status).toBe("cancelled");
    expect(result.payments).toHaveLength(1);
    expect(["payment_claimed", "card_stale", "retry_needed", "not_allowed_now"]).toContain(
      pressed.headers.get("Siljang-Outcome"),
    );
    expect((await waits()).filter((t) => t.kind === "arrival_check")).toHaveLength(
      result.payments[0]?.claimed_at ? 1 : 0,
    );
    expect((await waits()).filter((t) => t.kind === "payment_claim" && t.closed_at === null)).toHaveLength(0);
  });

  it.each([
    ["cancel", true],
    ["cancel", false],
    ["wait", true],
    ["wait", false],
  ] as const)("닫힌 요청의 지연 안내는 읽지 않는다(결정=%s, 지연 실행기 먼저=%s)", async (decision, waitFirst) => {
    await lateClaim(true);
    await isolated.db.query(
      "UPDATE owner_tasks SET wait_due_at=$2 WHERE payment_request_id=$1 AND kind='payment_claim'",
      [shop.paymentRequestId, now],
    );
    if (waitFirst) {
      await run();
      expect((await snapshot()).notices.filter((n) => n.kind === "delay_notice")).toHaveLength(1);
      await success(await call({ baseRevision: "2", decision }));
    } else {
      await Promise.all([run(), success(await call({ baseRevision: "2", decision }))]);
    }
    const before = await snapshot();
    await run();
    expect(await snapshot()).toEqual(before);
    // 앞서 만들어졌어도 더 이상 유효한 지연 안내가 아니다.
    const db = connect();
    try {
      await shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "claim_reissue_delivery" }), db).transaction(
        async (tx) => {
          const { rows } = await tx.run(
            "SELECT id FROM notifications WHERE shop_id=$1 AND order_id=$2 AND kind='delay_notice' AND status='deferred'",
            [shop.orderId],
          );
          if (waitFirst) expect(rows).toHaveLength(1);
          const deferred = await deferredKakaoMessages(tx, shop.customerId, { now });
          expect(deferred.some((n) => rows.some((r: { id?: unknown }) => r.id === n.id))).toBe(false);
        },
      );
    } finally {
      await db.close();
    }
  });

  it("입금 알리기와 픽업 자동 취소 경합: 유효한 요청만 대조 할 일에 남는다", async () => {
    const pickup = new Date(+now + 20_000);
    await nearPickup(pickup);
    await isolated.db.query("UPDATE payment_requests SET due_cap_at=$2 WHERE id=$1", [shop.paymentRequestId, pickup]);
    await run();
    const card = await claimCard();
    const [pressed] = await Promise.all([pressClaimCard(card.cardKey), run(pickup)]);
    await run(pickup);
    await run(pickup);
    const result = await snapshot();
    expect(result.order.status).toBe("cancelled");
    expect(result.notices.filter((n) => n.kind === "cancelled")).toHaveLength(1);
    expect(["payment_claimed", "card_stale", "retry_needed", "not_allowed_now"]).toContain(
      pressed.headers.get("Siljang-Outcome"),
    );
    expect((await waits()).filter((t) => t.kind === "arrival_check")).toHaveLength(
      result.payments[0]?.claimed_at ? 1 : 0,
    );
    expect((await waits()).filter((t) => t.kind === "payment_claim" && t.closed_at === null)).toHaveLength(0);
    expect(result.holds.filter((h) => h.status === "held")).toHaveLength(0);
  });

  it("이관된 안내의 발신과 전달 결과 처리도 모의 Event API에서 결제 시계를 시작한다", async () => {
    await lateClaim(true);
    await isolated.db.query("UPDATE customers SET channel_friend=true WHERE id=$1", [shop.customerId]);
    await isolated.db.query("UPDATE kakao_channels SET event_status='ready',event_checked_at=$2 WHERE id=$1", [
      shop.channelId,
      now,
    ]);
    await success(await call(undefined, newRequestKey(), shop.orderId, { sendEnabled: true }));
    const payment = (await snapshot()).payments[1]!;
    expect((await snapshot()).notices).toContainEqual(
      expect.objectContaining({ event_key: eventKeys.notice(payment.id, "payment_request"), status: "pending" }),
    );
    const noticeId = (
      await isolated.db.query<{ id: string }>("SELECT id FROM notifications WHERE shop_id=$1 AND event_key=$2", [
        shop.shopId,
        eventKeys.notice(payment.id, "payment_request"),
      ])
    ).rows[0]?.id;
    if (!noticeId) throw new Error("missing notice");
    const targetTaskId = newUuid();
    const events = {
      requestNotice: vi.fn<KakaoEvents["requestNotice"]>(async (input) => ({
        kind: "accepted" as const,
        taskId: input.noticeKey === noticeId ? targetTaskId : newUuid(),
      })),
      checkDelivery: vi.fn<KakaoEvents["checkDelivery"]>(async () => ({ kind: "delivered" as const })),
    };
    const db = connect();
    const mockRun = (at: Date) =>
      runDueJobs({
        db,
        now: at,
        log: () => {},
        jobs: [
          {
            name: "customer_notice",
            every: "minute",
            sources: ["notification_send", "notification_check"],
            handler: createCustomerNoticeHandler({ enabled: true, events: () => events, now: () => at }),
          },
        ],
      });
    try {
      await mockRun(now);
      expect(events.requestNotice.mock.calls.filter(([input]) => input.noticeKey === noticeId)).toHaveLength(1);
      expect((await snapshot()).notices).toContainEqual(
        expect.objectContaining({ event_key: eventKeys.notice(payment.id, "payment_request"), status: "confirming" }),
      );
      const at = new Date(+now + 60_000);
      await mockRun(at);
      expect(events.checkDelivery.mock.calls.filter(([id]) => id === targetTaskId)).toHaveLength(1);
      const delivered = (await snapshot()).payments[1]!;
      expect(delivered.status).toBe("claimed");
      expect(delivered.delivered_at).toEqual(at);
      expect(delivered.due_at).toEqual(new Date(+at + 12 * 3600000));
      expect(+delivered.claimed_at!).toBeLessThan(+delivered.due_at);
    } finally {
      await db.close();
    }
  });

  it.each(["owner", "pickup", "cap"] as const)(
    "SPEC-039·071: 확인 요청된 주문을 %s 경로에서 취소하고 도착 대조만 남긴다",
    async (mode) => {
      const pickup = new Date(+now + 20_000);
      if (mode === "pickup") await nearPickup(pickup);
      const state = await lateClaim(true);
      const at = mode === "cap" ? state.payments[0]!.due_cap_at : mode === "pickup" ? pickup : now;
      if (mode === "cap") await run(at);
      if (mode === "pickup") {
        await Promise.all([run(at), run(at)]);
        await run(at);
      } else {
        await success(await call({ baseRevision: "2", decision: "cancel" }, newRequestKey(), shop.orderId, { at }));
      }
      const cancelled = await snapshot();
      expect(cancelled.order).toMatchObject({ status: "cancelled", lock_version: 3, finished_at: null });
      expect(cancelled.payments[0]).toMatchObject({ status: "closed", close_reason: "order_cancelled", closed_at: at });
      expect(cancelled.holds.filter((h) => h.status === "held")).toHaveLength(0);
      expect(cancelled.notices.filter((n) => n.kind === "cancelled")).toHaveLength(1);
      expect(await waits()).toEqual([
        { payment_request_id: shop.paymentRequestId, kind: "arrival_check", wait_status: null, closed_at: null },
        {
          payment_request_id: shop.paymentRequestId,
          kind: "payment_claim",
          wait_status: mode === "cap" ? "closed_no_answer" : "answered",
          closed_at: at,
        },
        { payment_request_id: shop.paymentRequestId, kind: "payment_overdue", wait_status: null, closed_at: at },
      ]);
      expect(await alertKinds()).toEqual([
        { kind: "arrival_check", alert_kind: "new_task" },
        { kind: "payment_claim", alert_kind: "new_task" },
        { kind: "payment_overdue", alert_kind: "new_task" },
      ]);
    },
  );

  it("상한 실행기가 이미 기한 지남인 늦은 확인 요청을 만료시켜도 주문 버전·기한 지남 할 일은 그대로", async () => {
    const state = await lateClaim(true);
    const cap = state.payments[0]!.due_cap_at;
    await Promise.all([run(cap), run(cap)]);
    const after = await snapshot();
    expect(after.order.lock_version).toBe(state.order.lock_version);
    expect(after.payments[0]?.status).toBe("expired");
    expect(after.tasks).toEqual(state.tasks);
    expect(await alertKinds()).toHaveLength(2);
    expect(await waits()).toContainEqual({
      payment_request_id: shop.paymentRequestId,
      kind: "payment_claim",
      wait_status: "closed_no_answer",
      closed_at: cap,
    });
  });

  it("기한 1ms 전에 알린 결제는 상한까지 보호하고 연장·취소하지 않는다", async () => {
    const beforeDue = new Date(+now - 1);
    const card = await claimCard(beforeDue);
    expect((await pressClaimCard(card.cardKey, beforeDue)).headers.get("Siljang-Outcome")).toBe("payment_claimed");
    await run();
    const state = await snapshot();
    expect(state.order.status).toBe("awaiting_payment");
    expect(state.holds[0]?.status).toBe("held");
    for (const decision of ["wait", "cancel"])
      await expectProblem(await call({ baseRevision: "1", decision }), "invalid_state");
    expect(await snapshot()).toEqual(state);
  });

  it("전해진 시각에만 12시간 시계를 시작하고 상한을 넘지 않는다", async () => {
    await run();
    await success(await call());
    const payment = (await snapshot()).payments[1];
    if (!payment) throw new Error("reissued payment missing");
    const at = new Date(+now + 1000);
    const db = connect();
    try {
      await shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "task099_notice" }), db).transaction(
        async (tx) => {
          const notice = await tx.found<{ id: string }>(
            "UPDATE notifications SET status='delivered_on_reply',sent_at=$3 WHERE shop_id=$1 AND event_key=$2 RETURNING id",
            [eventKeys.notice(payment.id, "payment_request"), at],
          );
          expect(await recordPaymentNoticeDelivery(tx, notice.id, shop.customerId, at)).toBe(true);
          expect(await recordPaymentNoticeDelivery(tx, notice.id, shop.customerId, at)).toBe(false);
        },
      );
      expect((await snapshot()).payments[1]).toMatchObject({
        delivered_at: at,
        due_at: new Date(+at + 12 * 3600000),
        due_cap_at: payment.due_cap_at,
      });
    } finally {
      await db.close();
    }
  });

  it("API-047 연장의 로그인·가게 범위·검증 오류와 사장님 한도 밖 연장", async () => {
    const otherShop = await createShop(isolated.db, "합성 다른 가게");
    await sibling(); // 같은 손님의 결제 기다림 주문 하나가 이미 있다.
    await isolated.db.query("UPDATE shops SET awaiting_payment_limit=1 WHERE id=$1", [shop.shopId]);
    await run();
    const before = await snapshot();
    await expectProblem(await call(undefined, newRequestKey(), shop.orderId, { login: false }), "unauthenticated");
    await expectProblem(await call(undefined, newRequestKey(), otherShop.orderId), "not_found");
    await expectProblem(await call({ baseRevision: "1", decision: "wait" }), "version_conflict");
    await expectProblem(await call({ baseRevision: "2", decision: "wait", confirm: ["wrong"] }), "validation_failed");
    expect(await snapshot()).toEqual(before);
    await success(await call());
    expect(
      (
        await isolated.db.query(
          "SELECT count(*)::int AS n FROM orders WHERE shop_id=$1 AND customer_id=$2 AND status='awaiting_payment'",
          [shop.shopId, shop.customerId],
        )
      ).rows,
    ).toEqual([{ n: 2 }]);
  });

  it("열린 기한 지남 할 일이 없으면 제한 함수가 false를 반환하고 연장 전체를 되돌린다", async () => {
    await run();
    await isolated.db.query(
      "UPDATE owner_tasks SET closed_at=$2 WHERE payment_request_id=$1 AND kind='payment_overdue'",
      [shop.paymentRequestId, now],
    );
    const before = await snapshot();
    await expectProblem(await call(), "internal");
    expect(await snapshot()).toEqual(before);
  });

  it("0070 취소 제한 함수의 가게·주문·입금 금액·자리 보호 조건 불충족은 행을 바꾸지 않는다", async () => {
    await lateClaim(true);
    const other = await createShop(isolated.db, "합성 다른 가게");
    await isolated.db.transaction(async (tx) => {
      async function rows() {
        return (
          await tx.query(
            `SELECT (SELECT to_jsonb(o) FROM orders o WHERE id=$1) AS orders,
          (SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM payment_requests p WHERE order_id=$1) AS payments,
          (SELECT jsonb_agg(to_jsonb(h) ORDER BY id) FROM slot_holds h WHERE order_id=$1) AS holds,
          (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM owner_tasks t WHERE order_id=$1) AS tasks,
          (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM owner_alerts a JOIN owner_tasks t ON a.owner_task_id=t.id WHERE t.order_id=$1) AS alerts,
          (SELECT jsonb_agg(to_jsonb(n) ORDER BY id) FROM notifications n WHERE order_id=$1) AS notices,
          (SELECT jsonb_agg(to_jsonb(l) ORDER BY id) FROM ledger_rows l WHERE order_id=$1) AS ledger`,
            [shop.orderId],
          )
        ).rows;
      }
      const denied = async (args: readonly unknown[], mutation?: string) => {
        await tx.query("SAVEPOINT cancel_guard");
        try {
          if (mutation) await tx.query(mutation, [shop.paymentRequestId, now]);
          const before = await rows();
          await tx.query(`SET LOCAL ROLE "${role}"`);
          expect((await tx.query("SELECT public.cancel_unpaid_overdue_order($1,$2,$3) AS allowed", args)).rows).toEqual(
            [{ allowed: false }],
          );
          await tx.query("RESET ROLE");
          expect(await rows()).toEqual(before);
        } finally {
          await tx.query("ROLLBACK TO SAVEPOINT cancel_guard");
          await tx.query("RELEASE SAVEPOINT cancel_guard");
        }
      };
      const valid = [shop.shopId, shop.orderId, now];
      await denied([other.shopId, shop.orderId, now]);
      await denied([shop.shopId, other.orderId, now]);
      await denied(
        valid,
        "UPDATE payment_requests SET claimed_at=$2::timestamptz-interval '1 millisecond' WHERE id=$1",
      );
      await denied(
        valid,
        "UPDATE payment_requests SET status='expired',claimed_at=$2::timestamptz-interval '1 millisecond' WHERE id=$1",
      );
      await denied(
        valid,
        "UPDATE payment_requests SET status='expired',arrived_amount=amount,arrived_at=$2 WHERE id=$1",
      );
    });
  });

  it("0070 이관 종료 함수는 미거절·미입금·같은 이름·자리 보호 종료를 모두 요구한다", async () => {
    await lateClaim(true);
    await success(await call());
    const payment = (await snapshot()).payments[1]!;
    const other = await createShop(isolated.db, "합성 다른 가게");
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE owner_tasks SET closed_at=NULL,wait_status=CASE WHEN kind='payment_claim' THEN 'waiting' ELSE NULL END WHERE payment_request_id=$1",
        [shop.paymentRequestId],
      );
      const rows = async () =>
        (
          await tx.query(
            `SELECT (SELECT jsonb_agg(to_jsonb(t) ORDER BY id) FROM owner_tasks t WHERE order_id=$1) AS tasks,
          (SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM payment_requests p WHERE order_id=$1) AS payments,
          (SELECT jsonb_agg(to_jsonb(a) ORDER BY a.id) FROM owner_alerts a JOIN owner_tasks t ON a.owner_task_id=t.id WHERE t.order_id=$1) AS alerts`,
            [shop.orderId],
          )
        ).rows;
      const valid = [shop.shopId, shop.orderId, shop.paymentRequestId, payment.id, now];
      async function denied(args: readonly unknown[], change?: string, params?: readonly unknown[]) {
        await tx.query("SAVEPOINT carry_guard");
        try {
          if (change) await tx.query(change, params);
          const before = await rows();
          await tx.query(`SET LOCAL ROLE "${role}"`);
          expect(
            (await tx.query("SELECT public.close_reissued_payment_overdue_task($1,$2,$3,$4,$5) AS allowed", args)).rows,
          ).toEqual([{ allowed: false }]);
          await tx.query("RESET ROLE");
          expect(await rows()).toEqual(before);
        } finally {
          await tx.query("ROLLBACK TO SAVEPOINT carry_guard");
          await tx.query("RELEASE SAVEPOINT carry_guard");
        }
      }
      await denied([other.shopId, shop.orderId, shop.paymentRequestId, payment.id, now]);
      await denied([shop.shopId, other.orderId, shop.paymentRequestId, payment.id, now]);
      await denied([shop.shopId, shop.orderId, other.paymentRequestId, payment.id, now]);
      await denied([shop.shopId, shop.orderId, shop.paymentRequestId, other.paymentRequestId, now]);
      await denied(valid, "UPDATE payment_requests SET claim_rejected_at=$2 WHERE id=$1", [shop.paymentRequestId, now]);
      await denied(valid, "UPDATE payment_requests SET arrived_amount=amount,arrived_at=$2 WHERE id=$1", [
        shop.paymentRequestId,
        now,
      ]);
      await denied(valid, "UPDATE payment_requests SET claimed_at=due_at-interval '1 millisecond' WHERE id=$1", [
        shop.paymentRequestId,
      ]);
      await denied(valid, "UPDATE payment_requests SET depositor_name='다른합성입금자' WHERE id=$1", [payment.id]);
      await denied(valid, "UPDATE payment_requests SET status='open',claimed_at=NULL,depositor_name=NULL WHERE id=$1", [
        payment.id,
      ]);
      await tx.query(`SET LOCAL ROLE "${role}"`);
      expect(
        (await tx.query("SELECT public.close_reissued_payment_overdue_task($1,$2,$3,$4,$5) AS allowed", valid)).rows,
      ).toEqual([{ allowed: true }]);
      await tx.query("RESET ROLE");
    });
  });

  it("제한 역할의 직접 닫기는 거절하고 0069 조건 불충족 시 해당 할 일은 바뀌지 않는다", async () => {
    await run();
    const runtime = connect();
    try {
      await expect(
        runtime.query("UPDATE owner_tasks SET closed_at=$2 WHERE payment_request_id=$1", [shop.paymentRequestId, now]),
      ).rejects.toMatchObject({ code: "42501" });
      // 연장 전에는 정상 입력도 아직 새 안내·자리가 없어 false.
      expect(
        (
          await runtime.query("SELECT public.close_reissued_payment_overdue_task($1,$2,$3,$4,$5) AS allowed", [
            shop.shopId,
            shop.orderId,
            shop.paymentRequestId,
            newUuid(),
            now,
          ])
        ).rows,
      ).toEqual([{ allowed: false }]);
    } finally {
      await runtime.close();
    }
    await success(await call());
    const payment = (await snapshot()).payments[1];
    if (!payment) throw new Error("reissued payment missing");
    const valid = [shop.shopId, shop.orderId, shop.paymentRequestId, payment.id, now];
    const other = await createShop(isolated.db, "합성 다른 가게");
    const root = await sibling();
    const {
      rows: [task],
    } = await isolated.db.query<{ id: string }>(
      "SELECT id FROM owner_tasks WHERE payment_request_id=$1 AND kind='payment_overdue'",
      [shop.paymentRequestId],
    );
    if (!task) throw new Error("overdue task missing");
    const taskId = task.id;
    // 성공 직후와 동일한 상태에서 할 일만 열어 둔 합성 트랜잭션으로 각 조건을 검사하고 되돌린다.
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE owner_tasks SET closed_at=NULL WHERE payment_request_id=$1 AND kind='payment_overdue'", [
        shop.paymentRequestId,
      ]);
      async function denied(args: readonly unknown[], change?: string, params?: readonly unknown[]) {
        await tx.query("SAVEPOINT reissue_guard");
        try {
          if (change) await tx.query(change, params);
          await tx.query(`SET LOCAL ROLE "${role}"`);
          const result = await tx.query(
            "SELECT public.close_reissued_payment_overdue_task($1,$2,$3,$4,$5) AS allowed",
            args,
          );
          expect(result.rows).toEqual([{ allowed: false }]);
          await tx.query("RESET ROLE");
          const state = await tx.query("SELECT closed_at FROM owner_tasks WHERE id=$1", [taskId]);
          expect(state.rows).toEqual([{ closed_at: null }]);
        } finally {
          await tx.query("ROLLBACK TO SAVEPOINT reissue_guard");
          await tx.query("RELEASE SAVEPOINT reissue_guard");
        }
      }
      for (let i = 0; i < valid.length; i++) {
        const bad = [...valid] as unknown[];
        bad[i] = null;
        await denied(bad);
      }
      for (let i = 0; i < 4; i++) {
        const bad = [...valid];
        bad[i] = newUuid();
        await denied(bad);
      }
      await denied([other.shopId, shop.orderId, shop.paymentRequestId, payment.id, now]);
      await denied([shop.shopId, other.orderId, shop.paymentRequestId, payment.id, now]);
      await denied([shop.shopId, shop.orderId, other.paymentRequestId, payment.id, now]);
      await denied([shop.shopId, shop.orderId, shop.paymentRequestId, shop.paymentRequestId, now]);
      await denied([...valid.slice(0, 4), "infinity"]);
      await denied([...valid.slice(0, 4), new Date(+now + 300000)]);
      await denied(valid, "UPDATE orders SET status='payment_overdue' WHERE id=$1", [shop.orderId]);
      await denied(valid, "UPDATE orders SET updated_at=updated_at-interval '1 second' WHERE id=$1", [shop.orderId]);
      await denied(valid, "UPDATE orders SET pickup_at=$2 WHERE id=$1", [shop.orderId, now]);
      await denied(
        valid,
        `WITH paid AS (INSERT INTO payments(shop_id,order_id,payment_request_id,amount,confirmed_at)
         VALUES($1,$2,$3,35000,$4) RETURNING id)
         UPDATE orders SET confirmed_at=$4,confirmed_payment_id=paid.id FROM paid WHERE orders.id=$2`,
        [shop.shopId, shop.orderId, shop.paymentRequestId, now],
      );
      await denied(valid, "UPDATE orders SET remake_of_order_id=$2,draft_id=NULL,amount=0 WHERE id=$1", [
        shop.orderId,
        root.orderId,
      ]);
      await denied(
        valid,
        "UPDATE orders SET status='cancelled',cancel_kind='no_payment',cancelled_at=$2,finished_at=$2,personal_data_purged_at=$2 WHERE id=$1",
        [shop.orderId, now],
      );
      await denied(
        valid,
        "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='superseded' WHERE id=$1",
        [shop.paymentRequestId, now],
      );
      await denied(valid, "UPDATE payment_requests SET expired_at=$2 WHERE id=$1", [
        shop.paymentRequestId,
        new Date(+now + 1000),
      ]);
      await denied(
        valid,
        `WITH card AS (
        INSERT INTO confirm_cards(shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at)
          VALUES($1,$2,$3,$4,'change_request',$5,1,'{}',$6,$6::timestamptz+interval '1 minute') RETURNING id
        ), change AS (
          INSERT INTO change_requests(shop_id,order_id,card_id,base_version,changes,status)
          SELECT $1,$5,card.id,1,'{}','closed_no_difference' FROM card RETURNING id
        ) UPDATE payment_requests SET kind='difference',change_request_id=change.id,needs_amount_confirm=true,amount_confirmed_at=delivered_at
        FROM change WHERE payment_requests.id=$7`,
        [shop.shopId, shop.consultationId, shop.customerId, newRequestKey(), shop.orderId, now, shop.paymentRequestId],
      );
      await denied(valid, "UPDATE payment_requests SET kind='first' WHERE id=$1", [payment.id]);
      await denied(
        valid,
        "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='superseded' WHERE id=$1",
        [payment.id, now],
      );
      await denied(valid, "UPDATE payment_requests SET event_key=$2 WHERE id=$1", [
        payment.id,
        eventKeys.pay(newUuid(), "reissue"),
      ]);
      await denied(valid, "UPDATE payment_requests SET amount=amount+1 WHERE id=$1", [payment.id]);
      await denied(valid, "UPDATE payment_requests SET requested_amount=25000 WHERE id=$1", [payment.id]);
      await denied(
        valid,
        "UPDATE payment_requests SET requested_amount=25000,needs_amount_confirm=(id=$2) WHERE id IN($1,$2)",
        [shop.paymentRequestId, payment.id],
      );
      await denied(valid, "UPDATE payment_requests SET issued_at=issued_at-interval '1 second' WHERE id=$1", [
        payment.id,
      ]);
      await denied(valid, "UPDATE payment_requests SET delivered_at=$2,due_at=due_at-interval '1 second' WHERE id=$1", [
        payment.id,
        now,
      ]);
      await denied(valid, "UPDATE payment_requests SET delivered_at=$2 WHERE id=$1", [payment.id, now]);
      await denied(
        valid,
        "UPDATE slot_holds SET status='released',released_at=$2,release_reason='payment_overdue' WHERE payment_request_id=$1",
        [payment.id, now],
      );
      await denied(valid, "UPDATE owner_tasks SET event_key=$2 WHERE payment_request_id=$1", [
        shop.paymentRequestId,
        eventKeys.task("payment_overdue", newUuid()),
      ]);
      await denied(valid, "UPDATE owner_tasks SET opened_at=$2 WHERE payment_request_id=$1", [
        shop.paymentRequestId,
        new Date(+now + 1000),
      ]);
      await denied(
        valid,
        "UPDATE owner_tasks SET kind='payment_claim',wait_status='waiting',wait_due_at=$2 WHERE id=$1",
        [taskId, new Date(+now + 1000)],
      );
      await denied(valid, "UPDATE owner_tasks SET order_id=$2 WHERE id=$1", [taskId, root.orderId]);
      await denied(valid, "UPDATE owner_tasks SET payment_request_id=$2 WHERE id=$1", [taskId, payment.id]);
      // due_at > issued_at의 CHECK와 새 안내 issued_at=p_at·due_at=due_cap_at를 함께 만족하면 due_at<=p_at은 불가능하다.
      await tx.query(`SET LOCAL ROLE "${role}"`);
      expect(
        (await tx.query("SELECT public.close_reissued_payment_overdue_task($1,$2,$3,$4,$5) AS allowed", valid)).rows,
      ).toEqual([{ allowed: true }]);
      expect(
        (await tx.query("SELECT public.close_reissued_payment_overdue_task($1,$2,$3,$4,$5) AS allowed", valid)).rows,
      ).toEqual([{ allowed: false }]);
      await tx.query("RESET ROLE");
    });
    expect((await snapshot()).tasks).toEqual([{ payment_request_id: shop.paymentRequestId, closed_at: now }]);
  });
});
