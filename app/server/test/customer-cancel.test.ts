import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { prepareAiConfirmCard } from "../src/ai-confirm-card";
import { createApp } from "../src/app";
import { showConfirmCard } from "../src/confirm-card-store";
import { deferredKakaoMessages } from "../src/kakao-deferred";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { expirePaymentInTransaction } from "../src/payment-overdue";
import { paymentRefundCause, readRefundPaymentFacts } from "../src/refund-ledger-store";
import { Secret } from "../src/settings";
import { createShopScope, type ShopDb, shopRequestDb } from "../src/shop-scope";
import { expectSchema } from "./support/contract";
import { describeDb, newRequestKey, newUuid, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createTestRole, roleConnection } from "./support/purge-role";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

describeDb("TASK-122 / SPEC-046 손님 취소 실제 API-071", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, clock: Date, key: string;
  const role = `cancel122_${newUuid().replaceAll("-", "")}`;
  const logs: string[] = [];
  const { fc } = singleKeyCrypto();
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
    shop = await createShop(isolated.db, "합성 손님 취소 가게");
    await issueTestBookingLink(isolated.db, shop);
    await linkTestChannel(isolated.db, shop.channelId);
    key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    clock = new Date(Date.now() + 1000);
    logs.length = 0;
    await isolated.db.query("UPDATE operating_rules SET cancellation_fee_krw=5000 WHERE id=$1", [
      shop.operatingRulesId,
    ]);
    await isolated.db.query(
      "INSERT INTO ledger_links(shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref) VALUES($1,$2,'합성 장부','{}',$3)",
      [shop.shopId, newUuid(), newUuid()],
    );
    await isolated.db.query(
      "INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day FROM orders WHERE id=$1",
      [shop.orderId],
    );
    await isolated.db.query(
      `INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status)
       SELECT shop_id,pickup_day,id,$2,'hold:'||id::text||':'||$2::uuid::text,'held' FROM orders WHERE id=$1`,
      [shop.orderId, shop.paymentRequestId],
    );
  });
  const identity = () => ({ customerId: shop.customerId, consultationId: shop.consultationId });
  const connect = () => roleConnection(isolated.connect(), role);
  const scope = () => createShopScope(shop.shopId, { kind: "job", job: "owner_wait" });
  const show = async (orderId = shop.orderId) => {
    const connection = connect();
    return showConfirmCard(shopRequestDb(scope(), connection), {
      ...identity(),
      kind: "cancel",
      orderId,
      now: clock,
    }).finally(() => connection.close());
  };
  const call = (cardKey: string, choice = "confirm", user = shop.userKey) =>
    createApp({ connect, services: { now: () => clock }, logSink: (line) => logs.push(line) }).request(
      "/api/kakao/skills/card",
      {
        method: "POST",
        headers: { "content-type": "application/json", "Siljang-Skill-Key": key },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "합성 취소 사유: 시험 입력",
            block: { id: "blk-card" },
            user: { id: user, type: "botUserKey" },
          },
          action: { id: "synthetic-card", params: {}, clientExtra: { cardKey, choice } },
        }),
      },
      testEnv(),
    );
  const ownerCall = (path: string, body?: unknown) =>
    createApp({
      connect,
      scopes: { owner: async () => createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }) },
      services: { now: () => clock, fieldCrypto: fc },
      logSink: (line) => logs.push(line),
    }).request(
      `/api/owner/${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": newRequestKey(),
          "CF-Connecting-IP": "203.0.113.24",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      testEnv(),
    );
  async function withScope<T>(fn: (db: ShopDb) => Promise<T>) {
    const connection = connect();
    return shopRequestDb(scope(), connection)
      .transaction(fn)
      .finally(() => connection.close());
  }
  async function answer(response: Response, expected: string) {
    expect(response.status).toBe(200);
    expect(response.headers.get("Siljang-Outcome"), await response.clone().text()).toBe(expected);
    const body = await response.json();
    expectSchema("SkillTemplateResponse", body);
    return JSON.stringify(body);
  }
  const order = async (id = shop.orderId) =>
    (await isolated.db.query("SELECT status,cancel_kind,cancel_reason FROM orders WHERE id=$1", [id])).rows[0];
  const tasks = async () =>
    (
      await isolated.db.query(
        "SELECT kind,order_id,payment_request_id,detail FROM owner_tasks WHERE shop_id=$1 AND closed_at IS NULL ORDER BY kind",
        [shop.shopId],
      )
    ).rows;
  async function paid() {
    const payment = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE quotes SET amount=50000 WHERE id=$1", [shop.quoteId]);
      await tx.query("UPDATE order_details SET amount=50000 WHERE order_id=$1", [shop.orderId]);
      await tx.query("UPDATE orders SET amount=50000 WHERE id=$1", [shop.orderId]);
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,amount=50000,arrived_amount=50000,arrived_at=$2 WHERE id=$1",
        [shop.paymentRequestId, clock],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,50000,$5)",
        [payment, shop.shopId, shop.orderId, shop.paymentRequestId, clock],
      );
      await tx.query("UPDATE orders SET status='confirmed',confirmed_payment_id=$2,confirmed_at=$3 WHERE id=$1", [
        shop.orderId,
        payment,
        clock,
      ]);
      await tx.query("UPDATE slot_holds SET status='fixed',fixed_at=$2 WHERE order_id=$1", [shop.orderId, clock]);
      await tx.query("INSERT INTO productions(shop_id,order_id) VALUES($1,$2)", [shop.shopId, shop.orderId]);
    });
    clock = new Date(+clock + 1000);
  }
  async function counts() {
    return (
      await isolated.db.query(
        `SELECT (SELECT count(*)::int FROM notifications WHERE shop_id=$1 AND kind='cancelled') AS notices,
        (SELECT count(*)::int FROM ledger_writes WHERE shop_id=$1 AND event_kind='cancelled') AS writes,
        (SELECT count(*)::int FROM refunds WHERE shop_id=$1) AS refunds,
        (SELECT count(*)::int FROM owner_alerts WHERE shop_id=$1 AND kind='new_task') AS alerts`,
        [shop.shopId],
      )
    ).rows[0];
  }

  it("SPEC-046 #1: 확정 50,000원, 환불 45,000원, 동시 누름으로도 취소·자리·업무·안내·장부 한 번", async () => {
    await paid();
    const card = await show();
    expect(card.cancel?.refund).toMatchObject({ amount: 45000, ifConfirmed: false });
    const rs = await Promise.all([call(card.cardKey), call(card.cardKey)]);
    expect(rs.map((r) => r.headers.get("Siljang-Outcome")).sort()).toEqual(["card_used", "order_cancelled"]);
    for (const r of rs)
      expect(await answer(r, r.headers.get("Siljang-Outcome") ?? "")).toContain("환불은 사장님이 정한 뒤 알려 드려요");
    expect(await order()).toEqual({ status: "cancelled", cancel_kind: "customer", cancel_reason: null });
    expect((await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1", [shop.orderId])).rows).toEqual([
      { status: "released" },
    ]);
    expect(await tasks()).toEqual([
      {
        kind: "refund_decision",
        order_id: shop.orderId,
        payment_request_id: null,
        detail: { cause: "customer_cancel" },
      },
    ]);
    expect(await counts()).toEqual({ notices: 1, writes: 1, refunds: 0, alerts: 1 });
    expect(logs.join("\n")).not.toContain("합성 취소 사유");
  });
  it("SPEC-046 #2: AI 제안·거절만으로 주문은 변경되지 않는다", async () => {
    const number = (
      await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId])
    ).rows[0]?.order_no;
    if (number === undefined) throw new Error("주문번호 누락");
    const connection = connect();
    const card = await shopRequestDb(scope(), connection)
      .transaction((tx) =>
        prepareAiConfirmCard(
          tx,
          { kind: "cancel", order_no: number },
          { ...identity(), now: clock, sourceMessageId: shop.messageId },
          { kind: "explicit", orderNo: number ?? "" },
        ),
      )
      .finally(() => connection.close());
    expect(card).toHaveProperty("cardKey");
    if (!card || !("cardKey" in card)) throw new Error("취소 카드 없음");
    expect(await answer(await call(card.cardKey, "decline"), "declined")).toContain("알겠어요");
    expect(await order()).toMatchObject({ status: "awaiting_payment", cancel_kind: null });
    expect(await counts()).toEqual({ notices: 0, writes: 0, refunds: 0, alerts: 0 });
  });
  it("SPEC-046 #3: 입금 요청 중이면 조건부 안내, 늦은 입금 대조만 남긴다", async () => {
    await isolated.db.query("UPDATE payment_requests SET status='claimed',claimed_at=$2 WHERE id=$1", [
      shop.paymentRequestId,
      clock,
    ]);
    const card = await show();
    expect(card.cancel?.refund).toMatchObject({ amount: 30000, ifConfirmed: true });
    expect(await answer(await call(card.cardKey), "order_cancelled")).not.toContain("자동");
    expect(await order()).toMatchObject({ status: "cancelled", cancel_kind: "customer" });
    expect(
      (await isolated.db.query("SELECT status,close_reason FROM payment_requests WHERE id=$1", [shop.paymentRequestId]))
        .rows,
    ).toEqual([{ status: "closed", close_reason: "order_cancelled" }]);
    expect(await tasks()).toEqual([
      { kind: "arrival_check", order_id: shop.orderId, payment_request_id: shop.paymentRequestId, detail: null },
    ]);
    expect(await counts()).toEqual({ notices: 1, writes: 1, refunds: 0, alerts: 1 });
  });
  it("SPEC-046 #4: 결제 기한 지남도 취소하고 기한 선택 업무 종료", async () => {
    await isolated.db.query("UPDATE orders SET status='payment_overdue' WHERE id=$1", [shop.orderId]);
    await isolated.db.query("UPDATE payment_requests SET status='expired',expired_at=$2 WHERE id=$1", [
      shop.paymentRequestId,
      clock,
    ]);
    await isolated.db.query(
      "UPDATE slot_holds SET status='released',released_at=$2,release_reason='payment_overdue' WHERE order_id=$1",
      [shop.orderId, clock],
    );
    await isolated.db.query(
      "INSERT INTO owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,opened_at) VALUES($1,$2,$3,$4,'payment_overdue',$5)",
      [shop.shopId, `task:payment_overdue:${shop.paymentRequestId}`, shop.orderId, shop.paymentRequestId, clock],
    );
    const card = await show();
    await answer(await call(card.cardKey), "order_cancelled");
    expect(await order()).toMatchObject({ status: "cancelled", cancel_kind: "customer" });
    expect(await tasks()).toEqual([]);
  });
  it("SPEC-046 #5: 재제작 카드의 금액은 원래 주문, 취소·결정 업무 대상은 재제작, 장부는 원주문", async () => {
    await paid();
    const remake = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,version,price_list_id,operating_rules_id,pickup_at,pickup_day,amount,remake_of_order_id,confirmed_at)
      SELECT $2,shop_id,'REMAKE1',customer_id,consultation_id,kind,'confirmed',1,price_list_id,operating_rules_id,pickup_at,pickup_day,0,id,$3 FROM orders WHERE id=$1`,
        [shop.orderId, remake, clock],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount)
      SELECT shop_id,$2,1,'remake',price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,0 FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId, remake],
      );
    });
    clock = new Date(+clock + 1000);
    const card = await show(remake);
    expect(card.cancel?.refund?.amount).toBe(45000);
    await answer(await call(card.cardKey), "order_cancelled");
    expect(await order(remake)).toMatchObject({ status: "cancelled", cancel_kind: "customer" });
    expect(await order()).toMatchObject({ status: "confirmed" });
    expect(await tasks()).toEqual([
      { kind: "refund_decision", order_id: remake, payment_request_id: null, detail: { cause: "customer_cancel" } },
    ]);
    expect((await isolated.db.query("SELECT order_id FROM ledger_rows WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { order_id: shop.orderId },
    ]);
  });
  it("제작 시각만 바뀌고 금액이 같아도 카드 교체, 만료·다른 사용자도 취소하지 않음", async () => {
    await paid();
    const card = await show();
    await answer(await call(card.cardKey, "confirm", "synthetic-other-user"), "card_not_yours");
    await isolated.db.query("UPDATE productions SET production_started_at=$2 WHERE order_id=$1", [shop.orderId, clock]);
    clock = new Date(+clock + 1000);
    expect(await answer(await call(card.cardKey), "card_stale")).toContain("45,000원");
    expect(await order()).toMatchObject({ status: "confirmed" });
    const fresh = await show();
    clock = new Date(+clock + 1800000);
    await answer(await call(fresh.cardKey), "card_expired");
    expect(await order()).toMatchObject({ status: "confirmed" });
    expect(await counts()).toEqual({ notices: 0, writes: 0, refunds: 0, alerts: 0 });
  });
  it.each(["claimed", "expired", "open"] as const)(
    "SPEC-071: %s 취소 뒤 입금 대조는 맞는 원인의 한 결정 업무로 합친다",
    async (state) => {
      const old = new Date(+clock - 1000);
      if (state !== "open")
        await isolated.db.query("UPDATE payment_requests SET claimed_at=$2 WHERE id=$1", [shop.paymentRequestId, old]);
      if (state === "claimed")
        await isolated.db.query("UPDATE payment_requests SET status='claimed' WHERE id=$1", [shop.paymentRequestId]);
      if (state === "expired") {
        await isolated.db.query("UPDATE payment_requests SET status='expired',expired_at=$2 WHERE id=$1", [
          shop.paymentRequestId,
          old,
        ]);
        await isolated.db.query("UPDATE orders SET status='payment_overdue' WHERE id=$1", [shop.orderId]);
      }
      const card = await show();
      if (state === "open") expect(card.cancel?.refund).toBeNull();
      else expect(card.cancel?.refund).toMatchObject({ amount: 30000, ifConfirmed: true });
      await answer(await call(card.cardKey), "order_cancelled");
      for (const [amount, revision] of [
        [20000, "2"],
        [10000, "3"],
      ] as const) {
        const response = await ownerCall(`payment-requests/${shop.paymentRequestId}/reconciliation`, {
          baseRevision: revision,
          result: "arrived",
          arrivedAmount: amount,
        });
        expect(response.status, await response.clone().text()).toBe(200);
      }
      const cause = state === "open" ? "paid_after_cancel" : "customer_cancel";
      const facts = await withScope<Awaited<ReturnType<typeof readRefundPaymentFacts>>>((db) =>
        readRefundPaymentFacts(db, shop.orderId),
      );
      expect(facts).toHaveLength(1);
      if (!facts[0]) throw new Error("입금 대조 기록 누락");
      expect(paymentRefundCause(facts[0])).toBe(cause);
      expect(facts[0]).toMatchObject({ arrived: 30000, open_causes: [cause] });
      expect(await tasks()).toEqual([
        {
          kind: "refund_decision",
          order_id: shop.orderId,
          payment_request_id: shop.paymentRequestId,
          detail: { cause },
        },
      ]);
      const preview = await ownerCall(
        `orders/${shop.orderId}/refund-preview?cause=${cause}&paymentRequestId=${shop.paymentRequestId}`,
      );
      expect(preview.status).toBe(200);
      expect(await preview.json()).toMatchObject({ calculatedAmount: state === "open" ? 30000 : 25000 });
      expect((await counts())?.refunds).toBe(0);
    },
  );

  it("가게 취소와 손님 취소가 겹쳐도 한 종류의 취소와 부수효과만 남는다", async () => {
    const card = await show();
    const [customer, owner] = await Promise.all([
      call(card.cardKey),
      ownerCall(`orders/${shop.orderId}/shop-cancel`, { baseRevision: "1", reason: "합성 가게 사유" }),
    ]);
    const saved = await order();
    expect(saved).toMatchObject({ status: "cancelled" });
    if (saved?.cancel_kind === "customer") {
      await answer(customer, "order_cancelled");
      expect(owner.status).toBe(409);
    } else {
      expect(saved?.cancel_kind).toBe("shop");
      expect(owner.status, await owner.clone().text()).toBe(200);
      await answer(customer, "not_allowed_now");
    }
    expect(await counts()).toEqual({ notices: 1, writes: 1, refunds: 0, alerts: 0 });
  });

  it("기한 실행기와 손님 취소가 겹치면 새 카드로만 다시 확정한다", async () => {
    await isolated.db.query(
      "UPDATE payment_requests SET issued_at=$2::timestamptz-interval '2 hours',delivered_at=$2::timestamptz-interval '2 hours',due_at=$2::timestamptz-interval '1 hour',due_cap_at=$2::timestamptz-interval '1 hour' WHERE id=$1",
      [shop.paymentRequestId, clock],
    );
    const card = await show();
    const [response, expired] = await Promise.all([
      call(card.cardKey),
      withScope<boolean>((db) => expirePaymentInTransaction(db, shop.paymentRequestId, clock)),
    ]);
    if (expired) {
      await answer(response, "card_stale");
      expect(await order()).toMatchObject({ status: "payment_overdue" });
      const fresh = await show();
      await answer(await call(fresh.cardKey), "order_cancelled");
    } else await answer(response, "order_cancelled");
    expect(await order()).toMatchObject({ status: "cancelled", cancel_kind: "customer" });
    expect((await counts())?.notices).toBe(1);
    expect((await counts())?.writes).toBe(1);
  });

  it("입금 확인과 취소가 경합하면 입금 이후 새 카드 없이는 취소되지 않는다", async () => {
    await isolated.db.query("UPDATE payment_requests SET status='claimed',claimed_at=$2,delivered_at=$2 WHERE id=$1", [
      shop.paymentRequestId,
      clock,
    ]);
    const card = await show();
    const [response, owner] = await Promise.all([
      call(card.cardKey),
      ownerCall(`payment-requests/${shop.paymentRequestId}/reconciliation`, { baseRevision: "1", result: "received" }),
    ]);
    if (owner.status === 200) {
      await answer(response, "card_stale");
      expect(await order()).toMatchObject({ status: "confirmed" });
    } else {
      expect(owner.status).toBe(409);
      await answer(response, "order_cancelled");
      expect(await order()).toMatchObject({ status: "cancelled", cancel_kind: "customer" });
      expect(await tasks()).toEqual([
        { kind: "arrival_check", order_id: shop.orderId, payment_request_id: shop.paymentRequestId, detail: null },
      ]);
    }
    expect((await counts())?.refunds).toBe(0);
  });

  it("제작 행을 먼저 잠근 동시 변경의 완료를 기다려 재계산한다", async () => {
    await paid();
    const card = await show();
    const connection = isolated.connect();
    let release!: () => void;
    let changed!: () => void;
    const changedPromise = new Promise<void>((resolve) => {
      changed = resolve;
    });
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    const write = connection
      .transaction(async (tx) => {
        await tx.query("UPDATE productions SET production_started_at=$2 WHERE order_id=$1", [shop.orderId, clock]);
        changed();
        await releasePromise;
      })
      .finally(() => connection.close());
    await changedPromise;
    const response = call(card.cardKey);
    try {
      await vi.waitFor(
        async () => {
          const blocked = await isolated.db.query(
            "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE '%lock_customer_cancel_source%'",
          );
          expect(blocked.rowCount).toBeGreaterThan(0);
        },
        { timeout: 3000, interval: 30 },
      );
    } finally {
      release();
      await write;
    }
    await answer(await response, "card_stale");
    expect(await order()).toMatchObject({ status: "confirmed" });
    expect((await counts())?.notices).toBe(0);
  });

  it("가게 보상 글은 손님 취소에 없고 취소 전 선점 안내는 선점 해제 뒤 폐기한다", async () => {
    await isolated.db.query(
      "INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text) VALUES($1,$2,'shop_cancel_compensation',99,'보상','가게 사정','합성 보상 조문')",
      [shop.shopId, shop.operatingRulesId],
    );
    const notice = newUuid(),
      leaseUntil = new Date(+clock + 3000);
    await isolated.db.query(
      `INSERT INTO notifications(id,shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at,reply_claim_id,reply_claim_until)
       VALUES($1,$2,$3,$4,$5,$6,'completion_photo','synthetic:v1','합성 이전 안내','deferred',$7,$8,$9)`,
      [
        notice,
        shop.shopId,
        `notice:${notice}:completion_photo`,
        shop.customerId,
        shop.consultationId,
        shop.orderId,
        clock,
        newUuid(),
        leaseUntil,
      ],
    );
    const card = await show();
    await answer(await call(card.cardKey), "order_cancelled");
    expect((await isolated.db.query("SELECT status FROM notifications WHERE id=$1", [notice])).rows).toEqual([
      { status: "deferred" },
    ]);
    const delivered = await withScope<Awaited<ReturnType<typeof deferredKakaoMessages>>>((db) =>
      deferredKakaoMessages(db, shop.customerId, { now: new Date(+leaseUntil + 1), fields: () => fc }),
    );
    expect(delivered.some((message) => message.id === notice)).toBe(false);
    expect((await isolated.db.query("SELECT status FROM notifications WHERE id=$1", [notice])).rows).toEqual([
      { status: "dropped" },
    ]);
    const saved = await isolated.db.query(
      `SELECT to_jsonb(n) AS data FROM notifications n WHERE shop_id=$1 UNION ALL
        SELECT to_jsonb(w) FROM ledger_writes w WHERE shop_id=$1 UNION ALL
        SELECT payload FROM confirm_cards WHERE shop_id=$1 UNION ALL
        SELECT to_jsonb(t) FROM owner_tasks t WHERE shop_id=$1`,
      [shop.shopId],
    );
    expect(JSON.stringify(saved.rows)).not.toMatch(/합성 보상 조문|합성 취소 사유|시험손님|010-1234-5678/);
  });

  it("옛 binding이 들어 있는 취소 카드는 변경 응답으로 교체한다", async () => {
    const card = await show();
    await isolated.db.query(
      "UPDATE confirm_cards SET payload=jsonb_set(payload,'{cancelBinding}',to_jsonb($2::text)) WHERE card_key=$1",
      [card.cardKey, JSON.stringify(card.cancel)],
    );
    await answer(await call(card.cardKey), "card_stale");
    expect(await order()).toMatchObject({ status: "awaiting_payment" });
  });

  it("0079 공통부 및 공개 역할 실행 권한이 없고 서버에 좁은 wrapper만 허용", async () => {
    const oldDb = await isolatedTestDb({ lastMigration: 78 });
    try {
      await oldDb.db
        .transaction(async (tx) => {
          await tx.query(`DO $$ DECLARE role_name text; BEGIN
          FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role','siljang_runtime','siljang_purge'] LOOP
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN EXECUTE format('CREATE ROLE %I',role_name); END IF;
          END LOOP;
        END $$;
        ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC,anon,authenticated,service_role,siljang_runtime,siljang_purge;`);
          await tx.query(
            readFileSync(new URL("../../../db/migrations/0079_customer_cancel.sql", import.meta.url), "utf8"),
          );
          const privateFns = [
            "public.cancel_order_core(uuid,uuid,integer,timestamptz,text,text,timestamptz)",
            "public.cancel_order_payment(uuid,uuid,text)",
            "public.cancel_order_has_claim(uuid,uuid,public.payment_requests)",
            "public.lock_cancel_order_dependencies(uuid,uuid)",
          ];
          const publicFns = [
            "public.lock_customer_cancel_source(uuid,uuid,uuid,uuid)",
            "public.cancel_order_by_customer(uuid,uuid,uuid,uuid,integer,text,timestamptz,timestamptz)",
          ];
          for (const fn of [...privateFns, ...publicFns]) {
            const meta = await tx.query(
              "SELECT prosecdef,proconfig,proacl::text AS acl FROM pg_proc WHERE oid=$1::regprocedure",
              [fn],
            );
            expect(meta.rows[0]).toMatchObject({
              prosecdef: publicFns.includes(fn),
              proconfig: ["search_path=pg_catalog, pg_temp"],
            });
            expect(meta.rows[0]?.acl).not.toMatch(/[{,]=X/);
            for (const name of ["anon", "authenticated", "service_role", "siljang_runtime", "siljang_purge"]) {
              expect(
                (await tx.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [name, fn])).rows,
              ).toEqual([{ allowed: name === "siljang_runtime" && publicFns.includes(fn) }]);
            }
          }
          throw new Error("rollback synthetic roles");
        })
        .catch((e) => {
          if (!(e instanceof Error) || e.message !== "rollback synthetic roles") throw e;
        });
    } finally {
      await oldDb.close();
    }
  });
  it("SPEC-015: 차액 대기 중 옛 자리·새 자리·변경·결제 안내를 함께 닫는다", async () => {
    await paid();
    const change = newUuid(),
      oldCard = newUuid(),
      payment = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at)
         VALUES($1,$2,$3,$4,$5,'change_request',$6,1,'{}',$7,$7::timestamptz+interval '30 minutes')`,
        [oldCard, shop.shopId, shop.consultationId, shop.customerId, newRequestKey(), shop.orderId, clock],
      );
      await tx.query(
        `INSERT INTO change_requests(id,shop_id,order_id,card_id,base_version,changes,status,amount_delta,decided_at,created_at)
         VALUES($1,$2,$3,$4,1,'{}','awaiting_difference',5000,$5,$5)`,
        [change, shop.shopId, shop.orderId, oldCard, clock],
      );
      await tx.query(
        `INSERT INTO payment_requests(id,shop_id,order_id,kind,change_request_id,event_key,amount,needs_amount_confirm,payment_account_id,issued_at,due_at,due_cap_at)
         VALUES($1,$2,$3,'difference',$4,$5,5000,true,$6,$7,$7::timestamptz+interval '2 hours',$7::timestamptz+interval '2 hours')`,
        [payment, shop.shopId, shop.orderId, change, `pay:${change}:difference`, shop.paymentAccountId, clock],
      );
      await tx.query("INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day+1 FROM orders WHERE id=$1", [
        shop.orderId,
      ]);
      await tx.query(
        `INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status)
         SELECT shop_id,pickup_day+1,id,$2,'hold:'||id::text||':'||$2::uuid::text,'held' FROM orders WHERE id=$1`,
        [shop.orderId, payment],
      );
      await tx.query(
        `INSERT INTO owner_tasks(shop_id,event_key,order_id,change_request_id,kind,wait_status,wait_due_at,opened_at)
         VALUES($1,$2,$3,$4,'change_request','waiting',$5::timestamptz+interval '1 hour',$5)`,
        [shop.shopId, `task:change_request:${change}`, shop.orderId, change, clock],
      );
    });
    const card = await show();
    expect(card.cancel?.refund?.amount).toBe(45000);
    await answer(await call(card.cardKey), "order_cancelled");
    expect(
      (
        await isolated.db.query("SELECT status,release_reason FROM slot_holds WHERE order_id=$1 ORDER BY day", [
          shop.orderId,
        ])
      ).rows,
    ).toEqual([
      { status: "released", release_reason: "order_cancelled" },
      { status: "released", release_reason: "order_cancelled" },
    ]);
    expect((await isolated.db.query("SELECT status FROM change_requests WHERE id=$1", [change])).rows).toEqual([
      { status: "closed_by_cancel" },
    ]);
    expect(
      (await isolated.db.query("SELECT status,close_reason FROM payment_requests WHERE id=$1", [payment])).rows,
    ).toEqual([{ status: "closed", close_reason: "order_cancelled" }]);
    expect(
      (await isolated.db.query("SELECT closed_at FROM owner_tasks WHERE change_request_id=$1", [change])).rows,
    ).toEqual([{ closed_at: clock }]);
  });

  it("취소 중 마지막 장부 이벤트 기록이 실패하면 주문·카드·안내·업무가 모두 되돌아간다", async () => {
    await paid();
    const card = await show();
    await isolated.db.query(`CREATE FUNCTION public.synthetic_cancel_failure() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic write failed'; END $$;
      CREATE TRIGGER synthetic_cancel_failure BEFORE INSERT ON ledger_writes FOR EACH ROW EXECUTE FUNCTION public.synthetic_cancel_failure();`);
    try {
      await answer(await call(card.cardKey), "retry_needed");
      expect(await order()).toMatchObject({ status: "confirmed", cancel_kind: null });
      expect(
        (await isolated.db.query("SELECT used_at FROM confirm_cards WHERE card_key=$1", [card.cardKey])).rows,
      ).toEqual([{ used_at: null }]);
      expect(await counts()).toEqual({ notices: 0, writes: 0, refunds: 0, alerts: 0 });
      expect(await tasks()).toEqual([]);
    } finally {
      await isolated.db.query(
        "DROP TRIGGER synthetic_cancel_failure ON ledger_writes; DROP FUNCTION public.synthetic_cancel_failure()",
      );
    }
    await answer(await call(card.cardKey), "order_cancelled");
    expect(await counts()).toEqual({ notices: 1, writes: 1, refunds: 0, alerts: 1 });
  });

  it("운영규정의 근거가 바뀌면 같은 금액이라도 새 카드로 보인다", async () => {
    const card = await show();
    await isolated.db.query("UPDATE operating_rules SET cancellation_fee_krw=1000 WHERE id=$1", [
      shop.operatingRulesId,
    ]);
    await answer(await call(card.cardKey), "card_stale");
    expect(await order()).toMatchObject({ status: "awaiting_payment" });
  });

  it("이미 취소된 주문 카드 재요청은 상태 안내만 하고 사장님 할 일을 더하지 않는다", async () => {
    const card = await show();
    await answer(await call(card.cardKey), "order_cancelled");
    const number = (
      await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId])
    ).rows[0]?.order_no;
    if (number === undefined) throw new Error("주문번호 누락");
    for (let i = 0; i < 2; i++) {
      const result = await withScope((db) =>
        prepareAiConfirmCard(
          db,
          { kind: "cancel", order_no: number },
          { ...identity(), now: clock, sourceMessageId: shop.messageId },
          { kind: "explicit", orderNo: number },
        ),
      );
      expect(result).toEqual({ unavailable: true, text: "지금은 할 수 없어요: 이미 취소된 주문이에요" });
    }
    expect((await isolated.db.query("SELECT id FROM handoffs WHERE shop_id=$1", [shop.shopId])).rowCount).toBe(0);
    expect(await counts()).toEqual({ notices: 1, writes: 1, refunds: 0, alerts: 0 });
  });
  it("기한 만료된 확인 요청에 실제 입금액이 이미 남은 경우 가정 입금을 더하지 않는다", async () => {
    await isolated.db.query("UPDATE orders SET status='payment_overdue' WHERE id=$1", [shop.orderId]);
    await isolated.db.query(
      "UPDATE payment_requests SET status='expired',expired_at=$2,claimed_at=$2,arrived_amount=20000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, clock],
    );
    const card = await show();
    expect(card.cancel?.refund).toMatchObject({ ifConfirmed: false, amount: 0 });
  });
});
