import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { sealAccountNumber } from "../src/account-number";
import { recordAiCall } from "../src/ai-calls";
import { prepareAiConfirmCard } from "../src/ai-confirm-card";
import type { AiModel } from "../src/ai-model";
import type { AiTurnOutput } from "../src/ai-turn-output";
import { createApp } from "../src/app";
import {
  prepareConfirmCardInTransaction,
  showConfirmCard,
  showConfirmCardInTransaction,
} from "../src/confirm-card-store";
import { runDueJobs } from "../src/job-runner";
import { runnableJobs } from "../src/jobs";
import { consumeKakaoCallback } from "../src/kakao-callback-queue";
import type { KakaoCallbackJob } from "../src/kakao-callback-store";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { ownerWaitDue } from "../src/owner-wait";
import { purgeOrder } from "../src/purge-order";
import { Secret } from "../src/settings";
import { createShopScope, type ShopDb, shopRequestDb } from "../src/shop-scope";
import { toShopLocal } from "../src/time";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newRequestKey, newUuid, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createTestRole, roleConnection } from "./support/purge-role";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

describeDb("TASK-116 / SPEC-041 실제 변경 요청", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, clock: Date, key: string;
  const { fc } = singleKeyCrypto();
  const role = `change116_${newUuid().replaceAll("-", "")}`;
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await createTestRole(isolated.db, role, "app");
  }, 30000);
  afterAll(async () => {
    await isolated?.close();
    const db = testDb();
    await db.query(`DROP ROLE IF EXISTS "${role}"`).finally(() => db.close());
  });
  beforeEach(async () => {
    shop = await createShop(isolated.db, "합성 변경 요청 가게");
    await issueTestBookingLink(isolated.db, shop);
    await linkTestChannel(isolated.db, shop.channelId);
    key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    clock = new Date(Date.now() + 1000);
    const payment = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_at=$2,arrived_amount=amount WHERE id=$1",
        [shop.paymentRequestId, clock],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
        [payment, shop.shopId, shop.orderId, shop.paymentRequestId, clock],
      );
      await tx.query("UPDATE orders SET status='confirmed',confirmed_payment_id=$2,confirmed_at=$3 WHERE id=$1", [
        shop.orderId,
        payment,
        clock,
      ]);
      await tx.query("INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day FROM orders WHERE id=$1", [
        shop.orderId,
      ]);
      await tx.query(
        `INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status,fixed_at)
       SELECT shop_id,pickup_day,id,$2,'hold:'||id::text||':'||$2::uuid::text,'fixed',$3 FROM orders WHERE id=$1`,
        [shop.orderId, shop.paymentRequestId, clock],
      );
      await tx.query("INSERT INTO productions(shop_id,order_id) VALUES($1,$2)", [shop.shopId, shop.orderId]);
      await tx.query(
        "INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text) VALUES($1,$2,'change_deadline',1,'합성 변경 마감','픽업 48시간 전까지','이후에는 변경할 수 없어요')",
        [shop.shopId, shop.operatingRulesId],
      );
    });
    clock = new Date(+clock + 1000);
  });
  const identity = () => ({ customerId: shop.customerId, consultationId: shop.consultationId });
  const connect = () => roleConnection(isolated.connect(), role);
  const scope = () => createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" });
  const show = async (proposedChanges: Readonly<Record<string, unknown>> = { lettering: "합성 축하 문구" }) => {
    const connection = connect();
    return showConfirmCard(shopRequestDb(scope(), connection), {
      ...identity(),
      kind: "change_request",
      orderId: shop.orderId,
      proposedChanges,
      now: clock,
    }).finally(() => connection.close());
  };
  const call = (cardKey: string, choice = "confirm") =>
    createApp({ connect, services: { now: () => clock, fieldCrypto: fc }, logSink: () => {} }).request(
      "/api/kakao/skills/card",
      {
        method: "POST",
        headers: { "content-type": "application/json", "Siljang-Skill-Key": key },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "변경 요청",
            block: { id: "blk-card" },
            user: { id: shop.userKey, type: "botUserKey" },
          },
          action: { id: "synthetic-change", params: { lettering: "다른 문구" }, clientExtra: { cardKey, choice } },
        }),
      },
      testEnv(),
    );
  const owner = (id: string, ownerId = shop.ownerId, shopId = shop.shopId) =>
    createApp({
      connect,
      scopes: { owner: async () => createShopScope(shopId, { kind: "owner", ownerId }) },
      services: { now: () => clock },
      logSink: () => {},
    }).request(`/api/owner/change-requests/${id}`, { headers: { "CF-Connecting-IP": "203.0.113.24" } }, testEnv());
  const ownerAction = (path: string, body: unknown, requestKey = newRequestKey(), failLog = false) =>
    createApp({
      connect: failLog ? failingAccessInsert(connect) : connect,
      scopes: { owner: async () => createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }) },
      services: { now: () => clock, fieldCrypto: fc },
      logSink: () => {},
    }).request(
      `/api/owner/${path}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": requestKey,
          "CF-Connecting-IP": "203.0.113.24",
        },
        body: JSON.stringify(body),
      },
      testEnv(),
    );
  async function scoped<T>(fn: (tx: ShopDb) => Promise<T>) {
    const connection = connect();
    return shopRequestDb(scope(), connection)
      .transaction(fn)
      .finally(() => connection.close());
  }
  async function waitJob(now: Date) {
    const connection = isolated.connect();
    await connection.query(`SET ROLE "${role}"`);
    const logs: unknown[] = [];
    const result = await runDueJobs({
      db: connection,
      jobs: runnableJobs().filter((j) => j.name === "owner_wait"),
      now,
      log: (level, fields) => {
        if (level === "warn" || level === "error") logs.push(fields);
      },
    }).finally(() => connection.close());
    expect(result.jobs.owner_wait?.failed ?? 0, JSON.stringify(logs)).toBe(0);
  }
  const pickup = async () => {
    const row = (
      await isolated.db.query<{ pickup_at: Date }>("SELECT pickup_at FROM orders WHERE id=$1", [shop.orderId])
    ).rows[0];
    if (!row) throw new Error("missing synthetic pickup");
    return row.pickup_at;
  };
  const changes = async () =>
    (
      await isolated.db.query<{ id: string; changes: unknown; status: string; needs_owner_day: boolean }>(
        "SELECT id,changes,status,needs_owner_day FROM change_requests WHERE shop_id=$1",
        [shop.shopId],
      )
    ).rows;
  const taskCounts = async () =>
    (
      await isolated.db.query(
        `SELECT (SELECT count(*)::int FROM owner_tasks WHERE shop_id=$1 AND kind='change_request') AS tasks,
     (SELECT count(*)::int FROM owner_alerts WHERE shop_id=$1 AND kind='new_task') AS alerts`,
        [shop.shopId],
      )
    ).rows[0];
  it("SPEC-041 #1: 두 번 누름으로도 변경 요청·대기 업무·알림 하나, 원래 주문과 자리 불변, API-062", async () => {
    const card = await show({ size: "1호", lettering: "합성 축하 문구" });
    const responses = await Promise.all([call(card.cardKey), call(card.cardKey)]);
    expect(responses.map((r) => r.headers.get("Siljang-Outcome")).sort()).toEqual(["card_used", "change_requested"]);
    for (const r of responses) {
      expect(r.status).toBe(200);
      expectSchema("SkillTemplateResponse", await r.json());
    }
    const rows = await changes();
    expect(rows).toEqual([
      { id: expect.any(String), changes: { lettering: "합성 축하 문구" }, status: "requested", needs_owner_day: false },
    ]);
    expect(await taskCounts()).toEqual({ tasks: 1, alerts: 1 });
    expect(
      (
        await isolated.db.query("SELECT wait_status,wait_due_at,change_request_id FROM owner_tasks WHERE shop_id=$1", [
          shop.shopId,
        ])
      ).rows,
    ).toEqual([{ wait_status: "waiting", wait_due_at: expect.any(Date), change_request_id: rows[0]?.id }]);
    expect(
      (await isolated.db.query("SELECT status,version,amount FROM orders WHERE id=$1", [shop.orderId])).rows,
    ).toEqual([{ status: "confirmed", version: 1, amount: 35000 }]);
    expect((await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1", [shop.orderId])).rows).toEqual([
      { status: "fixed" },
    ]);
    const id = rows[0]?.id ?? "";
    const response = await owner(id);
    expect(response.status).toBe(200);
    const body = await response.json();
    expectSchema("ChangeRequest", body);
    expect(body).toMatchObject({
      changeRequestId: id,
      orderVersion: 1,
      orderAmount: 35000,
      baseVersion: 1,
      isRemake: false,
      baseDetails: {
        size: "1호",
        flavor: "생크림",
        design: null,
        extras: [],
        designNotes: null,
        lettering: null,
        colors: null,
        pickupAt: expect.stringMatching(/\+09:00$/),
        courierPickup: false,
      },
      changes: { lettering: "합성 축하 문구" },
      differencePayment: null,
    });
    expect(
      (await isolated.db.query("SELECT api_id,subject_ids,action FROM access_logs WHERE shop_id=$1", [shop.shopId]))
        .rows,
    ).toContainEqual({ api_id: "API-062", subject_ids: [shop.customerId], action: "read" });
    const unauthenticated = await createApp({ connect, logSink: () => {} }).request(
      `/api/owner/change-requests/${id}`,
      {},
      testEnv(),
    );
    expect(unauthenticated.status).toBe(401);
    expectSchema("Problem", await unauthenticated.json());
    const other = await createShop(isolated.db, "합성 다른 가게");
    expect((await owner(id, other.ownerId, other.shopId)).status).toBe(404);
    expect((await owner("invalid")).status).toBe(404);
  });
  it("같은 주문의 다른 두 카드 중 하나만 저장", async () => {
    const a = await show(),
      b = await show({ lettering: "합성 두 번째" });
    const responses = await Promise.all([call(a.cardKey), call(b.cardKey)]);
    expect(responses.map((r) => r.headers.get("Siljang-Outcome")).sort()).toEqual([
      "change_requested",
      "not_allowed_now",
    ]);
    expect(await changes()).toHaveLength(1);
    expect(await taskCounts()).toEqual({ tasks: 1, alerts: 1 });
  });
  it("SPEC-041 #2: 변경 마감 정각은 조문만 제공", async () => {
    const card = await show();
    const order = (
      await isolated.db.query<{ pickup_at: Date }>("SELECT pickup_at FROM orders WHERE id=$1", [shop.orderId])
    ).rows[0];
    if (!order) throw new Error("missing synthetic order");
    clock = new Date(+order.pickup_at - 48 * 3600000);
    const response = await call(card.cardKey);
    expect(response.headers.get("Siljang-Outcome")).toBe("not_allowed_now");
    expect(JSON.stringify(await response.json())).toContain("픽업 48시간 전까지");
    expect(await changes()).toEqual([]);
    expect(await taskCounts()).toEqual({ tasks: 0, alerts: 0 });
  });
  it("AI 제안은 손님 카드만 만들고 저장하지 않는다", async () => {
    await isolated.db.query("UPDATE messages SET body_masked=$2 WHERE id=$1", [
      shop.messageId,
      "문구를 합성 축하 문구로 변경해 주세요",
    ]);
    const connection = connect();
    const card = await shopRequestDb(scope(), connection)
      .transaction((tx) =>
        prepareAiConfirmCard(
          tx,
          { kind: "change_request", changes: { lettering: "합성 축하 문구" } },
          { ...identity(), sourceMessageId: shop.messageId, now: clock },
          { kind: "none" },
        ),
      )
      .finally(() => connection.close());
    expect(card).toHaveProperty("cardKey");
    expect(await changes()).toEqual([]);
    if (!card || !("cardKey" in card)) throw new Error("missing change card");
    expect((await call(card.cardKey, "decline")).headers.get("Siljang-Outcome")).toBe("declined");
    expect(await changes()).toEqual([]);
  });
  it("기존 업무와 겹치는 마감 정각에는 조문 안내가 먼저다", async () => {
    const a = await show(),
      b = await show({ lettering: "합성 두 번째" });
    expect((await call(a.cardKey)).headers.get("Siljang-Outcome")).toBe("change_requested");
    clock = new Date(+(await pickup()) - 48 * 3600000);
    const r = await call(b.cardKey);
    expect(r.headers.get("Siljang-Outcome")).toBe("not_allowed_now");
    const body = JSON.stringify(await r.json());
    expect(body).toContain("픽업 48시간 전까지");
    expect(body).not.toContain("사장님이 보고 있어요");
    expect(await changes()).toHaveLength(1);
  });
  it("새 날이 마감되면 갱신 카드에서 확인한 뒤 needs_owner_day를 저장하되 자리는 잡지 않는다", async () => {
    const newPickup = new Date(+(await pickup()) + 86400000);
    const card = await show({ pickupAt: newPickup.toISOString() });
    expect(card.changeRequest?.requiresOwnerApproval).toBe(false);
    await isolated.db.query("UPDATE business_calendars SET daily_capacity=0 WHERE shop_id=$1", [shop.shopId]);
    const changed = await call(card.cardKey);
    expect(changed.headers.get("Siljang-Outcome")).toBe("card_stale");
    expect(await changes()).toEqual([]);
    const replacement = (
      await isolated.db.query<{ key: string }>(
        "SELECT payload->'replacedBy'->>'cardKey' AS key FROM confirm_cards WHERE card_key=$1",
        [card.cardKey],
      )
    ).rows[0]?.key;
    if (!replacement) throw new Error("replacement missing");
    expect(JSON.stringify(await changed.json())).toContain("받을지 사장님이 정해요");
    expect((await call(replacement)).headers.get("Siljang-Outcome")).toBe("change_requested");
    expect(await changes()).toMatchObject([{ needs_owner_day: true, changes: { pickupAt: newPickup.toISOString() } }]);
    expect(
      (await isolated.db.query("SELECT new_pickup_at FROM change_requests WHERE shop_id=$1", [shop.shopId])).rows,
    ).toEqual([{ new_pickup_at: newPickup }]);
    expect((await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1", [shop.orderId])).rows).toEqual([
      { status: "fixed" },
    ]);
  });
  it.each([
    { size: "등록되지 않은 크기" },
    { lettering: "[전화번호1]" },
    { designNotes: "알레르기 답" },
    { pickupAt: "2026-02-30T01:00:00Z" },
    { pickupAt: "2000-01-01T06:00:00Z" },
    { pickupAt: "2099-01-01T06:00:00Z" },
    { amount: 1000 },
    { allergy: "없음" },
  ])("잘못된 변경은 카드와 실제 요청 0건(%j)", async (proposal) => {
    await expect(show(proposal)).rejects.toThrow("card source unavailable");
    expect(await changes()).toEqual([]);
    expect(await taskCounts()).toEqual({ tasks: 0, alerts: 0 });
  });
  it("현재 가격표가 아닌 주문의 가격표 이름과 제외 규칙만 인정한다", async () => {
    const option = newUuid();
    await isolated.db.query(
      "INSERT INTO price_options(id,shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position) VALUES($1,$2,$3,'size','2호','fixed',50000,true,4)",
      [option, shop.shopId, shop.priceListId],
    );
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE price_lists SET superseded_at=$2 WHERE id=$1", [shop.priceListId, clock]);
      await tx.query("INSERT INTO price_lists(shop_id,version) VALUES($1,2)", [shop.shopId]);
    });
    const card = await show({ size: "2호", flavor: "생크림", design: "꽃 도안", courierPickup: true });
    expect(card.changeRequest?.changes.map((c) => c.label)).toEqual(["크기", "디자인", "픽업 방법"]);
    expect((await call(card.cardKey)).headers.get("Siljang-Outcome")).toBe("change_requested");
    expect(await changes()).toMatchObject([{ changes: { size: "2호", design: "꽃 도안", courierPickup: true } }]);
  });
  it("등록된 옵션이어도 배제 조합이면 변경을 요청하지 않는다", async () => {
    const option = newUuid();
    await isolated.db.query(
      "INSERT INTO price_options(id,shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position) VALUES($1,$2,$3,'size','2호','fixed',50000,true,4)",
      [option, shop.shopId, shop.priceListId],
    );
    await isolated.db.query(
      "INSERT INTO price_option_rules(shop_id,price_list_id,rule_kind,option_a_id,option_b_id) SELECT $1,$2,'exclude',least($3::uuid,id),greatest($3::uuid,id) FROM price_options WHERE shop_id=$1 AND price_list_id=$2 AND option_group='flavor'",
      [shop.shopId, shop.priceListId, option],
    );
    await expect(show({ size: "2호" })).rejects.toThrow("card source unavailable");
    expect(await changes()).toEqual([]);
  });
  it("실제 요청에서 시작한 기다림의 저장 시각에 지연 안내·재알림 한 번, 마감 뒤 요청만 닫힘", async () => {
    const due = await scoped((tx) => ownerWaitDue(tx, clock));
    const card = await show();
    expect((await call(card.cardKey)).headers.get("Siljang-Outcome")).toBe("change_requested");
    expect(
      (await isolated.db.query("SELECT wait_due_at FROM owner_tasks WHERE shop_id=$1", [shop.shopId])).rows,
    ).toEqual([{ wait_due_at: due }]);
    await waitJob(new Date(+due - 1));
    expect(
      (await isolated.db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='delay_notice'", [shop.shopId]))
        .rows,
    ).toHaveLength(0);
    await waitJob(due);
    await waitJob(new Date(+due + 60000));
    expect(
      (await isolated.db.query("SELECT kind,status FROM notifications WHERE shop_id=$1", [shop.shopId])).rows,
    ).toEqual([{ kind: "delay_notice", status: "deferred" }]);
    expect(
      (await isolated.db.query("SELECT kind FROM owner_alerts WHERE shop_id=$1 ORDER BY kind", [shop.shopId])).rows,
    ).toEqual([{ kind: "new_task" }, { kind: "task_realert" }]);
    expect(await changes()).toMatchObject([{ status: "requested" }]);
    await waitJob(new Date(+(await pickup()) - 48 * 3600000));
    expect(await changes()).toMatchObject([{ status: "closed_no_answer" }]);
  });
  it.each(["customer", "shop"] as const)(
    "변경 요청과 %s 취소가 겹치면 열린 변경과 할 일이 남지 않는다",
    async (kind) => {
      const card = await show();
      const cancel =
        kind === "customer"
          ? await scoped((tx) =>
              showConfirmCardInTransaction(tx, { ...identity(), orderId: shop.orderId, kind: "cancel", now: clock }),
            )
          : null;
      const [changeResponse, cancelResponse] = await Promise.all([
        call(card.cardKey),
        cancel
          ? call(cancel.cardKey)
          : ownerAction(`orders/${shop.orderId}/shop-cancel`, { baseRevision: "1", reason: "합성 가게 사유" }),
      ]);
      expect(cancelResponse.status, await cancelResponse.clone().text()).toBe(200);
      if (cancel) expect(cancelResponse.headers.get("Siljang-Outcome")).toBe("order_cancelled");
      expect(["change_requested", "not_allowed_now"]).toContain(changeResponse.headers.get("Siljang-Outcome"));
      expect((await isolated.db.query("SELECT status FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
        { status: "cancelled" },
      ]);
      expect((await changes()).every((row) => row.status === "closed_by_cancel")).toBe(true);
      expect(
        (
          await isolated.db.query(
            "SELECT id FROM owner_tasks WHERE shop_id=$1 AND kind='change_request' AND closed_at IS NULL",
            [shop.shopId],
          )
        ).rows,
      ).toHaveLength(0);
    },
  );
  it("제작 전 결제 확인 취소와 경합해도 확정 아닌 주문에 열린 변경 요청이 없다", async () => {
    const card = await show();
    const [change, voided] = await Promise.all([
      call(card.cardKey),
      ownerAction(`payment-requests/${shop.paymentRequestId}/reconciliation`, {
        baseRevision: "1",
        result: "void",
        voidReason: "합성 사유",
      }),
    ]);
    const rows = await changes();
    if (change.headers.get("Siljang-Outcome") === "change_requested") {
      expect(voided.status).toBe(409);
      expect(rows).toMatchObject([{ status: "requested" }]);
    } else {
      expect(voided.status, await voided.clone().text()).toBe(200);
      expect(rows).toEqual([]);
    }
  });
  it("30일 정기 삭제와 옛 카드가 겹쳐도 변경 내용과 카드가 비워지고 늦은 쓰기가 없다", async () => {
    const card = await show(),
      stale = await show({ lettering: "합성 다른 문구" });
    expect((await call(card.cardKey)).headers.get("Siljang-Outcome")).toBe("change_requested");
    const cancelled = await ownerAction(`orders/${shop.orderId}/shop-cancel`, {
      baseRevision: "1",
      reason: "합성 취소",
    });
    expect(cancelled.status).toBe(200);
    await isolated.db.query("UPDATE orders SET finished_at=$2 WHERE id=$1", [shop.orderId, clock]);
    clock = new Date(+clock + 30 * 86400000);
    const purge = () =>
      shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), isolated.db).transaction((tx) =>
        purgeOrder(tx, shop.orderId, clock),
      );
    const [, late] = await Promise.all([purge(), call(stale.cardKey)]);
    expect(late.headers.get("Siljang-Outcome")).not.toBe("change_requested");
    await purge();
    expect(await changes()).toMatchObject([{ status: "closed_by_cancel", changes: {} }]);
    expect(
      (await isolated.db.query("SELECT payload FROM confirm_cards WHERE shop_id=$1", [shop.shopId])).rows.every(
        (r) => JSON.stringify(r.payload) === "{}",
      ),
    ).toBe(true);
    const id = (await changes())[0]?.id ?? "";
    expect((await owner(id)).status).toBe(404);
  });
  it.each([false, true])(
    "API-070 합성 AI 콜백은 최신 발화의 문구만 제안하고 실제 저장은 API-071 누름에서 한다(다른 새 초안=%s)",
    async (activeDraft) => {
      const orderNo = (
        await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId])
      ).rows[0]?.order_no;
      if (!orderNo) throw new Error("missing order number");
      if (activeDraft)
        await isolated.db.query("INSERT INTO order_drafts(shop_id,consultation_id,status) VALUES($1,$2,'active')", [
          shop.shopId,
          shop.consultationId,
        ]);
      const jobs: KakaoCallbackJob[] = [];
      const api = createApp({
        connect,
        services: {
          now: () => clock,
          fieldCrypto: fc,
          kakaoCallbackQueue: {
            send: async (job) => {
              jobs.push(job);
            },
          },
        },
        logSink: () => {},
      });
      const response = await api.request(
        "/api/kakao/skills/message",
        {
          method: "POST",
          headers: { "content-type": "application/json", "Siljang-Skill-Key": key },
          body: JSON.stringify({
            bot: { id: shop.botId },
            userRequest: {
              utterance: activeDraft
                ? `주문번호 ${orderNo} 문구를 합성 축하 문구로 변경해 주세요`
                : "문구를 합성 축하 문구로 변경해 주세요",
              callbackUrl: "https://bot-api.kakao.com/v1/callback/synthetic_change_116",
              block: { id: "conversation" },
              user: { id: shop.userKey, type: "botUserKey" },
            },
            action: { id: "synthetic-ai-change", params: {} },
          }),
        },
        testEnv(),
      );
      expect(response.headers.get("Siljang-Outcome")).toBe("callback_pending");
      const job = jobs[0];
      if (!job) throw new Error("missing callback job");
      const model = vi.fn<AiModel["call"]>(async (input) => {
        const text = JSON.stringify(input.messages);
        expect(text).toContain("지금 주문의 공개 정보");
        expect(text).toContain(orderNo);
        for (const secret of [shop.customerId, shop.orderId, shop.consultationId, "010-0000-0000", "시험손님"])
          expect(text).not.toContain(secret);
        const aiCallId = await recordAiCall(input.db, {
          consultationId: input.consultationId,
          traceId: input.traceId,
          attempt: input.attempt,
          provider: "anthropic",
          model: "claude-haiku-5-5",
          promptVersion: input.promptVersion,
          reasoning: {},
          sentAt: clock,
          firstTokenMs: 0,
          totalMs: 1,
          tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          cost: { usd: "0.00", krw: "0.00", basis: "synthetic" },
          result: "success",
          stopReason: null,
          errorKind: null,
          fallbackReason: null,
        });
        return {
          ok: true,
          aiCallId,
          output: {
            reply: "바꾸려는 문구를 확인해 주세요",
            card: {
              kind: "change_request",
              ...(activeDraft ? { order_no: orderNo } : {}),
              changes: { lettering: "합성 축하 문구" },
            },
          },
        };
      });
      const send = vi.fn<typeof fetch>(async () => Response.json({ status: "SUCCESS" }));
      const result = await consumeKakaoCallback(job, testEnv(), {
        connect: () => isolated.connect(),
        now: () => new Date(+clock + 1000),
        fetch: send,
        logSink: () => {},
        services: { fieldCrypto: fc, aiModel: { provider: "anthropic", model: "claude-haiku-5-5", call: model } },
      });
      expect(result).toBe("done");
      expect(send).toHaveBeenCalledTimes(1);
      expect(model).toHaveBeenCalledTimes(1);
      const body = JSON.parse(String(send.mock.calls[0]?.[1]?.body));
      expectSchema("SkillTemplateResponse", body);
      expect(JSON.stringify(body)).toContain("합성 축하 문구");
      expect(await changes()).toEqual([]);
      const keyRow = (
        await isolated.db.query<{ card_key: string }>(
          "SELECT card_key FROM confirm_cards WHERE shop_id=$1 AND kind='change_request'",
          [shop.shopId],
        )
      ).rows[0];
      if (!keyRow) throw new Error("missing AI change card");
      clock = new Date(+clock + 1000);
      expect((await call(keyRow.card_key)).headers.get("Siljang-Outcome")).toBe("change_requested");
      expect(await changes()).toMatchObject([{ changes: { lettering: "합성 축하 문구" } }]);
    },
  );
  it("API-062는 차액 안내도 현재 계약대로 읽고 예상하지 못한 오류는 Problem 500으로 응답한다", async () => {
    const card = await show();
    expect((await call(card.cardKey)).headers.get("Siljang-Outcome")).toBe("change_requested");
    const id = (await changes())[0]?.id ?? "";
    const payment = newUuid(),
      due = new Date(+clock + 3600000);
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE change_requests SET status='awaiting_difference',amount_delta=2000,decided_at=$2,lock_version=2 WHERE id=$1",
        [id, clock],
      );
      await tx.query(
        `INSERT INTO payment_requests(id,shop_id,order_id,kind,change_request_id,event_key,status,amount,payment_account_id,needs_amount_confirm,issued_at,due_at,due_cap_at)
        VALUES($1,$2,$3,'difference',$4,$5,'open',2000,$6,true,$7,$8,$8)`,
        [payment, shop.shopId, shop.orderId, id, `pay:${id}:difference`, shop.paymentAccountId, clock, due],
      );
    });
    const response = await owner(id);
    expect(response.status).toBe(200);
    const body = await response.json();
    expectSchema("ChangeRequest", body);
    expect(body).toMatchObject({
      status: "awaiting_difference",
      amountDelta: 2000,
      revision: "2",
      differencePayment: { paymentRequestId: payment, kind: "difference", amount: 2000, needsAmountConfirm: true },
    });
    const broken = await createApp({
      connect: () => {
        throw new Error("synthetic connector failure");
      },
      scopes: { owner: async () => createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }) },
      logSink: () => {},
    }).request(`/api/owner/change-requests/${id}`, {}, testEnv());
    expect(broken.status).toBe(500);
    const problem = await broken.json();
    expectSchema("Problem", problem);
    expect(JSON.stringify(problem)).not.toContain("synthetic connector failure");
  });
  it("현재 발화에 없는 값이 섞이면 AI 제안으로 새 카드/변경 요청을 만들지 않는다", async () => {
    await isolated.db.query("UPDATE messages SET body_masked=$2 WHERE id=$1", [
      shop.messageId,
      "문구를 합성 축하 문구로 바꿔 주세요",
    ]);
    const result = await scoped((tx) =>
      prepareAiConfirmCard(
        tx,
        { kind: "change_request", changes: { lettering: "합성 축하 문구", design: "꽃 도안" } },
        { ...identity(), sourceMessageId: shop.messageId, now: clock },
        { kind: "none" },
      ),
    );
    expect(result).toMatchObject({ unavailable: true });
    expect((await isolated.db.query("SELECT id FROM confirm_cards WHERE shop_id=$1", [shop.shopId])).rows).toHaveLength(
      0,
    );
    expect(await changes()).toEqual([]);
  });
  async function changeConversationTurn(utterance: string, output: AiTurnOutput) {
    clock = new Date(+clock + 3000);
    const jobs: KakaoCallbackJob[] = [];
    const response = await createApp({
      connect,
      services: {
        now: () => clock,
        fieldCrypto: fc,
        kakaoCallbackQueue: { send: async (job) => void jobs.push(job) },
      },
      logSink: () => {},
    }).request(
      "/api/kakao/skills/message",
      {
        method: "POST",
        headers: { "content-type": "application/json", "Siljang-Skill-Key": key },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance,
            callbackUrl: "https://bot-api.kakao.com/v1/callback/synthetic_change_review",
            block: { id: "conversation" },
            user: { id: shop.userKey, type: "botUserKey" },
          },
          action: { id: "synthetic-ai-change", params: {} },
        }),
      },
      testEnv(),
    );
    expect(response.headers.get("Siljang-Outcome")).toBe("callback_pending");
    const job = jobs[0];
    if (!job) throw new Error("missing callback job");
    const model = vi.fn<AiModel["call"]>(async (input) => ({
      ok: true,
      aiCallId: await recordAiCall(input.db, {
        consultationId: input.consultationId,
        traceId: input.traceId,
        attempt: input.attempt,
        provider: "anthropic",
        model: "claude-haiku-5-5",
        promptVersion: input.promptVersion,
        reasoning: {},
        sentAt: clock,
        firstTokenMs: 0,
        totalMs: 1,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        cost: { usd: "0.00", krw: "0.00", basis: "synthetic" },
        result: "success",
        stopReason: null,
        errorKind: null,
        fallbackReason: null,
      }),
      output,
    }));
    const send = vi.fn<typeof fetch>(async () => Response.json({ status: "SUCCESS" }));
    expect(
      await consumeKakaoCallback(job, testEnv(), {
        connect: () => isolated.connect(),
        now: () => new Date(+clock + 1000),
        fetch: send,
        logSink: () => {},
        services: { fieldCrypto: fc, aiModel: { provider: "anthropic", model: "claude-haiku-5-5", call: model } },
      }),
    ).toBe("done");
    expect(send).toHaveBeenCalledOnce();
    return {
      sourceId: job.messageId,
      promptVersion: model.mock.calls[0]?.[0].promptVersion,
      body: String(send.mock.calls[0]?.[1]?.body),
    };
  }
  const CHANGE_PROMPT = "consultation-2026-12-11-change-request";
  it.each([
    ["문구를 지워 주세요", { lettering: "" }],
    ["추가 옵션을 모두 빼 주세요", { extras: [] }],
    ["초를 추가해 주세요", { extras: ["초", "리본"] }],
  ] as const)("TASK-116 리뷰 P2: 필드 추가·삭제를 첫 변경 요청으로 받는다(%s)", async (utterance, proposed) => {
    const orderDetail = (
      await isolated.db.query<{ id: string }>(
        "UPDATE order_details SET lettering='합성 문구' WHERE order_id=$1 RETURNING id",
        [shop.orderId],
      )
    ).rows[0];
    await isolated.db.query(
      `INSERT INTO price_options(shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position)
       VALUES($1,$2,'extra','초','fixed',100,false,1),($1,$2,'extra','리본','fixed',100,false,2)`,
      [shop.shopId, shop.priceListId],
    );
    await isolated.db.query(
      `INSERT INTO order_detail_extras(shop_id,order_detail_id,price_list_id,option_id)
       SELECT shop_id,$1,price_list_id,id FROM price_options WHERE shop_id=$2 AND name='리본'`,
      [orderDetail?.id, shop.shopId],
    );
    const turn = await changeConversationTurn(utterance, {
      reply: "확인해 주세요",
      card: { kind: "change_request", changes: { ...proposed } },
    });
    expect(turn.promptVersion).toBe(CHANGE_PROMPT);
    expect(
      (
        await isolated.db.query("SELECT id FROM confirm_cards WHERE shop_id=$1 AND kind='change_request'", [
          shop.shopId,
        ])
      ).rowCount,
    ).toBe(1);
  });
  async function askChange(utterance = "픽업 시간을 변경하고 싶어요") {
    const first = await changeConversationTurn(utterance, {
      reply: "어떤 시간으로 바꾸실까요?",
      card: { kind: "change_request" },
    });
    expect(first.promptVersion).toBe(CHANGE_PROMPT);
    expect(first.body).toContain("바꾸려는 내용을 다시 말씀해 주세요");
    return first;
  }
  it("TASK-116 리뷰 P2: 실제 변경 재질문에 답하면 변경 동사 없이도 최신 시간으로 카드를 만든다", async () => {
    const before = await pickup();
    await askChange();
    const proposed = new Date(+before + 3600000).toISOString();
    const second = await changeConversationTurn("오후 4시로 해주세요", {
      reply: "확인해 주세요",
      card: { kind: "change_request", changes: { pickupAt: proposed } },
    });
    expect(second.promptVersion).toBe(CHANGE_PROMPT);
    expect(second.body).toContain("픽업 시간");
    const card = (
      await isolated.db.query<{ card_key: string }>(
        "SELECT card_key FROM confirm_cards WHERE shop_id=$1 AND kind='change_request'",
        [shop.shopId],
      )
    ).rows[0];
    if (!card) throw new Error("missing change card");
    expect(await changes()).toEqual([]);
    clock = new Date(+clock + 2000);
    expect((await call(card.card_key)).headers.get("Siljang-Outcome")).toBe("change_requested");
    expect(await changes()).toMatchObject([{ changes: { pickupAt: proposed } }]);
  });
  it("TASK-116 리뷰 P2: 카드 제안 없이 되물은 변경 차례도 실제로 질문을 전하고 다음 차례를 잇는다", async () => {
    const first = await changeConversationTurn("픽업 시간을 변경하고 싶어요", { reply: "어떤 시간으로 바꾸실까요?" });
    expect(first.promptVersion).toBe(CHANGE_PROMPT);
    expect(first.body).toContain("바꾸려는 내용을 다시 말씀해 주세요");
    const second = await changeConversationTurn("오후 4시로 해주세요", {
      reply: "확인해 주세요",
      card: { kind: "change_request", changes: { pickupAt: new Date(+(await pickup()) + 3600000).toISOString() } },
    });
    expect(second.promptVersion).toBe(CHANGE_PROMPT);
    expect(second.body).toContain("픽업 시간");
  });
  it("TASK-116 리뷰 P2: 이전 주문번호를 자동 적용하지 않고 여러 주문이면 다시 묻는다", async () => {
    const orderNo = (
      await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId])
    ).rows[0]?.order_no;
    await askChange(`주문번호 ${orderNo} 픽업 시간을 변경하고 싶어요`);
    const remake = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,version,price_list_id,operating_rules_id,pickup_at,pickup_day,amount,remake_of_order_id,confirmed_at)
         SELECT $2,shop_id,'ORDER2',customer_id,consultation_id,kind,'confirmed',1,price_list_id,operating_rules_id,pickup_at,pickup_day,0,id,$3 FROM orders WHERE id=$1`,
        [shop.orderId, remake, clock],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount)
         SELECT shop_id,$2,1,'remake',price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,0 FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId, remake],
      );
    });
    const second = await changeConversationTurn("오후 4시로 해주세요", {
      reply: "확인해 주세요",
      card: {
        kind: "change_request",
        ...(orderNo ? { order_no: orderNo } : {}),
        changes: { pickupAt: new Date(+(await pickup()) + 3600000).toISOString() },
      },
    });
    expect(second.promptVersion).toBe(CHANGE_PROMPT);
    expect(second.body).toContain("주문번호를 다시 말씀해 주세요");
    expect((await isolated.db.query("SELECT id FROM confirm_cards WHERE shop_id=$1", [shop.shopId])).rows).toEqual([]);
  });
  it("TASK-116 리뷰 P2: 변경 문맥을 이어도 이전 발화의 값을 섞지 않는다", async () => {
    await askChange("문구를 합성 축하 문구로, 픽업 시간도 변경하고 싶어요");
    const proposed = new Date(+(await pickup()) + 3600000).toISOString();
    const second = await changeConversationTurn("오후 4시로 해주세요", {
      reply: "확인해 주세요",
      card: { kind: "change_request", changes: { pickupAt: proposed, lettering: "합성 축하 문구" } },
    });
    expect(second.promptVersion).toBe(CHANGE_PROMPT);
    expect(second.body).toContain("바꾸려는 내용을 다시 말씀해 주세요");
    expect((await isolated.db.query("SELECT id FROM confirm_cards WHERE shop_id=$1", [shop.shopId])).rows).toEqual([]);
    expect(await changes()).toEqual([]);
  });
  it.each(["card", "handoff", "new_message", "not_question", "undelivered"] as const)(
    "TASK-116 리뷰 P2: 변경 재질문 문맥을 이어서는 안 되는 저장 기록(%s)",
    async (boundary) => {
      const first = await askChange();
      const between = new Date(+clock + 2000);
      if (boundary === "card")
        await isolated.db.query(
          `INSERT INTO messages(shop_id,consultation_id,direction,author,kind,body_masked,delivery,created_at,sent_at)
           VALUES($1,$2,'outbound','system','card','합성 다른 카드','skill_response',$3,$3)`,
          [shop.shopId, shop.consultationId, between],
        );
      else if (boundary === "handoff")
        await isolated.db.query(
          `INSERT INTO handoffs(shop_id,consultation_id,source_message_id,reason,status,answer_text,created_at,answered_at)
           VALUES($1,$2,$3,'cannot_answer','answered','합성 사장님 답',$4,$4)`,
          [shop.shopId, shop.consultationId, first.sourceId, between],
        );
      else if (boundary === "new_message")
        await isolated.db.query(
          `INSERT INTO messages(shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked,created_at)
           VALUES($1,$2,'inbound','customer','text',$3,'다른 질문',$4)`,
          [shop.shopId, shop.consultationId, newUuid(), between],
        );
      else if (boundary === "not_question")
        await isolated.db.query("UPDATE messages SET body_masked='지금 변경할 수 없는 주문이에요' WHERE trace_id=$1", [
          first.sourceId,
        ]);
      else
        await isolated.db.query("UPDATE messages SET delivery='failed',sent_at=NULL WHERE trace_id=$1", [
          first.sourceId,
        ]);
      const second = await changeConversationTurn("오후 4시로 해주세요", { reply: "말씀을 확인했어요" });
      expect(second.promptVersion).not.toBe(CHANGE_PROMPT);
      expect((await isolated.db.query("SELECT id FROM confirm_cards WHERE shop_id=$1", [shop.shopId])).rows).toEqual(
        [],
      );
    },
  );
  it.each([
    ['색을 "파랑"으로 변경해 주세요', { colors: "파랑" }],
    ["맛을 ‘초코’로 변경해 주세요", { flavor: "초코" }],
    ['픽업 시간을 "오후 4시"로 변경해 주세요', { pickupAt: "time" }],
  ] as const)("TASK-116 리뷰 P2: 따옴표의 실제 변경값도 카드에 받는다(%s)", async (utterance, proposed) => {
    await isolated.db.query(
      `INSERT INTO price_options(shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position)
       VALUES($1,$2,'flavor','초코','fixed',0,true,2)`,
      [shop.shopId, shop.priceListId],
    );
    const values =
      "pickupAt" in proposed ? { pickupAt: new Date(+(await pickup()) + 3600000).toISOString() } : proposed;
    await isolated.db.query("UPDATE messages SET body_masked=$2 WHERE id=$1", [shop.messageId, utterance]);
    const result = await scoped((tx) =>
      prepareAiConfirmCard(
        tx,
        { kind: "change_request", changes: values },
        { ...identity(), sourceMessageId: shop.messageId, now: clock },
        { kind: "none" },
      ),
    );
    expect(result).toHaveProperty("cardKey");
    if (!result || !("cardKey" in result)) throw new Error("missing quoted value card");
    expect((await call(result.cardKey)).headers.get("Siljang-Outcome")).toBe("change_requested");
    expect(await changes()).toMatchObject([{ changes: values }]);
  });
  it("TASK-116 리뷰 P2: 인용문 안의 변경·취소는 변경 의도로 분류하지 않는다", async () => {
    const turn = await changeConversationTurn('문구는 "변경하고 취소해 주세요"로 해주세요', {
      reply: "합성 문구 확인",
    });
    expect(turn.promptVersion).not.toBe(CHANGE_PROMPT);
    expect((await isolated.db.query("SELECT id FROM confirm_cards WHERE shop_id=$1", [shop.shopId])).rows).toEqual([]);
  });
  it.each([
    ['색을 "파랑" 말고 빨강으로 변경해 주세요', { colors: "파랑" }],
    ['문구를 "[전화번호1]"로 변경해 주세요', { lettering: "[전화번호1]" }],
    ['디자인 설명을 "알레르기 답"으로 변경해 주세요', { designNotes: "알레르기 답" }],
  ] as const)(
    "TASK-116 리뷰 P2: 인용문도 부정·마스킹·건강 정보 검사를 통과하지 못한다(%s)",
    async (utterance, proposed) => {
      await isolated.db.query("UPDATE messages SET body_masked=$2 WHERE id=$1", [shop.messageId, utterance]);
      const result = await scoped((tx) =>
        prepareAiConfirmCard(
          tx,
          { kind: "change_request", changes: proposed },
          { ...identity(), sourceMessageId: shop.messageId, now: clock },
          { kind: "none" },
        ),
      );
      expect(result).toMatchObject({ unavailable: true });
      expect((await isolated.db.query("SELECT id FROM confirm_cards WHERE shop_id=$1", [shop.shopId])).rows).toEqual(
        [],
      );
    },
  );
  it("재제작 주문의 픽업 일시와 원래 주문 규정으로 마감을 정한다", async () => {
    const remake = newUuid(),
      rules = newUuid(),
      newPickup = new Date(+clock + 36 * 3600000);
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "INSERT INTO operating_rules(id,shop_id,version,change_deadline_hours,date_change_refund_basis,superseded_at) VALUES($1,$2,2,1,'original_pickup',$3)",
        [rules, shop.shopId, clock],
      );
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,version,price_list_id,operating_rules_id,pickup_at,pickup_day,amount,remake_of_order_id,confirmed_at)
        SELECT $2,shop_id,'REMAKE1',customer_id,consultation_id,kind,'confirmed',1,price_list_id,$3,$4,($4::timestamptz AT TIME ZONE 'Asia/Seoul')::date,0,id,$5 FROM orders WHERE id=$1`,
        [shop.orderId, remake, rules, newPickup, clock],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount)
       SELECT shop_id,$2,1,'remake',price_list_id,$3,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,0 FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId, remake, newPickup],
      );
    });
    const result = await scoped((tx) =>
      prepareConfirmCardInTransaction(tx, {
        ...identity(),
        kind: "change_request",
        orderId: remake,
        proposedChanges: { lettering: "합성 변경 문구" },
        now: clock,
      }),
    );
    expect(result).toMatchObject({ unavailable: true, text: expect.stringContaining("변경 마감") });
    expect(JSON.stringify(result)).toContain("픽업 48시간 전까지");
    expect(await changes()).toEqual([]);
  });
  it("런타임 역할은 변경 요청에 직접 INSERT하지 않고 제한된 함수만 실행한다", async () => {
    const checks = await isolated.db.query(
      "SELECT has_table_privilege($1,'change_requests','INSERT') AS direct_insert,has_column_privilege($1,'change_requests','changes','UPDATE') AS direct_changes,has_function_privilege($1,'public.request_customer_change(uuid,uuid,uuid,uuid,integer,text,timestamptz,timestamptz)','EXECUTE') AS narrow_write",
      [role],
    );
    expect(checks.rows).toEqual([{ direct_insert: false, direct_changes: false, narrow_write: true }]);
  });
  it("날짜 또는 시간만 말했으면 다른 쪽은 그대로 두고 실제로 말한 시각만 AI 카드로 받는다", async () => {
    const before = await pickup();
    await isolated.db.query("UPDATE messages SET body_masked=$2 WHERE id=$1", [
      shop.messageId,
      "픽업 시간을 오후 4시로 변경해 주세요",
    ]);
    const prepare = (at: Date) =>
      scoped((tx) =>
        prepareAiConfirmCard(
          tx,
          { kind: "change_request", changes: { pickupAt: at.toISOString() } },
          { ...identity(), sourceMessageId: shop.messageId, now: clock },
          { kind: "none" },
        ),
      );
    expect(await prepare(new Date(+before + 2 * 3600000))).toMatchObject({ unavailable: true });
    expect(await prepare(new Date(+before + 25 * 3600000))).toMatchObject({ unavailable: true });
    const proposed = new Date(+before + 3600000),
      card = await prepare(proposed);
    expect(card).toHaveProperty("cardKey");
    if (!card || !("cardKey" in card)) throw new Error("missing time-only change card");
    expect(card.changeRequest?.changes.map((c) => c.label)).toEqual(["픽업 시간"]);
    expect((await call(card.cardKey)).headers.get("Siljang-Outcome")).toBe("change_requested");
    expect(await changes()).toMatchObject([{ changes: { pickupAt: proposed.toISOString() }, needs_owner_day: false }]);
  });
  it.each(["korean", "slash", "ambiguous"] as const)(
    "TASK-116 리뷰 P2: 날짜가 둘이면 명시한 변경 대상만 받는다 (%s)",
    async (format) => {
      const before = await pickup();
      const target = new Date(+before + 86400000);
      const another = new Date(+target + 86400000);
      const label = (value: Date) => {
        const [, month, day] = toShopLocal(value, "Asia/Seoul").date.split("-");
        return format === "slash" ? `${Number(month)}/${Number(day)}` : `${Number(month)}월 ${Number(day)}일`;
      };
      const utterance =
        format === "ambiguous"
          ? `픽업 날짜를 ${label(target)} 또는 ${label(another)}로 변경해 주세요`
          : `픽업 날짜를 ${label(before)}에서 ${label(target)}로 변경해 주세요`;
      const turn = await changeConversationTurn(utterance, {
        reply: "확인해 주세요",
        card: { kind: "change_request", changes: { pickupAt: target.toISOString() } },
      });
      expect(turn.promptVersion).toBe(CHANGE_PROMPT);
      const cards = await isolated.db.query<{ card_key: string }>(
        "SELECT card_key FROM confirm_cards WHERE shop_id=$1 AND kind='change_request'",
        [shop.shopId],
      );
      if (format === "ambiguous") {
        expect(cards.rowCount).toBe(0);
        expect(turn.body).toContain("바꾸려는 내용을 다시 말씀해 주세요");
        return;
      }
      expect(cards.rowCount).toBe(1);
      const card = cards.rows[0];
      if (!card) throw new Error("missing date change card");
      clock = new Date(+clock + 2000);
      expect((await call(card.card_key)).headers.get("Siljang-Outcome")).toBe("change_requested");
      expect(await changes()).toMatchObject([{ changes: { pickupAt: target.toISOString() } }]);
    },
  );
  it.each([
    ["오후 4:30", "16:30", true],
    ["오후 4:30", "04:30", false],
    ["오전 12:30", "00:30", true],
    ["16:30", "16:30", true],
  ] as const)("TASK-116 리뷰 P2: 콜론 시각의 오전·오후를 확인한다 (%s, %s)", async (label, time, accepted) => {
    const date = toShopLocal(await pickup(), "Asia/Seoul").date;
    const proposed = new Date(`${date}T${time}:00+09:00`).toISOString();
    const turn = await changeConversationTurn(`픽업 시간을 ${label}으로 변경해 주세요`, {
      reply: "확인해 주세요",
      card: { kind: "change_request", changes: { pickupAt: proposed } },
    });
    const result = await isolated.db.query<{ card_key: string }>(
      "SELECT card_key FROM confirm_cards WHERE shop_id=$1 AND kind='change_request'",
      [shop.shopId],
    );
    expect(result.rowCount).toBe(accepted ? 1 : 0);
    if (!accepted) {
      expect(turn.body).toContain("바꾸려는 내용을 다시 말씀해 주세요");
      return;
    }
    const card = result.rows[0];
    if (!card) throw new Error("missing time change card");
    clock = new Date(+clock + 2000);
    expect((await call(card.card_key)).headers.get("Siljang-Outcome")).toBe("change_requested");
    expect(await changes()).toMatchObject([{ changes: { pickupAt: proposed } }]);
  });
  it("날짜만 요청한 옛 카드는 현재 주문의 바뀐 시간을 되돌리지 않고 새 카드로 확인한다", async () => {
    const before = await pickup(),
      requested = new Date(+before + 86400000);
    const card = await show({ pickupAt: requested.toISOString() });
    const current = new Date(+before + 3600000);
    // 동일 거래에서 현재 주문 원본이 바뀐 합성 상황: 이전 카드 binding은 더 이상 같지 않다.
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE orders SET pickup_at=$2,lock_version=lock_version+1 WHERE id=$1", [shop.orderId, current]);
      await tx.query("UPDATE order_details SET pickup_at=$2 WHERE order_id=$1 AND version=1", [shop.orderId, current]);
    });
    const response = await call(card.cardKey);
    expect(response.headers.get("Siljang-Outcome")).toBe("card_stale");
    expect(JSON.stringify(await response.json())).not.toContain("픽업 시간:");
    expect(await changes()).toEqual([]);
    const keyRow = (
      await isolated.db.query<{ key: string }>(
        "SELECT payload->'replacedBy'->>'cardKey' AS key FROM confirm_cards WHERE card_key=$1",
        [card.cardKey],
      )
    ).rows[0];
    if (!keyRow) throw new Error("missing replacement");
    expect((await call(keyRow.key)).headers.get("Siljang-Outcome")).toBe("change_requested");
    expect(await changes()).toMatchObject([{ changes: { pickupAt: new Date(+requested + 3600000).toISOString() } }]);
  });
  async function requestedChange(proposal: Record<string, unknown> = { lettering: "합성 새 문구" }) {
    const card = await show(proposal);
    expect((await call(card.cardKey)).headers.get("Siljang-Outcome")).toBe("change_requested");
    const row = (await changes()).find((c) => c.status === "requested");
    if (!row) throw new Error("missing change");
    return row.id;
  }
  const decide = (id: string, body: Record<string, unknown>, requestKey?: string) =>
    ownerAction(`change-requests/${id}/decision`, { baseRevision: "1", ...body }, requestKey);
  it("SPEC-043 / SPEC-045 #3: 차액을 발급하고 같은 주문의 새 날 자리만 잡았다가 대조로 반영", async () => {
    const old = await pickup(),
      next = new Date(+old + 86400000);
    const id = await requestedChange({ pickupAt: next.toISOString(), lettering: "합성 새 문구" });
    await isolated.db.query(
      "INSERT INTO ledger_links(shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref) VALUES($1,$2,'합성 장부','{}',$3)",
      [shop.shopId, newUuid(), newUuid()],
    );
    const input = { decision: "accept", amountDirection: "up", amountDifference: 20000 };
    const key = newRequestKey();
    const response = await decide(id, input, key);
    expect(response.status).toBe(200);
    const body = (await response.json()) as { paymentRequest: { paymentRequestId: string; revision: string } };
    expectSchema("ChangeDecisionResult", body);
    expect(body).toMatchObject({
      outcome: "done",
      changeRequest: { status: "awaiting_difference" },
      paymentRequest: { kind: "difference", status: "open", amount: 20000, needsAmountConfirm: true },
    });
    const payment = body.paymentRequest.paymentRequestId;
    expect((await decide(id, input, key)).headers.get("Idempotency-Replayed")).toBe("true");
    expect((await decide(id, input)).status).toBe(409);
    expect(
      (await isolated.db.query("SELECT version,amount,pickup_at FROM orders WHERE id=$1", [shop.orderId])).rows,
    ).toEqual([{ version: 1, amount: 35000, pickup_at: old }]);
    expect(
      (await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1 ORDER BY day", [shop.orderId])).rows,
    ).toEqual([{ status: "fixed" }, { status: "held" }]);
    expect(
      (
        await isolated.db.query("SELECT kind FROM notifications WHERE shop_id=$1 AND kind='payment_request'", [
          shop.shopId,
        ])
      ).rows,
    ).toHaveLength(1);
    expect((await isolated.db.query("SELECT id FROM ledger_writes WHERE shop_id=$1", [shop.shopId])).rows).toHaveLength(
      0,
    );
    clock = new Date(+clock + 1000);
    const paid = await ownerAction(`payment-requests/${payment}/reconciliation`, {
      baseRevision: body.paymentRequest.revision,
      result: "received",
    });
    expect(paid.status).toBe(200);
    const result = await paid.json();
    expectSchema("ReconciliationResult", result);
    expect(result).toMatchObject({
      paymentRequest: { status: "paid" },
      payment: { amount: 20000 },
      changeRequest: {
        status: "applied",
        appliedVersion: 2,
        orderVersion: 2,
        baseVersion: 1,
        baseDetails: { lettering: null, size: "1호", flavor: "생크림", pickupAt: expect.stringMatching(/\+09:00$/) },
        isRemake: false,
      },
    });
    expect(
      (await isolated.db.query("SELECT version,amount,pickup_at FROM orders WHERE id=$1", [shop.orderId])).rows,
    ).toEqual([{ version: 2, amount: 55000, pickup_at: next }]);
    expect(
      (await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1 ORDER BY day", [shop.orderId])).rows,
    ).toEqual([{ status: "released" }, { status: "fixed" }]);
    expect(
      (
        await isolated.db.query(
          "SELECT sum(amount)::integer AS paid FROM payments WHERE order_id=$1 AND voided_at IS NULL",
          [shop.orderId],
        )
      ).rows,
    ).toEqual([{ paid: 55000 }]);
    expect((await reconcile(payment, { result: "received" }, 1)).status).toBe(200);
    expect(
      (await isolated.db.query("SELECT event_key FROM ledger_writes WHERE shop_id=$1", [shop.shopId])).rows,
    ).toEqual([{ event_key: `ledger:${id}:changed` }]);
    expect(
      (await isolated.db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='change_result'", [shop.shopId]))
        .rows,
    ).toHaveLength(1);
  });

  const difference = async (newDay = false) => {
    const old = await pickup();
    const next = new Date(+old + 86400000);
    const id = await requestedChange(newDay ? { pickupAt: next.toISOString(), lettering: "합성 변경" } : undefined);
    const result = await decide(id, { decision: "accept", amountDirection: "up", amountDifference: 20000 });
    expect(result.status, await result.clone().text()).toBe(200);
    const body = (await result.json()) as { paymentRequest: { paymentRequestId: string; dueCapAt: string } };
    const paymentId = body.paymentRequest.paymentRequestId;
    return { id, paymentId, old, next, cap: new Date(body.paymentRequest.dueCapAt) };
  };
  const differenceState = async (id: string) => {
    const row = (
      await isolated.db.query<{
        status: string;
        due_at: Date;
        due_cap_at: Date;
        version: number;
        amount_confirmed_at: Date | null;
        delivered_at: Date | null;
        arrived_amount: number | null;
      }>(
        "SELECT status,due_at,due_cap_at,version,amount_confirmed_at,delivered_at,arrived_amount FROM payment_requests WHERE id=$1",
        [id],
      )
    ).rows[0];
    if (!row) throw new Error("missing synthetic difference");
    return row;
  };
  const reconcile = async (paymentId: string, input: Record<string, unknown>, revision?: number, requestKey?: string) =>
    ownerAction(
      `payment-requests/${paymentId}/reconciliation`,
      {
        baseRevision: String(revision ?? (await differenceState(paymentId)).version),
        ...input,
      },
      requestKey,
    );
  async function differenceJob(now: Date) {
    const connection = isolated.connect();
    await connection.query(`SET ROLE "${role}"`);
    const logs: unknown[] = [];
    const result = await runDueJobs({
      db: connection,
      jobs: runnableJobs().filter((j) => j.name === "difference_due"),
      now,
      log: (level, fields) => {
        if (level === "warn" || level === "error") logs.push(fields);
      },
    }).finally(() => connection.close());
    expect(result.jobs.difference_due?.failed ?? 0, JSON.stringify(logs)).toBe(0);
  }
  const syntheticAccount = "123456789012";
  async function amountCard(paymentId: string) {
    const sealed = await sealAccountNumber(fc, syntheticAccount, "payment_accounts.account_number", shop.shopId);
    await isolated.db.query("UPDATE payment_accounts SET account_number_enc=$2,account_last4=$3 WHERE id=$1", [
      shop.paymentAccountId,
      sealed.enc,
      sealed.last4,
    ]);
    const notice = (
      await isolated.db.query<{ id: string }>("SELECT id FROM notifications WHERE order_id=$1 AND event_key=$2", [
        shop.orderId,
        `notice:${paymentId}:payment_request`,
      ])
    ).rows[0];
    if (!notice) throw new Error("missing issued notice");
    const response = await createApp({
      connect,
      services: { now: () => clock, fieldCrypto: fc },
      logSink: () => {},
    }).request(
      "/api/kakao/skills/event",
      {
        method: "POST",
        headers: { "content-type": "application/json", "Siljang-Skill-Key": key },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "합성 확인",
            params: { noticeKey: notice.id },
            block: { id: "conversation" },
            user: { id: shop.userKey, type: "botUserKey" },
          },
          action: { id: "synthetic-amount", params: {} },
        }),
      },
      testEnv(),
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expectSchema("SkillTemplateResponse", body);
    const text = JSON.stringify(body);
    expect(text).toContain("바꿀게요");
    expect(text).toContain("그대로 둘래요");
    expect(text).not.toContain(syntheticAccount);
    expect(text).not.toContain(paymentId);
    for (const id of [shop.orderId, shop.customerId, shop.consultationId]) expect(text).not.toContain(id);
    const card = (
      await isolated.db.query<{ card_key: string }>(
        "SELECT c.card_key FROM confirm_cards c JOIN payment_requests p ON p.amount_card_id=c.id WHERE p.id=$1",
        [paymentId],
      )
    ).rows[0];
    if (!card) throw new Error("missing amount card");
    expect(text).toContain(card.card_key);
    return card.card_key;
  }
  const claimCard = () =>
    scoped((tx) =>
      showConfirmCardInTransaction(tx, {
        ...identity(),
        kind: "payment_claim",
        orderId: shop.orderId,
        now: clock,
      }),
    );
  const noDeadlocks = async () => {
    const row = (
      await isolated.db.query<{ deadlocks: string }>(
        "SELECT deadlocks FROM pg_stat_database WHERE datname=current_database()",
      )
    ).rows[0];
    expect(Number(row?.deadlocks)).toBe(0);
  };
  const expectUnchangedOrder = async (old: Date, newDay: boolean) => {
    expect(
      (await isolated.db.query("SELECT version,amount,pickup_at,status FROM orders WHERE id=$1", [shop.orderId])).rows,
    ).toEqual([{ version: 1, amount: 35000, pickup_at: old, status: "confirmed" }]);
    expect(
      (await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1 ORDER BY day", [shop.orderId])).rows,
    ).toEqual([{ status: "fixed" }, ...(newDay ? [{ status: "released" }] : [])]);
  };
  it("SPEC-043 #1: 실제 금액 확인 카드, 5시간 변경 마감 상한과 계좌 확인", async () => {
    clock = new Date(Math.ceil(+clock / 1000) * 1000);
    const at = new Date(+clock + 53 * 3600000);
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE orders SET pickup_at=$2,pickup_day=($2::timestamptz AT TIME ZONE 'Asia/Seoul')::date WHERE id=$1",
        [shop.orderId, at],
      );
      await tx.query("UPDATE order_details SET pickup_at=$2 WHERE order_id=$1 AND version=1", [shop.orderId, at]);
      await tx.query(
        "INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day FROM orders WHERE id=$1 ON CONFLICT DO NOTHING",
        [shop.orderId],
      );
      await tx.query("UPDATE slot_holds h SET day=o.pickup_day FROM orders o WHERE h.order_id=o.id AND o.id=$1", [
        shop.orderId,
      ]);
    });
    const d = await difference();
    expect(d.cap).toEqual(new Date(+clock + 5 * 3600000));
    expect(await differenceState(d.paymentId)).toMatchObject({
      due_at: d.cap,
      due_cap_at: d.cap,
      amount_confirmed_at: null,
    });
    const key = await amountCard(d.paymentId);
    clock = new Date(+clock + 1000);
    const response = await call(key);
    expect(response.headers.get("Siljang-Outcome")).toBe("amount_confirmed");
    expect(JSON.stringify(await response.json())).toContain(syntheticAccount);
    expect(await differenceState(d.paymentId)).toMatchObject({
      due_at: d.cap,
      due_cap_at: d.cap,
      amount_confirmed_at: clock,
      delivered_at: clock,
    });
  });
  it("SPEC-044: 확인 요청이 있으면 결제 기한엔 유지하고 변경 마감에 한 번만 닫음", async () => {
    const d = await difference(true),
      key = await amountCard(d.paymentId);
    expect((await call(key)).headers.get("Siljang-Outcome")).toBe("amount_confirmed");
    const state = await differenceState(d.paymentId);
    expect(state.due_at).toEqual(new Date(+clock + 12 * 3600000));
    expect(state.due_cap_at).toEqual(d.cap);
    clock = new Date(+clock + 1000);
    const claim = await claimCard();
    expect((await call(claim.cardKey)).headers.get("Siljang-Outcome")).toBe("payment_claimed");
    await differenceJob(state.due_at);
    expect(await differenceState(d.paymentId)).toMatchObject({ status: "claimed" });
    expect(
      (await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1 ORDER BY day", [shop.orderId])).rows,
    ).toEqual([{ status: "fixed" }, { status: "held" }]);
    await differenceJob(d.cap);
    await differenceJob(new Date(+d.cap + 60000));
    expect(await differenceState(d.paymentId)).toMatchObject({ status: "expired" });
    expect(await changes()).toMatchObject([{ status: "closed_no_difference" }]);
    await expectUnchangedOrder(d.old, true);
    expect(
      (
        await isolated.db.query(
          "SELECT wait_status FROM owner_tasks WHERE payment_request_id=$1 AND kind='payment_claim'",
          [d.paymentId],
        )
      ).rows,
    ).toEqual([{ wait_status: "closed_no_answer" }]);
    expect(
      (
        await isolated.db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='change_not_applied'", [
          shop.shopId,
        ])
      ).rows,
    ).toHaveLength(1);
    expect(
      (
        await isolated.db.query("SELECT id FROM owner_alerts WHERE shop_id=$1 AND kind='change_not_applied'", [
          shop.shopId,
        ])
      ).rows,
    ).toHaveLength(1);
  });
  it.each([false, true])(
    "SPEC-044 #2: 그대로 둘래요는 변경만 닫음(새 날=%s), 카드 재생과 알림 한 번",
    async (newDay) => {
      const d = await difference(newDay),
        key = await amountCard(d.paymentId);
      const response = await call(key, "decline");
      expect(response.headers.get("Siljang-Outcome")).toBe("amount_declined");
      expect(JSON.stringify(await response.json())).toContain("원래 주문대로");
      expect((await call(key)).headers.get("Siljang-Outcome")).toBe("card_used");
      expect(await changes()).toMatchObject([{ status: "closed_no_difference" }]);
      await expectUnchangedOrder(d.old, newDay);
      expect(
        (
          await isolated.db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='change_not_applied'", [
            shop.shopId,
          ])
        ).rows,
      ).toHaveLength(0);
      expect(
        (
          await isolated.db.query("SELECT id FROM owner_alerts WHERE shop_id=$1 AND kind='change_not_applied'", [
            shop.shopId,
          ])
        ).rows,
      ).toHaveLength(1);
      expect(
        (
          await isolated.db.query("SELECT status FROM notifications WHERE shop_id=$1 AND kind='payment_request'", [
            shop.shopId,
          ])
        ).rows,
      ).not.toContainEqual({ status: "deferred" });
      await noDeadlocks();
    },
  );
  it("미입금은 claimed만, 기한 전 미입금은 재요청 금지, 기한 뒤 미입금은 변경 닫힘", async () => {
    const d = await difference(true),
      key = await amountCard(d.paymentId);
    await expectProblem(await reconcile(d.paymentId, { result: "not_received" }), "invalid_state");
    expect((await call(key)).headers.get("Siljang-Outcome")).toBe("amount_confirmed");
    const due = (await differenceState(d.paymentId)).due_at;
    const claim = await claimCard();
    expect((await call(claim.cardKey)).headers.get("Siljang-Outcome")).toBe("payment_claimed");
    clock = new Date(+due + 1000);
    expect((await reconcile(d.paymentId, { result: "not_received" })).status).toBe(200);
    expect(await differenceState(d.paymentId)).toMatchObject({ status: "expired" });
    await expectUnchangedOrder(d.old, true);
    expect((await call(claim.cardKey)).headers.get("Siljang-Outcome")).not.toBe("payment_claimed");
  });
  it.each([15000, 25000])("SPEC-035: 맞추는 중은 마감 이후에도 보존, 대조 완료 (%s원)", async (arrived) => {
    const d = await difference(true);
    const mismatched = await reconcile(d.paymentId, { result: "mismatch", mismatchAmount: arrived });
    expect(mismatched.status, await mismatched.clone().text()).toBe(200);
    expect(await differenceState(d.paymentId)).toMatchObject({
      status: "mismatch",
      arrived_amount: arrived,
      amount_confirmed_at: null,
    });
    const body = (
      await isolated.db.query<{ body: string }>(
        "SELECT body FROM notifications WHERE shop_id=$1 AND kind='payment_mismatch'",
        [shop.shopId],
      )
    ).rows[0]?.body;
    expect(body).toBe("보내신 금액이 안내와 달라 사장님이 연락드릴게요");
    await differenceJob(d.cap);
    expect(await differenceState(d.paymentId)).toMatchObject({ status: "mismatch" });
    clock = new Date(+d.cap + 1000);
    const result = { result: "resolved", resolution: arrived < 20000 ? "shortfall_paid" : "excess_returned" };
    const revision = (await differenceState(d.paymentId)).version;
    const responses = await Promise.all([
      reconcile(d.paymentId, result, revision),
      reconcile(d.paymentId, result, revision),
    ]);
    expect(responses.map((r) => r.status)).toEqual([200, 200]);
    expect((await changes())[0]?.status).toBe("applied");
    expect(await differenceState(d.paymentId)).toMatchObject({
      status: "paid",
      arrived_amount: Math.max(20000, arrived),
      amount_confirmed_at: clock,
    });
    expect(
      (await isolated.db.query("SELECT id FROM payments WHERE payment_request_id=$1", [d.paymentId])).rows,
    ).toHaveLength(1);
    expect(
      (
        await isolated.db.query("SELECT id FROM owner_tasks WHERE payment_request_id=$1 AND kind='refund_decision'", [
          d.paymentId,
        ])
      ).rows,
    ).toHaveLength(arrived > 20000 ? 1 : 0);
    await noDeadlocks();
  });
  it("픽업 뒤에는 반영 불가: 금액 불일치와 변경 닫기는 가능하여 실제 받은 돈을 보존", async () => {
    const d = await difference();
    clock = new Date(+d.old + 1000);
    await expectProblem(await reconcile(d.paymentId, { result: "received" }), "invalid_state");
    expect(await differenceState(d.paymentId)).toMatchObject({ status: "open", arrived_amount: null });
    expect((await reconcile(d.paymentId, { result: "mismatch", mismatchAmount: 15000 })).status).toBe(200);
    await expectProblem(
      await reconcile(d.paymentId, { result: "resolved", resolution: "shortfall_paid" }),
      "invalid_state",
    );
    expect(await differenceState(d.paymentId)).toMatchObject({ status: "mismatch", arrived_amount: 15000 });
    expect((await reconcile(d.paymentId, { result: "close_change" })).status).toBe(200);
    expect(await differenceState(d.paymentId)).toMatchObject({ status: "closed", arrived_amount: 15000 });
    await expectUnchangedOrder(d.old, false);
    expect(
      (
        await isolated.db.query(
          "SELECT detail FROM owner_tasks WHERE payment_request_id=$1 AND kind='refund_decision' AND closed_at IS NULL",
          [d.paymentId],
        )
      ).rows,
    ).toEqual([{ detail: { cause: "over_received" } }]);
  });
  it("픽업 뒤 미확인 차액은 반영 없이 정기 기한 처리 가능", async () => {
    const d = await difference(true);
    clock = new Date(+d.next + 1000);
    await expectProblem(await reconcile(d.paymentId, { result: "received" }), "invalid_state");
    await differenceJob(clock);
    await expectUnchangedOrder(d.old, true);
    expect(await differenceState(d.paymentId)).toMatchObject({ status: "expired" });
  });
  it("입금됨과 기한 처리 경합은 확인 혹은 변경 닫힘 한 번, 40P01 없음", async () => {
    const d = await difference(true);
    clock = d.cap;
    const [paid] = await Promise.all([reconcile(d.paymentId, { result: "received" }, 1), differenceJob(clock)]);
    expect([200, 409]).toContain(paid.status);
    const c = (await changes())[0]?.status;
    expect(["applied", "closed_no_difference"]).toContain(c);
    if (c === "applied") {
      expect(await differenceState(d.paymentId)).toMatchObject({ status: "paid" });
    } else {
      expect(await differenceState(d.paymentId)).toMatchObject({ status: "expired" });
      await expectUnchangedOrder(d.old, true);
    }
    const count = await isolated.db.query(
      "SELECT kind FROM notifications WHERE shop_id=$1 AND kind IN ('change_result','change_not_applied')",
      [shop.shopId],
    );
    expect(count.rows).toHaveLength(1);
    await noDeadlocks();
  });
  it("바꿀게요와 그대로 둘래요 동시 누름은 카드 결과 하나, 40P01 없음", async () => {
    const d = await difference(true),
      key = await amountCard(d.paymentId);
    const replies = await Promise.all([call(key), call(key, "decline")]);
    expect(replies.map((r) => r.status)).toEqual([200, 200]);
    expect(replies.map((r) => r.headers.get("Siljang-Outcome"))).toContain("card_used");
    const state = await differenceState(d.paymentId);
    if (state.status === "closed") await expectUnchangedOrder(d.old, true);
    else expect(state.amount_confirmed_at).not.toBeNull();
    await noDeadlocks();
  });
  it("바꿀게요와 기한 정기 작업 동시 실행: 마감에 확인 불가, 40P01 없음", async () => {
    const d = await difference(true);
    clock = new Date(+d.cap - 1000);
    const key = await amountCard(d.paymentId);
    clock = d.cap;
    const [reply] = await Promise.all([call(key), differenceJob(clock)]);
    expect(reply.status).toBe(200);
    expect(reply.headers.get("Siljang-Outcome")).not.toBe("amount_confirmed");
    await expectUnchangedOrder(d.old, true);
    await noDeadlocks();
  });
  it.each(["customer", "shop"] as const)("받은 차액이 있는 대조와 %s 취소 경합, 40P01 없음", async (kind) => {
    const d = await difference(true);
    expect((await reconcile(d.paymentId, { result: "mismatch", mismatchAmount: 15000 })).status).toBe(200);
    const card =
      kind === "customer"
        ? await scoped((tx) =>
            showConfirmCardInTransaction(tx, { ...identity(), orderId: shop.orderId, kind: "cancel", now: clock }),
          )
        : null;
    const revision = await currentOrderRevision();
    const [paid, cancelled] = await Promise.all([
      reconcile(d.paymentId, { result: "resolved", resolution: "shortfall_paid" }, 2),
      card
        ? call(card.cardKey)
        : ownerAction(`orders/${shop.orderId}/shop-cancel`, { baseRevision: revision, reason: "합성 취소" }),
    ]);
    expect([200, 409]).toContain(paid.status);
    expect([200, 409]).toContain(cancelled.status);
    const c = (await changes())[0]?.status;
    expect(["applied", "closed_by_cancel"]).toContain(c);
    if (c === "closed_by_cancel")
      expect(await differenceState(d.paymentId)).toMatchObject({ status: "closed", arrived_amount: 15000 });
    else expect(await differenceState(d.paymentId)).toMatchObject({ status: "paid", arrived_amount: 20000 });
    await noDeadlocks();
  });
  it("차액 닫힌 뒤 들어온 돈은 변경을 다시 열지 않고 더 들어온 금액으로 한 번씩 기록", async () => {
    const d = await difference(true);
    const key = await amountCard(d.paymentId);
    expect((await call(key, "decline")).headers.get("Siljang-Outcome")).toBe("amount_declined");
    const requestKey = newRequestKey();
    const revision = (await differenceState(d.paymentId)).version;
    const input = { result: "arrived", arrivedAmount: 12000 };
    expect((await reconcile(d.paymentId, input, revision, requestKey)).status).toBe(200);
    expect((await reconcile(d.paymentId, input, revision, requestKey)).headers.get("Idempotency-Replayed")).toBe(
      "true",
    );
    expect(await differenceState(d.paymentId)).toMatchObject({ status: "closed", arrived_amount: 12000 });
    expect(
      (
        await isolated.db.query(
          "SELECT detail FROM owner_tasks WHERE payment_request_id=$1 AND kind='refund_decision' AND closed_at IS NULL",
          [d.paymentId],
        )
      ).rows,
    ).toEqual([{ detail: { cause: "over_received" } }]);
    await expectUnchangedOrder(d.old, true);
  });
  it("계좌가 없거나 열린 결제 안내가 이미 있으면 발급·반영·자리 변화 없음", async () => {
    const id = await requestedChange();
    const input = { decision: "accept", amountDirection: "up", amountDifference: 20000 };
    await isolated.db.query("UPDATE payment_accounts SET retired_at=$2 WHERE id=$1", [shop.paymentAccountId, clock]);
    await expectProblem(await decide(id, input), "not_found");
    await isolated.db.query("UPDATE payment_accounts SET retired_at=NULL WHERE id=$1", [shop.paymentAccountId]);
    await isolated.db.query(
      `INSERT INTO payment_requests(shop_id,order_id,kind,event_key,amount,payment_account_id,issued_at,due_at,due_cap_at)
       VALUES($1,$2,'reissue',$3,35000,$4,$5,$6,$6)`,
      [
        shop.shopId,
        shop.orderId,
        `pay:${shop.paymentRequestId}:reissue`,
        shop.paymentAccountId,
        clock,
        new Date(+clock + 60000),
      ],
    );
    await expectProblem(await decide(id, input), "invalid_state");
    expect(await changes()).toMatchObject([{ status: "requested" }]);
    expect(
      (await isolated.db.query("SELECT id FROM payment_requests WHERE change_request_id=$1", [id])).rows,
    ).toHaveLength(0);
  });
  it("차액 수락/대조에 접속 기록 저장 실패가 오면 전체 업무를 되돌린다", async () => {
    const id = await requestedChange();
    const input = { baseRevision: "1", decision: "accept", amountDirection: "up", amountDifference: 20000 };
    await expectProblem(await ownerAction(`change-requests/${id}/decision`, input, newRequestKey(), true), "internal");
    expect(await changes()).toMatchObject([{ status: "requested" }]);
    expect(
      (await isolated.db.query("SELECT id FROM payment_requests WHERE change_request_id=$1", [id])).rows,
    ).toHaveLength(0);
    const response = await decide(id, input);
    expect(response.status).toBe(200);
    const paymentId = ((await response.json()) as { paymentRequest: { paymentRequestId: string } }).paymentRequest
      .paymentRequestId;
    await expectProblem(
      await ownerAction(
        `payment-requests/${paymentId}/reconciliation`,
        { baseRevision: "1", result: "received" },
        newRequestKey(),
        true,
      ),
      "internal",
    );
    expect(await differenceState(paymentId)).toMatchObject({ status: "open", arrived_amount: null });
    expect(await changes()).toMatchObject([{ status: "awaiting_difference" }]);
    expect(
      (await isolated.db.query("SELECT id FROM payments WHERE payment_request_id=$1", [paymentId])).rows,
    ).toHaveLength(0);
  });
  it("SPEC-042 #1 / SPEC-045 #2: 같은 키 재생, 별도 키 재결정, 버전·안내 한 번", async () => {
    const id = await requestedChange();
    const key = newRequestKey();
    const response = await decide(id, { decision: "accept", amountDirection: "same" }, key);
    expect(response.status).toBe(200);
    const body = await response.json();
    expectSchema("ChangeDecisionResult", body);
    expect(body).toMatchObject({
      outcome: "done",
      changeRequest: { status: "applied", appliedVersion: 2 },
      paymentRequest: null,
    });
    const replay = await decide(id, { decision: "accept", amountDirection: "same" }, key);
    expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
    expect((await decide(id, { decision: "reject" })).status).toBe(409);
    expect((await isolated.db.query("SELECT version,amount FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
      { version: 2, amount: 35000 },
    ]);
    expect(
      (
        await isolated.db.query("SELECT kind FROM notifications WHERE shop_id=$1 AND kind='change_result'", [
          shop.shopId,
        ])
      ).rows,
    ).toHaveLength(1);
  });
  it("SPEC-042 #3 / SPEC-045 #4: 감소 반영과 환불 할 일", async () => {
    const id = await requestedChange();
    const result = await decide(id, { decision: "accept", amountDirection: "down", amountDifference: 35000 });
    expect(result.status).toBe(200);
    expect((await isolated.db.query("SELECT version,amount FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
      { version: 2, amount: 0 },
    ]);
    expect(
      (
        await isolated.db.query(
          "SELECT detail,change_request_id FROM owner_tasks WHERE shop_id=$1 AND kind='refund_decision' AND closed_at IS NULL",
          [shop.shopId],
        )
      ).rows,
    ).toEqual([{ detail: { cause: "change_reduced" }, change_request_id: id }]);
  });
  it("거절은 주문·자리 대신 사유와 결과만 저장", async () => {
    const id = await requestedChange();
    expect((await decide(id, { decision: "reject", rejectReason: "합성 거절 사유" })).status).toBe(200);
    expect(
      (await isolated.db.query("SELECT status,reject_reason FROM change_requests WHERE id=$1", [id])).rows,
    ).toEqual([{ status: "rejected", reject_reason: "합성 거절 사유" }]);
    expect((await isolated.db.query("SELECT version FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
      { version: 1 },
    ]);
  });
  it("마감 정각에는 stale 요청도 실제 닫힘을 커밋하고 409 재생", async () => {
    const id = await requestedChange();
    expect(await changes()).toMatchObject([{ status: "requested" }]);
    clock = new Date(+(await pickup()) - 48 * 3600000);
    const key = newRequestKey(),
      input = { baseRevision: "999", decision: "reject" };
    const response = await decide(id, input, key);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "invalid_state", detail: "답 없어 닫혔어요" });
    expect(await changes()).toMatchObject([{ status: "closed_no_answer" }]);
    const replay = await decide(id, input, key);
    expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
    expect(await replay.json()).toMatchObject({ code: "invalid_state", detail: "답 없어 닫혔어요" });
    await waitJob(clock);
    expect(
      (
        await isolated.db.query("SELECT kind FROM notifications WHERE shop_id=$1 AND kind='no_answer_closed'", [
          shop.shopId,
        ])
      ).rows,
    ).toHaveLength(1);
  });
  it("SPEC-045 #1: 새 날 재확인 두 종류와 확정 자리 이동, 제작과 장부 표시", async () => {
    const old = await pickup(),
      next = new Date(+old + 86400000);
    const id = await requestedChange({ pickupAt: next.toISOString(), lettering: "합성 새 문구" });
    await isolated.db.query(
      "INSERT INTO calendar_days(shop_id,day,closed,capacity) VALUES($1,($2::timestamptz AT TIME ZONE 'Asia/Seoul')::date,true,0) ON CONFLICT (shop_id,day) DO UPDATE SET closed=true,capacity=0",
      [shop.shopId, next],
    );
    await isolated.db.query(
      "UPDATE productions SET needs_custom_material=true,custom_material_ordered_at=$2 WHERE order_id=$1",
      [shop.orderId, clock],
    );
    await isolated.db.query(
      "INSERT INTO ledger_links(shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref) VALUES($1,$2,'합성 장부','{}',$3)",
      [shop.shopId, newUuid(), newUuid()],
    );
    const body = { decision: "accept", amountDirection: "same" };
    const need = await decide(id, body);
    expect(need.status).toBe(409);
    expect(await need.json()).toMatchObject({
      code: "confirmation_required",
      confirm: [{ kind: "closed_day" }, { kind: "overbooking" }],
    });
    expect(await changes()).toMatchObject([{ status: "requested" }]);
    expect((await decide(id, { ...body, confirm: ["closed_day", "overbooking"] })).status).toBe(200);
    expect((await isolated.db.query("SELECT version,pickup_at FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
      { version: 2, pickup_at: next },
    ]);
    expect(
      (
        await isolated.db.query(
          "SELECT status,overbooked,release_reason FROM slot_holds WHERE order_id=$1 ORDER BY status",
          [shop.orderId],
        )
      ).rows,
    ).toEqual([
      { status: "fixed", overbooked: true, release_reason: null },
      { status: "released", overbooked: false, release_reason: "date_changed" },
    ]);
    expect(
      (await isolated.db.query("SELECT changed_after_start FROM productions WHERE order_id=$1", [shop.orderId])).rows,
    ).toEqual([{ changed_after_start: true }]);
    expect(
      (await isolated.db.query("SELECT event_kind,event_key FROM ledger_writes WHERE shop_id=$1", [shop.shopId])).rows,
    ).toEqual([{ event_kind: "changed", event_key: `ledger:${id}:changed` }]);
    const n = (
      await isolated.db.query<{ body: string }>(
        "SELECT body FROM notifications WHERE shop_id=$1 AND kind='change_result'",
        [shop.shopId],
      )
    ).rows[0];
    expect(n?.body).toContain("새 픽업 일시:");
    expect(n?.body).not.toContain("합성 새 문구");
    const detail = (
      await isolated.db.query(
        "SELECT customer_name,customer_phone,allergy_consent,allergy_consent_version,allergy_consent_at FROM order_details WHERE order_id=$1 ORDER BY version",
        [shop.orderId],
      )
    ).rows;
    expect(detail[1]).toEqual(detail[0]);
  });
  it("같은 날 시간 변경은 자리 수와 기존 옵션을 유지한다", async () => {
    const next = new Date(+(await pickup()) + 3600000);
    const id = await requestedChange({ pickupAt: next.toISOString(), design: "꽃 도안" });
    const slots = (await isolated.db.query("SELECT * FROM slot_holds WHERE order_id=$1", [shop.orderId])).rows;
    expect((await decide(id, { decision: "accept", amountDirection: "same" })).status).toBe(200);
    expect((await isolated.db.query("SELECT * FROM slot_holds WHERE order_id=$1", [shop.orderId])).rows).toEqual(slots);
    expect(
      (
        await isolated.db.query(
          "SELECT version,pickup_at,design_id FROM order_details WHERE order_id=$1 AND version=2",
          [shop.orderId],
        )
      ).rows,
    ).toEqual([{ version: 2, pickup_at: next, design_id: shop.designId }]);
  });
  it("사라진 옵션과 stale revision, 이전 주문 버전은 수락하지 않고 거절 가능", async () => {
    const id = await requestedChange({ design: "꽃 도안" });
    const input = { decision: "accept", amountDirection: "same" };
    expect(await (await decide(id, { ...input, baseRevision: "2" })).json()).toMatchObject({
      code: "version_conflict",
    });
    await isolated.db.query("DELETE FROM designs WHERE id=$1", [shop.designId]);
    expect(await (await decide(id, input)).json()).toMatchObject({
      code: "invalid_state",
      detail: expect.stringContaining("가격표"),
    });
    expect(await changes()).toMatchObject([{ status: "requested" }]);
    expect((await decide(id, { decision: "reject" })).status).toBe(200);
  });
  it("새 키의 두 사장님 수락과 거절 경합에서 한 번만 처리", async () => {
    const id = await requestedChange();
    const responses = await Promise.all([
      decide(id, { decision: "accept", amountDirection: "same" }),
      decide(id, { decision: "reject" }),
    ]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(
      (await isolated.db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='change_result'", [shop.shopId]))
        .rows,
    ).toHaveLength(1);
    expect(
      (await isolated.db.query("SELECT id FROM owner_tasks WHERE change_request_id=$1 AND closed_at IS NULL", [id]))
        .rows,
    ).toHaveLength(0);
  });
  it("마감 정각 응답과 정기 닫힘 경합에서 닫힘·안내 하나", async () => {
    const id = await requestedChange();
    clock = new Date(+(await pickup()) - 48 * 3600000);
    const [result] = await Promise.all([decide(id, { decision: "accept", amountDirection: "same" }), waitJob(clock)]);
    expect(await result.json()).toMatchObject({ code: "invalid_state", detail: "답 없어 닫혔어요" });
    expect(await changes()).toMatchObject([{ status: "closed_no_answer" }]);
    expect(
      (
        await isolated.db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='no_answer_closed'", [
          shop.shopId,
        ])
      ).rows,
    ).toHaveLength(1);
  });
  it.each(["customer", "shop"] as const)("수락과 %s 취소 경합에서 닫힌 요청·자리만 남음", async (kind) => {
    const id = await requestedChange();
    const card =
      kind === "customer"
        ? await scoped((tx) =>
            showConfirmCardInTransaction(tx, { ...identity(), orderId: shop.orderId, kind: "cancel", now: clock }),
          )
        : null;
    const [accepted, cancelled] = await Promise.all([
      decide(id, { decision: "accept", amountDirection: "same" }),
      card
        ? call(card.cardKey)
        : ownerAction(`orders/${shop.orderId}/shop-cancel`, { baseRevision: "1", reason: "합성 취소" }),
    ]);
    expect([200, 409]).toContain(accepted.status);
    expect([200, 409]).toContain(cancelled.status);
    expect((await changes())[0]?.status).not.toBe("requested");
    const order = (await isolated.db.query<{ status: string }>("SELECT status FROM orders WHERE id=$1", [shop.orderId]))
      .rows[0];
    if (order?.status === "cancelled")
      expect(
        (await isolated.db.query("SELECT id FROM slot_holds WHERE order_id=$1 AND status='fixed'", [shop.orderId]))
          .rows,
      ).toHaveLength(0);
  });
  it("결제 확인 취소와 변경 수락이 경합해도 기존 결제는 유지", async () => {
    const id = await requestedChange();
    const [a, b] = await Promise.all([
      decide(id, { decision: "accept", amountDirection: "same" }),
      ownerAction(`payment-requests/${shop.paymentRequestId}/reconciliation`, {
        baseRevision: "1",
        result: "void",
        voidReason: "합성 사유",
      }),
    ]);
    expect(a.status).toBe(200);
    expect(b.status).toBe(409);
    expect(await changes()).toMatchObject([{ status: "applied" }]);
  });
  const currentOrderRevision = async () =>
    String(
      (await isolated.db.query("SELECT lock_version FROM orders WHERE id=$1", [shop.orderId])).rows[0]?.lock_version,
    );
  const refund = async (cause: string, amount: number, changeRequestId?: string, full = false) =>
    ownerAction(`orders/${shop.orderId}/refunds`, {
      baseRevision: await currentOrderRevision(),
      cause,
      decision: full ? "full" : "partial",
      amount,
      ...(changeRequestId ? { changeRequestId } : {}),
    });
  it.each([
    ["shop", false],
    ["shop", true],
    ["customer", false],
    ["customer", true],
  ] as const)("감소 뒤 %s 취소, 감소 먼저 결정=%s: 같은 금액을 두 번 돌려주지 않음", async (kind, reductionFirst) => {
    const id = await requestedChange();
    expect((await decide(id, { decision: "accept", amountDirection: "down", amountDifference: 5000 })).status).toBe(
      200,
    );
    if (reductionFirst) expect((await refund("change_reduced", 5000, id)).status).toBe(201);
    if (kind === "shop")
      expect(
        (
          await ownerAction(`orders/${shop.orderId}/shop-cancel`, {
            baseRevision: await currentOrderRevision(),
            reason: "합성 취소",
          })
        ).status,
      ).toBe(200);
    else {
      const card = await scoped((tx) =>
        showConfirmCardInTransaction(tx, { ...identity(), orderId: shop.orderId, kind: "cancel", now: clock }),
      );
      expect((await call(card.cardKey)).headers.get("Siljang-Outcome")).toBe("order_cancelled");
    }
    expect((await refund(`${kind}_cancel`, 30000, undefined, true)).status).toBe(201);
    if (!reductionFirst) expect((await refund("change_reduced", 5000, id)).status).toBe(201);
    expect(
      (await isolated.db.query("SELECT sum(amount)::int AS total FROM refunds WHERE order_id=$1", [shop.orderId])).rows,
    ).toEqual([{ total: 35000 }]);
  });
  it("연속 감소 두 건의 미결정 몫을 보존하고 각 환불을 한 번 결정", async () => {
    const first = await requestedChange();
    expect((await decide(first, { decision: "accept", amountDirection: "down", amountDifference: 5000 })).status).toBe(
      200,
    );
    clock = new Date(+clock + 1000);
    const second = await requestedChange({ lettering: "합성 두 번째 문구" });
    expect((await decide(second, { decision: "accept", amountDirection: "down", amountDifference: 7000 })).status).toBe(
      200,
    );
    expect((await refund("change_reduced", 35000, first)).status).toBe(422);
    expect((await refund("change_reduced", 7000, second)).status).toBe(201);
    expect((await refund("change_reduced", 5000, first)).status).toBe(201);
    expect(
      (await isolated.db.query("SELECT sum(amount)::int AS total FROM refunds WHERE order_id=$1", [shop.orderId])).rows,
    ).toEqual([{ total: 12000 }]);
  });
  it.each(["same", "up"])("두 손님의 마지막 자리 수락 경합: %s 방향의 한 건만 받음", async (direction) => {
    const next = new Date(+(await pickup()) + 2 * 86400000);
    const first = await requestedChange({ pickupAt: next.toISOString() });
    const customer = newUuid(),
      consultation = newUuid(),
      draft = newUuid(),
      order = newUuid(),
      req = newUuid(),
      paid = newUuid(),
      card = newUuid(),
      second = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE business_calendars SET daily_capacity=1,closed_weekdays='{}',order_cutoff_days=0 WHERE shop_id=$1",
        [shop.shopId],
      );
      await tx.query("INSERT INTO customers(id,shop_id,kakao_channel_id,kakao_user_key) VALUES($1,$2,$3,$4)", [
        customer,
        shop.shopId,
        shop.channelId,
        `synthetic-${customer}`,
      ]);
      await tx.query("INSERT INTO consultations(id,shop_id,customer_id,status) VALUES($1,$2,$3,'ordered')", [
        consultation,
        shop.shopId,
        customer,
      ]);
      await tx.query("INSERT INTO order_drafts(id,shop_id,consultation_id,status) VALUES($1,$2,$3,'submitted')", [
        draft,
        shop.shopId,
        consultation,
      ]);
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,draft_id,kind,status,version,price_list_id,operating_rules_id,details_confirmed_at,terms_consented_at,pickup_at,pickup_day,amount,requested_at,updated_at)
        SELECT $2,shop_id,'SYNTH2', $3,$4,$5,kind,'awaiting_payment',1,price_list_id,operating_rules_id,details_confirmed_at,terms_consented_at,pickup_at,pickup_day,amount,requested_at,updated_at FROM orders WHERE id=$1`,
        [shop.orderId, order, customer, consultation, draft],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount)
        SELECT shop_id,$2,1,'request',price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId, order],
      );
      await tx.query(
        `INSERT INTO payment_requests(id,shop_id,order_id,kind,event_key,status,amount,payment_account_id,issued_at,delivered_at,due_at,due_cap_at,paid_at,arrived_at,arrived_amount)
        SELECT $2,shop_id,$3,'first',$4,'paid',amount,payment_account_id,issued_at,delivered_at,due_at,due_cap_at,paid_at,arrived_at,arrived_amount FROM payment_requests WHERE id=$1`,
        [shop.paymentRequestId, req, order, `pay:${order}:first`],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
        [paid, shop.shopId, order, req, new Date(+clock - 1000)],
      );
      await tx.query("UPDATE orders SET status='confirmed',confirmed_payment_id=$2,confirmed_at=$3 WHERE id=$1", [
        order,
        paid,
        new Date(+clock - 1000),
      ]);
      await tx.query(
        `INSERT INTO slot_holds(shop_id,day,order_id,hold_key,status,fixed_at) SELECT shop_id,pickup_day,id,$2,'fixed',$3 FROM orders WHERE id=$1`,
        [order, `hold:${order}:${req}`, clock],
      );
      await tx.query("INSERT INTO productions(shop_id,order_id) VALUES($1,$2)", [shop.shopId, order]);
      await tx.query(
        "INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at) VALUES($1,$2,$3,$4,$5,'change_request',$6,1,'{}',$7,$8)",
        [card, shop.shopId, consultation, customer, `ck_${card}`, order, clock, new Date(+clock + 60000)],
      );
      await tx.query(
        "INSERT INTO change_requests(id,shop_id,order_id,card_id,base_version,changes,new_pickup_at,created_at) VALUES($1,$2,$3,$4,1,$5::jsonb,$6,$7)",
        [second, shop.shopId, order, card, JSON.stringify({ pickupAt: next.toISOString() }), next, clock],
      );
      await tx.query(
        "INSERT INTO owner_tasks(shop_id,order_id,change_request_id,kind,event_key,wait_status,wait_due_at,opened_at) VALUES($1,$2,$3,'change_request',$4,'waiting',$5,$6)",
        [shop.shopId, order, second, `task:change_request:${second}`, new Date(+clock + 3600000), clock],
      );
    });
    const input = {
      decision: "accept",
      amountDirection: direction,
      ...(direction === "up" ? { amountDifference: 20000 } : {}),
    };
    const responses = await Promise.all([decide(first, input), decide(second, input)]);
    expect(responses.map((r) => r.status).sort()).toEqual([200, 409]);
    const conflict = responses.find((r) => r.status === 409);
    expect(await conflict?.json()).toMatchObject({ code: "confirmation_required", confirm: [{ kind: "overbooking" }] });
    expect(
      (
        await isolated.db.query(
          "SELECT id FROM slot_holds WHERE shop_id=$1 AND day=($2::timestamptz AT TIME ZONE 'Asia/Seoul')::date AND status=$3",
          [shop.shopId, next, direction === "up" ? "held" : "fixed"],
        )
      ).rows,
    ).toHaveLength(1);
  });
  it("본 버전 불일치에는 새 주문 상세를 쓰지 않음", async () => {
    const id = await requestedChange();
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE orders SET version=2 WHERE id=$1", [shop.orderId]);
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,quote_id,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount,amount_change_reason)
        SELECT shop_id,order_id,2,'owner_amount_change',quote_id,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount,'합성 변경' FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId],
      );
    });
    expect(await (await decide(id, { decision: "accept", amountDirection: "same" })).json()).toMatchObject({
      code: "invalid_state",
    });
    expect(
      (await isolated.db.query("SELECT version FROM order_details WHERE order_id=$1 ORDER BY version", [shop.orderId]))
        .rows,
    ).toEqual([{ version: 1 }, { version: 2 }]);
  });
  it("제작 시작 잠금이 먼저면 수락은 기다린 뒤 변경됨을 표시", async () => {
    const id = await requestedChange();
    const production = isolated.connect();
    let enter!: () => void, release!: () => void;
    const entered = new Promise<void>((resolve) => {
        enter = resolve;
      }),
      gate = new Promise<void>((resolve) => {
        release = resolve;
      });
    const starting = production
      .transaction(async (tx) => {
        await tx.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [shop.orderId]);
        await tx.query("UPDATE productions SET production_started_at=$2 WHERE order_id=$1", [shop.orderId, clock]);
        enter();
        await gate;
      })
      .finally(() => production.close());
    await entered;
    const accepting = decide(id, { decision: "accept", amountDirection: "same" });
    release();
    await starting;
    expect((await accepting).status).toBe(200);
    expect(
      (await isolated.db.query("SELECT changed_after_start FROM productions WHERE order_id=$1", [shop.orderId])).rows,
    ).toEqual([{ changed_after_start: true }]);
  });
  it("API-063 401·404·422와 기본 500, 마감 409의 접속 기록 실패는 함께 롤백", async () => {
    const id = await requestedChange(),
      path = `change-requests/${id}/decision`;
    const input = { baseRevision: "1", decision: "accept", amountDirection: "same" };
    const res = await createApp({ connect, logSink: () => {} }).request(
      `/api/owner/${path}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": newRequestKey() },
        body: JSON.stringify(input),
      },
      testEnv(),
    );
    await expectProblem(res, "unauthenticated");
    await expectProblem(await decide(newUuid(), input), "not_found");
    await expectProblem(await decide(id, { decision: "accept" }), "validation_failed");
    await expectProblem(
      await decide(id, { decision: "accept", amountDirection: "down", amountDifference: 35001 }),
      "validation_failed",
    );
    clock = new Date(+(await pickup()) - 48 * 3600000);
    const key = newRequestKey();
    await expectProblem(await ownerAction(path, input, key, true), "internal");
    expect(await changes()).toMatchObject([{ status: "requested" }]);
    expect(
      (
        await isolated.db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='no_answer_closed'", [
          shop.shopId,
        ])
      ).rows,
    ).toHaveLength(0);
    expect(await (await ownerAction(path, input, key)).json()).toMatchObject({
      code: "invalid_state",
      detail: "답 없어 닫혔어요",
    });
    expect(await changes()).toMatchObject([{ status: "closed_no_answer" }]);
  });
  it("새 픽업 일시가 지난 요청은 수락이 막히고 그대로 거절할 수 있음", async () => {
    const next = new Date(Math.floor((+clock + 24 * 3600000) / 60000) * 60000);
    const id = await requestedChange({ pickupAt: next.toISOString() });
    clock = new Date(+next + 1000);
    expect(await (await decide(id, { decision: "accept", amountDirection: "same" })).json()).toMatchObject({
      code: "invalid_state",
      detail: expect.stringContaining("새 픽업"),
    });
    expect(await changes()).toMatchObject([{ status: "requested" }]);
    expect((await decide(id, { decision: "reject" })).status).toBe(200);
  });
  it("정기 삭제가 수락과 경합해도 삭제된 상세와 변경이 복구되지 않음", async () => {
    const id = await requestedChange();
    expect(
      (await ownerAction(`orders/${shop.orderId}/shop-cancel`, { baseRevision: "1", reason: "합성 취소" })).status,
    ).toBe(200);
    await isolated.db.query("UPDATE orders SET finished_at=$2 WHERE id=$1", [shop.orderId, clock]);
    clock = new Date(+clock + 30 * 86400000);
    const purge = () =>
      shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), isolated.db).transaction((tx) =>
        purgeOrder(tx, shop.orderId, clock),
      );
    const [_, result] = await Promise.all([purge(), decide(id, { decision: "accept", amountDirection: "same" })]);
    expect(result.status).toBe(404);
    expect(await changes()).toMatchObject([{ status: "closed_by_cancel", changes: {} }]);
    expect(
      (await isolated.db.query("SELECT count(*)::int AS n FROM order_details WHERE order_id=$1", [shop.orderId])).rows,
    ).toEqual([{ n: 1 }]);
  });
  it("실제 다른 가게의 변경 요청 ID도 없는 요청과 같은 404, 다른 가게 데이터 불변", async () => {
    const id = await requestedChange(),
      other = await createShop(isolated.db, "합성 다른 가게");
    const app = createApp({
      connect,
      scopes: { owner: async () => createShopScope(other.shopId, { kind: "owner", ownerId: other.ownerId }) },
      services: { now: () => clock },
      logSink: () => {},
    });
    const send = (target: string) =>
      app.request(
        `/api/owner/change-requests/${target}/decision`,
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": newRequestKey(),
            "CF-Connecting-IP": "203.0.113.24",
          },
          body: JSON.stringify({ baseRevision: "1", decision: "accept", amountDirection: "same" }),
        },
        testEnv(),
      );
    await expectProblem(await send(id), "not_found");
    await expectProblem(await send(newUuid()), "not_found");
    expect(await changes()).toMatchObject([{ status: "requested" }]);
  });
  it("재제작 변경은 금액 그대로만 수락하고 원래 주문 규정·장부를 참조", async () => {
    const order = newUuid(),
      otherRules = newUuid(),
      at = await pickup();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "INSERT INTO operating_rules(id,shop_id,version,change_deadline_hours,date_change_refund_basis,superseded_at) VALUES($1,$2,2,1,'original_pickup',$3)",
        [otherRules, shop.shopId, clock],
      );
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,version,price_list_id,operating_rules_id,pickup_at,pickup_day,amount,remake_of_order_id,confirmed_at)
        SELECT $2,shop_id,'REMK02',customer_id,consultation_id,kind,'confirmed',1,price_list_id,$3,pickup_at,pickup_day,0,id,$4 FROM orders WHERE id=$1`,
        [shop.orderId, order, otherRules, clock],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount)
        SELECT shop_id,$2,1,'remake',price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,0 FROM order_details WHERE order_id=$1`,
        [shop.orderId, order],
      );
      await tx.query("INSERT INTO productions(shop_id,order_id) VALUES($1,$2)", [shop.shopId, order]);
      await tx.query(
        "INSERT INTO slot_holds(shop_id,day,order_id,hold_key,status,fixed_at) SELECT shop_id,pickup_day,id,$2,'fixed',$3 FROM orders WHERE id=$1",
        [order, `hold:${order}:remake`, clock],
      );
      await tx.query(
        "INSERT INTO ledger_links(shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref) VALUES($1,$2,'합성 장부','{}',$3)",
        [shop.shopId, newUuid(), newUuid()],
      );
    });
    clock = new Date(+clock + 1000);
    const card = await scoped((tx) =>
      showConfirmCardInTransaction(tx, {
        ...identity(),
        kind: "change_request",
        orderId: order,
        proposedChanges: { lettering: "합성 재제작 문구" },
        now: clock,
      }),
    );
    expect((await call(card.cardKey)).headers.get("Siljang-Outcome")).toBe("change_requested");
    const id = (await changes())[0]?.id ?? "";
    const view = await (await owner(id)).json();
    expect(view).toMatchObject({ isRemake: true, orderAmount: 0 });
    expect(new Date((view as { changeDeadlineAt: string }).changeDeadlineAt)).toEqual(new Date(+at - 48 * 3600000));
    await expectProblem(
      await decide(id, { decision: "accept", amountDirection: "up", amountDifference: 1 }),
      "validation_failed",
    );
    await expectProblem(
      await decide(id, { decision: "accept", amountDirection: "down", amountDifference: 1 }),
      "validation_failed",
    );
    expect((await decide(id, { decision: "accept", amountDirection: "same" })).status).toBe(200);
    expect((await isolated.db.query("SELECT id,version,amount FROM orders WHERE id=$1", [order])).rows).toEqual([
      { id: order, version: 2, amount: 0 },
    ]);
    expect(
      (
        await isolated.db.query(
          "SELECT w.event_kind,w.event_key,r.order_id FROM ledger_writes w JOIN ledger_rows r ON r.id=w.ledger_row_id WHERE w.shop_id=$1",
          [shop.shopId],
        )
      ).rows,
    ).toEqual([{ event_kind: "remake", event_key: `ledger:${id}:remake:changed`, order_id: shop.orderId }]);
  });
  it("새로 만든 제한 함수만 런타임에 열고 내부 잠금 함수와 트리거 실행 권한은 열지 않음", async () => {
    const row = await isolated.db.query(
      `SELECT has_function_privilege($1,'public.lock_owner_change(uuid,uuid)','EXECUTE') AS lock,
      has_function_privilege($1,'public.orders_zero_change_check()','EXECUTE') AS trigger,
      has_function_privilege($1,'public.decide_owner_change(uuid,uuid,uuid,text,timestamptz,text,integer,text,text[],timestamptz)','EXECUTE') AS decide,
      has_function_privilege($1,'public.close_owner_change_no_answer(uuid,uuid,timestamptz)','EXECUTE') AS close`,
      [role],
    );
    expect(row.rows).toEqual([{ lock: false, trigger: false, decide: true, close: true }]);
  });
  it("차액+초과 입금 뒤 감소와 취소: 세 환불의 합은 실제 받은 금액을 넘지 않음", async () => {
    const d = await difference();
    expect((await reconcile(d.paymentId, { result: "mismatch", mismatchAmount: 25000 })).status).toBe(200);
    expect((await reconcile(d.paymentId, { result: "resolved", resolution: "excess_returned" })).status).toBe(200);
    const second = await requestedChange({ lettering: "합성 감소" });
    expect((await decide(second, { decision: "accept", amountDirection: "down", amountDifference: 5000 })).status).toBe(
      200,
    );
    const over = () =>
      ownerAction(`orders/${shop.orderId}/refunds`, {
        baseRevision: currentRevision,
        cause: "over_received",
        decision: "full",
        amount: 5000,
        paymentRequestId: d.paymentId,
      });
    let currentRevision = await currentOrderRevision();
    expect((await over()).status).toBe(201);
    expect((await refund("change_reduced", 5000, second)).status).toBe(201);
    const cancel = await ownerAction(`orders/${shop.orderId}/shop-cancel`, {
      baseRevision: await currentOrderRevision(),
      reason: "합성 취소",
    });
    expect(cancel.status).toBe(200);
    expect((await refund("shop_cancel", 50000, undefined, true)).status).toBe(201);
    currentRevision = await currentOrderRevision();
    expect((await over()).status).toBe(409);
    const totals = await isolated.db.query(
      `SELECT (SELECT sum(arrived_amount)::int FROM payment_requests WHERE order_id=$1) AS received,
        (SELECT sum(amount)::int FROM refunds WHERE order_id=$1) AS refunded`,
      [shop.orderId],
    );
    expect(totals.rows).toEqual([{ received: 60000, refunded: 60000 }]);
  });
  it("차액 맞추는 중 취소 환불과 뒤늦은 입금은 취소 때 받은 돈과 증분 한 번씩", async () => {
    const d = await difference(true);
    expect((await reconcile(d.paymentId, { result: "mismatch", mismatchAmount: 15000 })).status).toBe(200);
    expect(
      (
        await ownerAction(`orders/${shop.orderId}/shop-cancel`, {
          baseRevision: await currentOrderRevision(),
          reason: "합성 취소",
        })
      ).status,
    ).toBe(200);
    expect(await changes()).toMatchObject([{ status: "closed_by_cancel" }]);
    expect(await differenceState(d.paymentId)).toMatchObject({ status: "closed", arrived_amount: 15000 });
    const decision = await ownerAction(`orders/${shop.orderId}/refunds`, {
      baseRevision: await currentOrderRevision(),
      cause: "shop_cancel",
      decision: "full",
      amount: 50000,
    });
    expect(decision.status, await decision.clone().text()).toBe(201);
    clock = new Date(+clock + 1000);
    expect((await reconcile(d.paymentId, { result: "arrived", arrivedAmount: 1000 })).status).toBe(200);
    const next = await ownerAction(`orders/${shop.orderId}/refunds`, {
      baseRevision: await currentOrderRevision(),
      cause: "over_received",
      decision: "full",
      amount: 1000,
      paymentRequestId: d.paymentId,
    });
    expect(next.status, await next.clone().text()).toBe(201);
    const totals = await isolated.db.query(
      `SELECT (SELECT sum(arrived_amount)::int FROM payment_requests WHERE order_id=$1) AS received,
        (SELECT sum(amount)::int FROM refunds WHERE order_id=$1) AS refunded`,
      [shop.orderId],
    );
    expect(totals.rows).toEqual([{ received: 51000, refunded: 51000 }]);
  });
  it.each(["received", "shop", "customer"] as const)(
    "새 금액 버튼과 %s 경합에서 부분 기록·40P01 없음",
    async (kind) => {
      const d = await difference(true),
        key = await amountCard(d.paymentId);
      const card =
        kind === "customer"
          ? await scoped((tx) =>
              showConfirmCardInTransaction(tx, { ...identity(), orderId: shop.orderId, kind: "cancel", now: clock }),
            )
          : null;
      const revision = await currentOrderRevision();
      const [reply, other] = await Promise.all([
        call(key),
        kind === "received"
          ? reconcile(d.paymentId, { result: "received" }, 1)
          : card
            ? call(card.cardKey)
            : ownerAction(`orders/${shop.orderId}/shop-cancel`, { baseRevision: revision, reason: "합성 취소" }),
      ]);
      expect(reply.status).toBe(200);
      expect([200, 409]).toContain(other.status);
      const state = await differenceState(d.paymentId);
      if (state.status === "paid") expect((await changes())[0]?.status).toBe("applied");
      if (state.status === "closed") expect((await changes())[0]?.status).toBe("closed_by_cancel");
      await noDeadlocks();
    },
  );
  it("입금 알리기와 입금됨 경합: 결제나 확인 요청 한 쪽의 버전만 변경, 40P01 없음", async () => {
    const d = await difference(true),
      key = await amountCard(d.paymentId);
    expect((await call(key)).headers.get("Siljang-Outcome")).toBe("amount_confirmed");
    const card = await claimCard(),
      revision = (await differenceState(d.paymentId)).version;
    const [reply, paid] = await Promise.all([
      call(card.cardKey),
      reconcile(d.paymentId, { result: "received" }, revision),
    ]);
    expect(reply.status).toBe(200);
    expect([200, 409]).toContain(paid.status);
    expect(["claimed", "paid"]).toContain((await differenceState(d.paymentId)).status);
    await noDeadlocks();
  });
  it("금액이 오르는 변경의 기준 버전이 바뀌면 반영을 0건으로 막는다", async () => {
    const d = await difference(true);
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE orders SET version=2 WHERE id=$1", [shop.orderId]);
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,quote_id,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount,amount_change_reason)
         SELECT shop_id,order_id,2,'owner_amount_change',quote_id,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount,'합성 변경' FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId],
      );
    });
    await expectProblem(await reconcile(d.paymentId, { result: "received" }), "invalid_state");
    expect(await differenceState(d.paymentId)).toMatchObject({ status: "open", arrived_amount: null });
    expect(
      (await isolated.db.query("SELECT version FROM order_details WHERE order_id=$1 ORDER BY version", [shop.orderId]))
        .rows,
    ).toEqual([{ version: 1 }, { version: 2 }]);
  });
  it("0083: 앱에는 외부 제한 함수만, 내부 반영·닫힘·잠금은 열지 않음", async () => {
    const internal = [
      "public.accept_or_apply_owner_change_locked(uuid,uuid,timestamptz,integer,text[],timestamptz,uuid)",
      "public.lock_difference_change(uuid,uuid)",
      "public.drop_difference_notices(uuid,uuid,uuid)",
      "public.close_difference_locked(uuid,uuid,uuid,timestamptz,text)",
    ];
    const exposed = [
      "public.expire_difference_payment(uuid,uuid,timestamptz)",
      "public.decline_difference_payment(uuid,uuid,uuid,uuid,timestamptz)",
      "public.reconcile_difference_payment(uuid,uuid,uuid,integer,timestamptz,text,integer,text)",
    ];
    for (const f of [...internal, ...exposed]) {
      const access = await isolated.db.query(
        `SELECT has_function_privilege($1,$2,'EXECUTE') AS runtime,
          NOT EXISTS(SELECT 1 FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
          LEFT JOIN pg_roles r ON r.oid=a.grantee WHERE p.oid=$2::regprocedure AND (a.grantee=0 OR r.rolname IN ('anon','authenticated','service_role','siljang_purge'))) AS restricted`,
        [role, f],
      );
      expect(access.rows).toEqual([{ runtime: exposed.includes(f), restricted: true }]);
    }
  });
  it("차액 금액 불일치의 지연 안내와 다시 알림은 각각 한 번이고 상한으로 닫지 않음", async () => {
    const d = await difference();
    expect((await reconcile(d.paymentId, { result: "mismatch", mismatchAmount: 15000 })).status).toBe(200);
    const task = (
      await isolated.db.query<{ id: string; wait_due_at: Date }>(
        "SELECT id,wait_due_at FROM owner_tasks WHERE payment_request_id=$1 AND kind='payment_mismatch'",
        [d.paymentId],
      )
    ).rows[0];
    if (!task) throw new Error("missing mismatch task");
    await waitJob(task.wait_due_at);
    await waitJob(new Date(+task.wait_due_at + 60000));
    expect(
      (await isolated.db.query("SELECT kind FROM notifications WHERE event_key=$1", [`notice:${task.id}:delay_notice`]))
        .rows,
    ).toEqual([{ kind: "delay_notice" }]);
    expect(
      (
        await isolated.db.query("SELECT kind FROM owner_alerts WHERE owner_task_id=$1 AND kind='task_realert'", [
          task.id,
        ])
      ).rows,
    ).toEqual([{ kind: "task_realert" }]);
    await differenceJob(d.cap);
    expect(await differenceState(d.paymentId)).toMatchObject({ status: "mismatch" });
  });
  it("입금 알리기의 마감 정각과 기한 처리 경합: 늦은 확인 요청이 자리를 되살리지 않음", async () => {
    const d = await difference(true),
      key = await amountCard(d.paymentId);
    expect((await call(key)).headers.get("Siljang-Outcome")).toBe("amount_confirmed");
    const due = (await differenceState(d.paymentId)).due_at;
    clock = new Date(+due - 1000);
    const card = await claimCard();
    clock = due;
    const [reply] = await Promise.all([call(card.cardKey), differenceJob(clock)]);
    expect(reply.status).toBe(200);
    expect(reply.headers.get("Siljang-Outcome")).not.toBe("payment_claimed");
    expect(await differenceState(d.paymentId)).toMatchObject({ status: "expired" });
    await expectUnchangedOrder(d.old, true);
    await noDeadlocks();
  });
  it("차액 닫힌 주문의 정기 삭제와 이전 금액 카드·대조 경합은 늦은 쓰기 없음", async () => {
    const d = await difference(true),
      key = await amountCard(d.paymentId);
    expect(
      (
        await ownerAction(`orders/${shop.orderId}/shop-cancel`, {
          baseRevision: await currentOrderRevision(),
          reason: "합성 취소",
        })
      ).status,
    ).toBe(200);
    await isolated.db.query("UPDATE orders SET finished_at=$2 WHERE id=$1", [shop.orderId, clock]);
    clock = new Date(+clock + 30 * 86400000);
    const purge = () =>
      shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), isolated.db).transaction((tx) =>
        purgeOrder(tx, shop.orderId, clock),
      );
    const [_, reply, paid] = await Promise.all([purge(), call(key), reconcile(d.paymentId, { result: "received" }, 2)]);
    expect(paid.status).toBe(404);
    expect(reply.headers.get("Siljang-Outcome")).not.toBe("amount_confirmed");
    await purge();
    expect(await changes()).toMatchObject([{ status: "closed_by_cancel", changes: {} }]);
    expect(
      (await isolated.db.query("SELECT id FROM payments WHERE payment_request_id=$1", [d.paymentId])).rows,
    ).toHaveLength(0);
    await noDeadlocks();
  });
  it("함수 안에서 결제 INSERT가 실패하면 이미 적은 새 버전·자리·결과 글도 모두 롤백", async () => {
    const d = await difference(true);
    await isolated.db.query(
      "CREATE FUNCTION public.test_difference_payment_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic payment failure'; END $$",
    );
    await isolated.db.query(
      "CREATE TRIGGER test_difference_payment_failure BEFORE INSERT ON payments FOR EACH ROW WHEN (NEW.amount=20000) EXECUTE FUNCTION public.test_difference_payment_failure()",
    );
    try {
      await expectProblem(await reconcile(d.paymentId, { result: "received" }), "internal");
      expect(await differenceState(d.paymentId)).toMatchObject({ status: "open", arrived_amount: null });
      expect(await changes()).toMatchObject([{ status: "awaiting_difference" }]);
      expect(
        (await isolated.db.query("SELECT version FROM order_details WHERE order_id=$1", [shop.orderId])).rows,
      ).toEqual([{ version: 1 }]);
      expect(
        (await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1 ORDER BY day", [shop.orderId])).rows,
      ).toEqual([{ status: "fixed" }, { status: "held" }]);
      expect(
        (
          await isolated.db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='change_result'", [
            shop.shopId,
          ])
        ).rows,
      ).toHaveLength(0);
    } finally {
      await isolated.db.query("DROP TRIGGER test_difference_payment_failure ON payments");
      await isolated.db.query("DROP FUNCTION public.test_difference_payment_failure()");
    }
    expect((await reconcile(d.paymentId, { result: "received" })).status).toBe(200);
  });
});
