import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { pressConfirmCard, readConfirmCardDelivery, showConfirmCard } from "../src/confirm-card-store";
import { kakaoConfirmCardReply } from "../src/kakao-confirm-card";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { describeDb, newUuid } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, linkTestChannel, type ShopFixture } from "./support/shops";

const NOW = new Date("2026-11-24T00:00:00Z");
describeDb("취소 카드 원본, 갱신과 재사용", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture;
  beforeAll(async () => {
    isolated = await isolatedTestDb();
  }, 30000);
  beforeEach(async () => {
    shop = await createShop(isolated.db, "합성 취소 카드 가게");
    await linkTestChannel(isolated.db, shop.channelId);
  });
  afterAll(async () => {
    await isolated?.close();
  });
  const db = () => shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "cancel" }), isolated.db);
  const identity = () => ({ customerId: shop.customerId, consultationId: shop.consultationId });
  const show = () =>
    showConfirmCard(db(), {
      ...identity(),
      kind: "cancel",
      orderId: shop.orderId,
      now: NOW,
      sourceMessageId: shop.messageId,
    });
  const render = async (answer: Awaited<ReturnType<typeof pressConfirmCard>>) =>
    await kakaoConfirmCardReply(
      { json: (body, status = 200, headers = {}) => Response.json(body, { status, headers }) },
      answer,
    ).json();
  it("환불 금액이 버전 변경 없이 달라지면 명령을 실행하지 않고 새 카드를 보낸다", async () => {
    const card = await show(),
      execute = vi.fn();
    await isolated.db.query(
      "UPDATE payment_requests SET status='mismatch',mismatch_amount=31000,mismatch_at=now(),arrived_amount=31000,arrived_at=now() WHERE id=$1",
      [shop.paymentRequestId],
    );
    const answer = await pressConfirmCard(
      db(),
      { ...identity(), cardKey: card.cardKey, choice: "confirm", now: new Date(NOW.getTime() + 1000) },
      execute,
    );
    expect(answer.outcome).toBe("card_stale");
    expect(execute).not.toHaveBeenCalled();
    expect(answer.card?.cancel?.refund?.amount).toBe(31000);
    const body = JSON.stringify(await render(answer));
    expect(body).toContain("내용이 바뀌었어요. 새 카드를 확인해 주세요");
    expect(body).toContain("31,000원");
  });
  it("한도 초과 취소 버튼은 not_allowed_now 형식으로 가게 문의를 안내한다", async () => {
    const card = await show(),
      nextId = newUuid(),
      execute = vi.fn();
    await isolated.db.query(
      "UPDATE payment_requests SET amount=10000000,status='closed',closed_at=$2,close_reason='superseded',arrived_amount=100000000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, NOW],
    );
    await isolated.db.query(
      `INSERT INTO payment_requests(id,shop_id,order_id,kind,event_key,status,amount,payment_account_id,issued_at,due_at,due_cap_at,paid_at,arrived_amount,arrived_at)
       VALUES($1,$2,$3,'reissue',$4,'paid',10000000,$5,$6,$6::timestamptz+interval '1 hour',$6::timestamptz+interval '1 hour',$6,10000000,$6)`,
      [nextId, shop.shopId, shop.orderId, `pay:${nextId}:reissue`, shop.paymentAccountId, NOW],
    );
    const answer = await pressConfirmCard(
      db(),
      { ...identity(), cardKey: card.cardKey, choice: "confirm", now: NOW },
      execute,
    );
    expect(answer.outcome).toBe("not_allowed_now");
    expect(JSON.stringify(await render(answer))).toContain(
      "지금은 할 수 없어요: 금액이 커서 자동 계산할 수 없어요. 가게에 문의해 주세요",
    );
    expect(execute).not.toHaveBeenCalled();
  });
  it.each(["expired", "stale", "unavailable", "replaced"])(
    "%s 취소 카드의 거절은 추가 기록 없이 끝낸다",
    async (state) => {
      const card = await show(),
        execute = vi.fn();
      if (state === "stale" || state === "replaced") {
        await isolated.db.query(
          "UPDATE payment_requests SET status='mismatch',mismatch_amount=31000,mismatch_at=now(),arrived_amount=31000,arrived_at=now() WHERE id=$1",
          [shop.paymentRequestId],
        );
      }
      if (state === "unavailable")
        await isolated.db.query(
          "UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=$2 WHERE id=$1",
          [shop.orderId, NOW],
        );
      if (state === "replaced")
        await pressConfirmCard(db(), { ...identity(), cardKey: card.cardKey, choice: "confirm", now: NOW }, execute);
      const before = (
        await isolated.db.query("SELECT id, used_at, payload FROM confirm_cards WHERE shop_id=$1 ORDER BY id", [
          shop.shopId,
        ])
      ).rows;
      const answer = await pressConfirmCard(
        db(),
        {
          ...identity(),
          cardKey: card.cardKey,
          choice: "decline",
          now: new Date(NOW.getTime() + (state === "expired" ? 1800000 : 1000)),
        },
        execute,
      );
      expect(answer.outcome).toBe("declined");
      expect(execute).not.toHaveBeenCalled();
      expect(JSON.stringify(await render(answer))).toContain("알겠어요");
      expect(
        (
          await isolated.db.query("SELECT id, used_at, payload FROM confirm_cards WHERE shop_id=$1 ORDER BY id", [
            shop.shopId,
          ])
        ).rows,
      ).toEqual(before);
    },
  );
  it("같은 카드를 다시 누르면 첫 결과만 표시한다", async () => {
    const card = await show(),
      execute = vi.fn(async () => ({ outcome: "order_cancelled", text: "주문을 취소했어요" }));
    const input = { ...identity(), cardKey: card.cardKey, choice: "confirm" as const, now: NOW };
    const first = await pressConfirmCard(db(), input, execute),
      again = await pressConfirmCard(db(), input, execute);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(again.outcome).toBe("card_used");
    expect(await render(again)).toEqual(await render(first));
    const declinedAfterUse = await pressConfirmCard(db(), { ...input, choice: "decline" }, execute);
    expect(declinedAfterUse.outcome).toBe("card_used");
    expect(await render(declinedAfterUse)).toEqual(await render(first));
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it("수신 메시지 재전달에서도 환불 변경에 따른 새 카드 상태를 보존한다", async () => {
    await show();
    await isolated.db.query(
      "UPDATE payment_requests SET status='mismatch',mismatch_amount=31000,mismatch_at=now(),arrived_amount=31000,arrived_at=now() WHERE id=$1",
      [shop.paymentRequestId],
    );
    const delivery = await db().transaction((tx) =>
      readConfirmCardDelivery(tx, {
        ...identity(),
        sourceMessageId: shop.messageId,
        now: new Date(NOW.getTime() + 1000),
      }),
    );
    expect(delivery.card?.cancelState).toBe("stale");
    expect(delivery.card?.cancel?.refund?.amount).toBe(31000);
  });
  it.each([
    "allergy_saved",
    "allergy_declined",
    "orderer_saved",
    "order_requested",
    "payment_claimed",
    "amount_confirmed",
    "amount_declined",
    "change_requested",
    "issue_reported",
    "photo_consent_saved",
    "consent_withdrawn",
    "input_invalid",
    "day_full",
    "order_limit_reached",
    "block_verified",
    "channel_linked",
  ])("다른 카드의 결과 %s는 취소 결과로 확정하지 않는다", async (outcome) => {
    const card = await show();
    await expect(
      pressConfirmCard(db(), { ...identity(), cardKey: card.cardKey, choice: "confirm", now: NOW }, async () => ({
        outcome,
        text: "다른 카드의 결과",
      })),
    ).rejects.toThrow("invalid card command result");
    expect(
      (await isolated.db.query("SELECT used_at FROM confirm_cards WHERE card_key=$1", [card.cardKey])).rows[0]?.used_at,
    ).toBeNull();
  });
});
