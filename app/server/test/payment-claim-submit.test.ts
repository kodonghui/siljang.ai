import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { showConfirmCard } from "../src/confirm-card-store";
import { pgConnector } from "../src/db";
import { eventKeys } from "../src/event-keys";
import { runDueJobs } from "../src/job-runner";
import { runnableJobs } from "../src/jobs";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { Secret } from "../src/settings";
import { createShopScope, shopDb, shopRequestDb } from "../src/shop-scope";
import { expireOrderSlotInTransaction, releaseCancelledOrderSlotsInTransaction } from "../src/slot-holds";
import { expectSchema } from "./support/contract";
import { describeDb, newUuid, TEST_DATABASE_URL, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

const NOW = new Date("2026-11-17T11:30:00Z"); // 20:30 KST
const LATE = new Date("2026-11-18T01:30:00Z"); // 다음 날 10:30 KST
const DUE = new Date("2026-11-18T02:00:00Z");
const CAP = new Date("2026-11-18T09:00:00Z");

describeDb("TASK-094 실제 API-071 결제 확인 요청", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>,
    shop: ShopFixture,
    clock: Date,
    key: string,
    roleUrl: string;
  const role = `claim094_${newUuid().replaceAll("-", "")}`;
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await isolated.db.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await isolated.db.query(
      readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
        ':"runtime_role"',
        `"${role}"`,
      ),
    );
    const database = (await isolated.db.query<{ name: string }>("SELECT current_database() AS name")).rows[0];
    const url = new URL(TEST_DATABASE_URL);
    url.pathname = `/${database?.name}`;
    url.username = role;
    url.password = "";
    roleUrl = url.toString();
  }, 30000);
  beforeEach(async () => {
    clock = NOW;
    shop = await createShop(isolated.db, "합성 결제 확인 가게");
    await issueTestBookingLink(isolated.db, shop);
    await linkTestChannel(isolated.db, shop.channelId);
    key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    await isolated.db.query(
      "UPDATE payment_requests SET issued_at=$2::timestamptz-interval '1 minute',delivered_at=$2,due_at=$3,due_cap_at=$4 WHERE id=$1",
      [shop.paymentRequestId, NOW, DUE, CAP],
    );
    await isolated.db.query(
      "INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day FROM orders WHERE id=$1",
      [shop.orderId],
    );
    await isolated.db.query(
      `INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status)
      SELECT shop_id,pickup_day,id,$2,$3,'held' FROM orders WHERE id=$1`,
      [shop.orderId, shop.paymentRequestId, eventKeys.hold(shop.orderId, shop.paymentRequestId)],
    );
  });
  afterAll(async () => {
    await isolated?.close();
    const db = testDb();
    await db.query(`DROP ROLE IF EXISTS "${role}"`).finally(() => db.close());
  });
  const scope = (connection = isolated.db) =>
    shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "owner_wait" }), connection);
  const show = () =>
    showConfirmCard(scope(), {
      kind: "payment_claim",
      customerId: shop.customerId,
      consultationId: shop.consultationId,
      orderId: shop.orderId,
      now: clock,
    });
  const call = (
    cardKey: string,
    options: { depositor?: string; skillKey?: string; user?: string; choice?: string } = {},
  ) => {
    const app = createApp({ connect: () => pgConnector(new Secret(roleUrl)), services: { now: () => clock } });
    return app.request(
      "/api/kakao/skills/card",
      {
        method: "POST",
        headers: { "content-type": "application/json", "Siljang-Skill-Key": options.skillKey ?? key },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "합성 카드 입력",
            block: { id: options.depositor === undefined ? "blk-card" : "depositor" },
            user: { id: options.user ?? shop.userKey, type: "botUserKey" },
          },
          action: {
            id: "synthetic-card",
            params: options.depositor === undefined ? {} : { depositor_name: options.depositor },
            clientExtra: { cardKey, choice: options.choice ?? "confirm" },
          },
        }),
      },
      testEnv(),
    );
  };
  const payment = async () =>
    (
      await isolated.db.query(
        "SELECT status,version,claimed_at,depositor_name,claim_card_id,arrived_amount,paid_at FROM payment_requests WHERE id=$1",
        [shop.paymentRequestId],
      )
    ).rows[0];
  const tasks = async () =>
    (
      await isolated.db.query(
        "SELECT id,kind,wait_status,wait_due_at,closed_at FROM owner_tasks WHERE shop_id=$1 AND payment_request_id=$2 ORDER BY kind",
        [shop.shopId, shop.paymentRequestId],
      )
    ).rows;
  const alerts = async () =>
    (await isolated.db.query("SELECT kind FROM owner_alerts WHERE shop_id=$1 ORDER BY kind", [shop.shopId])).rows;
  const slot = async () =>
    (await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1", [shop.orderId])).rows[0];
  const expiry = async (now: Date) => {
    const connection = pgConnector(new Secret(roleUrl));
    return scope(connection)
      .transaction((tx) =>
        expireOrderSlotInTransaction(tx, { orderId: shop.orderId, paymentRequestId: shop.paymentRequestId, now }),
      )
      .finally(() => connection.close());
  };
  async function waitRun(now: Date) {
    const connection = pgConnector(new Secret(roleUrl));
    const logs: unknown[] = [];
    const summary = await runDueJobs({
      db: connection,
      jobs: runnableJobs().filter((j) => j.name === "owner_wait"),
      now,
      log: (level, fields) => {
        if (level === "warn" || level === "error") logs.push(fields);
      },
    }).finally(() => connection.close());
    expect(summary.jobs.owner_wait?.failed ?? 0, JSON.stringify(logs)).toBe(0);
  }
  async function outcome(response: Response, expected: string) {
    expect(response.status).toBe(200);
    expect(response.headers.get("Siljang-Outcome")).toBe(expected);
    const body = await response.json();
    expectSchema("SkillTemplateResponse", body);
    return JSON.stringify(body);
  }
  it("#1 #3 #4, SPEC-024 #5: 기본 이름·할 일·알림을 한 번 만들고 상한까지 자리 유지", async () => {
    const card = await show();
    const responses = await Promise.all([call(card.cardKey), call(card.cardKey)]);
    expect(responses.map((r) => r.headers.get("Siljang-Outcome")).sort()).toEqual(["card_used", "payment_claimed"]);
    for (const response of responses)
      expect(await outcome(response, response.headers.get("Siljang-Outcome") ?? "")).toContain(
        "확인되면 알려 드릴게요",
      );
    expect(await payment()).toMatchObject({
      status: "claimed",
      version: 2,
      claimed_at: NOW,
      depositor_name: "시험손님",
      arrived_amount: null,
      paid_at: null,
      claim_card_id: expect.any(String),
    });
    expect(await tasks()).toEqual([
      expect.objectContaining({ kind: "payment_claim", wait_status: "waiting", wait_due_at: LATE }),
    ]);
    expect(await alerts()).toEqual([{ kind: "new_task" }]);
    await waitRun(new Date(LATE.getTime() - 1));
    expect(await alerts()).toHaveLength(1);
    await waitRun(LATE);
    await waitRun(DUE);
    expect(await expiry(DUE)).toEqual({ kind: "protected" });
    expect(await slot()).toEqual({ status: "held" });
    expect(await alerts()).toEqual([{ kind: "new_task" }, { kind: "task_realert" }]);
    expect((await isolated.db.query("SELECT kind FROM notifications WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { kind: "delay_notice" },
    ]);
    await waitRun(CAP);
    expect(await payment()).toMatchObject({ status: "expired" });
    expect(await slot()).toEqual({ status: "released" });
    expect((await isolated.db.query("SELECT status FROM orders WHERE id=$1", [shop.orderId])).rows[0]).toEqual({
      status: "payment_overdue",
    });
    expect(await tasks()).toContainEqual(
      expect.objectContaining({ kind: "payment_claim", wait_status: "closed_no_answer", closed_at: CAP }),
    );
    await waitRun(CAP);
    expect(await alerts()).toHaveLength(3);
  });
  it("같은 결제의 서로 다른 카드도 한 번만 요청을 남긴다", async () => {
    const a = await show(),
      b = await show();
    await outcome(await call(a.cardKey), "payment_claimed");
    expect(await outcome(await call(b.cardKey), "not_allowed_now")).toContain("이미 사장님께 알렸어요");
    expect(await tasks()).toHaveLength(1);
    expect(await alerts()).toHaveLength(1);
    expect(await payment()).toMatchObject({ status: "claimed", version: 2 });
  });
  it("#2 전용 블록 입금자 이름, 잘못된 입력은 쓰지 않음", async () => {
    const card = await show();
    await outcome(await call(card.cardKey, { depositor: " " }), "input_invalid");
    expect(await payment()).toMatchObject({ status: "open", claimed_at: null, depositor_name: null });
    await outcome(await call(card.cardKey, { depositor: "합성 입금자" }), "payment_claimed");
    expect(await payment()).toMatchObject({ status: "claimed", depositor_name: "합성 입금자" });
    const rows = await isolated.db.query(
      "SELECT payload::text AS value FROM confirm_cards WHERE shop_id=$1 UNION ALL SELECT body_masked FROM messages WHERE shop_id=$1",
      [shop.shopId],
    );
    expect(JSON.stringify(rows.rows)).not.toContain("합성 입금자");
  });
  it("#5 미입금 뒤 재요청은 연락처 안내만", async () => {
    const card = await show();
    await outcome(await call(card.cardKey), "payment_claimed");
    await isolated.db.query(
      "UPDATE payment_requests SET status='open',claim_rejected_at=$2,version=version+1 WHERE id=$1",
      [shop.paymentRequestId, NOW],
    );
    expect(await outcome(await call(card.cardKey), "not_allowed_now")).toContain(
      "사장님이 아직 들어온 입금을 찾지 못했어요",
    );
    expect(await alerts()).toHaveLength(1);
    expect(await tasks()).toHaveLength(1);
    const contact = (
      await isolated.db.query<{ contact_phone: string }>("SELECT contact_phone FROM shops WHERE id=$1", [shop.shopId])
    ).rows[0]?.contact_phone;
    expect(await outcome(await call(card.cardKey), "not_allowed_now")).toContain(contact);
  });
  it("두 카드·결제 기한 뒤 경합: 새 자리 없이 한 요청만", async () => {
    const a = await show(),
      b = await show();
    const nearDue = new Date(NOW.getTime() + 60_000);
    // 기한 수정으로 이전 카드가 무효화되지 않게 새 카드에서 누른다.
    await isolated.db.query("UPDATE payment_requests SET due_at=$2 WHERE id=$1", [shop.paymentRequestId, nearDue]);
    const c = await show(),
      d = await show();
    clock = nearDue;
    const [, r1, r2] = await Promise.all([expiry(clock), call(c.cardKey), call(d.cardKey)]);
    const outcomes = [r1.headers.get("Siljang-Outcome"), r2.headers.get("Siljang-Outcome")];
    if (!outcomes.includes("payment_claimed")) {
      expect(outcomes.every((value) => value === "card_stale" || value === "retry_needed")).toBe(true);
      await outcome(await call((await show()).cardKey), "payment_claimed");
    }
    expect(await payment()).toMatchObject({ status: "claimed", claimed_at: clock });
    expect(await slot()).toEqual({ status: "released" });
    expect((await tasks()).filter((t) => t.kind === "payment_claim")).toHaveLength(1);
    expect(a.cardKey).not.toBe(b.cardKey);
  });
  it("미전달·기한 상한 이후에는 확인 요청을 받지 않음", async () => {
    await isolated.db.query("UPDATE payment_requests SET delivered_at=NULL,due_at=due_cap_at WHERE id=$1", [
      shop.paymentRequestId,
    ]);
    const card = await show();
    expect(await outcome(await call(card.cardKey), "not_allowed_now")).toContain("결제 안내가 아직 전해지지 않았어요");
    await isolated.db.query("UPDATE payment_requests SET delivered_at=$2,due_at=$3 WHERE id=$1", [
      shop.paymentRequestId,
      NOW,
      DUE,
    ]);
    clock = CAP;
    expect(await outcome(await call(card.cardKey), "not_allowed_now")).toContain(
      "결제 기한이 지나 사장님이 확인하고 있어요",
    );
    expect(await payment()).toMatchObject({ status: "open", claimed_at: null });
    expect(await tasks()).toEqual([]);
  });
  it("새 금액 확인 전에는 예전 카드로 요청할 수 없다", async () => {
    const card = await show();
    await isolated.db.query(
      "UPDATE payment_requests SET amount=36000,requested_amount=35000,needs_amount_confirm=true,delivered_at=NULL,due_at=due_cap_at,version=version+1 WHERE id=$1",
      [shop.paymentRequestId],
    );
    expect(await outcome(await call(card.cardKey), "not_allowed_now")).toContain("새 금액을 먼저 확인해 주세요");
    expect(await payment()).toMatchObject({ status: "open", claimed_at: null, depositor_name: null });
    expect(await tasks()).toEqual([]);
  });
  it("가게가 바꾼 기다림 설정은 요청을 남길 때 적용한다", async () => {
    await isolated.db.query("UPDATE shops SET owner_wait_minutes=60 WHERE id=$1", [shop.shopId]);
    await outcome(await call((await show()).cardKey), "payment_claimed");
    expect(await tasks()).toEqual([expect.objectContaining({ wait_due_at: new Date("2026-11-18T00:30:00Z") })]);
    await isolated.db.query("UPDATE shops SET owner_wait_minutes=180 WHERE id=$1", [shop.shopId]);
    expect(await tasks()).toEqual([expect.objectContaining({ wait_due_at: new Date("2026-11-18T00:30:00Z") })]);
  });
  it("할 일 뒤 알림 쓰기 실패는 카드와 결제까지 되돌리고 재시도는 한 번만 남긴다", async () => {
    const card = await show();
    await isolated.db.query(`REVOKE INSERT ON owner_alerts FROM "${role}"`);
    try {
      await outcome(await call(card.cardKey), "retry_needed");
      expect(await payment()).toMatchObject({
        status: "open",
        claimed_at: null,
        claim_card_id: null,
        depositor_name: null,
      });
      expect(await tasks()).toEqual([]);
      expect(await alerts()).toEqual([]);
      expect(
        (await isolated.db.query("SELECT used_at FROM confirm_cards WHERE card_key=$1", [card.cardKey])).rows,
      ).toEqual([{ used_at: null }]);
    } finally {
      await isolated.db.query(`GRANT INSERT ON owner_alerts TO "${role}"`);
    }
    await outcome(await call(card.cardKey), "payment_claimed");
    expect(await tasks()).toHaveLength(1);
    expect(await alerts()).toHaveLength(1);
  });
  it("주문 취소가 먼저 주문 잠금을 잡으면 결제 확인 요청은 남기지 않는다", async () => {
    const card = await show();
    const connection = isolated.connect();
    let locked!: () => void, release!: () => void;
    const ready = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const resume = new Promise<void>((resolve) => {
      release = resolve;
    });
    // 취소 업무 전체는 후속 TASK의 범위. 같은 주문→결제 잠금 아래 취소 전이와 실제 자리 함수로 경합을 구성한다.
    const cancel = connection
      .transaction(async (tx) => {
        await tx.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [shop.orderId]);
        await tx.query("SELECT id FROM payment_requests WHERE id=$1 FOR UPDATE", [shop.paymentRequestId]);
        locked();
        await resume;
        await tx.query(
          "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='order_cancelled',version=version+1 WHERE id=$1",
          [shop.paymentRequestId, NOW],
        );
        await tx.query(
          "UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=$2,finished_at=$2,lock_version=lock_version+1 WHERE id=$1",
          [shop.orderId, NOW],
        );
        const shopTx = shopDb(createShopScope(shop.shopId, { kind: "job", job: "owner_wait" }), tx);
        await releaseCancelledOrderSlotsInTransaction(shopTx, { orderId: shop.orderId, now: NOW });
      })
      .finally(() => connection.close());
    await ready;
    try {
      // 주문이 실제로 잠긴 동안 카드 요청은 역순 잠금을 기다리지 않는다.
      await outcome(await call(card.cardKey), "retry_needed");
    } finally {
      release();
      await cancel;
    }
    await outcome(await call(card.cardKey), "not_allowed_now");
    expect(await payment()).toMatchObject({ status: "closed", claimed_at: null });
    expect(await slot()).toEqual({ status: "released" });
    expect(await tasks()).toEqual([]);
  });
  it("API-071 401, 422와 다른 손님의 일반 카드 거절", async () => {
    const card = await show();
    expect((await call(card.cardKey, { skillKey: "incorrect" })).status).toBe(401);
    expect((await call(card.cardKey, { choice: "invalid" })).status).toBe(422);
    await outcome(await call(card.cardKey, { user: "synthetic-other" }), "card_not_yours");
    expect(await tasks()).toEqual([]);
  });
});
