import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import {
  type CustomerCommandKind,
  pressConfirmCard,
  readConfirmCardDelivery,
  showConfirmCard,
} from "../src/confirm-card-store";
import type { Queryable, RequestDb } from "../src/db";
import { kakaoConfirmCardReply } from "../src/kakao-confirm-card";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { purgeOrder } from "../src/purge-order";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { createConsentWithdrawalFixture } from "./support/consent-withdrawal-fixture";
import { expectSchema } from "./support/contract";
import { describeDb, newUuid, TEST_HASH_KEY, testEnv } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { prepareOrderCardSource } from "./support/order-card";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

const NOW = new Date("2026-11-28T06:00:00Z");
describeDb("공통 확인 카드의 교체 응답 재시도(TASK-081)", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture;
  beforeAll(async () => {
    isolated = await isolatedTestDb();
  }, 30000);
  afterAll(async () => {
    await isolated?.close();
  });
  beforeEach(async () => {
    shop = await createShop(isolated.db, "합성 교체 응답 가게");
    await issueTestBookingLink(isolated.db, shop);
    await linkTestChannel(isolated.db, shop.channelId);
    await prepareOrderCardSource(isolated.db, shop, NOW);
    await isolated.db.query("UPDATE order_drafts SET status='active' WHERE id=$1", [shop.draftId]);
  });
  const scoped = () => shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" }), isolated.db);
  const identity = () => ({ customerId: shop.customerId, consultationId: shop.consultationId });
  const kinds = [
    "cancel",
    "order_request",
    "payment_claim",
    "change_request",
    "issue_report",
    "consent_withdrawal",
  ] as const;
  async function prepare(kind: CustomerCommandKind) {
    if (kind === "payment_claim")
      await isolated.db.query(
        "UPDATE payment_requests SET issued_at=$2,delivered_at=$2,due_at=$2::timestamptz+interval '12 hours',due_cap_at=$2::timestamptz+interval '2 days' WHERE id=$1",
        [shop.paymentRequestId, NOW],
      );
    if (kind === "change_request") {
      const payment = newUuid();
      await isolated.db.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_at=$2,arrived_amount=amount WHERE id=$1",
        [shop.paymentRequestId, NOW],
      );
      await isolated.db.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
        [payment, shop.shopId, shop.orderId, shop.paymentRequestId, NOW],
      );
      await isolated.db.query(
        "UPDATE orders SET status='confirmed',confirmed_at=$2,confirmed_payment_id=$3 WHERE id=$1",
        [shop.orderId, NOW, payment],
      );
    }
    if (kind === "issue_report" || kind === "consent_withdrawal") {
      ({ shop } = await createConsentWithdrawalFixture(isolated.db, NOW));
      if (kind === "issue_report")
        await isolated.db.query(
          "INSERT INTO issue_details(shop_id,consultation_id,order_id,description,health_concern) VALUES($1,$2,$3,'합성 신고 설명',false)",
          [shop.shopId, shop.consultationId, shop.orderId],
        );
    }
    return showConfirmCard(scoped(), {
      ...identity(),
      kind,
      now: NOW,
      sourceMessageId: shop.messageId,
      ...(kind === "order_request" ? { draftId: shop.draftId } : { orderId: shop.orderId }),
      ...(kind === "change_request" ? { proposedChanges: { lettering: "합성 변경 문구" } } : {}),
    });
  }
  const render = async (answer: Parameters<typeof kakaoConfirmCardReply>[1]) => {
    const response = kakaoConfirmCardReply(
      { json: (body, status = 200, headers = {}) => Response.json(body, { status, headers }) },
      answer,
    );
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(response.headers.get("Siljang-Outcome")).toBe(answer.outcome);
    const body = await response.json();
    expectSchema("SkillTemplateResponse", body);
    return body;
  };
  const press = (cardKey: string, now: Date, execute = vi.fn()) =>
    pressConfirmCard(scoped(), { ...identity(), cardKey, choice: "confirm", now }, execute);
  async function changed(kind: CustomerCommandKind) {
    if (kind === "order_request") {
      await isolated.db.query("UPDATE order_drafts SET revision=revision+1 WHERE id=$1", [shop.draftId]);
      await prepareOrderCardSource(isolated.db, shop, NOW);
    } else
      await isolated.db.transaction(async (tx) => {
        await tx.query(
          "INSERT INTO order_details SELECT (jsonb_populate_record(NULL::order_details,to_jsonb(d)||jsonb_build_object('version',d.version+1,'id',gen_random_uuid(),'source','owner_amount_change','amount_change_reason','합성 버전 확인'))).* FROM order_details d JOIN orders o ON o.id=d.order_id AND o.version=d.version WHERE d.order_id=$1",
          [shop.orderId],
        );
        await tx.query("UPDATE orders SET version=version+1 WHERE id=$1", [shop.orderId]);
      });
  }
  it.each(kinds)("%s에서도 만료 교체 응답을 놓친 원래 버튼은 유효한 새 카드를 다시 보인다", async (kind) => {
    const card = await prepare(kind);
    const execute = vi.fn(async () => ({
      outcome: kind === "cancel" ? "order_cancelled" : "order_requested",
      text: "합성 첫 결과",
    }));
    const input = {
      ...identity(),
      cardKey: card.cardKey,
      choice: "confirm" as const,
      now: new Date(NOW.getTime() + 30 * 60000),
    };
    const first = await pressConfirmCard(scoped(), input, execute),
      retry = await pressConfirmCard(scoped(), input, execute);
    expect(first.outcome).toBe("card_expired");
    expect(first.card).toBeDefined();
    expect(retry.outcome).toBe("card_used");
    expect(retry.card?.cardKey).toBe(first.card?.cardKey);
    expect(execute).not.toHaveBeenCalled();
    expect(await render(retry)).toEqual(await render(first));
  });
  it.each(kinds)("%s에서도 버전 변경 응답을 놓치면 같은 현재 카드만 다시 보인다", async (kind) => {
    const card = await prepare(kind),
      execute = vi.fn();
    await changed(kind);
    const first = await press(card.cardKey, NOW, execute),
      retry = await press(card.cardKey, NOW, execute);
    expect(first.outcome).toBe("card_stale");
    expect(retry.card?.cardKey).toBe(first.card?.cardKey);
    expect(await render(retry)).toEqual(await render(first));
    expect(execute).not.toHaveBeenCalled();
  });
  it.each(kinds)("%s의 이미 교체된 버튼 거절은 다시 만료돼도 쓰기 없이 끝난다", async (kind) => {
    const original = await prepare(kind);
    await changed(kind);
    await press(original.cardKey, NOW);
    const before = (
      await isolated.db.query("SELECT id,payload,used_at,outcome FROM confirm_cards WHERE shop_id=$1 ORDER BY id", [
        shop.shopId,
      ])
    ).rows;
    const execute = vi.fn();
    const result = await pressConfirmCard(
      scoped(),
      { ...identity(), cardKey: original.cardKey, choice: "decline", now: new Date(NOW.getTime() + 30 * 60000) },
      execute,
    );
    expect(result.outcome).toBe("declined");
    expect(result.card).toBeUndefined();
    expect(
      (
        await isolated.db.query("SELECT id,payload,used_at,outcome FROM confirm_cards WHERE shop_id=$1 ORDER BY id", [
          shop.shopId,
        ])
      ).rows,
    ).toEqual(before);
    expect(execute).not.toHaveBeenCalled();
  });
  it.each(kinds)("%s의 예전 버튼은 교체 카드가 다시 만료돼도 현재 카드만 갱신한다", async (kind) => {
    const original = await prepare(kind),
      execute = vi.fn();
    await changed(kind);
    const stale = await press(original.cardKey, NOW, execute);
    const before = (
      await isolated.db.query("SELECT payload->'result' AS result FROM confirm_cards WHERE card_key=$1", [
        original.cardKey,
      ])
    ).rows;
    const at = new Date(NOW.getTime() + 30 * 60000);
    const expired = await press(original.cardKey, at, execute),
      repeated = await press(original.cardKey, at, execute);
    expect(expired.replacementState).toBe("expired");
    expect(expired.card?.cardKey).toBeDefined();
    expect(expired.card?.cardKey).not.toBe(stale.card?.cardKey);
    expect(repeated.card?.cardKey).toBe(expired.card?.cardKey);
    expect(await render(repeated)).toEqual(await render(expired));
    if (kind === "cancel") {
      expect(JSON.stringify(await render(expired))).toContain("시간이 지나 새 카드를 보내 드려요");
      expect(JSON.stringify(await render(expired))).not.toContain("내용이 바뀌었어요. 새 카드를 확인해 주세요");
    }
    expect(
      (
        await isolated.db.query("SELECT payload->'result' AS result FROM confirm_cards WHERE card_key=$1", [
          original.cardKey,
        ])
      ).rows,
    ).toEqual(before);
    expect((await isolated.db.query("SELECT id FROM confirm_cards WHERE shop_id=$1", [shop.shopId])).rowCount).toBe(3);
    expect(execute).not.toHaveBeenCalled();
  });
  it.each(["kind", "null_order", "draft", "customer", "consultation", "shop", "cycle"] as const)(
    "교체 참조의 %s 경계가 바뀌면 표시·업무를 거절한다",
    async (fault) => {
      const kind = fault === "draft" || fault === "null_order" ? "order_request" : "cancel";
      const original = await prepare(kind);
      await changed(kind);
      const replacement = await press(original.cardKey, NOW);
      expect(replacement.card).toBeDefined();
      const key = replacement.card?.cardKey;
      if (fault === "kind")
        await isolated.db.query("UPDATE confirm_cards SET kind='payment_claim' WHERE card_key=$1", [key]);
      if (fault === "null_order")
        await isolated.db.query("UPDATE confirm_cards SET order_id=$2 WHERE card_key=$1", [key, shop.orderId]);
      if (fault === "draft") {
        const draft = newUuid();
        await isolated.db.query(
          "INSERT INTO order_drafts(id,shop_id,consultation_id,status) VALUES($1,$2,$3,'submitted')",
          [draft, shop.shopId, shop.consultationId],
        );
        await isolated.db.query("UPDATE confirm_cards SET draft_id=$2 WHERE card_key=$1", [key, draft]);
      }
      if (fault === "customer") {
        const customer = newUuid(),
          consultation = newUuid();
        await isolated.db.query(
          "INSERT INTO customers(id,shop_id,kakao_channel_id,kakao_user_key) VALUES($1,$2,$3,$4)",
          [customer, shop.shopId, shop.channelId, newUuid()],
        );
        await isolated.db.query("INSERT INTO consultations(id,shop_id,customer_id) VALUES($1,$2,$3)", [
          consultation,
          shop.shopId,
          customer,
        ]);
        await isolated.db.query("UPDATE confirm_cards SET customer_id=$2,consultation_id=$3 WHERE card_key=$1", [
          key,
          customer,
          consultation,
        ]);
      }
      if (fault === "consultation") {
        const consultation = newUuid();
        await isolated.db.query(
          "INSERT INTO consultations(id,shop_id,customer_id,status,ended_at) VALUES($1,$2,$3,'ended',$4)",
          [consultation, shop.shopId, shop.customerId, NOW],
        );
        await isolated.db.query("UPDATE confirm_cards SET consultation_id=$2 WHERE card_key=$1", [key, consultation]);
      }
      if (fault === "shop") {
        const other = await createShop(isolated.db, "다른 합성 교체 가게");
        await linkTestChannel(isolated.db, other.channelId);
        const otherDb = shopRequestDb(
          createShopScope(other.shopId, { kind: "job", job: "kakao_callback" }),
          isolated.db,
        );
        const card = await showConfirmCard(otherDb, {
          kind: "cancel",
          customerId: other.customerId,
          consultationId: other.consultationId,
          orderId: other.orderId,
          now: NOW,
        });
        await isolated.db.query(
          "UPDATE confirm_cards SET payload=jsonb_set(payload,'{replacedBy}',$2::jsonb) WHERE card_key=$1",
          [original.cardKey, JSON.stringify({ cardKey: card.cardKey })],
        );
      }
      if (fault === "cycle")
        await isolated.db.query(
          "UPDATE confirm_cards SET used_at=$2,outcome='stale',payload=jsonb_set(payload,'{replacedBy}',$3::jsonb) WHERE card_key=$1",
          [key, NOW, JSON.stringify({ cardKey: original.cardKey })],
        );
      const before = (
        await isolated.db.query("SELECT id,payload,used_at,outcome FROM confirm_cards WHERE shop_id=$1 ORDER BY id", [
          shop.shopId,
        ])
      ).rows;
      const execute = vi.fn(),
        result = await press(original.cardKey, NOW, execute);
      expect(result.outcome).toBe("retry_needed");
      expect(result.card).toBeUndefined();
      expect(
        (
          await isolated.db.query("SELECT id,payload,used_at,outcome FROM confirm_cards WHERE shop_id=$1 ORDER BY id", [
            shop.shopId,
          ])
        ).rows,
      ).toEqual(before);
      expect(execute).not.toHaveBeenCalled();
    },
  );
  it.each([true, false])(
    "결제 기다림 한도는 열린 일반 건과 별도로 한도 건과 할 일을 남긴다 (친구=%s)",
    async (friend) => {
      await isolated.db.query("UPDATE customers SET channel_friend=$2 WHERE id=$1", [shop.customerId, friend]);
      const general = newUuid();
      const previousMessage = newUuid();
      await isolated.db.query(
        "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked) VALUES($1,$2,$3,'inbound','customer','text',$1::uuid::text,'일반 질문')",
        [previousMessage, shop.shopId, shop.consultationId],
      );
      await isolated.db.query(
        "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason) VALUES($1,$2,$3,$4,'edibility')",
        [general, shop.shopId, shop.consultationId, previousMessage],
      );
      const card = await prepare("order_request");
      const result = await press(
        card.cardKey,
        NOW,
        vi.fn(async () => ({ outcome: "order_limit_reached", text: "사장님 확인 뒤 답드릴게요" })),
      );
      expect(result.outcome).toBe("order_limit_reached");
      const expected =
        "사장님 확인 뒤 답드릴게요" + (friend ? "" : "\n채널을 추가하시면 답을 바로 받아 보실 수 있어요");
      expect(result.text).toBe(expected);
      const repeated = await press(card.cardKey, NOW);
      expect(repeated.firstResult).toEqual({ outcome: "order_limit_reached", text: expected });
      const rows = await isolated.db.query(
        "SELECT h.reason, count(t.id)::int AS tasks FROM handoffs h LEFT JOIN owner_tasks t ON t.shop_id=h.shop_id AND t.handoff_id=h.id WHERE h.shop_id=$1 AND h.consultation_id=$2 GROUP BY h.id ORDER BY h.reason",
        [shop.shopId, shop.consultationId],
      );
      expect(rows.rows).toEqual([
        { reason: "edibility", tasks: 0 },
        { reason: "order_limit", tasks: 1 },
      ]);
    },
  );
  /** 실제 주문 시험에서는 이미 주문에 연결된 초안 대신 새 초안을 만든다. */
  async function freshRequestDraft() {
    const prior = shop;
    shop = { ...prior, draftId: newUuid(), quoteId: newUuid() };
    await isolated.db.query("UPDATE order_drafts SET status='submitted' WHERE id=$1", [prior.draftId]);
    await isolated.db.query(
      "INSERT INTO order_drafts SELECT (jsonb_populate_record(NULL::order_drafts,to_jsonb(d)||$2::jsonb)).* FROM order_drafts d WHERE d.id=$1",
      [prior.draftId, JSON.stringify({ id: shop.draftId, status: "active", pickup_day: "2026-12-08" })],
    );
    await isolated.db.query(
      "INSERT INTO quotes SELECT (jsonb_populate_record(NULL::quotes,to_jsonb(q)||$2::jsonb)).* FROM quotes q WHERE q.id=$1",
      [prior.quoteId, JSON.stringify({ id: shop.quoteId, draft_id: shop.draftId })],
    );
    await isolated.db.query("UPDATE business_calendars SET closed_weekdays='{}' WHERE shop_id=$1", [shop.shopId]);
    await prepareOrderCardSource(isolated.db, shop, NOW);
  }
  it.each([true, false])("실제 API-071 버튼도 결제 기다림 한도에 닿으면 별도 건을 만든다 (친구=%s)", async (friend) => {
    await freshRequestDraft();
    await isolated.db.query("UPDATE customers SET channel_friend=$2 WHERE id=$1", [shop.customerId, friend]);
    await isolated.db.query("UPDATE shops SET awaiting_payment_limit=1 WHERE id=$1", [shop.shopId]);
    const card = await prepare("order_request");
    const key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    const response = await createApp({
      connect: () => isolated.connect(),
      services: { now: () => NOW },
      logSink: () => {},
    }).request(
      "/api/kakao/skills/card",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Siljang-Skill-Key": key },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "확인",
            block: { id: card.blockId },
            user: { id: shop.userKey, type: "botUserKey", properties: { isFriend: friend } },
          },
          action: { id: "confirm", params: {}, clientExtra: { cardKey: card.cardKey, choice: "confirm" } },
        }),
      },
      testEnv(),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Siljang-Outcome")).toBe("order_limit_reached");
    const body = await response.text();
    expect(body).toContain("사장님이 확인한 뒤 알려 드릴게요");
    if (friend) expect(body).not.toContain("채널을 추가하시면 답을 바로 받아 보실 수 있어요");
    else expect(body).toContain("채널을 추가하시면 답을 바로 받아 보실 수 있어요");
    const rows = await isolated.db.query(
      "SELECT h.reason,count(t.id)::int AS tasks FROM handoffs h JOIN owner_tasks t ON t.shop_id=h.shop_id AND t.handoff_id=h.id WHERE h.shop_id=$1 AND h.consultation_id=$2 GROUP BY h.id",
      [shop.shopId, shop.consultationId],
    );
    expect(rows.rows).toEqual([{ reason: "order_limit", tasks: 1 }]);
  });
  it("한도가 없으면 실제 주문을 만들고 한도 건을 남기지 않는다", async () => {
    await freshRequestDraft();
    await isolated.db.query("UPDATE shops SET awaiting_payment_limit=0 WHERE id=$1", [shop.shopId]);
    const card = await prepare("order_request");
    const result = await pressConfirmCard(scoped(), {
      ...identity(),
      cardKey: card.cardKey,
      choice: "confirm",
      now: NOW,
    });
    expect(result.outcome).toBe("order_requested");
    expect(
      (await isolated.db.query("SELECT id FROM orders WHERE shop_id=$1 AND draft_id=$2", [shop.shopId, shop.draftId]))
        .rowCount,
    ).toBe(1);
    expect(
      (
        await isolated.db.query("SELECT id FROM handoffs WHERE shop_id=$1 AND consultation_id=$2", [
          shop.shopId,
          shop.consultationId,
        ])
      ).rows,
    ).toHaveLength(0);
  });
  it("사장님이 한도를 넘겨 받기로 한 상담은 한도 건을 다시 열지 않는다", async () => {
    await freshRequestDraft();
    await isolated.db.query("UPDATE shops SET awaiting_payment_limit=1 WHERE id=$1", [shop.shopId]);
    const previous = newUuid();
    await isolated.db.query(
      "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked) VALUES($1,$2,$3,'inbound','customer','text',$1::uuid::text,'기존 한도 질문')",
      [previous, shop.shopId, shop.consultationId],
    );
    await isolated.db.query(
      "INSERT INTO handoffs(shop_id,consultation_id,source_message_id,reason,status,limit_decision,limit_accept_expires_at,answered_at) VALUES($1,$2,$3,'order_limit','answered','accepted',$4,$5)",
      [shop.shopId, shop.consultationId, previous, new Date(NOW.getTime() + 3600000), NOW],
    );
    const card = await prepare("order_request");
    const result = await pressConfirmCard(scoped(), {
      ...identity(),
      cardKey: card.cardKey,
      choice: "confirm",
      now: NOW,
    });
    expect(result.outcome).toBe("order_requested");
    expect(
      (await isolated.db.query("SELECT id FROM orders WHERE shop_id=$1 AND draft_id=$2", [shop.shopId, shop.draftId]))
        .rowCount,
    ).toBe(1);
    expect(
      (
        await isolated.db.query("SELECT id FROM handoffs WHERE shop_id=$1 AND consultation_id=$2 AND status='open'", [
          shop.shopId,
          shop.consultationId,
        ])
      ).rows,
    ).toHaveLength(0);
  });
  it("맞춤 주문은 기본 디자인의 결제 기다림 한도로 막지 않는다", async () => {
    await freshRequestDraft();
    await isolated.db.query("UPDATE shops SET awaiting_payment_limit=1 WHERE id=$1", [shop.shopId]);
    await isolated.db.query("UPDATE order_drafts SET order_kind='custom' WHERE id=$1", [shop.draftId]);
    await isolated.db.query("UPDATE quotes SET order_kind='custom' WHERE id=$1", [shop.quoteId]);
    const card = await prepare("order_request");
    const result = await pressConfirmCard(scoped(), {
      ...identity(),
      cardKey: card.cardKey,
      choice: "confirm",
      now: NOW,
    });
    expect(result.outcome).toBe("order_requested");
    expect(
      (await isolated.db.query("SELECT id FROM orders WHERE shop_id=$1 AND draft_id=$2", [shop.shopId, shop.draftId]))
        .rowCount,
    ).toBe(1);
    expect(
      (
        await isolated.db.query("SELECT id FROM handoffs WHERE shop_id=$1 AND consultation_id=$2", [
          shop.shopId,
          shop.consultationId,
        ])
      ).rows,
    ).toHaveLength(0);
  });
  it.each(["order_requested", "day_full", "order_limit_reached"])(
    "교체 주문 요청이 끝났으면 예전 버튼도 처음 %s 결과를 보존한다",
    async (outcome) => {
      const original = await prepare("order_request");
      await changed("order_request");
      const replacement = await press(original.cardKey, NOW);
      const execute = vi.fn(async () => ({ outcome, text: "합성 처음 업무 결과" }));
      const first = await press(replacement.card?.cardKey ?? "missing_card_key_12345", NOW, execute);
      const again = await press(original.cardKey, NOW, execute);
      expect(first.outcome).toBe(outcome);
      expect(again).toMatchObject({ outcome: "card_used", firstResult: { outcome, text: first.text } });
      expect(again.card).toBeUndefined();
      expect(execute).toHaveBeenCalledOnce();
    },
  );
  it("교체 결제가 이미 요청된 현재 상태면 입금자/새 카드를 보이거나 명령하지 않는다", async () => {
    const original = await prepare("payment_claim");
    await changed("payment_claim");
    await press(original.cardKey, NOW);
    await isolated.db.query(
      "UPDATE payment_requests SET status='claimed',claimed_at=$2,version=version+1 WHERE id=$1",
      [shop.paymentRequestId, NOW],
    );
    const execute = vi.fn(),
      result = await press(original.cardKey, NOW, execute);
    expect(result.outcome).toBe("not_allowed_now");
    expect(result.card).toBeUndefined();
    expect(result.text).toContain("이미 결제 확인을 요청했어요");
    expect(execute).not.toHaveBeenCalled();
  });
  it("교체 카드의 첫 전달 시계만 시작되면 같은 키를 지키고 실제 결제는 쓰지 않는다", async () => {
    const original = await prepare("payment_claim");
    await isolated.db.query("UPDATE payment_requests SET delivered_at=NULL,due_at=due_cap_at WHERE id=$1", [
      shop.paymentRequestId,
    ]);
    const at = new Date(NOW.getTime() + 30 * 60000),
      first = await press(original.cardKey, at);
    await isolated.db.query(
      "UPDATE payment_requests SET delivered_at=$2,due_at=$2::timestamptz+interval '12 hours' WHERE id=$1",
      [shop.paymentRequestId, at],
    );
    const before = (await isolated.db.query("SELECT * FROM payment_requests WHERE id=$1", [shop.paymentRequestId]))
      .rows;
    const execute = vi.fn(),
      retry = await press(original.cardKey, at, execute);
    expect(retry.card?.cardKey).toBe(first.card?.cardKey);
    expect(
      (
        await isolated.db.query(
          "SELECT payload->'paymentClaimBinding'->>'awaitingDelivery' AS awaiting FROM confirm_cards WHERE card_key=$1",
          [retry.card?.cardKey],
        )
      ).rows[0]?.awaiting,
    ).toBe("false");
    expect(
      (await isolated.db.query("SELECT * FROM payment_requests WHERE id=$1", [shop.paymentRequestId])).rows,
    ).toEqual(before);
    expect(execute).not.toHaveBeenCalled();
  });
  it("현재 카드 블록이 바뀐 뒤 입금자 블록에서 재시도하면 같은 키와 현재 확인·거절 블록만 보인다", async () => {
    const original = await prepare("payment_claim");
    await changed("payment_claim");
    const replacement = await press(original.cardKey, NOW);
    await issueTestBookingLink(isolated.db, shop);
    await isolated.db.query("UPDATE kakao_channels SET card_block_id='current-card-block' WHERE id=$1", [
      shop.channelId,
    ]);
    const key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1),
      execute = vi.fn();
    const response = await createApp({
      connect: () => isolated.connect(),
      services: { now: () => NOW, confirmCardCommand: execute },
      logSink: () => {},
    }).request(
      "/api/kakao/skills/card",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Siljang-Skill-Key": key },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "합성입금자",
            block: { id: "depositor" },
            user: { id: shop.userKey, type: "botUserKey" },
          },
          action: {
            id: "synthetic-depositor-input",
            params: { depositor_name: "합성입금자" },
            clientExtra: { cardKey: original.cardKey, choice: "confirm" },
          },
        }),
      },
      testEnv(),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("Siljang-Outcome")).toBe("card_used");
    const body = await response.json();
    expectSchema("SkillTemplateResponse", body);
    const buttons = (
      body as { template: { outputs: { textCard: { buttons: { blockId: string; extra: unknown }[] } }[] } }
    ).template.outputs[0]?.textCard.buttons;
    if (buttons === undefined) throw new Error("합성 결제 버튼이 없어요");
    expect(buttons[0]).toMatchObject({
      blockId: "current-card-block",
      extra: { cardKey: replacement.card?.cardKey, choice: "confirm" },
    });
    expect(buttons[2]).toMatchObject({
      blockId: "current-card-block",
      extra: { cardKey: replacement.card?.cardKey, choice: "decline" },
    });
    expect(buttons[1]?.blockId).toBe("depositor");
    expect(execute).not.toHaveBeenCalled();
  });
  it("저장 수신의 다음 대화 전달도 같은 카드 키와 현재 카드 블록을 보인다", async () => {
    const original = await prepare("payment_claim");
    await isolated.db.query("UPDATE kakao_channels SET card_block_id='current-card-block' WHERE id=$1", [
      shop.channelId,
    ]);
    const delivery = await scoped().transaction((tx) =>
      readConfirmCardDelivery(tx, { ...identity(), sourceMessageId: shop.messageId, now: NOW }),
    );
    expect(delivery.card?.cardKey).toBe(original.cardKey);
    expect(delivery.card?.blockId).toBe("current-card-block");
    expect(delivery.card?.paymentClaim?.cardBlockId).toBe("current-card-block");
  });
  it.each(["cancel", "order_request"] as const)(
    "%s 재전달은 실제 개인정보 정리가 원본을 잠근 동안 카드 행을 먼저 잠그지 않는다",
    async (kind) => {
      const original = await prepare(kind);
      await changed(kind);
      const replacement = await press(original.cardKey, NOW);
      await isolated.db.transaction(async (tx) => {
        await tx.query(
          "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='order_cancelled' WHERE order_id=$1",
          [shop.orderId, NOW],
        );
        await tx.query(
          "UPDATE orders SET status='cancelled',cancelled_at=$2,cancel_kind='no_payment',finished_at=$2,lock_version=lock_version+1 WHERE id=$1",
          [shop.orderId, NOW],
        );
      });
      function signal() {
        let done!: () => void;
        return {
          promise: new Promise<void>((resolve) => {
            done = resolve;
          }),
          resolve: () => done(),
        };
      }
      const held = signal(),
        resume = signal(),
        waiting = signal();
      let purgeTx: Queryable | undefined;
      const connections = [isolated.connect(), isolated.connect()] as const;
      const observe = (
        connection: RequestDb,
        hook: (sql: string, phase: "before" | "after", tx: Queryable) => Promise<void>,
      ): RequestDb => ({
        query: (sql, params) => connection.query(sql, params),
        transaction: (fn) =>
          connection.transaction((tx) =>
            fn({
              query: async <R>(sql: string, params?: readonly unknown[]) => {
                await hook(sql, "before", tx);
                const result = await tx.query<R>(sql, params);
                await hook(sql, "after", tx);
                return result;
              },
            }),
          ),
        abort: () => connection.abort(),
        close: () => connection.close(),
      });
      const purgeDb = observe(connections[0], async (sql, phase, tx) => {
        if (phase === "after" && sql.includes("UPDATE order_drafts SET customer_name")) {
          purgeTx = tx;
          held.resolve();
          await resume.promise;
        }
      });
      const replayDb = observe(connections[1], async (sql, phase) => {
        if (phase === "before" && /FROM (orders|order_drafts)\b/.test(sql) && sql.includes("FOR UPDATE"))
          waiting.resolve();
      });
      const settle = <T>(promise: Promise<T>) =>
        promise.then(
          (value) => ({ status: "fulfilled" as const, value }),
          (reason: unknown) => ({ status: "rejected" as const, reason }),
        );
      const later = new Date(NOW.getTime() + 31 * 86400000);
      const purge = settle(
        shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), purgeDb).transaction((tx) =>
          purgeOrder(tx, shop.orderId, later),
        ),
      );
      let replay: ReturnType<typeof settle<Awaited<ReturnType<typeof pressConfirmCard>>>> | undefined,
        lockFailure: string | undefined,
        controlFailure: unknown;
      const timeout = (promise: Promise<void>) =>
        new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error("합성 잠금 관찰 시간 초과")), 3000);
          promise.then(() => {
            clearTimeout(timer);
            resolve();
          }, reject);
        });
      try {
        await timeout(held.promise);
        replay = settle(
          pressConfirmCard(
            shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" }), replayDb),
            { ...identity(), cardKey: original.cardKey, choice: "confirm", now: later },
            vi.fn(),
          ),
        );
        await timeout(waiting.promise);
        if (purgeTx === undefined) throw new Error("정리 트랜잭션이 없어요");
        try {
          await purgeTx.query(
            "SELECT id FROM confirm_cards WHERE shop_id=$1 AND card_key=ANY($2::text[]) FOR UPDATE NOWAIT",
            [shop.shopId, [original.cardKey, replacement.card?.cardKey]],
          );
        } catch (error) {
          lockFailure = (error as { code?: string }).code ?? "unknown";
        }
      } catch (error) {
        controlFailure = error;
      } finally {
        resume.resolve();
      }
      const results = await Promise.all([purge, ...(replay === undefined ? [] : [replay])]);
      await Promise.all(connections.map((connection) => connection.close()));
      expect(controlFailure).toBeUndefined();
      expect(lockFailure).toBeUndefined();
      expect(results[0]).toEqual({ status: "fulfilled", value: 1 });
      expect(results[1]).toMatchObject({ status: "fulfilled", value: { outcome: "retry_needed" } });
      expect(
        (await isolated.db.query("SELECT payload FROM confirm_cards WHERE shop_id=$1", [shop.shopId])).rows.every(
          (row) => JSON.stringify(row.payload) === "{}",
        ),
      ).toBe(true);
    },
    15000,
  );
});
