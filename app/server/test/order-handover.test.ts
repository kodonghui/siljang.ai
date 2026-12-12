import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { showConfirmCard } from "../src/confirm-card-store";
import { closeIdleConsultation } from "../src/consultation-idle";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { ApiError } from "../src/problem";
import { purgeOrder } from "../src/purge-order";
import { Secret } from "../src/settings";
import { createShopScope, type ShopDb, shopRequestDb } from "../src/shop-scope";
import { accessLogRows, failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { collectLogs, describeDb, newRequestKey, newUuid, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createTestRole, roleConnection } from "./support/purge-role";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

const commands = ["handover", "no-pickup", "discard"] as const;
type Command = (typeof commands)[number];
type Order = {
  status: string;
  pickupDay: string;
  revision: string;
  production: {
    revision: string;
    handedOverAt: string | null;
    handoverKind: string | null;
    noPickupAt: string | null;
    discardedAt: string | null;
  };
};

describeDb("TASK-136·137 / API-054·055·056 인도·미수령·폐기", () => {
  const role = `handover_${newUuid().replaceAll("-", "")}`;
  const { fc } = singleKeyCrypto();
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>;
  let shop: ShopFixture;
  let logs = collectLogs();
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await createTestRole(isolated.db, role, "app");
  }, 30_000);
  afterAll(async () => {
    await isolated?.close();
    const admin = testDb();
    await admin.query(`DROP ROLE IF EXISTS "${role}"`).finally(() => admin.close());
  });
  beforeEach(async () => {
    shop = await createShop(isolated.db, "합성 인도");
    await issueTestBookingLink(isolated.db, shop);
    await linkTestChannel(isolated.db, shop.channelId);
    logs = collectLogs();
  });
  const connect = () => roleConnection(isolated.connect(), role);
  async function request(
    path: string,
    body?: unknown,
    options: { key?: string; anonymous?: boolean; failLog?: boolean } = {},
  ) {
    return createApp({
      connect: options.failLog ? failingAccessInsert(connect) : connect,
      scopes: {
        owner: async () => {
          if (options.anonymous) throw new ApiError("unauthenticated");
          return createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId });
        },
      },
      services: { fieldCrypto: fc },
      logSink: logs.sink,
    }).request(
      `https://siljang.example/api/owner/${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": options.key ?? newRequestKey(),
          "cf-connecting-ip": "203.0.113.24",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );
  }
  const path = (command: Command, orderId = shop.orderId) => `orders/${orderId}/${command}`;
  const input = (command: Command, baseRevision: string) =>
    command === "handover" ? { baseRevision, kind: "pickup" } : { baseRevision };
  const command = (action: Command, rev: string) => request(path(action), input(action, rev));
  const scope = () => createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" });
  const scoped = (fn: (db: ShopDb) => Promise<unknown>, job = "consultation_idle") =>
    shopRequestDb(createShopScope(shop.shopId, { kind: "job", job }), isolated.db).transaction(fn);
  async function showCard(kind: "cancel" | "change_request", now = new Date()) {
    const db = connect();
    return showConfirmCard(shopRequestDb(scope(), db), {
      kind,
      orderId: shop.orderId,
      customerId: shop.customerId,
      consultationId: shop.consultationId,
      ...(kind === "change_request" ? { proposedChanges: { lettering: "합성 문구" } } : {}),
      now,
    }).finally(() => db.close());
  }
  async function confirmCard(cardKey: string, now = new Date()) {
    const skillKey = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    return createApp({ connect, services: { now: () => now, fieldCrypto: fc }, logSink: logs.sink }).request(
      "/api/kakao/skills/card",
      {
        method: "POST",
        headers: { "content-type": "application/json", "Siljang-Skill-Key": skillKey },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "합성 입력",
            block: { id: "blk-card" },
            user: { id: shop.userKey, type: "botUserKey" },
          },
          action: { id: "synthetic-card", params: {}, clientExtra: { cardKey, choice: "confirm" } },
        }),
      },
      testEnv(),
    );
  }
  const handover = (baseRevision: string) =>
    request(path("handover"), { baseRevision, kind: "pickup", confirm: ["not_pickup_day"] });
  async function linkedLedger() {
    await isolated.db.query(
      "INSERT INTO ledger_links(shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref) VALUES($1,$2,'합성 장부','{}',$3)",
      [shop.shopId, newUuid(), newUuid()],
    );
  }
  async function requestedChange() {
    const card = await showCard("change_request");
    const confirmed = await confirmCard(card.cardKey);
    expect(confirmed.headers.get("Siljang-Outcome"), await confirmed.text()).toBe("change_requested");
    const change = (
      await isolated.db.query<{ id: string }>(
        "SELECT id FROM change_requests WHERE order_id=$1 AND status='requested'",
        [shop.orderId],
      )
    ).rows[0];
    if (!change) throw new Error("합성 변경 요청 없음");
    return change.id;
  }
  const decideChange = (id: string, direction: "same" | "up") =>
    request(`change-requests/${id}/decision`, {
      baseRevision: "1",
      decision: "accept",
      amountDirection: direction,
      ...(direction === "up" ? { amountDifference: 20000 } : {}),
    });
  async function issueDifference(id: string) {
    const response = await decideChange(id, "up");
    const body = (await response.json()) as { paymentRequest?: { paymentRequestId: string; revision: string } };
    expect(response.status, JSON.stringify(body)).toBe(200);
    if (!body.paymentRequest) throw new Error("합성 차액 안내 없음");
    return body.paymentRequest;
  }
  async function pickupToday() {
    await isolated.db.transaction(async (tx) => {
      // 같은 날의 픽업 시각 전 인도를 확인하며 현지 자정 직전에도 날짜를 넘기지 않는다.
      const row = (
        await tx.query<{ pickup: Date; day: string }>(
          `SELECT least(now()+interval '5 minutes', date_trunc('day',now(),s.time_zone)+interval '1 day'-interval '1 millisecond') AS pickup,
         (now() AT TIME ZONE s.time_zone)::date::text AS day FROM shops s WHERE id=$1`,
          [shop.shopId],
        )
      ).rows[0];
      if (!row) throw new Error("합성 픽업 시각 없음");
      await tx.query("INSERT INTO calendar_days(shop_id,day) VALUES($1,$2) ON CONFLICT DO NOTHING", [
        shop.shopId,
        row.day,
      ]);
      await tx.query("UPDATE orders SET pickup_at=$2,pickup_day=$3 WHERE id=$1", [shop.orderId, row.pickup, row.day]);
      await tx.query("UPDATE order_details SET pickup_at=$2 WHERE order_id=$1", [shop.orderId, row.pickup]);
      await tx.query("UPDATE slot_holds SET day=$2 WHERE order_id=$1", [shop.orderId, row.day]);
    });
  }
  async function remake() {
    const id = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,price_list_id,operating_rules_id,
         pickup_at,pickup_day,amount,remake_of_order_id,confirmed_at)
         SELECT $2,shop_id,'REMAKE',customer_id,consultation_id,kind,'confirmed',price_list_id,operating_rules_id,
         pickup_at,pickup_day,0,id,confirmed_at FROM orders WHERE id=$1`,
        [shop.orderId, id],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,flavor_option_id,
         allergy_consent,allergy_consent_version,allergy_consent_at,amount)
         SELECT shop_id,$2,1,'remake',price_list_id,pickup_at,size_option_id,flavor_option_id,
         allergy_consent,allergy_consent_version,allergy_consent_at,0 FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId, id],
      );
      await tx.query("INSERT INTO productions(shop_id,order_id) VALUES($1,$2)", [shop.shopId, id]);
      await tx.query(
        `INSERT INTO slot_holds(shop_id,day,order_id,hold_key,status,fixed_at)
         SELECT shop_id,pickup_day,id,$2,'fixed',now() FROM orders WHERE id=$1`,
        [id, `hold:${id}:remake`],
      );
    });
    return id;
  }
  async function paid(pickup = new Date(Date.now() - 600_000)) {
    const payment = newUuid(),
      now = new Date();
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE order_details SET pickup_at=$2 WHERE order_id=$1", [shop.orderId, pickup]);
      await tx.query(
        "UPDATE payment_requests SET status='paid',arrived_amount=amount,arrived_at=$2,paid_at=$2 WHERE id=$1",
        [shop.paymentRequestId, now],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
        [payment, shop.shopId, shop.orderId, shop.paymentRequestId, now],
      );
      await tx.query(
        `UPDATE orders SET status='confirmed',confirmed_at=$2,confirmed_payment_id=$3,pickup_at=$4,
         pickup_day=($4::timestamptz AT TIME ZONE 'Asia/Seoul')::date,lock_version=lock_version+1 WHERE id=$1`,
        [shop.orderId, now, payment, pickup],
      );
      await tx.query("INSERT INTO productions(shop_id,order_id) VALUES($1,$2)", [shop.shopId, shop.orderId]);
      await tx.query(
        "INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day FROM orders WHERE id=$1 ON CONFLICT DO NOTHING",
        [shop.orderId],
      );
      await tx.query(
        `INSERT INTO slot_holds(shop_id,day,order_id,hold_key,status,fixed_at,payment_request_id)
         SELECT shop_id,pickup_day,id,$2,'fixed',$3,$4 FROM orders WHERE id=$1`,
        [shop.orderId, `hold:${shop.orderId}:${shop.paymentRequestId}`, now, shop.paymentRequestId],
      );
    });
  }
  async function detail(orderId = shop.orderId): Promise<Order> {
    const response = await request(`orders/${orderId}`);
    const body = await response.json();
    expect(response.status, JSON.stringify(body) + logs.lines.join("\n")).toBe(200);
    return body as Order;
  }
  async function result(response: Response, expected = "done"): Promise<Order> {
    const body = await response.json();
    expect(response.status, JSON.stringify(body) + logs.lines.join("\n")).toBe(200);
    expectSchema("OrderCommandResult", body);
    expect(body).toMatchObject({ outcome: expected, paymentRequest: null });
    return (body as { order: Order }).order;
  }

  it.each(commands)("%s: 계약 401·404·409·422·기본 오류와 접속기록 롤백", async (action) => {
    const other = await createShop(isolated.db, "합성 다른 가게");
    await expectProblem(await request(path(action), input(action, "1"), { anonymous: true }), "unauthenticated");
    await expectProblem(await request(path(action), {}), "validation_failed");
    await expectProblem(await request(path(action, other.orderId), input(action, "1")), "not_found");
    await expectProblem(await command(action, "1"), "invalid_state");
    await paid();
    if (action === "discard") await result(await command("no-pickup", (await detail()).revision));
    const before = await detail();
    await expectProblem(await command(action, "old"), "version_conflict");
    const key = newRequestKey();
    await expectProblem(
      await request(path(action), input(action, before.revision), { key, failLog: true }),
      "internal",
    );
    expect(await detail()).toEqual(before);
    const saved = await result(await request(path(action), input(action, before.revision), { key }));
    const replay = await request(path(action), input(action, before.revision), { key });
    expect(replay.headers.get("idempotency-replayed")).toBe("true");
    expect(await result(replay)).toEqual(saved);
    await expectProblem(await request(path(action), input(action, "stale"), { key }), "idempotency_key_reused");
    const apiId = `API-05${4 + commands.indexOf(action)}`;
    const access = (await accessLogRows(isolated.db, shop.shopId)).filter((row) => row.api_id === apiId);
    expect(access.map((row) => row.action)).toEqual(["change", "read"]);
    expect(access.every((row) => row.subject_ids.length === 1 && row.subject_ids[0] === shop.customerId)).toBe(true);
    expect(access.map((row) => row.row_text).join("\n")).not.toMatch(/시험손님|010-0000-0000/);
    expect(logs.lines.join("\n")).not.toMatch(/시험손님|010-0000-0000/);
  });

  it("미수령 뒤 인도는 두 시각을 남기고 종료 기준과 다음 날 후기 시각을 다시 계산한다", async () => {
    await paid();
    await isolated.db.query("UPDATE business_calendars SET review_request_time='15:40' WHERE shop_id=$1", [
      shop.shopId,
    ]);
    const { pickupDay } = await detail();
    const dayResponse = await request(`production-days/${pickupDay}`);
    const dayList = (await dayResponse.json()) as { items: { production: { revision: string } }[] };
    expect(dayResponse.status, JSON.stringify(dayList)).toBe(200);
    const listRevision = dayList.items[0]?.production.revision;
    if (!listRevision) throw new Error("제작 목록의 합성 주문 없음");
    const listMissed = async () => {
      const response = await request("orders?status=no_pickup");
      const data = (await response.json()) as { items: { orderId: string; pickupDay: string; status: string }[] };
      expect(response.status).toBe(200);
      return data.items;
    };
    expect(await listMissed()).toEqual([]);
    const missed = await result(await command("no-pickup", listRevision));
    expect(missed.status).toBe("no_pickup");
    expect(
      (
        await isolated.db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='review_request'", [
          shop.shopId,
        ])
      ).rowCount,
    ).toBe(0);
    expect(missed.production.noPickupAt).toBeTypeOf("string");
    expect(missed.production.handedOverAt).toBeNull();
    expect(await listMissed()).toEqual([
      expect.objectContaining({ orderId: shop.orderId, pickupDay, status: "no_pickup" }),
    ]);
    const readFinished = async () =>
      (await isolated.db.query<{ finished_at: Date }>("SELECT finished_at FROM orders WHERE id=$1", [shop.orderId]))
        .rows[0]?.finished_at;
    const before = await readFinished();
    if (!before) throw new Error("합성 미수령 종료 시각 없음");
    const day = 86400_000;
    await isolated.db.query("UPDATE consultations SET last_customer_message_at=now()-interval '10 days' WHERE id=$1", [
      shop.consultationId,
    ]);
    await scoped((db) => closeIdleConsultation(db, shop.consultationId, new Date()));
    const ended = await isolated.db.query("SELECT status,ended_at FROM consultations WHERE id=$1", [
      shop.consultationId,
    ]);
    expect(ended.rows).toEqual([{ status: "ended", ended_at: expect.any(Date) }]);
    const received = await result(await command("handover", missed.revision));
    expect(received.status).toBe("received");
    expect(received.production).toMatchObject({ noPickupAt: missed.production.noPickupAt, handoverKind: "pickup" });
    expect(received.production.handedOverAt).toBeTypeOf("string");
    expect(await listMissed()).toEqual([]);
    await result(await command("handover", missed.revision), "unchanged");
    await expectProblem(
      await request(path("handover"), { baseRevision: missed.revision, kind: "courier" }),
      "already_decided",
    );
    const rows = await isolated.db.query<{ scheduled_for: Date; finished_at: Date; handed_over_at: Date }>(
      `SELECT o.finished_at,p.handed_over_at,n.status,n.sent_at,n.scheduled_for,
         to_char(n.scheduled_for AT TIME ZONE s.time_zone,'HH24:MI') AS send_time,
         (n.scheduled_for AT TIME ZONE s.time_zone)::date-(p.handed_over_at AT TIME ZONE s.time_zone)::date AS days
       FROM orders o JOIN shops s ON s.id=o.shop_id JOIN productions p ON p.order_id=o.id
       JOIN notifications n ON n.order_id=o.id AND n.kind='review_request' WHERE o.id=$1`,
      [shop.orderId],
    );
    expect(rows.rows).toEqual([
      {
        finished_at: expect.any(Date),
        handed_over_at: expect.any(Date),
        scheduled_for: expect.any(Date),
        status: "deferred",
        sent_at: null,
        send_time: "15:40",
        days: 1,
      },
    ]);
    expect(rows.rows[0]?.finished_at).toEqual(rows.rows[0]?.handed_over_at);
    const after = await readFinished();
    if (!after) throw new Error("합성 인도 종료 시각 없음");
    expect(+after).toBeGreaterThan(+before);
    expect(
      (await isolated.db.query("SELECT status,ended_at FROM consultations WHERE id=$1", [shop.consultationId])).rows,
    ).toEqual(ended.rows);
    expect(await scoped((db) => purgeOrder(db, shop.orderId, new Date(+before + 30 * day)), "purge")).toBe(0);
    const scheduled = rows.rows[0]?.scheduled_for;
    if (!scheduled) throw new Error("합성 후기 부탁 시각 없음");
    const skillKey = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    for (const [step, offset, shown] of [
      [1, -1, false],
      [2, 0, true],
      [3, 3000, false],
    ] as const) {
      const at = new Date(scheduled.getTime() + offset);
      const response = await createApp({
        connect,
        services: { now: () => at, fieldCrypto: fc },
        logSink: logs.sink,
      }).request(
        "/api/kakao/skills/message",
        {
          method: "POST",
          headers: { "content-type": "application/json", "Siljang-Skill-Key": skillKey },
          body: JSON.stringify({
            bot: { id: shop.botId },
            userRequest: { utterance: `합성 후기 일정 질문 ${step}`, user: { id: shop.userKey, type: "botUserKey" } },
            action: { id: "synthetic-review-after-handover", params: {} },
          }),
        },
        testEnv(),
      );
      expect(response.status).toBe(200);
      const text = JSON.stringify(await response.json());
      expect(text.includes("후기 남기기")).toBe(shown);
    }
    expect(
      (
        await isolated.db.query(
          "SELECT status,sent_at FROM notifications WHERE shop_id=$1 AND order_id=$2 AND kind='review_request'",
          [shop.shopId, shop.orderId],
        )
      ).rows,
    ).toEqual([{ status: "delivered_on_reply", sent_at: scheduled }]);
    expect(await scoped((db) => purgeOrder(db, shop.orderId, new Date(+after + 30 * day + 1)), "purge")).toBe(1);
    expect(await scoped((db) => purgeOrder(db, shop.orderId, new Date(+after + 31 * day)), "purge")).toBe(0);
    expect(
      (
        await isolated.db.query(
          "SELECT finished_at,contract_keep_until=finished_at+interval '5 years' AS keeps_five_years FROM kept_records WHERE order_id=$1",
          [shop.orderId],
        )
      ).rows,
    ).toEqual([{ finished_at: after, keeps_five_years: true }]);
    await expectProblem(await handover(received.revision), "not_found");
    expect((await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1", [shop.orderId])).rows).toEqual([
      { status: "fixed" },
    ]);
  });

  it("폐기는 미수령에서만 시각을 한 번 쓰고 이후 인도를 거절한다", async () => {
    await paid();
    const order = await detail();
    await expectProblem(await command("discard", order.revision), "invalid_state");
    const missed = await result(await command("no-pickup", order.revision));
    const discarded = await result(await command("discard", missed.revision));
    expect(discarded.production.discardedAt).toBeTypeOf("string");
    expect(discarded.status).toBe("no_pickup");
    expect(await result(await command("discard", missed.revision), "unchanged")).toEqual(discarded);
    await expectProblem(await command("handover", discarded.revision), "invalid_state");
    expect(
      (
        await isolated.db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='review_request'", [
          shop.shopId,
        ])
      ).rowCount,
    ).toBe(0);
  });

  it("픽업일 전에는 퀵 인도를 확인받고 픽업 일시 전에는 미수령을 막는다", async () => {
    await paid(new Date(Date.now() + 2 * 86400_000));
    const { revision } = await detail();
    await expectProblem(await command("no-pickup", revision), "invalid_state");
    const early = { baseRevision: revision, kind: "courier" };
    const problem = await expectProblem(await request(path("handover"), early), "confirmation_required");
    expect(problem).toMatchObject({
      confirm: [{ kind: "not_pickup_day", day: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) }],
    });
    const saved = await result(await request(path("handover"), { ...early, confirm: ["not_pickup_day"] }));
    expect(saved.production.handoverKind).toBe("courier");
  });

  it("픽업 일시 전에 도착한 미수령 요청도 주문 잠금을 얻은 뒤의 시각으로 판단한다", async () => {
    const pickup = new Date(Date.now() + 3000);
    await paid(pickup);
    const { revision } = await detail();
    const key = newRequestKey();
    let pending: Promise<Response> | undefined;
    const connection = isolated.connect();
    try {
      await connection.transaction(async (tx) => {
        await tx.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [shop.orderId]);
        pending = request(path("no-pickup"), { baseRevision: revision }, { key });
        await expect
          .poll(async () => {
            const { rowCount } = await isolated.db.query(
              `SELECT 1 FROM pg_stat_activity WHERE datname=current_database()
             AND wait_event_type='Lock' AND query LIKE 'SELECT public.record_order_disposition(%'`,
            );
            return rowCount;
          })
          .toBe(1);
        await expectProblem(
          await request(path("no-pickup"), { baseRevision: revision }, { key }),
          "request_in_progress",
        );
        expect(Date.now()).toBeLessThan(+pickup);
        await tx.query("SELECT pg_sleep_until($1::timestamptz+interval '25 milliseconds')", [pickup]);
      });
    } finally {
      await connection.close();
    }
    if (!pending) throw new Error("합성 미수령 요청 없음");
    await result(await pending);
  }, 10_000);

  it("연결한 장부에 미수령과 인도만 각 한 번 남긴다", async () => {
    await paid();
    await linkedLedger();
    const missed = await result(await command("no-pickup", (await detail()).revision));
    await result(await command("no-pickup", missed.revision), "unchanged");
    await result(await command("handover", missed.revision));
    await result(await command("handover", missed.revision), "unchanged");
    const writes = await isolated.db.query(
      `SELECT l.order_id,w.event_kind,w.status FROM ledger_rows l JOIN ledger_writes w ON w.ledger_row_id=l.id
       WHERE l.shop_id=$1 ORDER BY w.created_at`,
      [shop.shopId],
    );
    expect(writes.rows).toEqual([
      { order_id: shop.orderId, event_kind: "no_pickup", status: "pending" },
      { order_id: shop.orderId, event_kind: "handed_over", status: "pending" },
    ]);
  });

  it("미수령 뒤 열린 일이 있는 주문을 인도하면 종료 시각은 비운다", async () => {
    await paid();
    const missed = await result(await command("no-pickup", (await detail()).revision));
    await isolated.db.query(
      `INSERT INTO handoffs(shop_id,consultation_id,source_message_id,order_id,reason)
       VALUES($1,$2,$3,$4,'cannot_answer')`,
      [shop.shopId, shop.consultationId, shop.messageId, shop.orderId],
    );
    await result(await command("handover", missed.revision));
    expect((await isolated.db.query("SELECT finished_at FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
      { finished_at: null },
    ]);
  });

  it("닫힌 신고 이력이 있으면 후기 부탁을 만들지 않는다", async () => {
    await paid();
    const id = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "INSERT INTO issue_details(id,shop_id,consultation_id,order_id,status) VALUES($1,$2,$3,$4,'reported')",
        [id, shop.shopId, shop.consultationId, shop.orderId],
      );
      await tx.query(
        `INSERT INTO issue_reports(shop_id,order_id,issue_details_id,late,status,compensation,decided_at,
          closed_at,problem_kind,reported_by)
         VALUES($1,$2,$3,false,'closed','none',now(),now(),'other','owner_from_handoff')`,
        [shop.shopId, shop.orderId, id],
      );
    });
    await result(await command("handover", (await detail()).revision));
    expect((await isolated.db.query("SELECT id FROM notifications WHERE order_id=$1", [shop.orderId])).rowCount).toBe(
      0,
    );
  });

  it("재제작 인도는 원래 장부와 종료 시각에 반영하고 후기 부탁은 만들지 않는다", async () => {
    await paid();
    const original = await result(await command("no-pickup", (await detail()).revision));
    expect(original.status).toBe("no_pickup");
    await isolated.db.query("UPDATE orders SET finished_at=NULL WHERE id=$1", [shop.orderId]);
    const id = await remake();
    await linkedLedger();
    const received = await result(await request(path("handover", id), input("handover", (await detail(id)).revision)));
    expect(received.status).toBe("received");
    const rows = await isolated.db.query(
      `SELECT o.finished_at=m.finished_at AS finished_together FROM orders o JOIN orders m ON m.remake_of_order_id=o.id
       WHERE o.id=$1`,
      [shop.orderId],
    );
    expect(rows.rows).toEqual([{ finished_together: true }]);
    expect(
      (
        await isolated.db.query(
          `SELECT l.order_id,w.event_kind FROM ledger_rows l JOIN ledger_writes w ON w.ledger_row_id=l.id WHERE l.shop_id=$1`,
          [shop.shopId],
        )
      ).rows,
    ).toEqual([{ order_id: shop.orderId, event_kind: "remake" }]);
    expect(
      (
        await isolated.db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='review_request'", [
          shop.shopId,
        ])
      ).rowCount,
    ).toBe(0);
  });

  it("재제작부터 잠근 환불 조회가 있으면 인도는 교착 없이 다시 읽도록 응답한다", async () => {
    await paid();
    const id = await remake();
    const rev = (await detail(id)).revision;
    const connection = isolated.connect();
    try {
      await connection.transaction(async (tx) => {
        await tx.query("SET LOCAL lock_timeout='2s'");
        await tx.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [id]);
        await expectProblem(await request(path("handover", id), input("handover", rev)), "version_conflict");
        await tx.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [shop.orderId]);
      });
    } finally {
      await connection.close();
    }
    await result(await request(path("handover", id), input("handover", rev)));
  });

  it("재제작 인도와 가게 취소가 경합해도 한 쪽만 기록한다", async () => {
    await paid();
    const id = await remake();
    const { revision } = await detail(id);
    const responses = await Promise.all([
      request(path("handover", id), input("handover", revision)),
      request(`orders/${id}/shop-cancel`, { baseRevision: revision, reason: "합성 재제작 취소" }),
    ]);
    expect(
      responses.map((response) => response.status).sort(),
      (await Promise.all(responses.map((response) => response.text()))).join("\n"),
    ).toEqual([200, 409]);
    expect((await detail()).status).toBe("confirmed");
    expect(logs.lines.join("\n")).not.toMatch(/40P01/);
  });

  it("제작 되돌리기가 끝나면 상세에서 본 이전 주문 revision도 거절한다", async () => {
    await paid();
    const markPath = `orders/${shop.orderId}/production-marks`;
    const marked = await request(markPath, {
      baseRevision: (await detail()).production.revision,
      mark: "production_started",
    });
    expect(marked.status, await marked.text()).toBe(200);
    const seen = await detail();
    const undone = await request(`${markPath}/undo`, {
      baseRevision: seen.production.revision,
      mark: "production_started",
    });
    expect(undone.status, await undone.text()).toBe(200);
    await expectProblem(await handover(seen.revision), "version_conflict");
    await result(await handover((await detail()).revision));
  });

  it("A27은 주문 상태만 바꾸거나 제작 시각만 쓰는 트랜잭션을 각각 거절한다", async () => {
    await paid();
    await expect(
      isolated.db.query("UPDATE orders SET status='received' WHERE id=$1", [shop.orderId]),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      isolated.db.query("UPDATE productions SET no_pickup_at=now() WHERE order_id=$1", [shop.orderId]),
    ).rejects.toMatchObject({ code: "23514" });
    expect((await detail()).status).toBe("confirmed");
  });

  it("0085의 주문 명령만 런타임 역할에 열고 PUBLIC에는 새 함수를 열지 않는다", async () => {
    const acl = await isolated.db.query(
      `SELECT p.proname,has_function_privilege($1,p.oid,'EXECUTE') AS runtime_can_execute,
        EXISTS(SELECT 1 FROM aclexplode(p.proacl) WHERE grantee=0 AND privilege_type='EXECUTE') AS public_can_execute
       FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace WHERE n.nspname='public'
         AND p.proname='record_order_disposition'`,
      [role],
    );
    expect(acl.rows).toEqual([
      { proname: "record_order_disposition", runtime_can_execute: true, public_can_execute: false },
    ]);
  });

  it("인도한 주문의 예전 손님 변경·취소 카드로 쓰지 못한다", async () => {
    await paid(new Date(Date.now() + 4 * 86400_000));
    const change = await showCard("change_request"),
      cancel = await showCard("cancel");
    await result(await handover((await detail()).revision));
    for (const card of [change, cancel]) {
      const response = await confirmCard(card.cardKey);
      expect(response.status).toBe(200);
      expect(response.headers.get("Siljang-Outcome")).toBe("not_allowed_now");
    }
    expect((await detail()).status).toBe("received");
    expect((await isolated.db.query("SELECT id FROM change_requests WHERE order_id=$1", [shop.orderId])).rowCount).toBe(
      0,
    );
  });

  it("픽업 날에는 변경 마감을 기존 처리기로 닫고 픽업 시각 전에도 인도한다", async () => {
    await paid(new Date(Date.now() + 4 * 86400_000));
    const change = await requestedChange();
    await expectProblem(await handover((await detail()).revision), "invalid_state");
    await expectProblem(await handover("stale"), "invalid_state");
    await pickupToday();
    await result(await command("handover", (await detail()).production.revision));
    expect((await isolated.db.query("SELECT status FROM change_requests WHERE id=$1", [change])).rows).toEqual([
      { status: "closed_no_answer" },
    ]);
    expect(
      (await isolated.db.query("SELECT kind FROM notifications WHERE order_id=$1 ORDER BY kind", [shop.orderId])).rows,
    ).toEqual([{ kind: "no_answer_closed" }, { kind: "review_request" }]);
  });

  it("기한 지난 미입금 차액은 기존 만료 처리 뒤 인도한다", async () => {
    await paid(new Date(Date.now() + 4 * 86400_000));
    const change = await requestedChange();
    const { paymentRequestId } = await issueDifference(change);
    await expectProblem(await handover((await detail()).revision), "invalid_state");
    await isolated.db.query(
      `UPDATE payment_requests SET due_at=statement_timestamp(),due_cap_at=statement_timestamp(),
       issued_at=issued_at-interval '1 minute' WHERE id=$1`,
      [paymentRequestId],
    );
    await result(await handover((await detail()).revision));
    expect(
      (await isolated.db.query("SELECT status FROM payment_requests WHERE id=$1", [paymentRequestId])).rows,
    ).toEqual([{ status: "expired" }]);
    expect((await isolated.db.query("SELECT status FROM change_requests WHERE id=$1", [change])).rows).toEqual([
      { status: "closed_no_difference" },
    ]);
    expect(
      (
        await isolated.db.query(
          "SELECT kind FROM notifications WHERE order_id=$1 AND status='deferred' ORDER BY kind",
          [shop.orderId],
        )
      ).rows,
    ).toEqual([{ kind: "change_not_applied" }, { kind: "review_request" }]);
  });

  it.each(["claimed", "mismatch"])("픽업 날에도 차액 %s을 보존하고 인도를 거절한다", async (status) => {
    await paid(new Date(Date.now() + 4 * 86400_000));
    const change = await requestedChange();
    const { paymentRequestId } = await issueDifference(change);
    await pickupToday();
    await isolated.db.query(
      `UPDATE payment_requests SET status=$2,amount_confirmed_at=issued_at,delivered_at=issued_at,
       claimed_at=issued_at,mismatch_amount=CASE WHEN $2='mismatch' THEN 10000 END,
       arrived_amount=CASE WHEN $2='mismatch' THEN 10000 END,
       mismatch_at=CASE WHEN $2='mismatch' THEN issued_at END,arrived_at=CASE WHEN $2='mismatch' THEN issued_at END
       WHERE id=$1`,
      [paymentRequestId, status],
    );
    await expectProblem(await command("handover", (await detail()).revision), "invalid_state");
    expect(
      (await isolated.db.query("SELECT status,arrived_amount FROM payment_requests WHERE id=$1", [paymentRequestId]))
        .rows,
    ).toEqual([{ status, arrived_amount: status === "mismatch" ? 10000 : null }]);
    expect((await detail()).status).toBe("confirmed");
  });

  it.each(["변경 반영", "차액 반영"])("동시 인도와 %s에서 주문 내용의 반영만 완료된다", async (mode) => {
    await paid(new Date(Date.now() + 4 * 86400_000));
    const id = await requestedChange();
    const payment = mode === "차액 반영" ? await issueDifference(id) : null;
    const revision = (await detail()).production.revision;
    const [first, second] = await Promise.all([
      handover(revision),
      payment
        ? request(`payment-requests/${payment.paymentRequestId}/reconciliation`, {
            baseRevision: payment.revision,
            result: "received",
          })
        : decideChange(id, "same"),
    ]);
    expect(first.status, await first.text()).toBe(409);
    expect(second.status, await second.text()).toBe(200);
    expect((await isolated.db.query("SELECT status FROM change_requests WHERE id=$1", [id])).rows).toEqual([
      { status: "applied" },
    ]);
    expect((await detail()).status).toBe("confirmed");
    expect(logs.lines.join("\n")).not.toMatch(/40P01/);
  });

  it.each(["no-pickup", "discard", "undo", "shop-cancel", "customer-cancel", "void"] as const)(
    "인도와 %s가 겹치면 하나만 기록한다",
    async (other) => {
      await paid(other === "customer-cancel" ? new Date(Date.now() + 4 * 86400_000) : undefined);
      if (other === "discard") await result(await command("no-pickup", (await detail()).revision));
      if (other === "undo") {
        const response = await request(`orders/${shop.orderId}/production-marks`, {
          baseRevision: (await detail()).production.revision,
          mark: "production_started",
        });
        expect(response.status, await response.text()).toBe(200);
      }
      const order = await detail();
      const card = other === "customer-cancel" ? await showCard("cancel") : undefined;
      function competingCommand() {
        switch (other) {
          case "no-pickup":
          case "discard":
            return command(other, order.production.revision);
          case "undo":
            return request(`orders/${shop.orderId}/production-marks/undo`, {
              baseRevision: order.production.revision,
              mark: "production_started",
            });
          case "shop-cancel":
            return request(`orders/${shop.orderId}/shop-cancel`, { baseRevision: order.revision, reason: "합성 취소" });
          case "customer-cancel":
            if (!card) throw new Error("합성 취소 카드 없음");
            return confirmCard(card.cardKey);
          case "void":
            return request(`payment-requests/${shop.paymentRequestId}/reconciliation`, {
              baseRevision: "1",
              result: "void",
              voidReason: "합성 결제 정정",
            });
        }
      }
      const [received, competitor] = await Promise.all([handover(order.revision), competingCommand()]);
      const first = received.status === 200;
      const second =
        other === "customer-cancel"
          ? competitor.headers.get("Siljang-Outcome") === "order_cancelled"
          : competitor.status === 200;
      expect([received.status, competitor.status], (await received.text()) + (await competitor.text())).toEqual(
        expect.arrayContaining([200]),
      );
      expect([first, second]).toContain(true);
      expect([first, second]).toContain(false);
      expect(received.status).toBe(first ? 200 : 409);
      expect(competitor.status).toBe(second || other === "customer-cancel" ? 200 : 409);
      expect(logs.lines.join("\n")).not.toMatch(/40P01/);
    },
  );
});
