import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { recordAiCall } from "../src/ai-calls";
import { prepareAiConfirmCard } from "../src/ai-confirm-card";
import type { AiModel } from "../src/ai-model";
import { createApp } from "../src/app";
import { showConfirmCard, showConfirmCardInTransaction } from "../src/confirm-card-store";
import { runDueJobs } from "../src/job-runner";
import { runnableJobs } from "../src/jobs";
import { consumeKakaoCallback } from "../src/kakao-callback-queue";
import type { KakaoCallbackJob } from "../src/kakao-callback-store";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { ownerWaitDue } from "../src/owner-wait";
import { purgeOrder } from "../src/purge-order";
import { Secret } from "../src/settings";
import { createShopScope, type ShopDb, shopRequestDb } from "../src/shop-scope";
import { expectSchema } from "./support/contract";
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
    createApp({ connect, services: { now: () => clock }, logSink: () => {} }).request(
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
  const ownerAction = (path: string, body: unknown) =>
    createApp({
      connect,
      scopes: { owner: async () => createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }) },
      services: { now: () => clock, fieldCrypto: fc },
      logSink: () => {},
    }).request(
      `/api/owner/${path}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": newRequestKey(),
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
    const result = await runDueJobs({
      db: connection,
      jobs: runnableJobs().filter((j) => j.name === "owner_wait"),
      now,
      log: () => {},
    }).finally(() => connection.close());
    expect(result.jobs.owner_wait?.failed ?? 0).toBe(0);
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
      "INSERT INTO price_option_rules(shop_id,price_list_id,rule_kind,option_a_id,option_b_id) SELECT $1,$2,'exclude',$3,id FROM price_options WHERE shop_id=$1 AND price_list_id=$2 AND option_group='flavor'",
      [shop.shopId, shop.priceListId, option],
    );
    await expect(show({ size: "2호" })).rejects.toThrow("card source unavailable");
    expect(await changes()).toEqual([]);
  });
  it("실제 요청에서 시작한 기다림의 저장 시각에 지연 안내·재알림 한 번, 마감 뒤 닫기는 꺼져 있음", async () => {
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
    expect(await changes()).toMatchObject([{ status: "requested" }]);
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
  it("API-070 합성 AI 콜백은 최신 발화의 문구만 제안하고 실제 저장은 API-071 누름에서 한다", async () => {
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
            utterance: "문구를 합성 축하 문구로 변경해 주세요",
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
          card: { kind: "change_request", changes: { lettering: "합성 축하 문구" } },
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
  });
});
