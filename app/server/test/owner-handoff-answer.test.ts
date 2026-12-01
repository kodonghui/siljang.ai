import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { deferredKakaoBatch, deferredKakaoTexts, markDeferredKakaoMessages } from "../src/kakao-deferred";
import { kakaoMessageTemplate } from "../src/kakao-message-content";
import { ApiError } from "../src/problem";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newUuid, testEnv } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, linkTestChannel, type ShopFixture } from "./support/shops";

describeDb("사장님 답변 API-042", () => {
  const now = new Date();
  let db: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, id: string;

  beforeAll(async () => {
    db = await isolatedTestDb();
  }, 30000);
  afterAll(async () => db?.close());
  beforeEach(async () => {
    shop = await createShop(db.db, "합성 답변 가게");
    id = newUuid();
    await db.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason) VALUES ($1,$2,$3,$4,'edibility')",
      [id, shop.shopId, shop.consultationId, shop.messageId],
    );
    await db.db.query(
      "INSERT INTO owner_tasks(shop_id,event_key,handoff_id,kind,wait_status,wait_due_at) VALUES($1,$2,$3,'handoff','waiting',$4)",
      [shop.shopId, `task:handoff:${id}`, id, now],
    );
    await db.db.query("UPDATE consultations SET status='awaiting_owner' WHERE id=$1", [shop.consultationId]);
  });

  function scope() {
    return createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId });
  }
  function app(options: { authenticated?: boolean; failLog?: boolean; send?: boolean } = {}) {
    const connect = () => db.connect();
    return createApp({
      connect: options.failLog ? failingAccessInsert(connect) : connect,
      scopes: { owner: async () => {
        if (options.authenticated === false) throw new ApiError("unauthenticated");
        return scope();
      } },
      services: { now: () => now, customerNoticeSendEnabled: options.send ?? false },
      logSink: () => {},
    });
  }
  function post(body: unknown, options: { target?: string; key?: string; authenticated?: boolean; failLog?: boolean; send?: boolean } = {}) {
    return app(options).request(
      `https://siljang.example/api/owner/handoffs/${options.target ?? id}/answer`,
      { method: "POST", headers: { "CF-Connecting-IP": "203.0.113.24", "Content-Type": "application/json", "Idempotency-Key": options.key ?? newUuid() }, body: JSON.stringify(body) },
      testEnv(),
    );
  }
  async function revision() {
    const response = await app().request(`https://siljang.example/api/owner/handoffs/${id}`, { headers: { "CF-Connecting-IP": "203.0.113.24" } }, testEnv());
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
    await db.db.query("INSERT INTO handoff_questions(shop_id,handoff_id,message_id,reason) VALUES($1,$2,$3,'cannot_answer')", [shop.shopId, id, message]);
  }
  function notices() {
    return db.db.query<{ id: string; body: string; status: string }>("SELECT id,body,status FROM notifications WHERE shop_id=$1 ORDER BY created_at,id", [shop.shopId]);
  }
  async function kind(reason: "closed_day" | "order_limit") {
    await db.db.query("UPDATE handoffs SET reason=$2,requested_day=CASE WHEN $2='closed_day' THEN '2026-11-22'::date END WHERE id=$1", [id, reason]);
  }
  async function deliverOnReply() {
    return shopRequestDb(scope(), db.db).transaction(async (tx) => {
      const { messages } = await deferredKakaoBatch(tx, shop.customerId, { now, allowFullOrderCard: true });
      const template = kakaoMessageTemplate(deferredKakaoTexts(messages));
      await markDeferredKakaoMessages(tx, shop.customerId, messages, now);
      return template.outputs;
    });
  }
  it("#1 친구 발송을 한 번 예약하고 덧붙은 질문과 할 일을 함께 닫는다", async () => {
    await linkTestChannel(db.db, shop.channelId);
    await db.db.query("UPDATE kakao_channels SET event_status='ready',event_checked_at=$2 WHERE id=$1", [shop.channelId, now]);
    await appendQuestion();
    const body = { baseRevision: await revision(), text: "비건 가능해요. 010-0000-5678" };
    const key = newUuid();
    const send = true;
    const result = await success(await post(body, { key, send }));
    expect(result).toMatchObject({ outcome: "done", delivery: "sent", handoff: { status: "answered", answerText: body.text, customerLines: [{}, { text: "추가 질문" }] } });
    expect(await success(await post(body, { key, send }))).toEqual(result);
    await expectProblem(await post(body, { send }), "already_decided");
    expect((await notices()).rows).toMatchObject([{ body: body.text, status: "pending" }]);
    expect((await db.db.query("SELECT closed_at FROM owner_tasks WHERE handoff_id=$1", [id])).rows).toEqual([{ closed_at: now }]);
    expect((await db.db.query("SELECT status FROM consultations WHERE id=$1", [shop.consultationId])).rows).toEqual([{ status: "ordered" }]);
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
    expect(result).toMatchObject({ handoff: { status: "answered", requestedDay: "2026-11-22", dayDecision: "accepted", dayUsedOrder: null, limitDecision: null } });
    expect((await db.db.query("SELECT day_accept_expires_at FROM handoffs WHERE id=$1", [id])).rows).toEqual([{ day_accept_expires_at: new Date(now.getTime() + 86400000) }]);
  });
  it("#4 결제 기다림 한도 예외를 24시간 저장하고 기존 주문을 유지한다", async () => {
    await kind("order_limit");
    const result = await success(await post({ baseRevision: await revision(), limitDecision: "accepted" }));
    expect(result).toMatchObject({ handoff: { status: "answered", limitDecision: "accepted", limitUsedOrder: null, dayDecision: null } });
    expect((await db.db.query("SELECT limit_accept_expires_at FROM handoffs WHERE id=$1", [id])).rows).toEqual([{ limit_accept_expires_at: new Date(now.getTime() + 86400000) }]);
    expect((await db.db.query("SELECT id FROM orders WHERE shop_id=$1", [shop.shopId])).rows).toEqual([{ id: shop.orderId }]);
    expect(await deliverOnReply()).toEqual([{ simpleText: { text: "사장님이 주문을 받기로 했어요" } }]);
  });
  it("#5 한도를 넘겨 받지 않으면 안내 한 건을 남기고 주문을 만들지 않는다", async () => {
    await kind("order_limit");
    const result = await success(await post({ baseRevision: await revision(), limitDecision: "declined" }));
    expect(result).toMatchObject({ handoff: { limitDecision: "declined", limitAcceptExpiresAt: null } });
    expect(await deliverOnReply()).toEqual([{ simpleText: { text: "결제를 기다리는 주문을 결제하거나 취소하면 새 주문을 요청할 수 있어요" } }]);
    expect(await deliverOnReply()).toEqual([]);
    expect((await db.db.query("SELECT id FROM orders WHERE shop_id=$1", [shop.shopId])).rows).toEqual([{ id: shop.orderId }]);
  });
  it("401 세션이 필요하다", async () => {
    await expectProblem(await post({ baseRevision: "a", text: "답" }, { authenticated: false }), "unauthenticated");
  });
  it("404 다른 가게의 건과 없는 건을 같은 오류로 처리한다", async () => {
    const other = await createShop(db.db, "다른 합성 가게");
    const target = newUuid();
    await db.db.query("INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason) VALUES($1,$2,$3,$4,'edibility')", [target,other.shopId,other.consultationId,other.messageId]);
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
    for (const values of [{}, { text: "  " }, { text: "가".repeat(1001) }, { limitDecision: "accepted" }, { dayDecision: "declined" }])
      await expectProblem(await post({ baseRevision, ...values }), "validation_failed");
  });
  it("default 접속기록 저장 실패 시 답과 전달을 되돌린다", async () => {
    const baseRevision = await revision();
    await expectProblem(await post({ baseRevision, text: "답" }, { failLog: true }), "internal");
    expect(await revision()).toBe(baseRevision);
    expect((await notices()).rows).toEqual([]);
  });
});
