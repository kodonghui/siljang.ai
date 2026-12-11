import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { readAiConversation } from "../src/ai-conversation";
import { createApp } from "../src/app";
import { pgConnector, type Queryable } from "../src/db";
import type { KakaoCallbackQueue } from "../src/kakao-callback-store";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { myOrderIntent } from "../src/my-orders";
import { purgeOrder } from "../src/purge-order";
import { createServices } from "../src/services";
import { readSettings, Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { expectSchema } from "./support/contract";
import { collectLogs, describeDb, newUuid, TEST_DATABASE_URL, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { newFieldKey } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

const NOW = new Date("2026-11-16T10:00:00+09:00");
describeDb("TASK-105 SPEC-040 서버 내 주문", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture;
  const env = testEnv({ FIELD_KEY_CURRENT: "1", FIELD_KEY_V1: newFieldKey() });
  let runtimeUrl: string;
  const role = `myorders105_${newUuid().replaceAll("-", "")}`;
  const enqueue = vi.fn<KakaoCallbackQueue["send"]>(async () => {});
  const logs = collectLogs();
  const orderQueries: { sql: string; params: readonly unknown[] | undefined }[] = [];
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await isolated.db.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await isolated.db.query(
      readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
        ':"runtime_role"',
        `"${role}"`,
      ),
    );
    const url = new URL(TEST_DATABASE_URL);
    url.pathname = "/" + (await isolated.db.query<{ name: string }>("SELECT current_database() AS name")).rows[0]?.name;
    url.username = role;
    url.password = "";
    runtimeUrl = url.toString();
  }, 30000);
  beforeEach(async () => {
    enqueue.mockClear();
    logs.lines.length = 0;
    orderQueries.length = 0;
    shop = await createShop(isolated.db, "합성 내 주문");
    await issueTestBookingLink(isolated.db, shop);
    await linkTestChannel(isolated.db, shop.channelId);
    await isolated.db.query("UPDATE orders SET order_no='K7Q3M9' WHERE id=$1", [shop.orderId]);
  });
  afterAll(async () => {
    await isolated?.close();
    const admin = testDb();
    try {
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
    } finally {
      await admin.close();
    }
  });
  async function send(utterance: string, user = shop.userKey, friend = true, at = NOW) {
    const key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    const response = await createApp({
      connect: () => {
        const conn = pgConnector(new Secret(runtimeUrl));
        const wrap =
          (target: Queryable): Queryable["query"] =>
          async <R>(sql: string, params?: readonly unknown[]) => {
            if (/\borders\b/u.test(sql)) orderQueries.push({ sql, params });
            return target.query<R>(sql, params);
          };
        return {
          query: wrap(conn),
          transaction: (work) => conn.transaction((tx) => work({ query: wrap(tx) })),
          abort: conn.abort.bind(conn),
          close: conn.close.bind(conn),
        };
      },
      services: { now: () => at, kakaoCallbackQueue: { send: enqueue } },
      logSink: logs.sink,
    }).request(
      "/api/kakao/skills/message",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Siljang-Skill-Key": key },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance,
            block: { id: "input" },
            user: { id: user, type: "botUserKey", properties: { isFriend: friend } },
            callbackUrl: "https://bot-api.kakao.com/v1/callback/synthetic",
          },
          action: { id: "message", params: {} },
        }),
      },
      env,
    );
    expect(response.status).toBe(200);
    const body = await response.json();
    expectSchema("SkillResponse", body);
    return { outcome: response.headers.get("Siljang-Outcome"), body };
  }
  it.each([
    "주문 변경할게요 2호로 해주세요",
    "제 주문은 1호 생크림이에요",
    "제가 한 주문 문구를 축하해로 바꿔주세요",
    "주문 확인 부탁드려요 1호로요",
    "20261220 픽업 주문하고 싶어요",
    "HAPPY2026 문구로 주문할게요",
    "LETTER 케이크 주문",
    "친구가 사준 케이크가 예뻐서 저도 주문하고 싶어요",
    "선물로 받은 케이크가 예뻐서요 같은 걸로 주문할게요",
    "남자친구 선물인데 색깔이 사진과 다르게 나올 수도 있나요?",
    "지인 선물용인데 크기가 달라도 되나요",
    "받은 사진이랑 색상이 다르면 어떡해요",
    "20261220",
    "LETTER",
    "LETTER 알려줘",
    "내 주문이",
    "주문을 취소해 주세요",
    "K7Q3M9 주문 취소해 주세요",
    "K7Q3M9 주문 변경해 주세요",
    "K7Q3M9 주문 신고할게요",
    "선물 받은 K7Q3M9 케이크가 상했어요",
  ])("초안과 일반 상담은 기존 모델 예약 경로를 유지한다: %s", async (text) => {
    const response = await send(text, newUuid());
    expect({ intent: myOrderIntent(text), outcome: response.outcome }).toEqual({
      intent: null,
      outcome: "callback_pending",
    });
    expect(enqueue).toHaveBeenCalledOnce();
  });
  it("다른 손님·없는 주문·다른 가게 번호는 같은 고정 응답과 기록, 인계·AI 0건 (#1)", async () => {
    const other = await createShop(isolated.db, "다른 합성 가게");
    await isolated.db.query("UPDATE orders SET order_no='OTHER007' WHERE id=$1", [other.orderId]);
    const user = newUuid();
    const results = [];
    const lookups = [];
    for (const number of ["K7Q3M9", "ZZZZZZZZ", "OTHER007"]) {
      orderQueries.length = 0;
      results.push(await send(`${number} 내 주문`, user));
      lookups.push([...orderQueries]);
      expect(orderQueries.some((q) => q.sql.includes("FROM orders WHERE shop_id=$1 AND customer_id=$2"))).toBe(true);
      expect(orderQueries.some((q) => q.params?.includes(number))).toBe(false);
    }
    expect(lookups[0]).toEqual(lookups[1]);
    expect(lookups[1]).toEqual(lookups[2]);
    expect(results[0]).toEqual(results[1]);
    expect(results[1]).toEqual(results[2]);
    expect(results[0]).toMatchObject({
      outcome: "answered",
      body: { template: { outputs: [{ simpleText: { text: "찾을 수 없는 주문이에요" } }] } },
    });
    expect(enqueue).not.toHaveBeenCalled();
    expect((await isolated.db.query("SELECT id FROM handoffs WHERE shop_id=$1", [shop.shopId])).rowCount).toBe(0);
    const records = await isolated.db.query<{ body_masked: string }>(
      "SELECT m.body_masked FROM messages m JOIN consultations c ON c.id=m.consultation_id JOIN customers u ON u.id=c.customer_id WHERE m.shop_id=$1 AND u.kakao_user_key=$2 AND m.direction='inbound' AND m.body_masked IS NOT NULL",
      [shop.shopId, user],
    );
    expect(new Set(records.rows.map((r) => r.body_masked)).size).toBe(1);
    for (const number of ["K7Q3M9", "ZZZZZZZZ", "OTHER007"])
      expect(JSON.stringify([records.rows, logs.lines])).not.toContain(number);
  });
  it("주문 없는 손님과 요청 키 반복은 기존 빈 응답 계약을 따른다", async () => {
    const user = newUuid();
    const first = await send("내 주문", user);
    expect(first).toMatchObject({
      outcome: "answered",
      body: { template: { outputs: [{ simpleText: { text: "이 대화로 요청한 주문이 없어요" } }] } },
    });
    const duplicate = await send("내 주문", user);
    expect(duplicate).toMatchObject({ outcome: "duplicate", body: { template: { outputs: [] } } });
    expect(enqueue).not.toHaveBeenCalled();
  });
  it("실제로 보관 처리한 본인 주문은 목록에도 카드에도 없고 사장님께 인계 (#3)", async () => {
    const finished = new Date(NOW.getTime() - 40 * 86400000);
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='order_cancelled' WHERE order_id=$1",
        [shop.orderId, finished],
      );
      await tx.query(
        "UPDATE orders SET status='cancelled',cancelled_at=$2,cancel_kind='no_payment',finished_at=$2,lock_version=lock_version+1 WHERE id=$1",
        [shop.orderId, finished],
      );
    });
    const scoped = shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), isolated.db);
    expect(await scoped.transaction((tx) => purgeOrder(tx, shop.orderId, NOW))).toBe(1);
    const result = await send("내 주문 보여 주세요");
    expect(result.outcome).toBe("handed_over");
    expect(JSON.stringify(result.body)).not.toContain("K7Q3M9");
    const outsider = await send("K7Q3M9 내 주문", newUuid());
    expect(outsider.outcome).toBe("answered");
    expect(JSON.stringify(outsider.body)).toContain("찾을 수 없는 주문");
    expect(enqueue).not.toHaveBeenCalled();
  });
  it("여러 주문은 번호를 선택하게 하고 새로운 수신의 사용자 범위를 다시 검사한다", async () => {
    const next = { draft: newUuid(), quote: newUuid(), order: newUuid() };
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "INSERT INTO order_drafts SELECT (jsonb_populate_record(NULL::order_drafts,to_jsonb(d)||jsonb_build_object('id',$2::uuid))).* FROM order_drafts d WHERE d.id=$1",
        [shop.draftId, next.draft],
      );
      await tx.query(
        "INSERT INTO quotes SELECT (jsonb_populate_record(NULL::quotes,to_jsonb(q)||jsonb_build_object('id',$2::uuid,'draft_id',$3::uuid))).* FROM quotes q WHERE q.id=$1",
        [shop.quoteId, next.quote, next.draft],
      );
      await tx.query(
        "INSERT INTO orders SELECT (jsonb_populate_record(NULL::orders,to_jsonb(o)||jsonb_build_object('id',$2::uuid,'draft_id',$3::uuid,'order_no','12345678'))).* FROM orders o WHERE o.id=$1",
        [shop.orderId, next.order, next.draft],
      );
      await tx.query(
        "INSERT INTO order_details SELECT (jsonb_populate_record(NULL::order_details,to_jsonb(d)||jsonb_build_object('id',gen_random_uuid(),'order_id',$2::uuid,'quote_id',$3::uuid))).* FROM order_details d WHERE d.order_id=$1",
        [shop.orderId, next.order, next.quote],
      );
    });
    const selection = await send("내 주문");
    expect(selection.outcome).toBe("card_shown");
    expect(selection.body).toMatchObject({
      template: {
        quickReplies: expect.arrayContaining([
          expect.objectContaining({ messageText: "주문번호 12345678 내 주문" }),
          expect.objectContaining({ messageText: "K7Q3M9 내 주문" }),
        ]),
      },
    });
    expect(JSON.stringify(selection.body)).not.toContain(next.order);
    const picked = await send("주문번호 12345678 내 주문");
    expect(JSON.stringify(picked.body)).toContain("내 주문 · 12345678");
    expect(JSON.stringify(picked.body)).not.toContain("K7Q3M9");
    const outsider = await send("주문번호 12345678 내 주문", newUuid());
    expect(outsider.outcome).toBe("answered");
    expect(JSON.stringify(outsider.body)).toContain("찾을 수 없는 주문");
    expect(enqueue).not.toHaveBeenCalled();
  });
  it("본인 주문 카드는 저장된 내용·결제·환불·변경 마감만 쓰고 미구현 명령 버튼은 없음 (#4)", async () => {
    const paid = new Date("2026-11-12T00:00:00Z");
    const sent = new Date("2026-11-15T00:00:00Z");
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE order_details SET amount=36000,customer_name='비공개합성주문자',customer_phone='010-5555-9999',allergy_consent='agreed',allergy_answer='비공개합성알레르기',lettering='생일 축하' WHERE order_id=$1",
        [shop.orderId],
      );
      await tx.query(
        "UPDATE payment_requests SET amount=36000,status='paid',paid_at=$2,arrived_at=$2,arrived_amount=36000 WHERE id=$1",
        [shop.paymentRequestId, paid],
      );
      const payment = await tx.query<{ id: string }>(
        "INSERT INTO payments(shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,36000,$4) RETURNING id",
        [shop.shopId, shop.orderId, shop.paymentRequestId, paid],
      );
      await tx.query(
        "UPDATE orders SET amount=36000,status='cancelled',confirmed_at=$2,confirmed_payment_id=$3,cancelled_at=$4,cancel_kind='customer',lock_version=lock_version+1 WHERE id=$1",
        [shop.orderId, paid, payment.rows[0]?.id, sent],
      );
      await tx.query(
        "INSERT INTO refunds(shop_id,order_id,cancelled_order_id,cause,event_key,decision,amount,calculated_amount,calc_basis,method,decided_at,sent_at) VALUES($1,$2,$2,'customer_cancel','synthetic-refund','partial',31000,31000,'{}','bank_transfer',$3,$3)",
        [shop.shopId, shop.orderId, sent],
      );
    });
    const result = await send("내 주문 보여 주세요");
    const body = JSON.stringify(result.body);
    expect(result.outcome).toBe("card_shown");
    for (const fact of [
      "K7Q3M9",
      "취소됨",
      "1호",
      "생크림",
      "생일 축하",
      "36,000원 · 결제 확인 11월 12일",
      "환불 31,000원 · 11월 15일 보냄",
      "변경 마감",
      "지금 취소하면 환불 5,000원",
    ])
      expect(body).toContain(fact);
    for (const secret of [
      "비공개합성주문자",
      "010-5555-9999",
      "비공개합성알레르기",
      "바꾸고 싶어요",
      "취소할래요",
      "문제가 있어요",
    ])
      expect(body).not.toContain(secret);
    expect(enqueue).not.toHaveBeenCalled();
    // 이후 일반 상담에서 이전 내 주문 조회의 실제 카드나 개인정보를 모델 문맥으로 읽지 않는다.
    const following = await send("일반 상담 문의", shop.userKey, true, new Date(NOW.getTime() + 3000));
    expect(following.outcome).toBe("callback_pending");
    const source = enqueue.mock.calls[0]?.[0];
    expect(source).toBeDefined();
    if (!source) throw new Error("합성 콜백 없음");
    const scoped = shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" }), isolated.db);
    const context = await readAiConversation(
      scoped,
      { messageId: source.messageId, consultationId: shop.consultationId, customerId: shop.customerId },
      createServices(env, readSettings(env)),
    );
    for (const privateValue of [
      "K7Q3M9",
      "비공개합성주문자",
      "010-5555-9999",
      "비공개합성알레르기",
      "생일 축하",
      "36,000원",
      "31,000원",
    ]) {
      expect(JSON.stringify(context)).not.toContain(privateValue);
      expect(JSON.stringify(logs.lines)).not.toContain(privateValue);
    }
  });
});

it.each([
  "취소할 때 환불 규정 알려 주세요.",
  "chocolate 케이크 주문할게요",
  "선물 받는 사람을 위한 새 케이크 주문",
  "가게 연락처 알려주세요",
])("일반 상담 문형은 내 주문으로 가로채지 않는다: %s", (text) => {
  expect(myOrderIntent(text)).toBeNull();
});
it.each([
  "내 주문",
  "K7Q3M9",
  "주문번호 abc123",
  "K7Q3M9 알려주세요",
  "내 주문 보여줘",
  "주문 내역 조회",
  "주문번호 K7Q3M9 상태 알려줘",
  "주문번호 12345678",
  "K7Q3M9 내 주문",
  "주문번호 12345678 내 주문",
])("내 주문 문의를 서버에서 처리한다: %s", (text) => {
  expect(myOrderIntent(text)).not.toBeNull();
});
