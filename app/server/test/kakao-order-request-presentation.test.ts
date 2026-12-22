import { afterAll, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import {
  type ConfirmCardCommand,
  prepareConfirmCardInTransaction,
  pressConfirmCard,
  readConfirmCardDelivery,
  showConfirmCard,
} from "../src/confirm-card-store";
import { deliverKakaoCallback } from "../src/kakao-callback";
import { kakaoConfirmCardReply } from "../src/kakao-confirm-card";
import { deferredKakaoMessages, replyWithDeferredKakaoMessages } from "../src/kakao-deferred";
import { replyWithKakaoHandoff } from "../src/kakao-handoff";
import { kakaoMessageOutputs } from "../src/kakao-message-content";
import { kakaoReply } from "../src/kakao-reply";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { describeDb, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { prepareOrderCardSource } from "./support/order-card";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

const NOW = new Date("2026-11-25T03:00:00Z");
describeDb("SCR004의 실제 저장 카드와 응답 문구(TASK-086)", () => {
  const db = testDb();
  let shop: ShopFixture;
  beforeEach(async () => {
    shop = await createShop(db, "합성 주문 요청 표시 가게", NOW);
    await issueTestBookingLink(db, shop);
    await linkTestChannel(db, shop.channelId);
    await prepareOrderCardSource(db, shop, NOW);
  });
  afterAll(() => db.close());
  const scoped = () => shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" }), db);
  async function send(cardKey: string, blockId: string, fail = false, commandOrNow?: ConfirmCardCommand | Date) {
    const now = commandOrNow instanceof Date ? commandOrNow : NOW;
    const command = typeof commandOrNow === "function" ? commandOrNow : undefined;
    const skillKey = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    return createApp({
      services: {
        now: () => now,
        ...(command ? { confirmCardCommand: command } : {}),
        ...(fail
          ? {
              confirmCardCommand: async () => {
                throw new Error("합성 명령 실패");
              },
            }
          : {}),
      },
      logSink: () => {},
    }).request(
      "/api/kakao/skills/card",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Siljang-Skill-Key": skillKey },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: { utterance: "확인", block: { id: blockId }, user: { id: shop.userKey, type: "botUserKey" } },
          action: { id: "synthetic-card", params: {}, clientExtra: { cardKey, choice: "confirm" } },
        }),
      },
      testEnv(),
    );
  }
  it("저장하는 주문 요청 카드는 규정 동의를 명시한14자 버튼과 별도 제목을 쓴다", async () => {
    const card = await activeOrderCard();
    expect(card.title).toBe("주문 요청 확인");
    expect(card.confirmLabel).toBe("규정에 동의하고 주문 요청");
    expect([...card.confirmLabel]).toHaveLength(14);
  });
  it("없는 키는 사용자에게 정의된 권한 문구만 보인다", async () => {
    const card = await showConfirmCard(scoped(), {
      customerId: shop.customerId,
      consultationId: shop.consultationId,
      kind: "cancel",
      orderId: shop.orderId,
      now: NOW,
    });
    const response = await send("missing_card_key_12345", card.blockId);
    expect(response.headers.get("Siljang-Outcome")).toBe("card_not_yours");
    expect(await response.json()).toMatchObject({
      template: { outputs: [{ simpleText: { text: "이 버튼은 카드를 받은 분만 누를 수 있어요" } }] },
    });
  });
  it("실제 명령 실패는 쓰기를 되돌리고 정의된 다시 누르기 문구를 보인다", async () => {
    const card = await showConfirmCard(scoped(), {
      customerId: shop.customerId,
      consultationId: shop.consultationId,
      kind: "cancel",
      orderId: shop.orderId,
      now: NOW,
    });
    const response = await send(card.cardKey, card.blockId, true);
    expect(response.headers.get("Siljang-Outcome")).toBe("retry_needed");
    expect(await response.json()).toMatchObject({
      template: { outputs: [{ simpleText: { text: "다시 눌러 주세요" } }] },
    });
    expect(
      (
        await db.query("SELECT used_at FROM confirm_cards WHERE shop_id=$1 AND card_key=$2", [
          shop.shopId,
          card.cardKey,
        ])
      ).rows[0]?.used_at,
    ).toBeNull();
  });
  async function activeOrderCard(sourceMessageId?: string) {
    await db.query("UPDATE order_drafts SET status='active' WHERE shop_id=$1 AND id=$2", [shop.shopId, shop.draftId]);
    await db.query(
      "INSERT INTO rule_clauses (shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text) VALUES($1,$2,'quote_validity',2,'견적 기한 조문','기한 안','새로 계산')",
      [shop.shopId, shop.operatingRulesId],
    );
    return showConfirmCard(scoped(), {
      customerId: shop.customerId,
      consultationId: shop.consultationId,
      kind: "order_request",
      draftId: shop.draftId,
      now: NOW,
      ...(sourceMessageId ? { sourceMessageId } : {}),
    });
  }
  const cases = ["normal", "stale", "expired", "deferred-expired"] as const;
  const boundaries = [399, 400, 401];
  const variants = cases.flatMap((mode) => boundaries.map((length) => ({ mode, length })));
  it.each(variants)("SPEC-028 주문 요청 카드 길이 $length 자 ($mode)", async ({ mode, length }) => {
    const sourceMessageId = crypto.randomUUID();
    const first = await activeOrderCard(sourceMessageId);
    const notice =
      mode === "stale"
        ? "내용이 바뀌었어요. 새 카드를 확인해 주세요\n"
        : mode === "normal"
          ? ""
          : "시간이 지나 새 카드를 보내 드려요\n";
    const lettering = "Happy 🎂 Day";
    const colors = "가".repeat(30);
    const answer = "🍰".repeat(185);
    const base = first.description
      .replace("알레르기 정보 동의 안 함", `알레르기 ${answer}\n빼야 할 재료 `)
      .replace("색 분홍", `색 ${colors}`);
    const exclusions = "나".repeat(length - [...first.title, ...notice, ...base].length);
    const expected = base.replace("빼야 할 재료 ", `빼야 할 재료 ${exclusions}`);
    await db.query(
      `UPDATE order_drafts SET allergy_consent='agreed',allergy_answer=$3,colors=$4,excluded_ingredients=$5
       WHERE shop_id=$1 AND id=$2`,
      [shop.shopId, shop.draftId, answer, colors, exclusions],
    );
    if (mode === "stale") {
      await db.query("UPDATE order_drafts SET revision=revision+1 WHERE shop_id=$1 AND id=$2", [
        shop.shopId,
        shop.draftId,
      ]);
      await prepareOrderCardSource(db, shop, NOW);
    }
    const recipient = { customerId: shop.customerId, consultationId: shop.consultationId };
    const now = mode === "expired" || mode === "deferred-expired" ? new Date(NOW.getTime() + 1800000) : NOW;
    if (length === 401) {
      // 기본 디자인이고 줄일 수 있는 설명이 없는 경우에는 필수값 하나라도 자르지 않는다.
      if (mode === "normal") {
        const card = await scoped().transaction((tx) =>
          prepareConfirmCardInTransaction(tx, { ...recipient, kind: "order_request", draftId: shop.draftId, now }),
        );
        expect(card).toMatchObject({ unavailable: true, text: expect.stringContaining("대화 내용 참고") });
      } else if (mode === "deferred-expired") {
        const content = await scoped().transaction((tx) =>
          readConfirmCardDelivery(tx, { ...recipient, sourceMessageId, now }),
        );
        expect(content).toMatchObject({ text: expect.stringContaining("대화 내용 참고") });
        expect(content.card).toBeUndefined();
      } else {
        const response = await send(first.cardKey, first.blockId, false, now);
        expect(response.headers.get("Siljang-Outcome")).toBe("not_allowed_now");
        expect(await response.json()).toMatchObject({
          template: { outputs: [{ simpleText: { text: expect.stringContaining("대화 내용 참고") } }] },
        });
      }
      expect(
        (
          await db.query("SELECT used_at FROM confirm_cards WHERE shop_id=$1 AND card_key=$2", [
            shop.shopId,
            first.cardKey,
          ])
        ).rows[0]?.used_at,
      ).toBeNull();
      return;
    }
    let outputs: ReturnType<typeof kakaoMessageOutputs>;
    if (mode === "normal") {
      const card = await scoped().transaction((tx) =>
        prepareConfirmCardInTransaction(tx, { ...recipient, kind: "order_request", draftId: shop.draftId, now }),
      );
      expect(card).toHaveProperty("cardKey");
      if ("unavailable" in card) throw new Error(card.text);
      outputs = kakaoMessageOutputs([card]);
    } else if (mode === "deferred-expired") {
      const content = await scoped().transaction((tx) =>
        readConfirmCardDelivery(tx, { ...recipient, sourceMessageId, now }),
      );
      expect(content.card).toBeDefined();
      if (content.card === undefined) throw new Error(content.text);
      outputs = kakaoMessageOutputs([content.card]);
    } else {
      const response = await send(first.cardKey, first.blockId, false, now);
      expect(response.headers.get("Siljang-Outcome")).toBe(`card_${mode}`);
      const body = (await response.json()) as { template: { outputs: ReturnType<typeof kakaoMessageOutputs> } };
      outputs = body.template.outputs;
      const replay = await send(first.cardKey, first.blockId, false, now);
      expect(replay.headers.get("Siljang-Outcome")).toBe("card_used");
      expect(await replay.json()).toEqual(body);
    }
    const output = outputs.at(-1);
    expect(output).toHaveProperty("textCard");
    if (output === undefined || !("textCard" in output)) throw new Error("주문 요청 카드가 없어요");
    const { title, description, buttons } = output.textCard;
    const deadline = now === NOW ? "12:30" : "13:00";
    const expectedDescription = notice + expected.replace("12:30까지", `${deadline}까지`);
    expect([...title, ...expectedDescription]).toHaveLength(length);
    expect([...title, ...description].length).toBeLessThanOrEqual(400);
    expect(buttons[0]?.label).toBe("규정에 동의하고 주문 요청");
    expect(description).toBe(expectedDescription);
    expect(description.startsWith(notice)).toBe(true);
    for (const line of [`문구 ${lettering}`, `색 ${colors}`, `알레르기 ${answer}`, `빼야 할 재료 ${exclusions}`])
      expect(description.split("\n")).toContain(line);
    if (mode === "normal" && length === 400) {
      const expired = await send(first.cardKey, first.blockId, false, new Date(NOW.getTime() + 1800000));
      expect(expired.headers.get("Siljang-Outcome")).toBe("not_allowed_now");
      expect(await expired.json()).toMatchObject({
        template: { outputs: [{ simpleText: { text: expect.stringContaining("대화 내용 참고") } }] },
      });
      expect(
        (
          await db.query("SELECT used_at FROM confirm_cards WHERE shop_id=$1 AND card_key=$2", [
            shop.shopId,
            first.cardKey,
          ])
        ).rows[0]?.used_at,
      ).toBeNull();
    }
  });
  it("저장 카드의 실제 재조회와 콜백 경로가 규정 조문/두 법률 고지를 카드보다 먼저 전한다", async () => {
    const sourceMessageId = crypto.randomUUID();
    await activeOrderCard(sourceMessageId);
    const content = await scoped().transaction((tx) =>
      readConfirmCardDelivery(tx, {
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        sourceMessageId,
        now: NOW,
      }),
    );
    expect(content.card).toBeDefined();
    if (!content.card) throw new Error("missing fixture card");
    let sent: unknown;
    const result = await deliverKakaoCallback(
      { url: new URL("https://bot-api.kakao.com/v1/callback/synthetic-order"), deadline: NOW.getTime() + 55000 },
      [content.card],
      {
        now: () => NOW.getTime(),
        fetch: async (_, init) => {
          sent = JSON.parse(String(init.body));
          return Response.json({ status: "SUCCESS" });
        },
      },
    );
    expect(result).toBe("delivered");
    expect(sent).toMatchObject({
      template: {
        outputs: [
          { simpleText: { text: expect.stringContaining("운영규정 버전 1") } },
          { textCard: { buttons: [{ label: "규정에 동의하고 주문 요청" }, { label: "안 할래요" }] } },
        ],
      },
    });
    const serialized = JSON.stringify(sent);
    for (const expected of [
      "· 합성 제작 전 취소: 시작 전 → 수수료를 빼고 환불",
      "주문제작이라 청약철회가 제한될 수 있어요",
      "미성년자가 법정대리인의 동의 없이 한 주문은 본인이나 법정대리인이 취소할 수 있어요",
    ])
      expect(serialized).toContain(expected);
    expect(serialized).not.toContain("견적 기한 조문");
  });
  it("미전달 주문 카드를 다시 읽을 때 변경 금액의 주문 버튼을 만들지 않는다", async () => {
    const sourceMessageId = crypto.randomUUID();
    await activeOrderCard(sourceMessageId);
    await db.query(
      `INSERT INTO quotes(shop_id,draft_id,draft_revision,price_list_id,operating_rules_id,order_kind,display_kind,amount,amount_max,basis,valid_until,quoted_at)
       SELECT shop_id,draft_id,draft_revision,price_list_id,operating_rules_id,order_kind,display_kind,amount+1000,amount_max,basis,valid_until,$3
       FROM quotes WHERE shop_id=$1 AND draft_id=$2 ORDER BY quoted_at DESC LIMIT 1`,
      [shop.shopId, shop.draftId, new Date(NOW.getTime() + 1000)],
    );
    const content = await scoped().transaction((tx) =>
      readConfirmCardDelivery(tx, {
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        sourceMessageId,
        now: new Date(NOW.getTime() + 2000),
      }),
    );
    expect(content.card === undefined).toBe(true);
    expect(content.text).toContain("견적");
  });
  it("실제 만료 갱신의 API071 응답도 규정과 두 고지를 새 카드 앞에 보낸다", async () => {
    const card = await activeOrderCard();
    const answer = await pressConfirmCard(scoped(), {
      customerId: shop.customerId,
      consultationId: shop.consultationId,
      cardKey: card.cardKey,
      choice: "confirm",
      now: new Date(NOW.getTime() + 1800000),
    });
    expect(answer.outcome).toBe("card_expired");
    const body = await kakaoConfirmCardReply(
      { json: (value, status = 200, headers = {}) => Response.json(value, { status, headers }) },
      answer,
    ).json();
    expect(body).toMatchObject({
      template: {
        outputs: [
          { simpleText: { text: expect.stringContaining("운영규정 버전 1") } },
          { textCard: { description: expect.stringContaining("시간이 지나 새 카드를 보내 드려요") } },
        ],
      },
    });
  });
  it("규정 투영이 없는 옛 주문 요청 카드는 동의 버튼을 단독으로 내보내지 않는다", async () => {
    const card = await activeOrderCard();
    const legacy = Object.assign({}, card, { kind: "order_request", orderRequest: undefined });
    expect(() => kakaoMessageOutputs([legacy])).toThrow();
  });
  it("실제 주문 카드에 저장한 요약·견적 금액·기한이 보이고 전화/알레르기 원문을 카드 payload에 복제하지 않는다", async () => {
    const card = await activeOrderCard();
    for (const value of ["35,000원", "010-0000-0000", "알레르기 정보 동의 안 함", "까지 눌러 주세요"])
      expect(card.description).toContain(value);
    expect(card.description).not.toBe("주문 요청 내용을 확인해 주세요");
    const stored = (
      await db.query("SELECT payload FROM confirm_cards WHERE shop_id=$1 AND card_key=$2", [shop.shopId, card.cardKey])
    ).rows;
    expect(JSON.stringify(stored)).not.toContain("010-0000-0000");
  });
  it("SPEC-028 #6: 카드를 보여 주기만 하면 주문 요청은 추가되지 않는다", async () => {
    const count = async () =>
      (await db.query("SELECT count(*)::int AS total FROM orders WHERE shop_id=$1", [shop.shopId])).rows[0]?.total;
    const before = await count();
    await activeOrderCard();
    expect(await count()).toBe(before);
  });
  it("SPEC-028 #3: 채널 친구가 아니어도 모의 주문 명령까지 버튼을 처리한다", async () => {
    await db.query("UPDATE customers SET channel_friend=false WHERE shop_id=$1 AND id=$2", [
      shop.shopId,
      shop.customerId,
    ]);
    const card = await activeOrderCard();
    expect(JSON.stringify(kakaoMessageOutputs([card]))).toContain(
      "채널을 추가하면 결제 안내와 사장님 답을 바로 받아요",
    );
    let called = false;
    const result = await pressConfirmCard(
      scoped(),
      {
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        cardKey: card.cardKey,
        choice: "confirm",
        now: NOW,
      },
      async () => {
        called = true;
        return { outcome: "order_requested", text: "주문을 요청했어요" };
      },
    );
    expect(called).toBe(true);
    expect(result.outcome).toBe("order_requested");
  });
  it("친구가 아닌 손님의 실제 HTTP 버튼은 명령 연결 전 재시도를 안내하고 주문을 남기지 않는다", async () => {
    await db.query("UPDATE customers SET channel_friend=false WHERE shop_id=$1 AND id=$2", [
      shop.shopId,
      shop.customerId,
    ]);
    const card = await activeOrderCard();
    const count = async () =>
      (await db.query("SELECT count(*)::int AS total FROM orders WHERE shop_id=$1", [shop.shopId])).rows[0]?.total;
    const before = await count();
    const response = await send(card.cardKey, card.blockId);
    expect(response.status).toBe(200);
    expect(response.headers.get("Siljang-Outcome")).toBe("retry_needed");
    expect(await response.json()).toMatchObject({
      template: { outputs: [{ simpleText: { text: "다시 눌러 주세요" } }] },
    });
    expect(await count()).toBe(before);
  });
  it("친구가 아닌 손님의 HTTP 버튼은 모의 주문 명령을 한 번 호출한다", async () => {
    await db.query("UPDATE customers SET channel_friend=false WHERE shop_id=$1 AND id=$2", [
      shop.shopId,
      shop.customerId,
    ]);
    const card = await activeOrderCard();
    const command = vi.fn<ConfirmCardCommand>(async () => ({ outcome: "order_requested", text: "주문을 요청했어요" }));
    const response = await send(card.cardKey, card.blockId, false, command);
    expect(response.status).toBe(200);
    expect(response.headers.get("Siljang-Outcome")).toBe("order_requested");
    expect(await response.json()).toMatchObject({
      template: { outputs: [{ simpleText: { text: "주문을 요청했어요" } }] },
    });
    expect(command).toHaveBeenCalledOnce();
    expect(command.mock.calls[0]?.[1]).toMatchObject({
      kind: "order_request",
      customerId: shop.customerId,
      consultationId: shop.consultationId,
      draftId: shop.draftId,
    });
  });
  it("저장된 범위 견적과 원문을 콜백 카드에 표시하고 주문을 만들지 않는다", async () => {
    await db.query(
      "UPDATE order_drafts SET pickup_day='2026-11-20',pickup_time='15:00',lettering='Happy Birthday 지우',colors='분홍',order_kind='custom',design_notes=$3 WHERE shop_id=$1 AND id=$2",
      [shop.shopId, shop.draftId, "가".repeat(400)],
    );
    await db.query(
      "UPDATE quotes SET order_kind='custom',display_kind='range',amount=50000,amount_max=70000 WHERE shop_id=$1 AND id=$2",
      [shop.shopId, shop.quoteId],
    );
    const count = async () =>
      (await db.query("SELECT count(*)::int AS total FROM orders WHERE shop_id=$1", [shop.shopId])).rows[0]?.total;
    const before = await count();
    const sourceMessageId = crypto.randomUUID();
    await activeOrderCard(sourceMessageId);
    const content = await scoped().transaction((tx) =>
      readConfirmCardDelivery(tx, {
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        sourceMessageId,
        now: NOW,
      }),
    );
    if (!content.card) throw new Error("missing card");
    let sent: unknown;
    expect(
      await deliverKakaoCallback(
        { url: new URL("https://bot-api.kakao.com/v1/callback/synthetic-order"), deadline: NOW.getTime() + 55000 },
        [content.card],
        {
          now: () => NOW.getTime(),
          fetch: async (_, init) => {
            sent = JSON.parse(String(init.body));
            return Response.json({ status: "SUCCESS" });
          },
        },
      ),
    ).toBe("delivered");
    const outputs = (sent as { template: { outputs: { textCard?: { description: string } }[] } }).template.outputs;
    const description = outputs.at(-1)?.textCard?.description;
    for (const value of [
      "2026-11-20 15:00",
      "Happy Birthday 지우",
      "분홍",
      "50,000~70,000원",
      "디자인 설명은 대화 내용 참고",
      "사장님이 보고 금액을 정해 수락한 뒤 결제 안내가 가요",
    ])
      expect(description).toContain(value);
    expect(await count()).toBe(before);
  });
  it("요약 필수 항목이 없으면 유효 견적/규정만으로 동의 버튼을 만들지 않는다", async () => {
    await activeOrderCard();
    await db.query("DELETE FROM confirm_cards WHERE shop_id=$1", [shop.shopId]);
    await db.query("UPDATE order_drafts SET customer_name=NULL WHERE shop_id=$1 AND id=$2", [
      shop.shopId,
      shop.draftId,
    ]);
    await expect(
      showConfirmCard(scoped(), {
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        kind: "order_request",
        draftId: shop.draftId,
        now: NOW,
      }),
    ).rejects.toThrow();
  });
  it("견적이 만료된 버튼에는 반복 클릭 대신 채널에서 견적을 다시 확인할 방법을 안내한다", async () => {
    const card = await activeOrderCard();
    const answer = await pressConfirmCard(scoped(), {
      customerId: shop.customerId,
      consultationId: shop.consultationId,
      cardKey: card.cardKey,
      choice: "confirm",
      now: new Date(NOW.getTime() + 73 * 3600000),
    });
    expect(answer.outcome).toBe("not_allowed_now");
    expect(answer.text).toContain("견적");
    expect(answer.text).toContain("채널 대화");
    expect(answer.card).toBeUndefined();
  });
  it("견적과 규정이 준비되지 않은 초안에는 동의 카드를 저장하지 않는다", async () => {
    const draft = (
      await db.query<{ id: string }>("INSERT INTO order_drafts(shop_id,consultation_id) VALUES($1,$2) RETURNING id", [
        shop.shopId,
        shop.consultationId,
      ])
    ).rows[0];
    await expect(
      showConfirmCard(scoped(), {
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        kind: "order_request",
        draftId: draft?.id ?? "",
        now: NOW,
      }),
    ).rejects.toThrow();
    expect((await db.query("SELECT 1 FROM confirm_cards WHERE shop_id=$1", [shop.shopId])).rowCount).toBe(0);
  });
  it("규정 두 글과 카드 세 칸을 다음 대화에서 통째로 전달한 뒤에만 전함으로 남긴다", async () => {
    const sourceMessageId = crypto.randomUUID();
    await activeOrderCard(sourceMessageId);
    for (let i = 0; i < 5; i++)
      await db.query(
        "INSERT INTO rule_clauses (shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text) VALUES($1,$2,'custom',$3,$4,$5,$6)",
        [shop.shopId, shop.operatingRulesId, i + 3, `합성 조문${i}`, "조건".repeat(70), "효과".repeat(70)],
      );
    // 서버가 저장한 카드의 원본 규정 문맥도 갱신해 긴 규정 버전의 전달 자료를 만든다.
    await db.query("DELETE FROM confirm_cards WHERE shop_id=$1", [shop.shopId]);
    await showConfirmCard(scoped(), {
      customerId: shop.customerId,
      consultationId: shop.consultationId,
      kind: "order_request",
      draftId: shop.draftId,
      sourceMessageId,
      now: NOW,
    });
    await db.query(
      "UPDATE consultations SET ai_disclosed_at=$3,ai_disclosed_policy_version=1 WHERE shop_id=$1 AND id=$2",
      [shop.shopId, shop.consultationId, NOW],
    );
    const pending = (
      await db.query<{ id: string }>(
        "INSERT INTO messages(shop_id,consultation_id,direction,author,kind,body_masked,delivery,trace_id,created_at) VALUES($1,$2,'outbound','system','card','주문 요청 확인','deferred',$3,$4) RETURNING id",
        [shop.shopId, shop.consultationId, sourceMessageId, NOW],
      )
    ).rows[0];
    // 사진 수신처럼 현재 결과 한 칸을 반드시 남기는 호출은 이 세 칸 묶음을 소비하지 않는다.
    const held = await scoped().transaction((tx) => deferredKakaoMessages(tx, shop.customerId, { now: NOW }));
    expect(held).toHaveLength(0);
    const response = await replyWithDeferredKakaoMessages(scoped(), shop.customerId, NOW, (previous) =>
      kakaoReply(
        { json: (value, status = 200, headers = {}) => Response.json(value, { status, headers }) },
        "ai_unavailable",
        { previous },
      ),
    );
    const body = (await response.json()) as {
      template: { outputs: { simpleText?: { text: string }; textCard?: unknown }[] };
    };
    expect(body.template.outputs).toHaveLength(3);
    expect(body.template.outputs[0]).toHaveProperty("simpleText");
    expect(body.template.outputs[1]?.simpleText?.text).toContain("미성년자가");
    expect(body.template.outputs[2]).toHaveProperty("textCard");
    expect(
      (await db.query("SELECT delivery,sent_at FROM messages WHERE shop_id=$1 AND id=$2", [shop.shopId, pending?.id]))
        .rows[0],
    ).toMatchObject({ delivery: "delivered_later", sent_at: NOW });
    await db.query("UPDATE messages SET delivery='deferred',sent_at=NULL WHERE shop_id=$1 AND id=$2", [
      shop.shopId,
      pending?.id,
    ]);
    const inbound = (
      await db.query<{ id: string }>(
        "INSERT INTO messages(shop_id,consultation_id,direction,author,kind,body_masked,created_at,kakao_message_id) VALUES($1,$2,'inbound','customer','text','합성 후속 질문',$3,'synthetic-'||gen_random_uuid()::text) RETURNING id",
        [shop.shopId, shop.consultationId, NOW],
      )
    ).rows[0];
    const handed = await replyWithKakaoHandoff(
      scoped(),
      {
        kind: "received",
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        messageId: inbound?.id ?? "",
        limit: "ok",
      },
      NOW,
      (previous) =>
        kakaoReply(
          { json: (value, status = 200, headers = {}) => Response.json(value, { status, headers }) },
          "ai_unavailable",
          { previous },
        ),
    );
    const handedBody = (await handed.json()) as { template: { outputs: unknown[] } };
    expect(handedBody.template.outputs).toHaveLength(3);
    expect(handedBody.template.outputs[2]).toHaveProperty("textCard");
    expect(
      (
        await db.query(
          "SELECT 1 FROM messages WHERE shop_id=$1 AND consultation_id=$2 AND author='system' AND kind='text' AND delivery='deferred' AND sent_at IS NULL",
          [shop.shopId, shop.consultationId],
        )
      ).rowCount,
    ).toBe(1);
  });
});
