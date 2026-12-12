import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { pressConfirmCard, showConfirmCard } from "../src/confirm-card-store";
import { createCustomerNoticeHandler } from "../src/customer-notices";
import { type DbConnector, pgConnector, type RequestDb } from "../src/db";
import { runDueJobs } from "../src/job-runner";
import { runnableJobs } from "../src/jobs";
import { deferredKakaoBatch, deferredKakaoTexts, markDeferredKakaoMessages } from "../src/kakao-deferred";
import type { KakaoEvents } from "../src/kakao-event";
import { kakaoMessageTemplate } from "../src/kakao-message-content";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { ApiError } from "../src/problem";
import { quoteDraft } from "../src/quotes";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { failingAccessInsert } from "./support/access-log";
import { contract, expectProblem, expectSchema } from "./support/contract";
import { describeDb, newUuid, TEST_DATABASE_URL, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { prepareOrderCardSource } from "./support/order-card";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

describeDb("사장님 답변 API-042", () => {
  const now = new Date();
  const role = `owner074_${newUuid().replaceAll("-", "")}`;
  let runtimeUrl: string;
  let db: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, id: string;

  beforeAll(async () => {
    db = await isolatedTestDb();
    await db.db.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await db.db.query(
      readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
        ':"runtime_role"',
        `"${role}"`,
      ),
    );
    const name = (await db.db.query<{ name: string }>("SELECT current_database() AS name")).rows[0]?.name;
    const url = new URL(TEST_DATABASE_URL);
    url.pathname = `/${name}`;
    url.username = role;
    url.password = "";
    runtimeUrl = url.toString();
  }, 30000);
  afterAll(async () => {
    await db?.close();
    const admin = testDb();
    try {
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
    } finally {
      await admin.close();
    }
  });
  beforeEach(async () => {
    shop = await createShop(db.db, "합성 답변 가게");
    id = newUuid();
    await db.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason) VALUES ($1,$2,$3,$4,'edibility')",
      [id, shop.shopId, shop.consultationId, shop.messageId],
    );
    await db.db.query(
      "INSERT INTO owner_tasks(shop_id,event_key,handoff_id,kind,wait_status,wait_due_at,opened_at) VALUES($1,$2,$3,'handoff','waiting',$4,$4)",
      [shop.shopId, `task:handoff:${id}`, id, now],
    );
    await db.db.query("UPDATE consultations SET status='awaiting_owner' WHERE id=$1", [shop.consultationId]);
  });

  function scope() {
    return createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId });
  }
  function app(
    options: {
      authenticated?: boolean;
      failLog?: boolean;
      send?: boolean;
      runtime?: boolean;
      connect?: DbConnector;
    } = {},
  ) {
    const connect = options.connect ?? (() => (options.runtime ? pgConnector(new Secret(runtimeUrl)) : db.connect()));
    return createApp({
      connect: options.failLog ? failingAccessInsert(connect) : connect,
      scopes: {
        owner: async () => {
          if (options.authenticated === false) throw new ApiError("unauthenticated");
          return scope();
        },
      },
      services: { now: () => now, customerNoticeSendEnabled: options.send ?? false },
      logSink: () => {},
    });
  }
  async function post(
    body: unknown,
    options: {
      target?: string;
      key?: string;
      authenticated?: boolean;
      failLog?: boolean;
      send?: boolean;
      runtime?: boolean;
      connect?: DbConnector;
    } = {},
  ) {
    return app(options).request(
      `https://siljang.example/api/owner/handoffs/${options.target ?? id}/answer`,
      {
        method: "POST",
        headers: {
          "CF-Connecting-IP": "203.0.113.24",
          "Content-Type": "application/json",
          "Idempotency-Key": options.key ?? newUuid(),
        },
        body: JSON.stringify(body),
      },
      testEnv(),
    );
  }
  async function revision() {
    const response = await app().request(
      `https://siljang.example/api/owner/handoffs/${id}`,
      { headers: { "CF-Connecting-IP": "203.0.113.24" } },
      testEnv(),
    );
    expect(response.status).toBe(200);
    return ((await response.json()) as { revision: string }).revision;
  }
  async function success(response: Response) {
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    expectSchema("HandoffAnswerResult", body);
    return body;
  }
  async function appendQuestion() {
    const message = newUuid();
    await db.db.query(
      "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked) VALUES($1,$2,$3,'inbound','customer','text',$1::uuid::text,'추가 질문')",
      [message, shop.shopId, shop.consultationId],
    );
    await db.db.query(
      "INSERT INTO handoff_questions(shop_id,handoff_id,message_id,reason) VALUES($1,$2,$3,'cannot_answer')",
      [shop.shopId, id, message],
    );
  }
  function notices() {
    return db.db.query<{ id: string; body: string; status: string }>(
      "SELECT id,body,status FROM notifications WHERE shop_id=$1 ORDER BY created_at,id",
      [shop.shopId],
    );
  }
  async function kind(reason: "closed_day" | "order_limit") {
    await db.db.query(
      "UPDATE handoffs SET reason=$2,requested_day=CASE WHEN $2='closed_day' THEN '2026-11-22'::date END WHERE id=$1",
      [id, reason],
    );
  }
  async function deliverOnReply(at = now, callback = false) {
    const runtime = pgConnector(new Secret(runtimeUrl));
    try {
      return await shopRequestDb(scope(), runtime).transaction(async (tx) => {
        const { messages } = await deferredKakaoBatch(tx, shop.customerId, {
          now: at,
          allowFullOrderCard: true,
          ...(callback ? { callbackClaim: { id: newUuid(), until: new Date(at.getTime() + 10000) } } : {}),
        });
        const template = kakaoMessageTemplate(deferredKakaoTexts(messages));
        await markDeferredKakaoMessages(tx, shop.customerId, messages, at);
        return template.outputs;
      });
    } finally {
      await runtime.close();
    }
  }
  async function readEventNotice(noticeKey: string, runtime = false) {
    return app({ runtime }).request(
      "/api/kakao/skills/event",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Siljang-Skill-Key": await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1),
        },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "",
            params: { noticeKey },
            block: { id: "event" },
            user: { id: shop.userKey, type: "botUserKey" },
          },
          action: { id: "event", params: {} },
        }),
      },
      testEnv(),
    );
  }
  it("#1 친구 발송을 한 번 예약하고 덧붙은 질문과 할 일을 함께 닫는다", async () => {
    await linkTestChannel(db.db, shop.channelId);
    await db.db.query("UPDATE kakao_channels SET event_status='ready',event_checked_at=$2 WHERE id=$1", [
      shop.channelId,
      now,
    ]);
    await appendQuestion();
    const body = { baseRevision: await revision(), text: "비건 가능해요. 010-0000-5678" };
    const key = newUuid();
    const send = true;
    const result = await success(await post(body, { key, send }));
    expect(result).toMatchObject({
      outcome: "done",
      delivery: "sent",
      handoff: { status: "answered", answerText: body.text, customerLines: [{}, { text: "추가 질문" }] },
    });
    expect(await success(await post(body, { key, send }))).toEqual(result);
    await expectProblem(await post(body, { send }), "already_decided");
    const queued = (await notices()).rows;
    expect(queued).toMatchObject([{ body: body.text, status: "pending" }]);
    const noticeId = queued[0]?.id ?? "";
    const eventResponse = await readEventNotice(noticeId);
    expect(eventResponse.headers.get("Siljang-Outcome")).toBe("notice_shown");
    const eventBody = await eventResponse.json();
    expectSchema("SkillTemplateResponse", eventBody);
    expect(eventBody).toMatchObject({ template: { outputs: [{ simpleText: { text: body.text } }] } });
    const events: KakaoEvents = {
      requestNotice: vi.fn(async () => ({ kind: "accepted" as const, taskId: newUuid() })),
      checkDelivery: vi.fn(async () => ({ kind: "delivered" as const })),
    };
    for (const minutes of [0, 1, 2]) {
      const at = new Date(now.getTime() + minutes * 60000);
      await runDueJobs({
        db: db.db,
        now: at,
        jobs: [
          {
            name: "customer_notice",
            every: "minute",
            sources: ["notification_send", "notification_check"],
            handler: createCustomerNoticeHandler({ enabled: true, events: () => events, now: () => at }),
          },
        ],
        log: () => {},
        clock: () => 0,
      });
    }
    expect(events.requestNotice).toHaveBeenCalledTimes(1);
    expect(events.requestNotice).toHaveBeenCalledWith(
      expect.objectContaining({ userKey: shop.userKey, noticeKey: noticeId }),
      now,
    );
    expect((await notices()).rows).toMatchObject([{ body: body.text, status: "sent" }]);
    expect((await db.db.query("SELECT closed_at FROM owner_tasks WHERE handoff_id=$1", [id])).rows).toEqual([
      { closed_at: now },
    ]);
    expect((await db.db.query("SELECT status FROM consultations WHERE id=$1", [shop.consultationId])).rows).toEqual([
      { status: "ordered" },
    ]);
  });
  it("#2 친구가 아닌 손님에게 다음 대화에서 원문을 먼저 한 번 전한다", async () => {
    await db.db.query("UPDATE customers SET channel_friend=false WHERE id=$1", [shop.customerId]);
    const body = { baseRevision: await revision(), text: "비건 가능해요" };
    expect(await success(await post(body, { send: true }))).toMatchObject({ delivery: "deferred" });
    expect(await deliverOnReply()).toEqual([{ simpleText: { text: body.text } }]);
    expect(await deliverOnReply()).toEqual([]);
    expect((await notices()).rows[0]?.status).toBe("delivered_on_reply");
  });
  it("#3 마감된 날 추가 수락을 그 날짜에 한해 24시간 저장한다", async () => {
    await kind("closed_day");
    const result = await success(await post({ baseRevision: await revision(), dayDecision: "accepted" }));
    expect(result).toMatchObject({
      handoff: {
        status: "answered",
        requestedDay: "2026-11-22",
        dayDecision: "accepted",
        dayUsedOrder: null,
        limitDecision: null,
      },
    });
    expect((await db.db.query("SELECT day_accept_expires_at FROM handoffs WHERE id=$1", [id])).rows).toEqual([
      { day_accept_expires_at: new Date(now.getTime() + 86400000) },
    ]);
  });
  async function openLimitCard(realQuote = false) {
    await issueTestBookingLink(db.db, shop);
    await linkTestChannel(db.db, shop.channelId);
    await prepareOrderCardSource(db.db, shop, now);
    await db.db.query("UPDATE order_drafts SET status='active' WHERE id=$1", [shop.draftId]);
    await db.db.query("UPDATE shops SET awaiting_payment_limit=1 WHERE id=$1", [shop.shopId]);
    await db.db.query("DELETE FROM owner_tasks WHERE handoff_id=$1", [id]);
    await db.db.query("DELETE FROM handoffs WHERE id=$1", [id]);
    const scoped = shopRequestDb(scope(), db.db);
    if (realQuote) {
      expect(await quoteDraft(scoped, { draftId: shop.draftId, sourceMessageId: shop.messageId, now })).toMatchObject({
        kind: "quoted",
      });
    }
    const identity = { customerId: shop.customerId, consultationId: shop.consultationId };
    const original = await showConfirmCard(scoped, {
      ...identity,
      kind: "order_request",
      now,
      sourceMessageId: shop.messageId,
      draftId: shop.draftId,
    });
    const press = (cardKey: string, receiptKey?: string) =>
      pressConfirmCard(scoped, { ...identity, cardKey, choice: "confirm", now, ...(receiptKey ? { receiptKey } : {}) });
    expect((await press(original.cardKey)).outcome).toBe("order_limit_reached");
    const { rows } = await db.db.query<{ id: string }>("SELECT id FROM handoffs WHERE shop_id=$1", [shop.shopId]);
    id = rows[0]?.id ?? "";
    return { original, press };
  }
  it("#4 결제 기다림 한도 예외를 24시간 저장하고 기존 주문을 유지한다", async () => {
    await openLimitCard();
    const result = await success(await post({ baseRevision: await revision(), limitDecision: "accepted" }));
    expect(result).toMatchObject({
      handoff: { status: "answered", limitDecision: "accepted", limitUsedOrder: null, dayDecision: null },
    });
    expect((await db.db.query("SELECT limit_accept_expires_at FROM handoffs WHERE id=$1", [id])).rows).toEqual([
      { limit_accept_expires_at: new Date(now.getTime() + 86400000) },
    ]);
    expect((await db.db.query("SELECT id FROM orders WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { id: shop.orderId },
    ]);
    const outputs = await deliverOnReply();
    expect(outputs[0]).toEqual({ simpleText: { text: "사장님이 주문을 받기로 했어요" } });
    expect(outputs.some((output) => "textCard" in output)).toBe(true);
  });
  it("#4 원래 버튼의 결과를 보존하고 새 주문 요청 확인 카드를 전한다", async () => {
    const { original, press } = await openLimitCard();
    await success(await post({ baseRevision: await revision(), limitDecision: "accepted" }));
    const outputs = await deliverOnReply();
    expect(outputs[0]).toEqual({ simpleText: { text: "사장님이 주문을 받기로 했어요" } });
    const card = outputs.find((output) => "textCard" in output);
    const button = card && "textCard" in card ? card.textCard.buttons[0] : undefined;
    const nextKey = button?.action === "block" && "cardKey" in button.extra ? button.extra.cardKey : "";
    expect(nextKey).toMatch(/^ck_/);
    expect(nextKey).not.toBe(original.cardKey);
    expect(await deliverOnReply()).toEqual([]);
    expect(await press(original.cardKey)).toMatchObject({
      outcome: "card_used",
      firstResult: { outcome: "order_limit_reached" },
    });
    expect((await notices()).rows.every((row) => row.status === "delivered_on_reply")).toBe(true);
    const retry = await db.db.query<{ payload: Record<string, unknown> }>(
      "SELECT payload FROM confirm_cards WHERE shop_id=$1 AND card_key=$2",
      [shop.shopId, nextKey],
    );
    // 새 카드는 원래 한도 건의 원본 메시지를 물려받지 않는다(handoffs_source_uq).
    expect(retry.rows[0]?.payload).not.toHaveProperty("sourceMessageId");
    expect(retry.rows[0]?.payload).toMatchObject({ retryHandoffId: id });
    // 다른 주문 요청이 예외를 먼저 쓴 뒤 새 카드를 눌러도 500 없이 다시 요청을 안내한다.
    await db.db.query("UPDATE handoffs SET limit_used_order_id=$2 WHERE id=$1", [id, shop.orderId]);
    expect(await press(nextKey, "synthetic-card-receipt-after-approval")).toMatchObject({
      outcome: "order_limit_reached",
      text: expect.stringContaining("사장님이 확인한 뒤 알려 드릴게요"),
    });
    expect(
      (
        await db.db.query("SELECT status,source_message_id FROM handoffs WHERE shop_id=$1 ORDER BY status", [
          shop.shopId,
        ])
      ).rows,
    ).toEqual([
      { status: "answered", source_message_id: shop.messageId },
      { status: "open", source_message_id: expect.not.stringMatching(shop.messageId) },
    ]);
    expect(await press(nextKey)).toMatchObject({
      outcome: "card_used",
      firstResult: { outcome: "order_limit_reached" },
    });
  });
  it("유효 견적이 없으면 한도 수락을 확정하지 않고 새 견적 뒤 다시 답할 수 있다", async () => {
    await openLimitCard();
    const baseRevision = await revision();
    await db.db.query(
      "UPDATE quotes SET quoted_at=$2::timestamptz-interval '2 hours',valid_until=$2::timestamptz-interval '1 second' WHERE id=$1",
      [shop.quoteId, now],
    );
    const problem = await expectProblem(await post({ baseRevision, limitDecision: "accepted" }), "invalid_state");
    expect(problem.detail).toBe(
      "주문 내용과 견적을 다시 확인해야 해요. 손님이 새 견적을 받은 뒤 같은 건에서 다시 답해 주세요.",
    );
    expect(contract.paths["/owner/handoffs/{handoffId}/answer"]?.post).toMatchObject({
      description: expect.stringContaining("건과 할 일은 열린 채"),
      responses: {
        "409": {
          content: {
            "application/problem+json": {
              examples: {
                invalid_state_quote_required: { value: { code: problem.code, status: 409, detail: problem.detail } },
              },
            },
          },
        },
      },
    });
    expect(await revision()).toBe(baseRevision);
    expect((await notices()).rows).toEqual([]);
    expect((await db.db.query("SELECT status,limit_decision FROM handoffs WHERE id=$1", [id])).rows).toEqual([
      { status: "open", limit_decision: null },
    ]);
    expect((await db.db.query("SELECT closed_at FROM owner_tasks WHERE handoff_id=$1", [id])).rows).toEqual([
      { closed_at: null },
    ]);
    await prepareOrderCardSource(db.db, shop, now);
    await success(await post({ baseRevision, limitDecision: "accepted" }));
    expect((await deliverOnReply()).some((output) => "textCard" in output)).toBe(true);
  });
  it("확인 카드의 필수 요약이 한도를 넘으면 한도 수락을 확정하지 않는다", async () => {
    await openLimitCard();
    const baseRevision = await revision();
    await db.db.query("UPDATE order_drafts SET colors=$2,excluded_ingredients=$3,revision=revision+1 WHERE id=$1", [
      shop.draftId,
      "가".repeat(100),
      "나".repeat(200),
    ]);
    await prepareOrderCardSource(db.db, shop, now);
    await expectProblem(await post({ baseRevision, limitDecision: "accepted" }), "invalid_state");
    expect((await db.db.query("SELECT status,limit_decision FROM handoffs WHERE id=$1", [id])).rows).toEqual([
      { status: "open", limit_decision: null },
    ]);
    expect(
      (await db.db.query("SELECT id FROM confirm_cards WHERE shop_id=$1 AND used_at IS NULL", [shop.shopId])).rows,
    ).toEqual([]);
  });
  it("수락 뒤 필수 요약이 한도를 넘으면 안내만 전하고 새 카드 전달을 보존한다", async () => {
    await openLimitCard();
    await success(await post({ baseRevision: await revision(), limitDecision: "accepted" }));
    await db.db.query("UPDATE order_drafts SET colors=$2,excluded_ingredients=$3,revision=revision+1 WHERE id=$1", [
      shop.draftId,
      "가".repeat(100),
      "나".repeat(200),
    ]);
    await prepareOrderCardSource(db.db, shop, now);
    const outputs = await deliverOnReply();
    expect(outputs.some((output) => "simpleText" in output && output.simpleText.text.includes("대화 내용 참고"))).toBe(
      true,
    );
    expect(outputs.some((output) => "textCard" in output)).toBe(false);
    expect((await notices()).rows.map((row) => row.status)).toEqual(["delivered_on_reply", "deferred"]);
    expect(await deliverOnReply()).toEqual([]);
    await db.db.query("UPDATE order_drafts SET colors=$2,excluded_ingredients=NULL,revision=revision+1 WHERE id=$1", [
      shop.draftId,
      "분홍",
    ]);
    await prepareOrderCardSource(db.db, shop, now);
    expect((await deliverOnReply()).some((output) => "textCard" in output)).toBe(true);
    expect((await notices()).rows.map((row) => row.status)).toEqual(["delivered_on_reply", "delivered_on_reply"]);
  });
  it.each([false, true])("수락 뒤 견적 만료로 이월된 카드를 새 견적 뒤에 한 번 전한다 (콜백 %s)", async (callback) => {
    const { original } = await openLimitCard(true);
    expect(original.orderRequest?.quoteId).toBeDefined();
    await success(await post({ baseRevision: await revision(), limitDecision: "accepted" }, { runtime: true }));
    const before = await db.db.query<{ card_key: string }>(
      "SELECT card_key FROM confirm_cards WHERE shop_id=$1 AND payload->>'retryHandoffId'=$2 AND used_at IS NULL",
      [shop.shopId, id],
    );
    expect(before.rows).toHaveLength(1);
    const later = new Date(now.getTime() + 3600000);
    await db.db.query("UPDATE quotes SET valid_until=$2 WHERE shop_id=$1 AND draft_id=$3", [
      shop.shopId,
      later,
      shop.draftId,
    ]);
    const outputs = await deliverOnReply(later, callback);
    expect(outputs).toEqual([
      { simpleText: { text: "사장님이 주문을 받기로 했어요" } },
      { simpleText: { text: expect.stringContaining("견적을 다시 확인") } },
    ]);
    const noticesAfterPrompt = (await notices()).rows;
    expect(noticesAfterPrompt.map((row) => row.status)).toEqual(["delivered_on_reply", "deferred"]);
    expect(await deliverOnReply(later, callback)).toEqual([]);
    const sourceMessageId = newUuid();
    await db.db.query(
      "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked) VALUES($1,$2,$3,'inbound','customer','text',$1::uuid::text,'견적 다시 확인할게요')",
      [sourceMessageId, shop.shopId, shop.consultationId],
    );
    const renewed = await quoteDraft(shopRequestDb(scope(), db.db), {
      draftId: shop.draftId,
      sourceMessageId,
      now: later,
    });
    if (renewed.kind !== "quoted") throw new Error("새 견적을 계산하지 못했어요");
    expect(renewed.quote.id).not.toBe(original.orderRequest?.quoteId);
    const recovered = await deliverOnReply(later, callback);
    expect(recovered.some((output) => "textCard" in output)).toBe(true);
    expect((await notices()).rows.map((row) => row.status)).toEqual(["delivered_on_reply", "delivered_on_reply"]);
    expect(await deliverOnReply(later, callback)).toEqual([]);
    const retry = await db.db.query<{ card_key: string; payload: Record<string, unknown> }>(
      "SELECT card_key,payload FROM confirm_cards WHERE shop_id=$1 AND payload->>'retryHandoffId'=$2 AND used_at IS NULL",
      [shop.shopId, id],
    );
    expect(retry.rows).toHaveLength(1);
    expect(retry.rows[0]?.card_key).not.toBe(before.rows[0]?.card_key);
    expect(retry.rows[0]?.payload).toMatchObject({
      retryHandoffId: id,
      presentation: { orderRequest: { quoteId: renewed.quote.id } },
    });
    expect(retry.rows[0]?.payload).not.toHaveProperty("sourceMessageId");
    expect(
      (await db.db.query("SELECT status,limit_decision,limit_used_order_id FROM handoffs WHERE id=$1", [id])).rows,
    ).toEqual([{ status: "answered", limit_decision: "accepted", limit_used_order_id: null }]);
  });
  it("친구 선발송에서 견적이 만료된 카드도 다음 대화로 이월한다", async () => {
    await openLimitCard();
    await db.db.query("UPDATE customers SET channel_friend=true WHERE id=$1", [shop.customerId]);
    await db.db.query("UPDATE kakao_channels SET event_status='ready',event_checked_at=$2 WHERE id=$1", [
      shop.channelId,
      now,
    ]);
    await success(
      await post({ baseRevision: await revision(), limitDecision: "accepted" }, { runtime: true, send: true }),
    );
    const cardNotice = (await notices()).rows[1];
    expect(cardNotice?.status).toBe("pending");
    await db.db.query(
      "UPDATE quotes SET quoted_at=$2::timestamptz-interval '2 hours',valid_until=$2::timestamptz-interval '1 second' WHERE id=$1",
      [shop.quoteId, now],
    );
    const response = await readEventNotice(cardNotice?.id ?? "", true);
    expect(response.status, await response.clone().text()).toBe(200);
    expect(await response.json()).toMatchObject({
      template: { outputs: [{ simpleText: { text: expect.stringContaining("견적을 다시 확인") } }] },
    });
    expect((await notices()).rows[1]?.status).toBe("deferred");
    await prepareOrderCardSource(db.db, shop, now);
    expect((await deliverOnReply()).some((output) => "textCard" in output)).toBe(true);
    expect((await notices()).rows[1]?.status).toBe("delivered_on_reply");
  });
  it("재견적 대기 중 콜백 발신에 실패하면 안내를 다시 전할 수 있고, 수락 기한은 늘리지 않는다", async () => {
    await openLimitCard();
    await success(await post({ baseRevision: await revision(), limitDecision: "accepted" }));
    const later = new Date(now.getTime() + 3600000);
    await db.db.query("UPDATE quotes SET valid_until=$2 WHERE id=$1", [shop.quoteId, later]);
    const scoped = shopRequestDb(scope(), db.db);
    const claim = { id: newUuid(), until: new Date(later.getTime() + 10000) };
    const selected = await scoped.transaction((tx) =>
      deferredKakaoBatch(tx, shop.customerId, { now: later, callbackClaim: claim }),
    );
    expect(deferredKakaoTexts(selected.messages)).toEqual([
      "사장님이 주문을 받기로 했어요",
      expect.stringContaining("견적을 다시 확인"),
    ]);
    // 발신 실패로 전달 표시 없이 선점 기한이 지난 뒤 같은 안내를 한 번 전할 수 있다.
    expect((await notices()).rows.map((row) => row.status)).toEqual(["deferred", "deferred"]);
    const retried = await deliverOnReply(new Date(claim.until.getTime() + 1), true);
    expect(retried[1]).toEqual({ simpleText: { text: expect.stringContaining("견적을 다시 확인") } });
    const expiresAt = new Date(now.getTime() + 86400000);
    await prepareOrderCardSource(db.db, shop, expiresAt);
    expect(await deliverOnReply(expiresAt, true)).toEqual([
      { simpleText: { text: "주문 요청 확인 시간이 지났어요. 다시 한번 주문을 요청해 주세요" } },
    ]);
    expect(
      (await db.db.query("SELECT limit_accept_expires_at,limit_used_order_id FROM handoffs WHERE id=$1", [id])).rows,
    ).toEqual([{ limit_accept_expires_at: expiresAt, limit_used_order_id: null }]);
  });
  it("답한 상담에는 끝난 주문만 있으면 다시 열림 상태를 표시한다", async () => {
    await db.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='order_cancelled' WHERE id=$1",
        [shop.paymentRequestId, now],
      );
      await tx.query(
        "UPDATE orders SET status='cancelled',cancelled_at=$2,cancel_kind='no_payment',finished_at=NULL WHERE id=$1",
        [shop.orderId, now],
      );
    });
    await success(await post({ baseRevision: await revision(), text: "확인한 답" }, { runtime: true }));
    expect((await db.db.query("SELECT status FROM consultations WHERE id=$1", [shop.consultationId])).rows).toEqual([
      { status: "open" },
    ]);
  });
  it("다른 상담에서 만들어진 진행 중 주문을 다룬 건을 답하면 주문 상태를 표시한다", async () => {
    const followup = newUuid(),
      message = newUuid();
    await db.db.query("UPDATE consultations SET status='ended',ended_at=$2 WHERE id=$1", [shop.consultationId, now]);
    await db.db.query("INSERT INTO consultations(id,shop_id,customer_id,status) VALUES($1,$2,$3,'awaiting_owner')", [
      followup,
      shop.shopId,
      shop.customerId,
    ]);
    await db.db.query(
      "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked) VALUES($1,$2,$3,'inbound','customer','text',$1::uuid::text,'주문 문의')",
      [message, shop.shopId, followup],
    );
    await db.db.query("UPDATE handoffs SET consultation_id=$2,source_message_id=$3,order_id=$4 WHERE id=$1", [
      id,
      followup,
      message,
      shop.orderId,
    ]);
    await success(await post({ baseRevision: await revision(), text: "확인한 답" }, { runtime: true }));
    expect((await db.db.query("SELECT status FROM consultations WHERE id=$1", [followup])).rows).toEqual([
      { status: "ordered" },
    ]);
  });
  it("Worker 복구 SQL 뒤 제한 함수를 보존하고 재배포 권한을 다시 적용한다", async () => {
    await db.db.query(
      readFileSync(new URL("../../../db/rollback/owner_handoff_answer.sql", import.meta.url), "utf8").replaceAll(
        "siljang_runtime",
        role,
      ),
    );
    expect(
      (
        await db.db.query(
          "SELECT has_function_privilege($1,'public.close_answered_handoff_tasks(uuid,uuid)','EXECUTE') AS allowed",
          [role],
        )
      ).rows,
    ).toEqual([{ allowed: false }]);
    expect(
      (
        await db.db.query(
          "SELECT to_regprocedure('public.close_answered_handoff_tasks(uuid,uuid)') IS NOT NULL AS present",
        )
      ).rows,
    ).toEqual([{ present: true }]);
    await db.db.query(
      readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
        ':"runtime_role"',
        `"${role}"`,
      ),
    );
    await success(await post({ baseRevision: await revision(), text: "복구 뒤 답" }, { runtime: true }));
  });
  it("#5 한도를 넘겨 받지 않으면 안내 한 건을 남기고 주문을 만들지 않는다", async () => {
    await kind("order_limit");
    const result = await success(await post({ baseRevision: await revision(), limitDecision: "declined" }));
    expect(result).toMatchObject({ handoff: { limitDecision: "declined", limitAcceptExpiresAt: null } });
    expect(await deliverOnReply()).toEqual([
      { simpleText: { text: "결제를 기다리는 주문을 결제하거나 취소하면 새 주문을 요청할 수 있어요" } },
    ]);
    expect(await deliverOnReply()).toEqual([]);
    expect((await db.db.query("SELECT id FROM orders WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { id: shop.orderId },
    ]);
  });
  it("동시 답변은 하나만 기록하고 다른 열린 건의 기다림은 유지한다", async () => {
    const other = newUuid(),
      message = newUuid();
    await db.db.query(
      "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked) VALUES($1,$2,$3,'inbound','customer','text',$1::uuid::text,'마감 날짜 요청')",
      [message, shop.shopId, shop.consultationId],
    );
    await db.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason,requested_day) VALUES($1,$2,$3,$4,'closed_day','2026-12-03')",
      [other, shop.shopId, shop.consultationId, message],
    );
    const body = { baseRevision: await revision(), text: "한 번만 가는 답" };
    const results = await Promise.all([post(body), post(body)]);
    expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
    for (const response of results) {
      if (response.status === 200) await success(response);
      else await expectProblem(response, "already_decided");
    }
    expect((await notices()).rows).toHaveLength(1);
    expect((await db.db.query("SELECT status FROM consultations WHERE id=$1", [shop.consultationId])).rows).toEqual([
      { status: "awaiting_owner" },
    ]);
  });
  function latch() {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { wait, release };
  }

  // 쿼리를 바꾸지 않고 실제 PostgreSQL의 잠금을 잡은 직후에만 시험 순서를 제어한다.
  function afterQuery(connection: RequestDb, matches: (sql: string) => boolean, hook: () => Promise<void>): RequestDb {
    return {
      query: (sql, params) => connection.query(sql, params),
      close: () => connection.close(),
      abort: () => connection.abort(),
      transaction: (fn) =>
        connection.transaction((tx) =>
          fn({
            query: async <R>(sql: string, params?: readonly unknown[]) => {
              const result = await tx.query<R>(sql, params);
              if (matches(sql)) await hook();
              return result;
            },
          }),
        ),
    };
  }

  async function ageForClosure() {
    await db.db.query("UPDATE handoffs SET created_at=$2 WHERE id=$1", [id, new Date(now.getTime() - 7 * 86400000)]);
    return { baseRevision: await revision(), text: "마감 순간 합성 답변" };
  }

  async function closeDue(connection: RequestDb) {
    return runDueJobs({
      db: connection,
      now,
      jobs: runnableJobs().filter((job) => job.name === "owner_wait"),
      log: () => {},
      clock: () => 0,
    });
  }

  it.each([false, true])(
    "지연 또는 마감 순간 API-042가 손님 잠금을 먼저 잡으면 답이 이긴다 (마감=%s)",
    async (closure) => {
      const body = await ageForClosure();
      if (!closure) {
        await db.db.query("UPDATE handoffs SET created_at=$2 WHERE id=$1", [id, new Date(now.getTime() - 86400000)]);
        body.baseRevision = await revision();
      }
      const locked = latch(),
        resume = latch();
      const answer = post(body, {
        connect: () =>
          afterQuery(
            pgConnector(new Secret(runtimeUrl)),
            (sql) => sql.includes("FOR UPDATE OF u"),
            async () => {
              locked.release();
              await resume.wait;
            },
          ),
      });
      const job = pgConnector(new Secret(runtimeUrl));
      try {
        await job.query("SET lock_timeout='1s'");
        await Promise.race([
          locked.wait,
          answer.then(() => {
            throw new Error("답변 API가 잠금을 잡지 않음");
          }),
        ]);
        expect((await closeDue(job)).jobs.owner_wait?.failed).toBe(0);
      } finally {
        resume.release();
        await job.close();
        await success(await answer);
      }
      expect((await db.db.query("SELECT status FROM handoffs WHERE id=$1", [id])).rows).toEqual([
        { status: "answered" },
      ]);
      expect((await notices()).rows).toEqual([expect.objectContaining({ body: body.text })]);
    },
  );

  it("마감 순간 실행기가 먼저 닫으면 실제 API-042는 409 답 없어 닫혔어요를 반환한다", async () => {
    const body = await ageForClosure();
    const closed = latch(),
      resume = latch();
    const job = pgConnector(new Secret(runtimeUrl));
    const closing = closeDue(
      afterQuery(
        job,
        (sql) => sql.includes("public.close_owner_wait_tasks"),
        async () => {
          closed.release();
          await resume.wait;
        },
      ),
    );
    try {
      // 실행기의 트랜잭션이 닫힘을 기록하고 아직 커밋하지 않은 시점에 API 답변을 시작한다.
      await Promise.race([
        closed.wait,
        closing.then(() => {
          throw new Error("닫힘 실행기가 잠금을 잡지 않음");
        }),
      ]);
      const requestStarted = latch();
      const answer = post(body, {
        connect: () =>
          afterQuery(
            pgConnector(new Secret(runtimeUrl)),
            (sql) => sql.includes("SELECT h.source_message_id"),
            async () => {
              requestStarted.release();
            },
          ),
      });
      await Promise.race([
        requestStarted.wait,
        answer.then(() => {
          throw new Error("답변 API가 인계를 조회하지 않음");
        }),
      ]);
      resume.release();
      expect((await closing).jobs.owner_wait?.failed).toBe(0);
      expect((await expectProblem(await answer, "invalid_state")).detail).toBe("답 없어 닫혔어요");
      expect((await notices()).rows).toEqual([
        expect.objectContaining({ body: expect.stringContaining("다시 물어봐") }),
      ]);
      expect((await db.db.query("SELECT status FROM handoffs WHERE id=$1", [id])).rows).toEqual([
        { status: "closed_no_answer" },
      ]);
    } finally {
      resume.release();
      await closing;
      await job.close();
    }
  });
  it("배포 역할의 최소 권한으로 답변 쓰기와 재전송 접속기록을 저장한다", async () => {
    const body = { baseRevision: await revision(), text: "확인한 답" };
    const key = newUuid();
    const response = await post(body, { runtime: true, key });
    const first = await success(response);
    expect(await success(await post(body, { runtime: true, key }))).toEqual(first);
    expect(
      (
        await db.db.query(
          "SELECT action,subject_ids FROM access_logs WHERE shop_id=$1 AND api_id='API-042' ORDER BY accessed_at",
          [shop.shopId],
        )
      ).rows,
    ).toEqual([
      { action: "change", subject_ids: [shop.customerId] },
      { action: "read", subject_ids: [shop.customerId] },
    ]);
  });
  it("제한 함수는 열린 건이나 다른 가게의 할 일을 종료하지 않는다", async () => {
    const runtime = pgConnector(new Secret(runtimeUrl));
    const other = await createShop(db.db, "다른 가게의 할 일");
    const licenseTask = newUuid();
    await db.db.query("INSERT INTO owner_tasks(id,shop_id,event_key,kind) VALUES($1,$2,$3,'license_on_hold')", [
      licenseTask,
      shop.shopId,
      `task:license_on_hold:${shop.shopId}`,
    ]);
    try {
      const invoke = (shopId: string) =>
        runtime.query("SELECT public.close_answered_handoff_tasks($1,$2)", [shopId, id]);
      await invoke(shop.shopId);
      await expect(
        runtime.query("UPDATE public.owner_tasks SET closed_at=$2 WHERE id=$1", [licenseTask, now]),
      ).rejects.toMatchObject({ code: "42501" });
      await db.db.query("UPDATE handoffs SET status='answered',answer_text='합성 답',answered_at=$2 WHERE id=$1", [
        id,
        now,
      ]);
      const state = () =>
        db.db.query("SELECT closed_at,wait_status FROM owner_tasks WHERE handoff_id=$1 OR id=$2 ORDER BY kind", [
          id,
          licenseTask,
        ]);
      await invoke(other.shopId);
      expect((await state()).rows).toEqual([
        { closed_at: null, wait_status: "waiting" },
        { closed_at: null, wait_status: null },
      ]);
      await invoke(shop.shopId);
      await invoke(shop.shopId);
      expect((await state()).rows).toEqual([
        { closed_at: now, wait_status: "answered" },
        { closed_at: null, wait_status: null },
      ]);
      const { rows } = await db.db.query<{ exposed: boolean }>(
        `SELECT EXISTS (
          SELECT FROM pg_catalog.pg_proc p
          CROSS JOIN LATERAL pg_catalog.aclexplode(p.proacl) acl
          LEFT JOIN pg_catalog.pg_roles r ON r.oid=acl.grantee
          WHERE p.oid='public.close_answered_handoff_tasks(uuid,uuid)'::regprocedure
            AND (acl.grantee=0 OR r.rolname IN ('anon','authenticated','service_role'))
        ) AS exposed`,
      );
      expect(rows).toEqual([{ exposed: false }]);
    } finally {
      await runtime.close();
    }
  });
  it("401 세션이 필요하다", async () => {
    await expectProblem(await post({ baseRevision: "a", text: "답" }, { authenticated: false }), "unauthenticated");
  });
  it("404 다른 가게의 건과 없는 건을 같은 오류로 처리한다", async () => {
    const other = await createShop(db.db, "다른 합성 가게");
    const target = newUuid();
    await db.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason) VALUES($1,$2,$3,$4,'edibility')",
      [target, other.shopId, other.consultationId, other.messageId],
    );
    for (const missing of [target, newUuid(), "not-an-id"])
      await expectProblem(await post({ baseRevision: "a", text: "답" }, { target: missing }), "not_found");
    expect((await notices()).rows).toEqual([]);
  });
  it("409 새 질문이 붙은 버전과 답 없이 닫힌 건을 거절한다", async () => {
    const baseRevision = await revision();
    await appendQuestion();
    await expectProblem(await post({ baseRevision, text: "이전 답" }), "version_conflict");
    await db.db.query("UPDATE handoffs SET status='closed_no_answer',closed_at=$2 WHERE id=$1", [id, now]);
    await expectProblem(await post({ baseRevision, text: "늦은 답" }), "invalid_state");
    expect((await notices()).rows).toEqual([]);
  });
  it("422 빈 답·길이 초과·사유와 다른 결정을 거절한다", async () => {
    const baseRevision = await revision();
    for (const values of [
      {},
      { text: "  " },
      { text: "가".repeat(1001) },
      { limitDecision: "accepted" },
      { dayDecision: "declined" },
    ])
      await expectProblem(await post({ baseRevision, ...values }), "validation_failed");
  });
  it("default 접속기록 저장 실패 시 답과 전달을 되돌린다", async () => {
    const baseRevision = await revision();
    await expectProblem(await post({ baseRevision, text: "답" }, { failLog: true }), "internal");
    expect(await revision()).toBe(baseRevision);
    expect((await notices()).rows).toEqual([]);
  });
});
