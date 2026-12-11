import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { ApiError } from "../src/problem";
import { createShopScope } from "../src/shop-scope";
import { accessLogRows, failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { collectLogs, describeDb, newRequestKey, newUuid, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createTestRole, roleConnection } from "./support/purge-role";
import { createShop, type ShopFixture } from "./support/shops";

const commands = ["handover", "no-pickup", "discard"] as const;
type Command = (typeof commands)[number];
type Order = {
  status: string;
  revision: string;
  production: { revision: string; handedOverAt: string | null; handoverKind: string | null; noPickupAt: string | null; discardedAt: string | null };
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
      `/api/owner/${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", "idempotency-key": options.key ?? newRequestKey() },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );
  }
  const path = (command: Command, orderId = shop.orderId) => `orders/${orderId}/${command}`;
  const input = (command: Command, baseRevision: string) =>
    command === "handover" ? { baseRevision, kind: "pickup" } : { baseRevision };
  const command = (action: Command, rev: string) => request(path(action), input(action, rev));
  async function paid(pickup = new Date(Date.now() - 600_000)) {
    const payment = newUuid(), now = new Date();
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
        `INSERT INTO slot_holds(shop_id,day,order_id,hold_key,status,fixed_at)
         SELECT shop_id,pickup_day,id,$2,'fixed',$3 FROM orders WHERE id=$1`,
        [shop.orderId, `hold:${shop.orderId}:${shop.paymentRequestId}`, now],
      );
    });
  }
  async function detail(orderId = shop.orderId): Promise<Order> {
    const response = await request(`orders/${orderId}`);
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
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
    expect(await result(await request(path(action), input(action, before.revision), { key }))).toEqual(saved);
    const apiId = `API-05${4 + commands.indexOf(action)}`;
    expect((await accessLogRows(isolated.db, shop.shopId)).filter((row) => row.api_id === apiId).map((row) => row.action))
      .toEqual(["change", "read"]);
    expect(logs.lines.join("\n")).not.toMatch(/시험손님|010-0000-0000/);
  });

  it("미수령 뒤 인도는 두 시각을 남기고 종료 기준과 다음 날 후기 시각을 다시 계산한다", async () => {
    await paid();
    await isolated.db.query("UPDATE business_calendars SET review_request_time='15:40' WHERE shop_id=$1", [shop.shopId]);
    const missed = await result(await command("no-pickup", (await detail()).production.revision));
    expect(missed.status).toBe("no_pickup");
    expect(missed.production.noPickupAt).toBeTypeOf("string");
    expect(missed.production.handedOverAt).toBeNull();
    const before = await isolated.db.query<{ finished_at: Date }>("SELECT finished_at FROM orders WHERE id=$1", [shop.orderId]);
    const received = await result(await command("handover", missed.revision));
    expect(received.status).toBe("received");
    expect(received.production).toMatchObject({ noPickupAt: missed.production.noPickupAt, handoverKind: "pickup" });
    expect(received.production.handedOverAt).toBeTypeOf("string");
    await result(await command("handover", missed.revision), "unchanged");
    await expectProblem(await request(path("handover"), { baseRevision: missed.revision, kind: "courier" }), "already_decided");
    const rows = await isolated.db.query(
      `SELECT o.finished_at,p.handed_over_at,n.status,n.sent_at,
         to_char(n.scheduled_for AT TIME ZONE s.time_zone,'HH24:MI') AS send_time,
         (n.scheduled_for AT TIME ZONE s.time_zone)::date-(p.handed_over_at AT TIME ZONE s.time_zone)::date AS days
       FROM orders o JOIN shops s ON s.id=o.shop_id JOIN productions p ON p.order_id=o.id
       JOIN notifications n ON n.order_id=o.id AND n.kind='review_request' WHERE o.id=$1`,
      [shop.orderId],
    );
    expect(rows.rows).toEqual([{ finished_at: expect.any(Date), handed_over_at: expect.any(Date), status: "deferred", sent_at: null, send_time: "15:40", days: 1 }]);
    expect(rows.rows[0]?.finished_at).toEqual(rows.rows[0]?.handed_over_at);
    expect(rows.rows[0]?.finished_at > before.rows[0]?.finished_at).toBe(true);
    expect((await isolated.db.query("SELECT status FROM slot_holds WHERE order_id=$1", [shop.orderId])).rows).toEqual([{ status: "fixed" }]);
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
  });

  it("픽업일 전에는 퀵 인도를 확인받고 픽업 일시 전에는 미수령을 막는다", async () => {
    await paid(new Date(Date.now() + 2 * 86400_000));
    const { revision } = await detail();
    await expectProblem(await command("no-pickup", revision), "invalid_state");
    const early = { baseRevision: revision, kind: "courier" };
    await expectProblem(await request(path("handover"), early), "confirmation_required");
    const saved = await result(await request(path("handover"), { ...early, confirm: ["not_pickup_day"] }));
    expect(saved.production.handoverKind).toBe("courier");
  });
});
