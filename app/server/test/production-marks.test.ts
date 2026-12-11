import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { showConfirmCard } from "../src/confirm-card-store";
import { eventKeys } from "../src/event-keys";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { ApiError } from "../src/problem";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { accessLogRows, failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { collectLogs, describeDb, newRequestKey, newUuid, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createTestRole, roleConnection } from "./support/purge-role";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

const markers = [
  ["custom_material_ordered", "custom_material_ordered_at", "customMaterialOrderedAt"],
  ["production_started", "production_started_at", "productionStartedAt"],
  ["completed", "completed_at", "completedAt"],
] as const;

type Production = {
  productionId: string;
  revision: string;
  customMaterialOrderedAt: string | null;
  productionStartedAt: string | null;
  completedAt: string | null;
};

describeDb("TASK-133 / SPEC-051 제작 표시와 되돌리기", () => {
  const role = `production133_${newUuid().replaceAll("-", "")}`;
  const { fc } = singleKeyCrypto();
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture;
  let logs = collectLogs();
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await createTestRole(isolated.db, role, "app");
  }, 30000);
  afterAll(async () => {
    await isolated?.close();
    const admin = testDb();
    await admin.query(`DROP ROLE IF EXISTS "${role}"`).finally(() => admin.close());
  });
  beforeEach(async () => {
    shop = await createShop(isolated.db, "합성 제작 표시");
    logs = collectLogs();
    await issueTestBookingLink(isolated.db, shop);
    await linkTestChannel(isolated.db, shop.channelId);
    await isolated.db.query("UPDATE business_calendars SET closed_weekdays='{}' WHERE shop_id=$1", [shop.shopId]);
    await isolated.db.query(
      "INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day FROM orders WHERE id=$1",
      [shop.orderId],
    );
    await isolated.db.query(
      `INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status)
       SELECT shop_id,pickup_day,id,$2,$3,'held' FROM orders WHERE id=$1`,
      [shop.orderId, shop.paymentRequestId, eventKeys.hold(shop.orderId, shop.paymentRequestId)],
    );
    await isolated.db.query(
      "UPDATE payment_requests SET issued_at=now()-interval '1 hour',delivered_at=now()-interval '1 hour',due_at=now()+interval '5 minutes',due_cap_at=now()+interval '10 minutes' WHERE id=$1",
      [shop.paymentRequestId],
    );
  });
  const connect = () => roleConnection(isolated.connect(), role);
  function owner(path: string, body?: unknown, options: { key?: string; anonymous?: boolean; failLog?: boolean } = {}) {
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
  const path = (undo = false, orderId = shop.orderId) => `orders/${orderId}/production-marks${undo ? "/undo" : ""}`;
  const mark = (kind: string, revision: string, undo = false, key?: string) =>
    owner(path(undo), { mark: kind, baseRevision: revision }, { key });
  const pay = (revision = "1") =>
    owner(`payment-requests/${shop.paymentRequestId}/reconciliation`, { result: "received", baseRevision: revision });
  const voidPayment = () =>
    owner(`payment-requests/${shop.paymentRequestId}/reconciliation`, {
      result: "void",
      baseRevision: "2",
      voidReason: "합성 정정",
    });
  async function ok(response: Response, schema?: string) {
    const body = await response.json();
    expect(response.status, JSON.stringify(body) + JSON.stringify(logs.lines)).toBe(200);
    if (schema) expectSchema(schema, body);
    return body;
  }
  async function detail(): Promise<Production> {
    return (await ok(await owner(`orders/${shop.orderId}`))).production;
  }
  async function result(response: Response, outcome = "done"): Promise<Production> {
    const body = await ok(response, "ProductionResult");
    expect(body).toMatchObject({ outcome, completionPhotoNotice: null });
    return body.production;
  }
  const undos = async () =>
    (
      await isolated.db.query(
        "SELECT production_id,mark,marked_at,undone_at FROM production_undos WHERE shop_id=$1 ORDER BY undone_at",
        [shop.shopId],
      )
    ).rows;
  async function card(kind: "change_request" | "cancel") {
    const db = connect();
    try {
      return await showConfirmCard(
        shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" }), db),
        {
          customerId: shop.customerId,
          consultationId: shop.consultationId,
          orderId: shop.orderId,
          kind,
          ...(kind === "change_request" ? { proposedChanges: { lettering: "합성 변경 문구" } } : {}),
          now: new Date(),
        },
      );
    } finally {
      await db.close();
    }
  }
  async function confirmCard(cardKey: string) {
    const key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    return createApp({ connect, services: { fieldCrypto: fc }, logSink: logs.sink }).request(
      "/api/kakao/skills/card",
      {
        method: "POST",
        headers: { "content-type": "application/json", "Siljang-Skill-Key": key },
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

  it.each(markers)("%s: 서버 시각·접속기록·요청 키·한 번만 되돌리기", async (kind, column, field) => {
    await ok(await pay());
    await isolated.db.query(
      "INSERT INTO ledger_links(shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref) VALUES($1,$2,'합성 장부','{}',$3)",
      [shop.shopId, newUuid(), newUuid()],
    );
    const before = await detail();
    const key = newRequestKey();
    const started = Date.now();
    const marked = await result(await mark(kind, before.revision, false, key));
    expect(marked.revision).not.toBe(before.revision);
    expect(marked.revision).toMatch(/^[A-Za-z0-9._-]{1,64}$/);
    expect(marked[field]).toBeTypeOf("string");
    expect(Date.parse(marked[field] ?? "")).toBeGreaterThanOrEqual(started - 1);
    expect(Date.parse(marked[field] ?? "")).toBeLessThanOrEqual(Date.now());
    const same = await mark(kind, before.revision, false, key);
    expect(same.headers.get("idempotency-replayed")).toBe("true");
    expect(await result(same)).toEqual(marked);
    expect(await result(await mark(kind, before.revision), "unchanged")).toEqual(marked);
    const undoKey = newRequestKey();
    const undone = await result(await mark(kind, marked.revision, true, undoKey));
    expect(undone[field]).toBeNull();
    expect(await result(await mark(kind, marked.revision, true, undoKey))).toEqual(undone);
    expect(await result(await mark(kind, marked.revision, true), "unchanged")).toEqual(undone);
    expect(await undos()).toMatchObject([
      { mark: kind, production_id: marked.productionId, marked_at: new Date(marked[field] ?? "") },
    ]);
    expect(
      (await isolated.db.query(`SELECT ${column} AS marked FROM productions WHERE order_id=$1`, [shop.orderId])).rows,
    ).toEqual([{ marked: null }]);
    expect(
      (await accessLogRows(isolated.db, shop.shopId)).filter((row) => row.action === "change").map((row) => row.api_id),
    ).toContain("API-053");
    expect(
      (await isolated.db.query("SELECT count(*)::int AS n FROM ledger_writes WHERE shop_id=$1", [shop.shopId])).rows,
    ).toEqual([{ n: 0 }]);
    expect(logs.lines.join("\n")).not.toMatch(/시험손님|010-0000-0000/);
  });

  it.each([false, true])("undo=%s: 401·404·409·422·기본 500 및 롤백", async (undo) => {
    const input = { baseRevision: "old", mark: "production_started" };
    await expectProblem(await owner(path(undo), input, { anonymous: true }), "unauthenticated");
    await expectProblem(await owner(path(undo), { ...input, mark: "invalid" }), "validation_failed");
    await expectProblem(await owner(path(undo), input), "not_found");
    const other = await createShop(isolated.db, "합성 타 가게");
    await expectProblem(await owner(path(undo, other.orderId), input), "not_found");
    await ok(await pay());
    let p = await detail();
    if (undo) p = await result(await mark(input.mark, p.revision));
    await expectProblem(await owner(path(undo), input), "version_conflict");
    const key = newRequestKey();
    const command = { ...input, baseRevision: p.revision };
    await expectProblem(await owner(path(undo), command, { failLog: true, key }), "internal");
    expect(await detail()).toEqual(p);
    expect(await undos()).toEqual([]);
    await result(await owner(path(undo), command, { key }));
  });

  it("사진이 있는 완료 요청은 표시와 키를 남기지 않음", async () => {
    await ok(await pay());
    const p = await detail();
    const key = newRequestKey();
    const input = { baseRevision: p.revision, mark: "completed" };
    const upload = `upl_${"x".repeat(20)}`;
    await expectProblem(await owner(path(), { ...input, photoUploadIds: [newUuid()] }, { key }), "validation_failed");
    const unavailable = await expectProblem(
      await owner(path(), { ...input, photoUploadIds: [upload] }, { key }),
      "validation_failed",
    );
    expect(unavailable).toMatchObject({ errors: [{ field: "/photoUploadIds/0", code: "upload_not_found" }] });
    expect(await detail()).toEqual(p);
    expect((await isolated.db.query("SELECT 1 FROM request_keys WHERE request_key=$1", [key])).rowCount).toBe(0);
    await result(await owner(path(), input, { key }));
  });

  it("가장 최근 표시가 살아 있어도 지정한 표시가 5분이면 되돌릴 수 없음", async () => {
    await ok(await pay());
    await isolated.db.query(
      "UPDATE productions SET custom_material_ordered_at=clock_timestamp()-interval '5 minutes',production_started_at=clock_timestamp() WHERE order_id=$1",
      [shop.orderId],
    );
    const p = await detail();
    await expectProblem(await mark("custom_material_ordered", p.revision, true), "undo_window_passed");
    await result(await mark("production_started", p.revision, true));
    expect(await undos()).toMatchObject([{ mark: "production_started" }]);
  });

  it("되돌림을 남기고 결제 확인을 취소한 뒤 다시 확인하면 새 제작에서 이어감", async () => {
    await ok(await pay());
    const first = await result(await mark("production_started", (await detail()).revision));
    await result(await mark("production_started", first.revision, true));
    expect(await ok(await voidPayment())).toMatchObject({ order: { status: "awaiting_payment" } });
    expect(await detail()).toBeNull();
    await ok(await pay("3"));
    const second = await result(await mark("production_started", (await detail()).revision));
    expect(second.productionId).not.toBe(first.productionId);
    await result(await mark("production_started", second.revision, true));
    expect(await undos()).toMatchObject([
      { production_id: first.productionId },
      { production_id: second.productionId },
    ]);
  });
});
