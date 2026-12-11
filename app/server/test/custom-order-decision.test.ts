import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { sealAccountNumber } from "../src/account-number";
import { createApp } from "../src/app";
import { readPickupAvailability } from "../src/booking-capacity";
import { customerNoticeContents } from "../src/customer-notice-content";
import { pgConnector } from "../src/db";
import { runDueJobs } from "../src/job-runner";
import { JOB_HANDLERS, ownerWaitJobHandler, runnableJobs } from "../src/jobs";
import { consumeKakaoCallback } from "../src/kakao-callback-queue";
import type { KakaoCallbackJob } from "../src/kakao-callback-store";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { createCustomOrderTaskInTransaction } from "../src/order-output";
import { ApiError } from "../src/problem";
import { purgeOrder } from "../src/purge-order";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newRequestKey, newUuid, TEST_DATABASE_URL, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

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
    opts: { login?: boolean; failLog?: boolean; sendEnabled?: boolean } = {},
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
      services: { now: () => now, fieldCrypto: fc, customerNoticeSendEnabled: opts.sendEnabled ?? false },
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
    expect((await isolated.db.query("SELECT finished_at FROM orders WHERE id=$1", [shop.orderId])).rows[0]).toEqual({
      finished_at: null,
    });
    const day = (
      await isolated.db.query<{ day: string }>("SELECT pickup_day::text AS day FROM orders WHERE id=$1", [shop.orderId])
    ).rows[0]?.day;
    if (!day) throw new Error("missing pickup day");
    expect(
      await shopRequestDb(
        createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }),
        isolated.db,
      ).transaction((tx) => readPickupAvailability(tx, day, now)),
    ).toMatchObject({ status: "closed" });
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
    expect((await isolated.db.query("SELECT finished_at FROM orders WHERE id=$1", [shop.orderId])).rows[0]).toEqual({
      finished_at: now,
    });
    expect(
      (await isolated.db.query("SELECT kind,status FROM notifications WHERE order_id=$1", [shop.orderId])).rows,
    ).toEqual([{ kind: "custom_rejected", status: "deferred" }]);
  });
  it("A22: 다른 열린 일이 있으면 거절하고 맞춤 주문 할 일만 닫으며 끝남은 기록하지 않는다", async () => {
    const taskId = newUuid();
    await isolated.db.query(
      `INSERT INTO owner_tasks(id,shop_id,order_id,kind,event_key,wait_status,wait_due_at,opened_at)
       VALUES($1,$2,$3,'refund_decision',$4,'waiting',$5,$5)`,
      [taskId, shop.shopId, shop.orderId, `task:refund_decision:${shop.orderId}`, now],
    );
    await success(await call(reject));
    expect(
      (await isolated.db.query("SELECT status,finished_at FROM orders WHERE id=$1", [shop.orderId])).rows[0],
    ).toEqual({
      status: "rejected",
      finished_at: null,
    });
    expect(
      (
        await isolated.db.query("SELECT kind,closed_at FROM owner_tasks WHERE order_id=$1 ORDER BY kind", [
          shop.orderId,
        ])
      ).rows,
    ).toEqual([
      { kind: "custom_order", closed_at: now },
      { kind: "refund_decision", closed_at: null },
    ]);
    // 이미 닫힌 맞춤 주문 할 일의 재호출이 나중에 닫힌 다른 일의 시계를 거절 시각으로 되돌리지 않는다.
    await isolated.db.query("UPDATE owner_tasks SET wait_status='answered',closed_at=$2 WHERE id=$1", [
      taskId,
      new Date(+now + 1),
    ]);
    const runtime = pgConnector(new Secret(url));
    try {
      const before = (await isolated.db.query("SELECT finished_at,xmin::text FROM orders WHERE id=$1", [shop.orderId]))
        .rows;
      expect(
        (
          await runtime.query("SELECT public.close_answered_custom_order_tasks($1,$2,$3) AS allowed", [
            shop.shopId,
            shop.orderId,
            now,
          ])
        ).rows,
      ).toEqual([{ allowed: true }]);
      expect(
        (await isolated.db.query("SELECT finished_at,xmin::text FROM orders WHERE id=$1", [shop.orderId])).rows,
      ).toEqual(before);
    } finally {
      await runtime.close();
    }
  });
  it("A22: 닫히지 않은 결제 안내도 끝남을 막는다", async () => {
    await isolated.db.query(
      `INSERT INTO payment_requests(id,shop_id,order_id,kind,event_key,status,amount,payment_account_id,delivered_at,due_at,due_cap_at)
       VALUES($1,$2,$3,'first',$4,'open',35000,$5,now(),now()+interval '12 hours',now()+interval '2 days')`,
      [shop.paymentRequestId, shop.shopId, shop.orderId, `pay:${shop.orderId}:first`, shop.paymentAccountId],
    );
    await success(await call(reject));
    expect(
      (await isolated.db.query("SELECT status,finished_at FROM orders WHERE id=$1", [shop.orderId])).rows[0],
    ).toEqual({ status: "rejected", finished_at: null });
  });
  it("A22·SPEC-065: 거절 뒤 30일 동안 조회하고 경계부터 보관·삭제 대상이 된다", async () => {
    await success(await call(reject));
    const at = new Date(+now + 30 * 86_400_000);
    const before = new Date(+at - 1);
    const read = (when: Date, path: string) =>
      createApp({
        connect: () => pgConnector(new Secret(url)),
        scopes: { owner: async () => createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }) },
        services: { now: () => when, fieldCrypto: fc },
        logSink: () => {},
      }).request(
        `https://siljang.example/api/owner/orders${path}`,
        { headers: { "cf-connecting-ip": "203.0.113.24" } },
        testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
      );
    const detail = await read(before, `/${shop.orderId}`);
    expect(detail.status, await detail.clone().text()).toBe(200);
    expect(await detail.json()).toMatchObject({ status: "rejected" });
    const list = await read(before, "?status=rejected");
    expect(list.status, await list.clone().text()).toBe(200);
    expect(await list.json()).toMatchObject({ items: [{ orderId: shop.orderId, status: "rejected" }] });
    const purge = (when: Date) =>
      shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), isolated.db).transaction((tx) =>
        purgeOrder(tx, shop.orderId, when),
      );
    expect(await purge(before)).toBe(0);
    await expectProblem(await read(at, `/${shop.orderId}`), "not_found");
    expect(await (await read(at, "?status=rejected")).json()).toMatchObject({ items: [] });
    expect(await purge(at)).toBe(1);
    expect(
      (await isolated.db.query("SELECT finished_at,personal_data_purged_at FROM orders WHERE id=$1", [shop.orderId]))
        .rows[0],
    ).toEqual({
      finished_at: now,
      personal_data_purged_at: at,
    });
    expect(
      (await isolated.db.query("SELECT finished_at FROM kept_records WHERE order_id=$1", [shop.orderId])).rows,
    ).toEqual([{ finished_at: now }]);
    const runtime = pgConnector(new Secret(url));
    try {
      expect(
        (await runtime.query("SELECT has_column_privilege(current_user,'orders','finished_at','UPDATE') AS allowed"))
          .rows,
      ).toEqual([{ allowed: false }]);
      await expect(
        runtime.query("UPDATE orders SET finished_at=$2 WHERE id=$1", [shop.orderId, now]),
      ).rejects.toMatchObject({ code: "42501" });
    } finally {
      await runtime.close();
    }
  });
  it("#3 마감 지난 요청은 닫힘 오류와 자리/결제 0건", async () => {
    const cutoff = new Date(Math.floor(now.getTime() / 60000) * 60000 - 60000),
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
    const key = newRequestKey();
    const fault = await expectProblem(await call(accept, key), "invalid_state");
    expect(fault.detail).toBe("답 없어 닫혔어요");
    expect((await expectProblem(await call(accept, key), "invalid_state")).detail).toBe(fault.detail);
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
    await linkTestChannel(isolated.db, shop.channelId);
    await isolated.db.query("UPDATE customers SET channel_friend=true WHERE id=$1", [shop.customerId]);
    await isolated.db.query("UPDATE kakao_channels SET event_status='ready',event_checked_at=$2 WHERE id=$1", [
      shop.channelId,
      now,
    ]);
    await display("fixed", 50000);
    const result = await success(
      await call(
        { ...accept, decision: "accept_with_amount", amount: 55000, amountChangeReason: "합성" },
        newRequestKey(),
        shop.orderId,
        { sendEnabled: true },
      ),
    );
    expect(result).toMatchObject({
      order: {
        amount: 55000,
        details: [
          { version: 2, amount: 55000, amountChangeReason: "합성" },
          { version: 1, amount: 50000 },
        ],
      },
      paymentRequest: {
        amount: 55000,
        needsAmountConfirm: true,
        amountConfirmedAt: null,
        deliveredAt: null,
        requestedQuote: { displayKind: "fixed", amount: 50000 },
      },
    });
    const payment = (result as { paymentRequest: { dueAt: string; dueCapAt: string } }).paymentRequest;
    expect(payment.dueAt).toBe(payment.dueCapAt);
    const beforeCard = await isolated.db.query(
      "SELECT amount_card_id,amount_confirmed_at,delivered_at FROM payment_requests WHERE order_id=$1",
      [shop.orderId],
    );
    expect(beforeCard.rows).toEqual([{ amount_card_id: null, amount_confirmed_at: null, delivered_at: null }]);
    const preview = await noticeContent(() => {
      throw new Error("must not decrypt account");
    });
    expect(preview).toEqual([
      expect.objectContaining({
        kind: "payment_notice",
        view: expect.objectContaining({
          state: "amount-confirm",
          kind: "custom",
          requestedQuote: { displayKind: "fixed", amount: 50000, amountMax: null },
          amount: 55000,
          reason: "합성",
          cardKey: expect.any(String),
        }),
      }),
    ]);
    expect(
      (
        await isolated.db.query(
          "SELECT amount_card_id,amount_confirmed_at,delivered_at FROM payment_requests WHERE order_id=$1",
          [shop.orderId],
        )
      ).rows,
    ).toEqual([{ amount_card_id: expect.any(String), amount_confirmed_at: null, delivered_at: null }]);
    expect(
      (await isolated.db.query("SELECT status,sent_at FROM notifications WHERE order_id=$1", [shop.orderId])).rows,
    ).toEqual([{ status: "pending", sent_at: null }]);
    expect(await counts()).toMatchObject({ holds: 1, payments: 1, notices: 1, closed: 1 });
  });
  it.each(["normal", "expired", "callback_failed"] as const)(
    "SPEC-032 #2/#4/#5: 실제 맞춤 수락 뒤 비친구 대화로 전달(%s)",
    async (mode) => {
      const expired = mode === "expired";
      await linkTestChannel(isolated.db, shop.channelId);
      await isolated.db.query("UPDATE customers SET channel_friend=false WHERE id=$1", [shop.customerId]);
      await display("from", 50000);
      const number = "100-0000-0000";
      const account = await sealAccountNumber(fc, number, "payment_accounts.account_number", shop.shopId);
      await isolated.db.query("UPDATE payment_accounts SET account_number_enc=$2,account_last4=$3 WHERE id=$1", [
        shop.paymentAccountId,
        account.enc,
        account.last4,
      ]);
      await success(
        await call({ ...accept, decision: "accept_with_amount", amount: 50000, amountChangeReason: "합성 확정" }),
      );
      const state = async () =>
        (
          await isolated.db.query(
            "SELECT p.amount,p.requested_amount,p.delivered_at,p.due_at,p.due_cap_at,n.status,n.sent_at,n.body FROM payment_requests p JOIN notifications n ON n.order_id=p.order_id AND n.kind='payment_request' WHERE p.order_id=$1",
            [shop.orderId],
          )
        ).rows[0];
      const initial = await state();
      if (!initial || !(initial.due_cap_at instanceof Date)) throw new Error("synthetic payment missing");
      expect(initial).toMatchObject({
        amount: 50000,
        requested_amount: 50000,
        delivered_at: null,
        status: "deferred",
        sent_at: null,
      });
      expect(initial.due_at).toEqual(initial.due_cap_at);
      let delivery = expired ? new Date(initial.due_cap_at.getTime() + 1000) : new Date(now.getTime() + 11 * 3600000);
      const key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
      const jobs: KakaoCallbackJob[] = [];
      const message = (utterance: string, callbackUrl?: string) =>
        createApp({
          connect: () => pgConnector(new Secret(url)),
          services: {
            now: () => delivery,
            fieldCrypto: fc,
            kakaoCallbackQueue: {
              send: async (job) => {
                jobs.push(job);
              },
            },
          },
          logSink: () => {},
        }).request(
          "/api/kakao/skills/message",
          {
            method: "POST",
            headers: { "Content-Type": "application/json", "Siljang-Skill-Key": key },
            body: JSON.stringify({
              bot: { id: shop.botId },
              userRequest: {
                utterance,
                ...(callbackUrl === undefined ? {} : { callbackUrl }),
                block: { id: "conversation" },
                user: { id: shop.userKey, type: "botUserKey", properties: { isFriend: false } },
              },
              action: { id: "synthetic-payment-notice", params: {} },
            }),
          },
          testEnv(),
        );
      if (mode === "callback_failed") {
        const ack = await message("합성 결제 안내", "https://bot-api.kakao.com/v1/callback/synthetic_task093");
        expect(ack.headers.get("Siljang-Outcome")).toBe("callback_pending");
        expect(await state()).toEqual(initial);
        const send = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
        expect(
          await consumeKakaoCallback(jobs[0], testEnv(), {
            connect: () => pgConnector(new Secret(url)),
            services: { fieldCrypto: fc },
            now: () => delivery,
            fetch: send,
            logSink: () => {},
          }),
        ).toBe("done");
        expect(String(send.mock.calls[0]?.[1]?.body)).toContain(number);
        expect(await state()).toEqual(initial);
        delivery = new Date(delivery.getTime() + 10000);
      }
      const response = await message("합성 주문 답 확인");
      expect(response.status).toBe(200);
      const body = await response.json();
      expectSchema("SkillTemplateResponse", body);
      const text = JSON.stringify(body);
      const final = await state();
      if (!final) throw new Error("synthetic payment missing");
      if (expired) {
        expect(text).toContain("결제 기한이 지나 사장님이 확인하고 있어요");
        expect(text).not.toContain(number);
        expect(final.delivered_at).toBeNull();
        expect(final.due_at).toEqual(initial.due_cap_at);
      } else {
        for (const line of ["50,000원부터", "결제할 금액 50,000원", "합성 확정", number, "12시간"])
          expect(text).toContain(line);
        expect(final.delivered_at).toEqual(delivery);
        expect(final.due_at).toEqual(
          new Date(Math.min(delivery.getTime() + 12 * 3600000, initial.due_cap_at.getTime())),
        );
      }
      expect(final).toMatchObject({
        status: "delivered_on_reply",
        sent_at: delivery,
        body: "결제 안내를 확인해 주세요",
      });
    },
  );
  it("친구의 실제 맞춤 수락은 발신을 켠 때만 선발신 대기", async () => {
    await linkTestChannel(isolated.db, shop.channelId);
    await isolated.db.query("UPDATE customers SET channel_friend=true WHERE id=$1", [shop.customerId]);
    await isolated.db.query("UPDATE kakao_channels SET event_status='ready',event_checked_at=$2 WHERE id=$1", [
      shop.channelId,
      now,
    ]);
    await success(await call(accept, newRequestKey(), shop.orderId, { sendEnabled: true }));
    expect(
      (await isolated.db.query("SELECT status,next_attempt_at FROM notifications WHERE order_id=$1", [shop.orderId]))
        .rows,
    ).toEqual([{ status: "pending", next_attempt_at: now }]);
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
  it("확정 견적과 같은 금액을 넣으면 일반 수락, 다른 키의 결정 경합은 한 건만 성공", async () => {
    const input = { ...accept, decision: "accept_with_amount", amount: 35000, amountChangeReason: "확정 견적과 같음" };
    const results = await Promise.all([call(input), call(reject)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
    const winner = results.find((r) => r.status === 200);
    if (!winner) throw new Error("missing decision");
    const body = await success(winner);
    expect(body).toMatchObject({ order: { version: 1 } });
    expect(await counts()).toMatchObject({ version: 1, notices: 1, closed: 1 });
    if ((body as { order: { status: string } }).order.status === "awaiting_payment") {
      expect(body).toMatchObject({ paymentRequest: { requestedQuote: null, needsAmountConfirm: false } });
      expect(await counts()).toMatchObject({ payments: 1, holds: 1 });
    } else expect(await counts()).toMatchObject({ payments: 0, holds: 0 });
  });
  it("부터 견적 아래 끝과 같으면 새 내용 버전, 범위 위 끝 초과만 손님 확인", async () => {
    await display("from", 50000);
    expect(
      await success(
        await call({ ...accept, decision: "accept_with_amount", amount: 50000, amountChangeReason: "합성 최종 금액" }),
      ),
    ).toMatchObject({
      order: { version: 2 },
      paymentRequest: { requestedQuote: { displayKind: "from", amount: 50000 }, needsAmountConfirm: false },
    });
  });
  it("새 닫기 함수는 대상·답 시각을 확인하고 반복에는 쓰지 않는다", async () => {
    const runtime = pgConnector(new Secret(url));
    const close = async (shopId: string | null, orderId: string | null, at: Date | null) =>
      (
        await runtime.query<{ allowed: boolean }>(
          "SELECT public.close_answered_custom_order_tasks($1,$2,$3) AS allowed",
          [shopId, orderId, at],
        )
      ).rows[0]?.allowed;
    const task = async () =>
      (
        await isolated.db.query("SELECT wait_status,closed_at,xmin::text FROM owner_tasks WHERE order_id=$1", [
          shop.orderId,
        ])
      ).rows[0];
    try {
      const before = await task();
      expect(await close(shop.shopId, shop.orderId, now)).toBe(false);
      expect(await close(other.shopId, shop.orderId, now)).toBe(false);
      expect(await close(null, shop.orderId, now)).toBe(false);
      expect(await close(shop.shopId, null, now)).toBe(false);
      expect(await close(shop.shopId, shop.orderId, null)).toBe(false);
      expect(await task()).toEqual(before);
      await success(await call(reject));
      const after = await task();
      expect(after).toMatchObject({ wait_status: "answered", closed_at: now });
      expect(await close(shop.shopId, shop.orderId, new Date(now.getTime() - 1))).toBe(false);
      expect(await close(other.shopId, shop.orderId, now)).toBe(false);
      expect(await close(shop.shopId, shop.orderId, now)).toBe(true);
      expect(await close(shop.shopId, shop.orderId, now)).toBe(true);
      expect(await task()).toEqual(after);
    } finally {
      await runtime.close();
    }
  });
  it("마감 도달 실행기와 수락 경합은 둘 중 하나만 남긴다", async () => {
    const cutoff = new Date(Math.floor(now.getTime() / 60000) * 60000 + 60000),
      pickup = new Date(cutoff.getTime() + 86400000);
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE business_calendars SET order_cutoff_days=1,order_cutoff_time=($2::timestamptz AT TIME ZONE 'Asia/Seoul')::time WHERE shop_id=$1",
        [shop.shopId, cutoff],
      );
      await tx.query(
        "UPDATE orders SET pickup_at=$2,pickup_day=($2::timestamptz AT TIME ZONE 'Asia/Seoul')::date WHERE id=$1",
        [shop.orderId, pickup],
      );
      await tx.query("UPDATE order_details SET pickup_at=$2 WHERE order_id=$1", [shop.orderId, pickup]);
    });
    const runtime = pgConnector(new Secret(url));
    try {
      const [res, summary] = await Promise.all([
        call(),
        runDueJobs({
          db: runtime,
          now: cutoff,
          jobs: runnableJobs(undefined, { ...JOB_HANDLERS, owner_wait: ownerWaitJobHandler(["custom_order"]) }).filter(
            (j) => j.name === "owner_wait",
          ),
          log: () => {},
        }),
      ]);
      expect(summary.jobs.owner_wait?.failed ?? 0).toBe(0);
      if (res.status === 200) {
        await success(res);
        expect(await counts()).toMatchObject({
          status: "awaiting_payment",
          payments: 1,
          holds: 1,
          notices: 1,
          closed: 1,
        });
      } else {
        await expectProblem(res, "invalid_state");
        expect(await counts()).toMatchObject({ status: "cancelled", payments: 0, holds: 0, notices: 1, closed: 1 });
      }
    } finally {
      await runtime.close();
    }
  });
  it("#7부터 견적·참고 사진 두 장·남은 자리 두 개를 사장님 상세에서 확인한다", async () => {
    await display("from", 50000);
    await isolated.db.query("UPDATE business_calendars SET daily_capacity=2 WHERE shop_id=$1", [shop.shopId]);
    for (const position of [1, 2])
      await isolated.db.query(
        "INSERT INTO reference_photos(shop_id,draft_id,message_id,position,storage_key,content_type,byte_size) VALUES($1,$2,$3,$4,$5,'image/png',123)",
        [shop.shopId, shop.draftId, shop.messageId, position, `synthetic/reference-${position}.png`],
      );
    const app = createApp({
      connect: () => pgConnector(new Secret(url)),
      scopes: { owner: async () => createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }) },
      services: { now: () => now, fieldCrypto: fc },
      logSink: () => {},
    });
    const response = await app.request(
      `https://siljang.example/api/owner/orders/${shop.orderId}`,
      { headers: { "cf-connecting-ip": "203.0.113.24" } },
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    expectSchema("Order", body);
    expect(body).toMatchObject({
      kind: "custom",
      status: "requested",
      quote: { amount: 50000, displayKind: "from" },
      referencePhotos: [
        { url: expect.stringContaining("/api/files/v1/") },
        { url: expect.stringContaining("/api/files/v1/") },
      ],
      day: { remaining: 2 },
    });
    expect(await counts()).toMatchObject({ status: "requested", holds: 0, payments: 0, notices: 0, closed: 0 });
  });
  it("확정 견적을 같은 금액으로 바꾸어 수락하면 버전과 요청 견적을 추가하지 않는다", async () => {
    const body = await success(
      await call({ ...accept, decision: "accept_with_amount", amount: 35000, amountChangeReason: "합성" }),
    );
    expect(body).toMatchObject({
      order: { version: 1 },
      paymentRequest: { requestedQuote: null, needsAmountConfirm: false },
    });
  });
  it("범위 위 끝을 넘으면 손님 확인으로 수락한다", async () => {
    await display("range", 35000, 50000);
    const body = await success(
      await call({ ...accept, decision: "accept_with_amount", amount: 50001, amountChangeReason: "합성" }),
    );
    expect(body).toMatchObject({
      paymentRequest: {
        needsAmountConfirm: true,
        requestedQuote: { displayKind: "range", amount: 35000, amountMax: 50000 },
      },
    });
  });

  it("확정 견적은 더 낮은 금액으로 수락 가능", async () => {
    const body = await success(
      await call({ ...accept, decision: "accept_with_amount", amount: 30000, amountChangeReason: "합성 할인" }),
    );
    expect(body).toMatchObject({
      order: { version: 2, amount: 30000 },
      paymentRequest: { needsAmountConfirm: false, requestedQuote: { displayKind: "fixed", amount: 35000 } },
    });
  });
});
