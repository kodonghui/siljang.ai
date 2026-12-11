import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { sealAccountNumber } from "../src/account-number";
import { createApp } from "../src/app";
import { prepareConfirmCardInTransaction } from "../src/confirm-card-store";
import { pgConnector } from "../src/db";
import { eventKeys } from "../src/event-keys";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { readPaymentClaimSource } from "../src/payment-claim-presentation";
import { expirePaymentInTransaction } from "../src/payment-overdue";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { expectSchema } from "./support/contract";
import { describeDb, newUuid, TEST_DATABASE_URL, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

const NOW = new Date("2026-11-17T01:00:00Z");
const CAP = new Date("2026-11-18T09:00:00Z");
const ACCOUNT = "123456789012";
const LINK = "https://pay.example/amount";
describeDb("TASK-103 새 금액 확인", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>,
    shop: ShopFixture,
    noticeId: string,
    key: string,
    clock: Date,
    roleUrl: string;
  const role = `amount103_${newUuid().replaceAll("-", "")}`;
  const { fc, keys } = singleKeyCrypto();
  const logs: string[] = [];
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await isolated.db.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await isolated.db.query(
      readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
        ':"runtime_role"',
        `"${role}"`,
      ),
    );
    const info = (await isolated.db.query<{ name: string }>("SELECT current_database() AS name")).rows[0];
    const url = new URL(TEST_DATABASE_URL);
    url.pathname = `/${info?.name}`;
    url.username = role;
    url.password = "";
    roleUrl = url.toString();
  }, 30000);
  afterAll(async () => {
    await isolated?.close();
    const admin = testDb();
    await admin.query(`DROP ROLE IF EXISTS "${role}"`).finally(() => admin.close());
  });
  beforeEach(async () => {
    clock = NOW;
    logs.length = 0;
    shop = await createShop(isolated.db, "합성 금액 변경 가게");
    await issueTestBookingLink(isolated.db, shop);
    await linkTestChannel(isolated.db, shop.channelId);
    key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    const sealed = await sealAccountNumber(fc, ACCOUNT, "payment_accounts.account_number", shop.shopId);
    noticeId = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE payment_accounts SET account_number_enc=$2,account_last4=$3 WHERE id=$1", [
        shop.paymentAccountId,
        sealed.enc,
        sealed.last4,
      ]);
      await tx.query("UPDATE quotes SET amount=25000,order_kind='custom' WHERE id=$1", [shop.quoteId]);
      await tx.query("UPDATE order_details SET amount=25000 WHERE order_id=$1 AND version=1", [shop.orderId]);
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,quote_id,price_list_id,pickup_at,allergy_consent,allergy_consent_version,allergy_consent_at,amount,amount_change_reason)
        SELECT shop_id,order_id,2,'owner_amount_change',quote_id,price_list_id,pickup_at,allergy_consent,allergy_consent_version,allergy_consent_at,35000,'합성 추가 장식' FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId],
      );
      await tx.query("UPDATE orders SET version=2,kind='custom',accepted_at=$2,accepted_version=2 WHERE id=$1", [
        shop.orderId,
        new Date(NOW.getTime() - 3600000),
      ]);
      await tx.query(
        "UPDATE payment_requests SET requested_amount=25000,needs_amount_confirm=true,delivered_at=NULL,issued_at=$2,due_at=$3,due_cap_at=$3,card_payment_url=$4 WHERE id=$1",
        [shop.paymentRequestId, new Date(NOW.getTime() - 3600000), CAP, LINK],
      );
      await tx.query(
        "INSERT INTO notifications(id,shop_id,customer_id,consultation_id,order_id,kind,event_key,template_key,body,status) VALUES($1,$2,$3,$4,$5,'payment_request',$6,'payment_request:v1','결제 안내를 확인해 주세요','deferred')",
        [
          noticeId,
          shop.shopId,
          shop.customerId,
          shop.consultationId,
          shop.orderId,
          eventKeys.notice(shop.paymentRequestId, "payment_request"),
        ],
      );
      await tx.query("INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day FROM orders WHERE id=$1", [
        shop.orderId,
      ]);
      await tx.query(
        "INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status) SELECT shop_id,pickup_day,id,$2,$3,'held' FROM orders WHERE id=$1",
        [shop.orderId, shop.paymentRequestId, eventKeys.hold(shop.orderId, shop.paymentRequestId)],
      );
    });
  });
  const call = (
    path: "event" | "message" | "card",
    cardKey?: string,
    choice = "confirm",
    user = shop.userKey,
    skillKey = key,
  ) =>
    createApp({
      connect: () => pgConnector(new Secret(roleUrl)),
      services: { now: () => clock, fieldCrypto: fc },
      logSink: (line) => logs.push(line),
    }).request(
      `/api/kakao/skills/${path}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "Siljang-Skill-Key": skillKey },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "합성 카드",
            block: { id: path === "card" ? "blk-card" : "conversation" },
            user: { id: user, type: "botUserKey" },
            ...(path === "event" ? { params: { noticeKey: noticeId } } : {}),
          },
          action: { id: "synthetic-amount", params: {}, ...(cardKey ? { clientExtra: { cardKey, choice } } : {}) },
        }),
      },
      testEnv({ FIELD_KEY_CURRENT: "1", FIELD_KEY_V1: keys.get(1) ?? "" }),
    );
  const state = async () =>
    (
      await isolated.db.query(
        "SELECT status,amount_card_id,amount_confirmed_at,amount_declined_at,delivered_at,due_at FROM payment_requests WHERE id=$1",
        [shop.paymentRequestId],
      )
    ).rows[0];
  const card = async () =>
    (
      await isolated.db.query<{ card_key: string; created_at: Date; expires_at: Date }>(
        "SELECT c.card_key,c.created_at,c.expires_at FROM confirm_cards c JOIN payment_requests p ON p.amount_card_id=c.id WHERE p.id=$1",
        [shop.paymentRequestId],
      )
    ).rows[0];
  async function shown(path: "message" | "event" = "message") {
    const decrypt = vi.spyOn(fc, "open");
    try {
      const r = await call(path);
      expect(r.status).toBe(200);
      const body = await r.json();
      expectSchema("SkillTemplateResponse", body);
      const text = JSON.stringify(body);
      expect(text, JSON.stringify(logs)).toContain("이 금액으로 할게요");
      expect(text).toContain("안 할래요");
      expect(text).not.toContain(ACCOUNT);
      expect(text).not.toContain(LINK);
      expect(decrypt).not.toHaveBeenCalled();
      const c = await card();
      expect(c).toBeDefined();
      expect(text).toContain(c?.card_key);
      if (!c) throw new Error("missing amount card");
      return c;
    } finally {
      decrypt.mockRestore();
    }
  }
  it("#1: 계좌 없이 전달하고 확인한 때부터 시계를 시작한다", async () => {
    expect((await state())?.amount_card_id).toBeNull();
    const c = await shown();
    expect(c.created_at).toEqual(NOW);
    expect(c.expires_at).toEqual(new Date(NOW.getTime() + 30 * 60000));
    expect(await state()).toMatchObject({ amount_confirmed_at: null, delivered_at: null, due_at: CAP });
    clock = new Date(NOW.getTime() + 60000);
    const r = await call("card", c.card_key);
    expect(r.headers.get("Siljang-Outcome")).toBe("amount_confirmed");
    const body = await r.json();
    expectSchema("SkillTemplateResponse", body);
    expect(JSON.stringify(body)).toContain(ACCOUNT);
    expect(JSON.stringify(body)).toContain(LINK);
    expect(await state()).toMatchObject({
      amount_confirmed_at: clock,
      delivered_at: clock,
      due_at: new Date(clock.getTime() + 12 * 3600000),
    });
    expect(JSON.stringify(logs)).not.toContain(ACCOUNT);
    expect(JSON.stringify(logs)).not.toContain(LINK);
  });
  it("#2: 거절은 한 번 취소하고 연결하지 않은 장부는 쓰지 않는다", async () => {
    const c = await shown("event");
    const r = await call("card", c.card_key, "decline");
    expect(r.headers.get("Siljang-Outcome"), JSON.stringify(logs)).toBe("amount_declined");
    expect(await state()).toMatchObject({ status: "closed", amount_declined_at: NOW, amount_confirmed_at: null });
    expect(
      (await isolated.db.query("SELECT status,cancel_kind,finished_at FROM orders WHERE id=$1", [shop.orderId]))
        .rows[0],
    ).toEqual({ status: "cancelled", cancel_kind: "customer", finished_at: NOW });
    expect(
      (await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1", [shop.orderId])).rows[0],
    ).toEqual({ status: "released" });
    expect((await isolated.db.query("SELECT kind FROM owner_alerts WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { kind: "order_cancelled" },
    ]);
    expect((await isolated.db.query("SELECT id FROM refunds WHERE order_id=$1", [shop.orderId])).rows).toHaveLength(0);
    expect((await isolated.db.query("SELECT id FROM ledger_rows WHERE order_id=$1", [shop.orderId])).rows).toHaveLength(
      0,
    );
    const repeat = await call("card", c.card_key, "confirm");
    expect(JSON.stringify(await repeat.json())).not.toContain(ACCOUNT);
  });
  it("만료 카드 대신 새 금액 카드를 보여 준다", async () => {
    const c = await shown("event");
    clock = c.expires_at;
    const fresh = await shown("event");
    expect(fresh.card_key).not.toBe(c.card_key);
    expect(fresh.created_at).toEqual(clock);
  });
  it("주문 내용 버전이 바뀌면 옛 버튼은 새 금액 카드를 다시 표시한다", async () => {
    const first = await shown("event");
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO order_details SELECT(jsonb_populate_record(NULL::order_details,to_jsonb(d)||$2::jsonb)).*
        FROM order_details d WHERE d.order_id=$1 AND d.version=2`,
        [shop.orderId, JSON.stringify({ id: newUuid(), version: 3, amount_change_reason: "합성 설명 변경" })],
      );
      await tx.query("UPDATE orders SET version=3,accepted_version=3 WHERE id=$1", [shop.orderId]);
    });
    const reply = await call("card", first.card_key);
    expect(reply.headers.get("Siljang-Outcome")).toBe("card_stale");
    const body = JSON.stringify(await reply.json());
    expect(body).toContain("합성 설명 변경");
    expect(body).not.toContain(ACCOUNT);
    expect(body).not.toContain(LINK);
    const current = await card();
    expect(current?.card_key).not.toBe(first.card_key);
    expect(body).toContain(current?.card_key);
    expect(await state()).toMatchObject({ amount_confirmed_at: null, delivered_at: null, due_at: CAP });
  });
  it("상한 가까이 확인하면 운영규정 기한보다 먼저 오는 상한에 멈춘다", async () => {
    clock = new Date(CAP.getTime() - 5 * 60000);
    const c = await shown("event");
    const response = await call("card", c.card_key);
    expect(response.headers.get("Siljang-Outcome")).toBe("amount_confirmed");
    expect(await state()).toMatchObject({ amount_confirmed_at: clock, delivered_at: clock, due_at: CAP });
  });
  async function onRuntime<T>(f: (db: import("../src/shop-scope").ShopDb) => Promise<T>) {
    const connection = pgConnector(new Secret(roleUrl));
    return shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "payment_notice" }), connection)
      .transaction(f)
      .finally(() => connection.close());
  }
  it("동일 카드 두 확인은 결제 시계를 한 번만 쓰며 다른 손님은 누를 수 없다", async () => {
    const c = await shown("event");
    expect((await call("card", c.card_key, "confirm", "other-synthetic-user")).headers.get("Siljang-Outcome")).toBe(
      "card_not_yours",
    );
    expect((await call("card", c.card_key, "confirm", shop.userKey, "wrong-synthetic-key")).status).toBe(401);
    expect((await call("card", c.card_key, "invalid")).status).toBe(422);
    const replies = await Promise.all([call("card", c.card_key), call("card", c.card_key)]);
    expect(replies.map((r) => r.headers.get("Siljang-Outcome")).sort()).toEqual(["amount_confirmed", "card_used"]);
    expect(await state()).toMatchObject({ amount_confirmed_at: NOW, due_at: new Date(NOW.getTime() + 12 * 3600000) });
    expect(
      (await isolated.db.query("SELECT version FROM payment_requests WHERE id=$1", [shop.paymentRequestId])).rows[0],
    ).toEqual({ version: 2 });
  });
  it("확인과 거절 동시 입력은 둘 중 하나만 저장", async () => {
    const c = await shown("event");
    const replies = await Promise.all([call("card", c.card_key), call("card", c.card_key, "decline")]);
    const outcomes = replies.map((r) => r.headers.get("Siljang-Outcome"));
    expect(outcomes).toContain("card_used");
    const saved = await state();
    if (outcomes.includes("amount_confirmed")) {
      expect(saved).toMatchObject({ status: "open", amount_confirmed_at: NOW, amount_declined_at: null });
    } else {
      expect(outcomes).toContain("amount_declined");
      expect(saved).toMatchObject({ status: "closed", amount_confirmed_at: null, amount_declined_at: NOW });
      for (const r of replies) expect(JSON.stringify(await r.json())).not.toContain(ACCOUNT);
    }
  });
  it("#4: 상한의 실행기와 버튼 경합에서 결제가 기한 지남이고 자리는 해제된다", async () => {
    const c = await shown("event");
    clock = CAP;
    const [reply] = await Promise.all([
      call("card", c.card_key),
      onRuntime((tx) => expirePaymentInTransaction(tx, shop.paymentRequestId, clock)),
    ]);
    expect(reply.headers.get("Siljang-Outcome")).toBe("not_allowed_now");
    expect(JSON.stringify(await reply.json())).not.toContain(ACCOUNT);
    // 실행기가 선점 중인 행을 건너뛰면 다음 실행에서 처리한다.
    await onRuntime((tx) => expirePaymentInTransaction(tx, shop.paymentRequestId, clock));
    expect(await state()).toMatchObject({ status: "expired", amount_confirmed_at: null, amount_declined_at: null });
    expect((await isolated.db.query("SELECT status FROM orders WHERE id=$1", [shop.orderId])).rows[0]).toEqual({
      status: "payment_overdue",
    });
    expect(
      (await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1", [shop.orderId])).rows[0],
    ).toEqual({ status: "released" });
  });
  it("전달된 카드가 만료되면 다음 대화에서 다시 보여 준다", async () => {
    const first = await shown();
    clock = first.expires_at;
    const fresh = await shown();
    expect(fresh.card_key).not.toBe(first.card_key);
    expect((await isolated.db.query("SELECT sent_at FROM notifications WHERE id=$1", [noticeId])).rows[0]).toEqual({
      sent_at: NOW,
    });
    expect(await state()).toMatchObject({ delivered_at: null, due_at: CAP });
    const reply = await call("card", first.card_key);
    expect(reply.headers.get("Siljang-Outcome")).toBe("card_expired");
    expect(JSON.stringify(await reply.json())).toContain(fresh.card_key);
  });
  it("AI 카드의 준비에서 실제 새 금액 카드의 기한을 시작하지 않는다", async () => {
    const source = await onRuntime((tx) =>
      prepareConfirmCardInTransaction(
        tx,
        {
          kind: "payment_claim",
          orderId: shop.orderId,
          customerId: shop.customerId,
          consultationId: shop.consultationId,
          sourceMessageId: newUuid(),
          now: clock,
        },
        { deferUnreadablePaymentClaim: true },
      ),
    );
    expect(source).toMatchObject({ amountConfirmation: { state: "amount-confirm", kind: "custom" } });
    expect((await state())?.amount_card_id).toBeNull();
    expect(
      (
        await isolated.db.query("SELECT id FROM confirm_cards WHERE order_id=$1 AND kind='amount_confirm'", [
          shop.orderId,
        ])
      ).rows,
    ).toHaveLength(0);
    clock = new Date(NOW.getTime() + 60 * 60000);
    const actual = await shown();
    expect(actual.created_at).toEqual(clock);
  });
  it("입금했다는 말에도 새 금액 카드만 반환하며 계좌 복원을 하지 않는다", async () => {
    const decrypt = vi.spyOn(fc, "open");
    try {
      const source = await onRuntime((tx) =>
        readPaymentClaimSource(tx, {
          orderId: shop.orderId,
          customerId: shop.customerId,
          consultationId: shop.consultationId,
          now: clock,
        }),
      );
      expect(source.available).toBe(false);
      expect(source).toMatchObject({ amountConfirmation: { state: "amount-confirm", kind: "custom" } });
      expect(JSON.stringify(source)).not.toContain(ACCOUNT);
      expect(JSON.stringify(source)).not.toContain(LINK);
      expect(decrypt).not.toHaveBeenCalled();
    } finally {
      decrypt.mockRestore();
    }
  });
  it("연결된 장부 1건, 환불 0건, 관련 할 일만 닫고 다른 할 일이 남으면 보존 시각은 비워 둔다", async () => {
    await isolated.db.query(
      "INSERT INTO ledger_links(shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref) VALUES($1,'synthetic-amount-ledger','장부','{}','synthetic-ref')",
      [shop.shopId],
    );
    await isolated.db.query(
      `INSERT INTO owner_tasks(shop_id,order_id,kind,event_key,opened_at) VALUES
      ($1,$2,'payment_overdue',$3,$4),($1,$2,'paid_after_cancel',$5,$4)`,
      [
        shop.shopId,
        shop.orderId,
        eventKeys.task("payment_overdue", shop.paymentRequestId),
        NOW,
        eventKeys.task("paid_after_cancel", shop.orderId),
      ],
    );
    const c = await shown("event");
    expect((await call("card", c.card_key, "decline")).headers.get("Siljang-Outcome"), JSON.stringify(logs)).toBe(
      "amount_declined",
    );
    expect((await isolated.db.query("SELECT finished_at FROM orders WHERE id=$1", [shop.orderId])).rows[0]).toEqual({
      finished_at: null,
    });
    expect(
      (
        await isolated.db.query("SELECT kind,closed_at FROM owner_tasks WHERE order_id=$1 ORDER BY kind", [
          shop.orderId,
        ])
      ).rows,
    ).toEqual([
      { kind: "paid_after_cancel", closed_at: null },
      { kind: "payment_overdue", closed_at: NOW },
    ]);
    expect(
      (
        await isolated.db.query(
          "SELECT w.event_key,w.event_kind FROM ledger_writes w JOIN ledger_rows l ON l.id=w.ledger_row_id WHERE l.order_id=$1",
          [shop.orderId],
        )
      ).rows,
    ).toEqual([{ event_kind: "cancelled", event_key: eventKeys.ledger(shop.orderId, "cancelled") }]);
    expect((await isolated.db.query("SELECT id FROM refunds WHERE order_id=$1", [shop.orderId])).rows).toHaveLength(0);
  });
  it("제한 취소 함수는 미완료 준비/다른 가게/잘못된 시간에 쓰지 않고 직접 주문 취소 열 권한이 없다", async () => {
    const connection = pgConnector(new Secret(roleUrl));
    try {
      for (const [shopId, orderId, paymentId, at] of [
        [shop.shopId, shop.orderId, shop.paymentRequestId, NOW],
        [newUuid(), shop.orderId, shop.paymentRequestId, NOW],
        [shop.shopId, shop.orderId, newUuid(), NOW],
        [shop.shopId, shop.orderId, shop.paymentRequestId, "infinity"],
        [shop.shopId, shop.orderId, shop.paymentRequestId, null],
      ]) {
        expect(
          (
            await connection.query("SELECT public.finish_declined_amount($1,$2,$3,$4) AS allowed", [
              shopId,
              orderId,
              paymentId,
              at,
            ])
          ).rows[0],
        ).toEqual({ allowed: false });
      }
      await expect(
        connection.query("UPDATE orders SET cancel_kind='customer' WHERE id=$1", [shop.orderId]),
      ).rejects.toMatchObject({ code: "42501" });
      expect(await state()).toMatchObject({ status: "open", amount_declined_at: null });
    } finally {
      await connection.close();
    }
  });
  it("계좌 표시가 실패하면 금액 확인과 카드 소비도 되돌린다", async () => {
    const c = await shown("event");
    const decrypt = vi.spyOn(fc, "open").mockRejectedValue(new Error("synthetic display failure"));
    try {
      expect((await call("card", c.card_key)).headers.get("Siljang-Outcome")).toBe("retry_needed");
      expect(await state()).toMatchObject({ amount_confirmed_at: null, delivered_at: null, due_at: CAP });
      expect(
        (await isolated.db.query("SELECT used_at FROM confirm_cards WHERE card_key=$1", [c.card_key])).rows[0],
      ).toEqual({ used_at: null });
      expect(JSON.stringify(logs)).not.toContain(ACCOUNT);
      expect(JSON.stringify(logs)).not.toContain(LINK);
    } finally {
      decrypt.mockRestore();
    }
    expect((await call("card", c.card_key)).headers.get("Siljang-Outcome")).toBe("amount_confirmed");
  });
  it("아직 전달하지 않은 카드의 실패 뒤 다시 전할 때 새 30분을 준다", async () => {
    const first = await shown("event");
    clock = new Date(NOW.getTime() + 5 * 60000);
    const fresh = await shown();
    expect(fresh.card_key).not.toBe(first.card_key);
    expect(fresh.created_at).toEqual(clock);
    expect(fresh.expires_at).toEqual(new Date(clock.getTime() + 30 * 60000));
    expect(await state()).toMatchObject({ due_at: CAP, delivered_at: null });
  });
  it.each([
    "held",
    "wrong_time",
    "wrong_close_reason",
    "wrong_kind",
    "future_task",
    "arrived",
    "no_decline",
    "other_open",
    "live_payment",
    "confirmed_amount",
    "not_custom_status",
  ] as const)("제한 취소 함수의 전제 하나가 어긋나면 모든 업무 기록을 보존한다(%s)", async (mode) => {
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason=$3,amount_declined_at=$4 WHERE id=$1",
        [
          shop.paymentRequestId,
          NOW,
          mode === "wrong_close_reason" ? "change_closed" : "order_cancelled",
          mode === "no_decline" ? null : NOW,
        ],
      );
      if (mode !== "held")
        await tx.query(
          "UPDATE slot_holds SET status='released',release_reason='order_cancelled',released_at=$2 WHERE order_id=$1",
          [shop.orderId, NOW],
        );
      if (mode === "wrong_kind")
        await tx.query("UPDATE orders SET kind='standard',accepted_at=NULL,accepted_version=NULL WHERE id=$1", [
          shop.orderId,
        ]);
      if (mode === "future_task")
        await tx.query(
          "INSERT INTO owner_tasks(shop_id,order_id,kind,event_key,opened_at) VALUES($1,$2,'payment_overdue',$3,$4)",
          [shop.shopId, shop.orderId, eventKeys.task("payment_overdue", shop.orderId), new Date(NOW.getTime() + 1000)],
        );
      if (mode === "other_open")
        await tx.query(
          "INSERT INTO payment_requests(shop_id,order_id,kind,event_key,status,amount,requested_amount,needs_amount_confirm,payment_account_id,issued_at,due_at,due_cap_at) VALUES($1,$2,'reissue',$3,'open',35000,25000,true,$4,$5,$6,$6)",
          [shop.shopId, shop.orderId, eventKeys.pay(shop.paymentRequestId, "reissue"), shop.paymentAccountId, NOW, CAP],
        );
      if (mode === "live_payment")
        await tx.query(
          "INSERT INTO payments(shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,35000,$4)",
          [shop.shopId, shop.orderId, shop.paymentRequestId, NOW],
        );
      if (mode === "confirmed_amount")
        await tx.query(
          "UPDATE payment_requests SET amount_declined_at=NULL,amount_confirmed_at=$2,delivered_at=$2 WHERE id=$1",
          [shop.paymentRequestId, NOW],
        );
      if (mode === "not_custom_status")
        await tx.query("UPDATE orders SET status='payment_overdue' WHERE id=$1", [shop.orderId]);
      if (mode === "arrived")
        await tx.query("UPDATE payment_requests SET arrived_amount=10000,arrived_at=$2 WHERE id=$1", [
          shop.paymentRequestId,
          NOW,
        ]);
      const before = (
        await tx.query("SELECT status,cancel_kind,cancelled_at,finished_at,lock_version FROM orders WHERE id=$1", [
          shop.orderId,
        ])
      ).rows[0];
      await tx.query(`SET LOCAL ROLE "${role}"`);
      expect(
        (
          await tx.query("SELECT public.finish_declined_amount($1,$2,$3,$4) AS allowed", [
            shop.shopId,
            shop.orderId,
            shop.paymentRequestId,
            mode === "wrong_time" ? new Date(NOW.getTime() + 1) : NOW,
          ])
        ).rows[0],
      ).toEqual({ allowed: false });
      await tx.query("RESET ROLE");
      expect(
        (
          await tx.query("SELECT status,cancel_kind,cancelled_at,finished_at,lock_version FROM orders WHERE id=$1", [
            shop.orderId,
          ])
        ).rows[0],
      ).toEqual(before);
      expect((await tx.query("SELECT id FROM ledger_rows WHERE order_id=$1", [shop.orderId])).rows).toHaveLength(0);
    });
  });
  it("#3: 차액 거절은 새로운 자리만 해제하고 기존 주문·금액·버전을 남긴다", async () => {
    const paymentId = newUuid(),
      paidId = newUuid(),
      changeId = newUuid(),
      changeCard = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_at=$2,arrived_amount=amount,amount_confirmed_at=$2,delivered_at=$2 WHERE id=$1",
        [shop.paymentRequestId, NOW],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
        [paidId, shop.shopId, shop.orderId, shop.paymentRequestId, NOW],
      );
      await tx.query("UPDATE orders SET status='confirmed',confirmed_at=$2,confirmed_payment_id=$3 WHERE id=$1", [
        shop.orderId,
        NOW,
        paidId,
      ]);
      await tx.query("UPDATE slot_holds SET status='fixed',fixed_at=$2 WHERE order_id=$1", [shop.orderId, NOW]);
      await tx.query(
        "INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at) VALUES($1,$2,$3,$4,$5,'change_request',$6,2,'{}',$7,$8)",
        [
          changeCard,
          shop.shopId,
          shop.consultationId,
          shop.customerId,
          `ck_${changeCard}`,
          shop.orderId,
          NOW,
          new Date(NOW.getTime() + 1800000),
        ],
      );
      await tx.query(
        `INSERT INTO change_requests(id,shop_id,order_id,card_id,base_version,changes,status,amount_delta,decided_at,new_pickup_at)
        SELECT $1,shop_id,id,$2,version,'{"lettering":"합성 변경 문구"}','awaiting_difference',10000,$3,pickup_at+interval '1 day' FROM orders WHERE id=$4`,
        [changeId, changeCard, NOW, shop.orderId],
      );
      await tx.query(
        `INSERT INTO payment_requests SELECT(jsonb_populate_record(NULL::payment_requests,to_jsonb(p)||$2::jsonb)).* FROM payment_requests p WHERE p.id=$1`,
        [
          shop.paymentRequestId,
          JSON.stringify({
            id: paymentId,
            kind: "difference",
            change_request_id: changeId,
            event_key: `pay:${changeId}:difference`,
            status: "open",
            amount: 10000,
            requested_amount: null,
            amount_confirmed_at: null,
            amount_card_id: null,
            delivered_at: null,
            issued_at: NOW.toISOString(),
            due_at: CAP.toISOString(),
            due_cap_at: CAP.toISOString(),
            paid_at: null,
            arrived_at: null,
            arrived_amount: null,
          }),
        ],
      );
      await tx.query("INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day+1 FROM orders WHERE id=$1", [
        shop.orderId,
      ]);
      await tx.query(
        "INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status) SELECT shop_id,pickup_day+1,id,$2,$3,'held' FROM orders WHERE id=$1",
        [shop.orderId, paymentId, eventKeys.hold(shop.orderId, changeId)],
      );
      await tx.query("UPDATE notifications SET event_key=$2 WHERE id=$1", [
        noticeId,
        eventKeys.notice(paymentId, "payment_request"),
      ]);
    });
    const before = (
      await isolated.db.query("SELECT status,version,amount,pickup_at FROM orders WHERE id=$1", [shop.orderId])
    ).rows[0];
    const shown = await call("event");
    expect(shown.status, JSON.stringify(logs)).toBe(200);
    const body = JSON.stringify(await shown.json());
    expect(body).toContain("그대로 둘래요");
    expect(body).not.toContain(ACCOUNT);
    const cardKey = (
      await isolated.db.query<{ card_key: string }>(
        "SELECT c.card_key FROM confirm_cards c JOIN payment_requests p ON p.amount_card_id=c.id WHERE p.id=$1",
        [paymentId],
      )
    ).rows[0]?.card_key;
    expect(cardKey).toBeDefined();
    const reply = await call("card", cardKey, "decline");
    expect(reply.headers.get("Siljang-Outcome"), JSON.stringify(logs)).toBe("amount_declined");
    expect(
      (await isolated.db.query("SELECT status,version,amount,pickup_at FROM orders WHERE id=$1", [shop.orderId]))
        .rows[0],
    ).toEqual(before);
    expect((await isolated.db.query("SELECT status FROM change_requests WHERE id=$1", [changeId])).rows[0]).toEqual({
      status: "closed_no_difference",
    });
    expect(
      (await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1 ORDER BY day", [shop.orderId])).rows,
    ).toEqual([{ status: "fixed" }, { status: "released" }]);
    expect((await isolated.db.query("SELECT kind FROM owner_alerts WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { kind: "change_not_applied" },
    ]);
  });
});
