import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { sealAccountNumber } from "../src/account-number";
import { createApp } from "../src/app";
import { pressConfirmCard, showConfirmCard } from "../src/confirm-card-store";
import { pgConnector } from "../src/db";
import { handoffRevision } from "../src/handoff-revision";
import { runDueJobs } from "../src/job-runner";
import { runnableJobs } from "../src/jobs";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { ownerProductionOrder, writeOrderLedgerData } from "../src/order-output";
import { answerHandoffInTransaction } from "../src/owner-handoff-answer";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { expireOrderSlot, holdOrderSlot } from "../src/slot-holds";
import { collectLogs, describeDb, newUuid, TEST_DATABASE_URL, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { prepareOrderCardSource } from "./support/order-card";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

describeDb("TASK-083/084 실제 주문 요청", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, draft: ShopFixture, now: Date;
  let runtimeUrl: string;
  const { fc } = singleKeyCrypto();
  const account = "123-456-789012";
  const role = `request083_${newUuid().replaceAll("-", "")}`;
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
    shop = await createShop(isolated.db, "합성 주문 요청");
    await linkTestChannel(isolated.db, shop.channelId);
    await issueTestBookingLink(isolated.db, shop);
    now = new Date();
    await isolated.db.query("UPDATE business_calendars SET closed_weekdays='{}',daily_capacity=5 WHERE shop_id=$1", [
      shop.shopId,
    ]);
    await isolated.db.query("UPDATE customers SET channel_friend=false WHERE id=$1", [shop.customerId]);
    draft = await freshDraft(shop);
  });
  async function freshDraft(base: ShopFixture) {
    const draft = { ...base, draftId: newUuid(), quoteId: newUuid() };
    await isolated.db.query(
      "INSERT INTO order_drafts SELECT (jsonb_populate_record(NULL::order_drafts,to_jsonb(d)||$2::jsonb)).* FROM order_drafts d WHERE d.id=$1",
      [
        base.draftId,
        JSON.stringify({
          id: draft.draftId,
          status: "active",
          courier_pickup: true,
          consultation_id: base.consultationId,
        }),
      ],
    );
    await isolated.db.query(
      "INSERT INTO quotes SELECT (jsonb_populate_record(NULL::quotes,to_jsonb(q)||$2::jsonb)).* FROM quotes q WHERE q.id=$1",
      [base.quoteId, JSON.stringify({ id: draft.quoteId, draft_id: draft.draftId })],
    );
    await prepareOrderCardSource(isolated.db, draft, now);
    return draft;
  }
  afterAll(async () => {
    await isolated?.close();
    const admin = testDb();
    try {
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
    } finally {
      await admin.close();
    }
  });
  const identity = () => ({ customerId: shop.customerId, consultationId: shop.consultationId });
  const scoped = (db = isolated.db) =>
    shopRequestDb(createShopScope(shop.shopId, { kind: "customer", channelId: shop.channelId }), db);
  const show = () =>
    showConfirmCard(scoped(), {
      ...identity(),
      kind: "order_request",
      draftId: draft.draftId,
      sourceMessageId: shop.messageId,
      now,
    });
  const press = async (key: string, choice: "confirm" | "decline" = "confirm") => {
    const conn = pgConnector(new Secret(runtimeUrl));
    try {
      return await pressConfirmCard(scoped(conn), { ...identity(), cardKey: key, choice, now });
    } finally {
      await conn.close();
    }
  };
  async function apiPress(key: string, choice: "confirm" | "decline" = "confirm", actor = shop, at = now) {
    const logs = collectLogs();
    const api = createApp({
      connect: () => pgConnector(new Secret(runtimeUrl)),
      services: { now: () => at, fieldCrypto: fc },
      logSink: logs.sink,
    });
    const keyValue = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), actor.channelId, 1);
    const response = await api.request(
      "/api/kakao/skills/card",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Siljang-Skill-Key": keyValue },
        body: JSON.stringify({
          bot: { id: actor.botId },
          userRequest: {
            utterance: "확인",
            block: { id: "blk-card" },
            user: { id: actor.userKey, type: "botUserKey", properties: { isFriend: false } },
          },
          action: { id: "synthetic", params: {}, clientExtra: { cardKey: key, choice } },
        }),
      },
      testEnv(),
    );
    return {
      outcome: response.headers.get("Siljang-Outcome"),
      status: response.status,
      body: await response.json(),
      logs: logs.lines,
    };
  }
  const saved = () =>
    isolated.db.query(
      `SELECT o.order_no,o.status,o.details_confirmed_at,o.terms_consented_at,d.courier_pickup,d.allergy_consent,d.customer_phone,
       p.delivered_at,p.due_at,p.due_cap_at,h.status AS hold_status,n.status AS notice_status
       FROM orders o JOIN order_details d ON d.order_id=o.id
       LEFT JOIN payment_requests p ON p.order_id=o.id LEFT JOIN slot_holds h ON h.order_id=o.id
       LEFT JOIN notifications n ON n.order_id=o.id WHERE o.draft_id=$1`,
      [draft.draftId],
    );

  it("동의·버전·주문·자리·미전달 안내를 한 번 저장하고 동시 재시도는 처음 결과를 돌려준다", async () => {
    const card = await show();
    const answers = await Promise.all([press(card.cardKey), press(card.cardKey)]);
    expect(answers.map((a) => a.outcome).sort()).toEqual(["card_used", "order_requested"]);
    const first = answers.find((a) => a.outcome === "order_requested");
    expect(first?.text).toContain("결제가 확인되면 확정돼요");
    expect(first?.text).toContain("채널");
    expect(answers.find((a) => a.outcome === "card_used")?.firstResult?.text).toBe(first?.text);
    const result = await saved();
    expect(result.rows).toEqual([
      expect.objectContaining({
        order_no: expect.stringMatching(/^[A-Z0-9]{6,8}$/),
        status: "awaiting_payment",
        details_confirmed_at: now,
        terms_consented_at: now,
        courier_pickup: true,
        allergy_consent: "declined",
        customer_phone: "010-0000-0000",
        delivered_at: null,
        hold_status: "held",
        notice_status: "deferred",
      }),
    ]);
    expect(result.rows[0]?.due_at).toEqual(result.rows[0]?.due_cap_at);
  });
  it("SPEC-032 #6: 실제 주문 카드의 응답에서 결제 안내와 기한을 한 번 전한다", async () => {
    await isolated.db.query("UPDATE price_lists SET version=3 WHERE id=$1", [shop.priceListId]);
    const encrypted = await sealAccountNumber(fc, account, "payment_accounts.account_number", shop.shopId);
    await isolated.db.query("UPDATE payment_accounts SET account_number_enc=$2,account_last4=$3 WHERE id=$1", [
      shop.paymentAccountId,
      encrypted.enc,
      encrypted.last4,
    ]);
    const card = await show();
    const first = await apiPress(card.cardKey);
    expect(first.outcome).toBe("order_requested");
    for (const line of ["35,000원", "시험은행", "시험사장", account, "12시간"])
      expect(JSON.stringify(first.body)).toContain(line);
    expect(JSON.stringify(first.logs)).not.toContain(account);
    const rows = (await saved()).rows;
    expect(rows).toHaveLength(1);
    const row = rows[0];
    if (!row || !(row.due_cap_at instanceof Date)) throw new Error("synthetic payment missing");
    expect(row).toMatchObject({ delivered_at: now, notice_status: "delivered_on_reply", hold_status: "held" });
    expect(row.due_at).toEqual(new Date(Math.min(now.getTime() + 12 * 3600000, row.due_cap_at.getTime())));
    expect(
      (
        await isolated.db.query(
          `SELECT p.amount,d.amount AS detail_amount,q.amount AS quote_amount,l.version AS price_version
       FROM orders o JOIN payment_requests p ON p.order_id=o.id
       JOIN order_details d ON d.order_id=o.id AND d.version=1
       JOIN quotes q ON q.id=d.quote_id JOIN price_lists l ON l.id=q.price_list_id
       WHERE o.draft_id=$1`,
          [draft.draftId],
        )
      ).rows,
    ).toEqual([{ amount: 35000, detail_amount: 35000, quote_amount: 35000, price_version: 3 }]);
    const repeat = await apiPress(card.cardKey, "confirm", shop, new Date(now.getTime() + 1000));
    expect(repeat.outcome).toBe("card_used");
    expect(JSON.stringify(repeat.body)).not.toContain(account);
    expect((await saved()).rows).toEqual(rows);
    const stored = await isolated.db.query(
      `SELECT n.body,c.payload,m.body_masked FROM notifications n
       JOIN orders o ON o.id=n.order_id JOIN confirm_cards c ON c.order_id=o.id
       JOIN messages m ON m.consultation_id=o.consultation_id WHERE o.draft_id=$1`,
      [draft.draftId],
    );
    expect(stored.rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(stored.rows)).not.toContain(account);
  });

  it("계좌 복원 실패 시 주문·자리만 저장하고 같은 버튼 재시도에서 처음 전달한다", async () => {
    const card = await show();
    const first = await apiPress(card.cardKey);
    expect(first.outcome).toBe("order_requested");
    expect((await saved()).rows[0]).toMatchObject({ delivered_at: null, notice_status: "deferred" });
    const encrypted = await sealAccountNumber(fc, account, "payment_accounts.account_number", shop.shopId);
    await isolated.db.query("UPDATE payment_accounts SET account_number_enc=$2,account_last4=$3 WHERE id=$1", [
      shop.paymentAccountId,
      encrypted.enc,
      encrypted.last4,
    ]);
    const delivered = new Date(now.getTime() + 1000);
    const repeat = await apiPress(card.cardKey, "confirm", shop, delivered);
    expect(repeat.outcome).toBe("card_used");
    expect(JSON.stringify(repeat.body)).toContain(account);
    const rows = (await saved()).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ delivered_at: delivered, notice_status: "delivered_on_reply" });
  });

  it("전달 기록 뒤 결제 시계 쓰기가 실패하면 응답과 주문·안내가 함께 롤백된다", async () => {
    const encrypted = await sealAccountNumber(fc, account, "payment_accounts.account_number", shop.shopId);
    await isolated.db.query("UPDATE payment_accounts SET account_number_enc=$2,account_last4=$3 WHERE id=$1", [
      shop.paymentAccountId,
      encrypted.enc,
      encrypted.last4,
    ]);
    const key = (await show()).cardKey;
    const trigger = `fail_clock_${newUuid().replaceAll("-", "")}`;
    await isolated.db.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $f$
      BEGIN RAISE EXCEPTION 'synthetic clock write failed'; END;$f$;
      CREATE TRIGGER ${trigger} BEFORE UPDATE OF delivered_at ON payment_requests
      FOR EACH ROW WHEN (NEW.delivered_at IS NOT NULL) EXECUTE FUNCTION ${trigger}();`);
    try {
      const failed = await apiPress(key);
      expect(failed.outcome).toBe("retry_needed");
      expect(JSON.stringify(failed)).not.toContain(account);
      expect((await saved()).rowCount).toBe(0);
    } finally {
      await isolated.db.query(`DROP TRIGGER ${trigger} ON payment_requests; DROP FUNCTION ${trigger}();`);
    }
    const answers = await Promise.all([apiPress(key), apiPress(key)]);
    expect(answers.map((a) => a.outcome).sort()).toEqual(["card_used", "order_requested"]);
    expect(answers.filter((a) => JSON.stringify(a.body).includes(account))).toHaveLength(1);
    const rows = (await saved()).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ delivered_at: now, notice_status: "delivered_on_reply" });
  });
  it("안 할래요는 초안과 주문을 그대로 둔다", async () => {
    const card = await show();
    expect((await press(card.cardKey, "decline")).outcome).toBe("declined");
    expect((await saved()).rowCount).toBe(0);
    expect((await isolated.db.query("SELECT status FROM order_drafts WHERE id=$1", [draft.draftId])).rows[0]).toEqual({
      status: "active",
    });
  });
  it("한도 도달이면 주문 없이 한도 건만 남긴다", async () => {
    await isolated.db.query("UPDATE shops SET awaiting_payment_limit=1 WHERE id=$1", [shop.shopId]);
    const card = await show();
    const result = await press(card.cardKey);
    expect(result.outcome).toBe("order_limit_reached");
    expect(result.text).toContain("사장님이 확인한 뒤 알려 드릴게요");
    expect((await saved()).rowCount).toBe(0);
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE consultation_id=$1", [shop.consultationId])).rows,
    ).toEqual([{ reason: "order_limit" }]);
  });
  it("TASK-098 일반 기한 실행 뒤 같은 손님이 추가 수락 없이 새 주문을 요청할 수 있다", async () => {
    await isolated.db.query("UPDATE shops SET awaiting_payment_limit=1 WHERE id=$1", [shop.shopId]);
    expect((await press((await show()).cardKey)).outcome).toBe("order_limit_reached");
    await isolated.db.query(
      "UPDATE payment_requests SET issued_at=$2,delivered_at=$2,due_at=$3,due_cap_at=$3 WHERE id=$1",
      [shop.paymentRequestId, new Date(+now - 13 * 3600000), now],
    );
    const db = pgConnector(new Secret(runtimeUrl));
    const summary = await runDueJobs({
      db,
      jobs: runnableJobs().filter((j) => j.name === "payment_due"),
      now,
      log: () => {},
    }).finally(() => db.close());
    expect(summary.jobs.payment_due?.failed).toBe(0);
    expect((await isolated.db.query("SELECT status FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
      { status: "payment_overdue" },
    ]);
    expect((await press((await show()).cardKey)).outcome).toBe("order_requested");
    expect((await saved()).rowCount).toBe(1);
  });
  it("한도 0이면 기존 주문이 있어도 새 주문을 받는다", async () => {
    await isolated.db.query("UPDATE shops SET awaiting_payment_limit=0 WHERE id=$1", [shop.shopId]);
    expect((await press((await show()).cardKey)).outcome).toBe("order_requested");
    expect((await saved()).rowCount).toBe(1);
  });
  it("그날이 마감되면 주문·결제·자리 없이 가까운 날을 안내한다", async () => {
    await isolated.db.query(
      "INSERT INTO calendar_days(shop_id,day,closed,manually_closed_at) SELECT shop_id,pickup_day,false,now() FROM order_drafts WHERE id=$1",
      [draft.draftId],
    );
    const answer = await press((await show()).cardKey);
    expect(answer.outcome).toBe("day_full");
    expect(answer.text).toContain("그 사이 그날이 다 찼어요");
    expect((await saved()).rowCount).toBe(0);
  });
  it("API-071 수신과 두 예외의 소비, 다음 실제 카드의 새 한도 건을 같은 상담에서 확인한다", async () => {
    await isolated.db.query("UPDATE shops SET awaiting_payment_limit=1 WHERE id=$1", [shop.shopId]);
    // 마감일 + 한도 예외를 둘 다 준비한다. 건의 원본은 서로 다른 검증된 수신이다.
    const source2 = newUuid();
    await isolated.db.query(
      "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked) VALUES($1,$2,$3,'inbound','customer','text',$1::uuid::text,'합성 날짜 부탁')",
      [source2, shop.shopId, shop.consultationId],
    );
    const day = (
      await isolated.db.query<{ day: string }>("SELECT pickup_day::text AS day FROM order_drafts WHERE id=$1", [
        draft.draftId,
      ])
    ).rows[0]?.day;
    await isolated.db.query("INSERT INTO calendar_days(shop_id,day,manually_closed_at) VALUES($1,$2,$3)", [
      shop.shopId,
      day,
      now,
    ]);
    const limitId = newUuid(),
      dayId = newUuid();
    await isolated.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason,status,answer_text,answered_at,limit_decision,limit_accept_expires_at,created_at) VALUES($1,$2,$3,$4,'order_limit','answered','합성 수락',$5,'accepted',$5::timestamptz+interval '24 hours',$5)",
      [limitId, shop.shopId, shop.consultationId, shop.messageId, now],
    );
    await isolated.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason,status,answer_text,answered_at,requested_day,day_decision,day_accept_expires_at,created_at) VALUES($1,$2,$3,$4,'closed_day','answered','합성 수락',$5,$6,'accepted',$5::timestamptz+interval '24 hours',$5)",
      [dayId, shop.shopId, shop.consultationId, source2, now, day],
    );
    const card = await show();
    const result = await apiPress(card.cardKey);
    expect(result).toMatchObject({ status: 200, outcome: "order_requested" });
    expect(JSON.stringify(result.body)).toContain("결제가 확인되면 확정돼요");
    expect(JSON.stringify(result)).not.toMatch(/010-0000-0000|시험손님/);
    const linked = (await isolated.db.query<{ id: string }>("SELECT id FROM orders WHERE draft_id=$1", [draft.draftId]))
      .rows[0]?.id;
    const used = await isolated.db.query(
      "SELECT id,limit_used_order_id,day_used_order_id FROM handoffs WHERE id=ANY($1::uuid[]) ORDER BY id",
      [[limitId, dayId]],
    );
    expect(used.rows).toEqual(
      expect.arrayContaining([
        { id: limitId, limit_used_order_id: linked, day_used_order_id: null },
        { id: dayId, limit_used_order_id: null, day_used_order_id: linked },
      ]),
    );
    expect((await isolated.db.query("SELECT overbooked FROM slot_holds WHERE order_id=$1", [linked])).rows).toEqual([
      { overbooked: true },
    ]);
    const replay = await apiPress(card.cardKey);
    expect(replay.outcome).toBe("card_used");
    expect(replay.body).toEqual(result.body);
    draft = await freshDraft(shop);
    const next = await show();
    const rejected = await apiPress(next.cardKey);
    expect(rejected.outcome).toBe("order_limit_reached");
    expect((await saved()).rowCount).toBe(0);
    expect(
      (
        await isolated.db.query(
          "SELECT h.status,m.kind,m.body_masked FROM handoffs h JOIN messages m ON m.id=h.source_message_id WHERE h.shop_id=$1 AND h.reason='order_limit' AND h.status='open'",
          [shop.shopId],
        )
      ).rows,
    ).toEqual([{ status: "open", kind: "card", body_masked: "규정에 동의하고 주문 요청" }]);
  });
  it("주문 내용 저장 실패 뒤 전체 쓰기와 카드 사용을 되돌려 같은 카드 재시도 가능", async () => {
    const card = await show();
    const constraint = `fail083_${newUuid().replaceAll("-", "")}`;
    await isolated.db.query(
      `ALTER TABLE order_details ADD CONSTRAINT ${constraint} CHECK(order_id IS NULL OR customer_phone<>'010-0000-0000') NOT VALID`,
    );
    try {
      const failed = await apiPress(card.cardKey);
      expect(failed.outcome).toBe("retry_needed");
      expect(failed.status).toBe(200);
      expect(JSON.stringify(failed)).not.toContain("010-0000-0000");
      expect((await saved()).rowCount).toBe(0);
      expect(
        (
          await isolated.db.query("SELECT used_at,order_id FROM confirm_cards WHERE shop_id=$1 AND card_key=$2", [
            shop.shopId,
            card.cardKey,
          ])
        ).rows,
      ).toEqual([{ used_at: null, order_id: null }]);
    } finally {
      await isolated.db.query(`ALTER TABLE order_details DROP CONSTRAINT ${constraint}`);
    }
    expect((await apiPress(card.cardKey)).outcome).toBe("order_requested");
  });
  it("변경된 주문자 정보의 기존 카드에서 주문 생성 없이 새 카드", async () => {
    const card = await show();
    await isolated.db.query("UPDATE order_drafts SET customer_name='변경 합성 주문자' WHERE id=$1", [draft.draftId]);
    expect((await apiPress(card.cardKey)).outcome).toBe("card_stale");
    expect((await saved()).rowCount).toBe(0);
  });
  it.each(["orderer", "allergy", "zero"] as const)(
    "부족한 전용 입력 또는 0원은 주문 없이 되돌린다: %s",
    async (kind) => {
      const card = await show();
      if (kind === "orderer")
        await isolated.db.query("UPDATE order_drafts SET customer_name=NULL,customer_phone=NULL WHERE id=$1", [
          draft.draftId,
        ]);
      else if (kind === "allergy")
        await isolated.db.query(
          "UPDATE order_drafts SET allergy_consent=NULL,allergy_consent_at=NULL,allergy_consent_version=NULL WHERE id=$1",
          [draft.draftId],
        );
      else await isolated.db.query("UPDATE quotes SET amount=0 WHERE id=$1", [draft.quoteId]);
      const result = await apiPress(card.cardKey);
      expect(result.outcome).toBe("not_allowed_now");
      expect((await saved()).rowCount).toBe(0);
      if (kind === "orderer") expect(JSON.stringify(result.body)).toContain("주문자 정보");
      else if (kind === "allergy") expect(JSON.stringify(result.body)).toContain("알레르기 정보");
      else
        expect(
          (await isolated.db.query("SELECT reason FROM handoffs WHERE consultation_id=$1", [shop.consultationId])).rows,
        ).toEqual([{ reason: "cannot_answer" }]);
    },
  );
  it("맞춤 범위 견적은 요청 금액 및 내용 저장, 자리/결제 없이 사장님 할 일과 알림", async () => {
    await isolated.db.query(
      "UPDATE order_drafts SET order_kind='custom',allergy_consent='agreed',allergy_answer='합성전용표식' WHERE id=$1",
      [draft.draftId],
    );
    await isolated.db.query(
      "UPDATE quotes SET order_kind='custom',display_kind='range',amount=50000,amount_max=70000 WHERE id=$1",
      [draft.quoteId],
    );
    await isolated.db.query("UPDATE shops SET awaiting_payment_limit=1 WHERE id=$1", [shop.shopId]);
    const result = await apiPress((await show()).cardKey);
    expect(result.outcome).toBe("order_requested");
    expect(JSON.stringify(result)).not.toContain("합성전용표식");
    expect((await saved()).rows).toEqual([
      expect.objectContaining({
        status: "requested",
        hold_status: null,
        notice_status: null,
        allergy_consent: "agreed",
      }),
    ]);
    const order = (
      await isolated.db.query<{ id: string; amount: number }>("SELECT id,amount FROM orders WHERE draft_id=$1", [
        draft.draftId,
      ])
    ).rows[0];
    expect(order?.amount).toBe(50000);
    expect((await isolated.db.query("SELECT kind FROM owner_tasks WHERE order_id=$1", [order?.id])).rows).toEqual([
      { kind: "custom_order" },
    ]);
    const owner = shopRequestDb(createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }), isolated.db);
    expect(await ownerProductionOrder(owner, order?.id ?? "")).toMatchObject({ allergyAnswer: "합성전용표식" });
    await writeOrderLedgerData(owner, order?.id ?? "", async (row) => {
      expect(JSON.stringify(row)).not.toContain("합성전용표식");
    });
    await expect(ownerProductionOrder(scoped(), order?.id ?? "")).rejects.toMatchObject({ code: "not_found" });
  });
  it("가게/손님 다른 카드와 없는 카드는 같은 응답이며 원본 주문은 생기지 않는다", async () => {
    const card = await show(),
      other = await createShop(isolated.db, "다른 합성가게");
    await issueTestBookingLink(isolated.db, other);
    await linkTestChannel(isolated.db, other.channelId);
    const a = await apiPress(card.cardKey, "confirm", other),
      b = await apiPress("missing-card-key-1234", "confirm", other);
    expect(a.outcome).toBe("card_not_yours");
    expect(a.body).toEqual(b.body);
    expect((await saved()).rowCount).toBe(0);
  });
  it("같은 날의 마지막 자리에서 다른 손님 주문 경합은 하나만 성공", async () => {
    await isolated.db.query("UPDATE business_calendars SET daily_capacity=1 WHERE shop_id=$1", [shop.shopId]);
    const card = await show();
    const guest = newUuid(),
      consultation = newUuid(),
      source = newUuid(),
      userKey = "synthetic-second-guest";
    await isolated.db.query("INSERT INTO customers(id,shop_id,kakao_channel_id,kakao_user_key) VALUES($1,$2,$3,$4)", [
      guest,
      shop.shopId,
      shop.channelId,
      userKey,
    ]);
    await isolated.db.query("INSERT INTO consultations(id,shop_id,customer_id) VALUES($1,$2,$3)", [
      consultation,
      shop.shopId,
      guest,
    ]);
    await isolated.db.query(
      "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked) VALUES($1,$2,$3,'inbound','customer','text',$1::uuid::text,'합성 주문')",
      [source, shop.shopId, consultation],
    );
    const second = await freshDraft({
      ...shop,
      consultationId: consultation,
      customerId: guest,
      userKey,
      messageId: source,
    });
    await isolated.db.query("UPDATE order_drafts SET consultation_id=$2 WHERE id=$1", [second.draftId, consultation]);
    const otherCard = await showConfirmCard(scoped(), {
      customerId: guest,
      consultationId: consultation,
      kind: "order_request",
      draftId: second.draftId,
      sourceMessageId: source,
      now,
    });
    const results = await Promise.all([apiPress(card.cardKey), apiPress(otherCard.cardKey, "confirm", second)]);
    expect(results.map((x) => x.outcome).sort()).toEqual(["day_full", "order_requested"]);
    expect(
      (
        await isolated.db.query("SELECT count(*)::int AS n FROM orders WHERE draft_id=ANY($1::uuid[])", [
          [draft.draftId, second.draftId],
        ])
      ).rows,
    ).toEqual([{ n: 1 }]);
    const rejected = results.find((x) => x.outcome === "day_full");
    expect(rejected?.body).toMatchObject({ template: { quickReplies: expect.any(Array) } });
  });
  it("SPEC-015 #8: 자리를 먼저 잡지 않으면 결제 안내 대기 저장 자체가 실패하는 시험", async () => {
    const name = `slot_first_${newUuid().replaceAll("-", "")}`;
    await isolated.db.query(`CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
      IF NOT EXISTS(SELECT 1 FROM slot_holds h WHERE h.shop_id=NEW.shop_id AND h.order_id=NEW.order_id AND h.status='held') THEN
        RAISE EXCEPTION 'slot before notice required';
      END IF; RETURN NEW; END;$f$;
      CREATE TRIGGER ${name} BEFORE INSERT ON notifications FOR EACH ROW WHEN (NEW.kind='payment_request') EXECUTE FUNCTION ${name}();`);
    try {
      expect((await apiPress((await show()).cardKey)).outcome).toBe("order_requested");
    } finally {
      await isolated.db.query(`DROP TRIGGER ${name} ON notifications; DROP FUNCTION ${name}();`);
    }
    expect((await saved()).rows[0]).toMatchObject({
      hold_status: "held",
      notice_status: "deferred",
      delivered_at: null,
    });
  });
  it("같은 가게 주문번호 충돌은 다시 뽑고 한 주문만 생성", async () => {
    await isolated.db.query("UPDATE orders SET order_no='AAAAAAAA' WHERE id=$1", [shop.orderId]);
    const card = await show();
    const rng = vi.spyOn(crypto, "getRandomValues");
    rng.mockImplementationOnce((array) => {
      (array as Uint8Array).fill(10);
      return array;
    });
    try {
      expect((await press(card.cardKey)).outcome).toBe("order_requested");
    } finally {
      rng.mockRestore();
    }
    expect((await saved()).rows[0]?.order_no).not.toBe("AAAAAAAA");
  });
  it("사장님 마감일 수락과 같은 상담 카드가 경합해도 교착 없이 순서대로 처리", async () => {
    const date = (
      await isolated.db.query<{ day: string }>("SELECT pickup_day::text AS day FROM order_drafts WHERE id=$1", [
        draft.draftId,
      ])
    ).rows[0]?.day;
    await isolated.db.query("INSERT INTO calendar_days(shop_id,day,manually_closed_at) VALUES($1,$2,$3)", [
      shop.shopId,
      date,
      now,
    ]);
    const id = newUuid();
    await isolated.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason,requested_day,created_at) VALUES($1,$2,$3,$4,'closed_day',$5,$6)",
      [id, shop.shopId, shop.consultationId, shop.messageId, date, now],
    );
    const card = await show(),
      conn = isolated.connect(),
      owner = shopRequestDb(createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }), conn);
    try {
      const revision = await owner.transaction(async (tx) => {
        const row = await tx.found<{ revision: string }>(
          "SELECT xmin::text AS revision FROM handoffs WHERE shop_id=$1 AND id=$2",
          [id],
        );
        return handoffRevision(tx, id, row.revision);
      });
      const [answer, result] = await Promise.all([
        owner.transaction((tx) =>
          answerHandoffInTransaction(
            tx,
            id,
            shop.ownerId,
            { revision, text: null, day: "accepted", limit: null },
            now,
            false,
          ),
        ),
        apiPress(card.cardKey),
      ]);
      expect(answer.delivery).toBe("deferred");
      expect(["order_requested", "day_full"]).toContain(result.outcome);
      const h = (await isolated.db.query("SELECT status,day_used_order_id FROM handoffs WHERE id=$1", [id])).rows[0];
      expect(h?.status).toBe("answered");
      expect(Boolean(h?.day_used_order_id)).toBe(result.outcome === "order_requested");
    } finally {
      await conn.close();
    }
  });
  it("기존 결제 기한 실행기의 자리 해제와 다른 주문 요청을 함께 실행해도 교착/자리 초과가 없다", async () => {
    await isolated.db.query("UPDATE business_calendars SET daily_capacity=1 WHERE shop_id=$1", [shop.shopId]);
    const existing = { orderId: shop.orderId, paymentRequestId: shop.paymentRequestId, now };
    expect((await holdOrderSlot(scoped(), existing)).kind).toBe("held");
    await isolated.db.query(
      "UPDATE payment_requests SET issued_at=$2::timestamptz-interval '3 hours',delivered_at=$2::timestamptz-interval '2 hours',due_at=$2::timestamptz-interval '1 second' WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    const card = await show(),
      other = isolated.connect();
    try {
      const [expired, requested] = await Promise.all([
        expireOrderSlot(scoped(other), existing),
        apiPress(card.cardKey),
      ]);
      expect(expired.kind).toBe("expired");
      expect(["day_full", "order_requested"]).toContain(requested.outcome);
      expect(
        (
          await isolated.db.query("SELECT count(*)::int AS n FROM slot_holds WHERE shop_id=$1 AND status='held'", [
            shop.shopId,
          ])
        ).rows,
      ).toEqual([{ n: requested.outcome === "order_requested" ? 1 : 0 }]);
    } finally {
      await other.close();
    }
  });
  it("교체된 주문 카드를 실제로 쓰면 예전 키도 연결된 주문의 첫 결과만 되돌린다", async () => {
    const original = await show();
    await isolated.db.query("UPDATE order_drafts SET customer_name='새 합성 주문자' WHERE id=$1", [draft.draftId]);
    const replacement = await press(original.cardKey);
    expect(replacement.outcome).toBe("card_stale");
    const first = await press(replacement.card?.cardKey ?? "missing_card_key_1234");
    expect(first.outcome).toBe("order_requested");
    const replay = await press(original.cardKey);
    expect(replay).toMatchObject({
      outcome: "card_used",
      firstResult: { outcome: "order_requested", text: first.text },
    });
    expect((await saved()).rowCount).toBe(1);
  });
  it("휴무로 바뀌면 손님 주문과 날짜 예외 소비가 없다", async () => {
    const card = await show();
    await isolated.db.query(
      "INSERT INTO calendar_days(shop_id,day,closed) SELECT shop_id,pickup_day,true FROM order_drafts WHERE id=$1",
      [draft.draftId],
    );
    expect((await apiPress(card.cardKey)).outcome).toBe("day_full");
    expect((await saved()).rowCount).toBe(0);
  });
  it("한도 예외로도 마감일 자리를 못 잡으면 예외가 남는다", async () => {
    await isolated.db.query("UPDATE shops SET awaiting_payment_limit=1 WHERE id=$1", [shop.shopId]);
    const id = newUuid();
    await isolated.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason,status,answer_text,answered_at,limit_decision,limit_accept_expires_at,created_at) VALUES($1,$2,$3,$4,'order_limit','answered','합성 수락',$5,'accepted',$5::timestamptz+interval '24 hours',$5)",
      [id, shop.shopId, shop.consultationId, shop.messageId, now],
    );
    await isolated.db.query(
      "INSERT INTO calendar_days(shop_id,day,manually_closed_at) SELECT shop_id,pickup_day,now() FROM order_drafts WHERE id=$1",
      [draft.draftId],
    );
    expect((await apiPress((await show()).cardKey)).outcome).toBe("day_full");
    expect((await saved()).rowCount).toBe(0);
    expect((await isolated.db.query("SELECT limit_used_order_id FROM handoffs WHERE id=$1", [id])).rows).toEqual([
      { limit_used_order_id: null },
    ]);
  });
  it("마감일 추가 수락은 해당 상담의 한 주문에만 쓰이고 둘째 주문은 day_full", async () => {
    await isolated.db.query("UPDATE shops SET awaiting_payment_limit=0 WHERE id=$1", [shop.shopId]);
    const day = (
      await isolated.db.query<{ day: string }>("SELECT pickup_day::text AS day FROM order_drafts WHERE id=$1", [
        draft.draftId,
      ])
    ).rows[0]?.day;
    const id = newUuid();
    await isolated.db.query("INSERT INTO calendar_days(shop_id,day,manually_closed_at) VALUES($1,$2,$3)", [
      shop.shopId,
      day,
      now,
    ]);
    await isolated.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason,status,answer_text,answered_at,requested_day,day_decision,day_accept_expires_at,created_at) VALUES($1,$2,$3,$4,'closed_day','answered','합성 수락',$5,$6,'accepted',$5::timestamptz+interval '24 hours',$5)",
      [id, shop.shopId, shop.consultationId, shop.messageId, now, day],
    );
    expect((await apiPress((await show()).cardKey)).outcome).toBe("order_requested");
    const used = (await isolated.db.query("SELECT day_used_order_id FROM handoffs WHERE id=$1", [id])).rows;
    expect(used[0]?.day_used_order_id).toBeTruthy();
    draft = await freshDraft(shop);
    expect((await apiPress((await show()).cardKey)).outcome).toBe("day_full");
    expect((await saved()).rowCount).toBe(0);
    expect((await isolated.db.query("SELECT day_used_order_id FROM handoffs WHERE id=$1", [id])).rows).toEqual(used);
  });
  it("다른 열린 에스컬레이션이 있으면 실제 주문 뒤에도 사장님 답 기다림", async () => {
    await isolated.db.query(
      "INSERT INTO handoffs(shop_id,consultation_id,source_message_id,reason,created_at) VALUES($1,$2,$3,'cannot_answer',$4)",
      [shop.shopId, shop.consultationId, shop.messageId, now],
    );
    expect((await apiPress((await show()).cardKey)).outcome).toBe("order_requested");
    expect(
      (await isolated.db.query("SELECT status FROM consultations WHERE id=$1", [shop.consultationId])).rows,
    ).toEqual([{ status: "awaiting_owner" }]);
  });
});
