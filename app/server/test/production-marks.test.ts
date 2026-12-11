import { readFileSync } from "node:fs";
import { load } from "exifreader";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { showConfirmCard } from "../src/confirm-card-store";
import { eventKeys } from "../src/event-keys";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { createOwnerScope } from "../src/owner-scope";
import { ApiError } from "../src/problem";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { accessLogRows, failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { collectLogs, describeDb, newRequestKey, newUuid, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { photoFixture } from "./support/images";
import { isolatedTestDb } from "./support/isolated-db";
import { createTestRole, roleConnection } from "./support/purge-role";
import { MemoryLimiter } from "./support/rate-limit";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";
import { MemoryStore } from "./support/storage";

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
  let storage: MemoryStore;
  let now: Date;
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
    storage = new MemoryStore();
    now = new Date();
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
  async function owner(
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
      services: { fieldCrypto: fc, storage },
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
    owner(path(undo), { mark: kind, baseRevision: revision }, key === undefined ? {} : { key });
  const pay = (revision = "1") =>
    owner(`payment-requests/${shop.paymentRequestId}/reconciliation`, { result: "received", baseRevision: revision });
  const voidPayment = () =>
    owner(`payment-requests/${shop.paymentRequestId}/reconciliation`, {
      result: "void",
      baseRevision: "2",
      voidReason: "합성 정정",
    });
  async function ok<T = unknown>(response: Response, schema?: string): Promise<T> {
    const body = await response.json();
    expect(response.status, JSON.stringify(body) + JSON.stringify(logs.lines)).toBe(200);
    if (schema) expectSchema(schema, body);
    return body as T;
  }
  async function detail(): Promise<Production> {
    return (await ok<{ production: Production }>(await owner(`orders/${shop.orderId}`))).production;
  }
  async function result(response: Response, outcome = "done"): Promise<Production> {
    const body = await ok<{ production: Production }>(response, "ProductionResult");
    expect(body).toMatchObject({ outcome, completionPhotoNotice: null });
    return body.production;
  }
  const undos = async () =>
    (
      await isolated.db.query<{ production_id: string; mark: string; marked_at: Date; undone_at: Date }>(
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
    expect(Date.parse(marked[field] ?? "")).toBeGreaterThanOrEqual(Math.floor(started / 1000) * 1000);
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
    const history = await undos();
    expect(history).toMatchObject([{ mark: kind, production_id: marked.productionId }]);
    const original = history[0]?.marked_at.getTime() ?? NaN;
    expect(original).toBeGreaterThanOrEqual(started - 1);
    expect(Math.floor(original / 1000) * 1000).toBe(Date.parse(marked[field] ?? ""));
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

  async function upload(bytes = photoFixture("jpg", "metadata"), purpose = "completion_photo") {
    const form = new FormData();
    form.append("purpose", purpose);
    form.append("file", new File([bytes], "synthetic.jpg", { type: "image/jpeg" }));
    const response = await createApp({
      ownerAccount: async () => createOwnerScope(shop.ownerId),
      services: { storage, limiters: { UPLOAD_RATE_LIMITER: new MemoryLimiter(30) }, now: () => now },
    }).request("/api/owner/uploads", { method: "POST", body: form }, testEnv());
    const body = (await response.json()) as { uploadId: string };
    expect(response.status, JSON.stringify(body)).toBe(201);
    return body.uploadId;
  }

  async function completionSkill(endpoint: "event" | "card", extra: object) {
    const key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    return createApp({ connect, services: { now: () => now, fieldCrypto: fc }, logSink: logs.sink }).request(
      `https://siljang.example/api/kakao/skills/${endpoint}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "Siljang-Skill-Key": key },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "",
            params: endpoint === "event" ? extra : {},
            block: { id: endpoint === "card" ? "blk-card" : "notice" },
            user: { id: shop.userKey, type: "botUserKey" },
          },
          action: { id: "synthetic-completion", params: {}, clientExtra: endpoint === "card" ? extra : {} },
        }),
      },
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );
  }

  it("TASK-135: 완성 안내의 두 사진에만 게시 동의를 한 번 저장한다", async () => {
    await ok(await pay());
    await isolated.db.query("UPDATE shops SET completion_photo_enabled=true WHERE id=$1", [shop.shopId]);
    const original = photoFixture("jpg", "metadata");
    expect((await load(original.buffer, { expanded: true, async: true })).gps).toBeDefined();
    const uploads = [await upload(original), await upload()];
    const p = await detail();
    const request = { mark: "completed", baseRevision: p.revision, photoUploadIds: uploads };
    const result = await ok(await owner(path(), request), "ProductionResult");
    expect(result).toMatchObject({
      outcome: "done",
      production: { completionPhotos: [{ consent: "not_consented" }, { consent: "not_consented" }] },
      completionPhotoNotice: "deferred",
    });
    expect(storage.keys("tmp/")).toHaveLength(0);
    const photos = storage.keys(`shops/${shop.shopId}/completion_photo/`);
    expect(photos).toHaveLength(2);
    for (const file of photos) {
      const image = storage.objects.get(file);
      if (image === undefined) throw new Error("missing completion photo");
      const tags = await load(image.body.slice().buffer, { expanded: true, async: true });
      expect(tags.exif).toBeUndefined();
      expect(tags.gps).toBeUndefined();
      expect(tags.xmp).toBeUndefined();
    }
    const notices = await isolated.db.query<{ id: string; status: string; body: string }>(
      "SELECT id,status,body FROM notifications WHERE order_id=$1 AND kind='completion_photo'",
      [shop.orderId],
    );
    expect(notices.rows).toHaveLength(1);
    const notice = notices.rows[0];
    if (!notice) throw new Error("missing completion notice");
    expect(notice.status).toBe("deferred");
    expect(notice.body).not.toMatch(/https?:|upl_/);
    expect((await isolated.db.query("SELECT id FROM photo_consents WHERE order_id=$1", [shop.orderId])).rows).toEqual(
      [],
    );
    await expectProblem(await mark("completed", (await detail()).revision, true), "invalid_state");

    now = new Date(now.getTime() + 40 * 60_000);
    const displayed = await completionSkill("event", { noticeKey: notice.id });
    expect(displayed.headers.get("Siljang-Outcome")).toBe("notice_shown");
    const message = await ok<{
      template: {
        outputs: [
          { carousel: { items: unknown[] } },
          unknown,
          {
            textCard: { buttons: { extra: { cardKey: string; choice: string } }[] };
          },
        ];
      };
    }>(displayed, "SkillTemplateResponse");
    expect(message.template.outputs[0].carousel.items).toHaveLength(2);
    expect(JSON.stringify(message)).toContain("가게 포트폴리오와 예약 링크 페이지");
    const buttons = message.template.outputs[2].textCard.buttons;
    const answer = await completionSkill("card", buttons[0]!.extra);
    expect(answer.headers.get("Siljang-Outcome")).toBe("photo_consent_saved");
    await ok(answer, "SkillTemplateResponse");
    expect((await completionSkill("card", buttons[1]!.extra)).headers.get("Siljang-Outcome")).toBe("card_used");
    expect(
      (
        await isolated.db.query("SELECT consented,publishable,decided_at FROM photo_consents WHERE order_id=$1", [
          shop.orderId,
        ])
      ).rows,
    ).toEqual(Array.from({ length: 2 }, () => ({ consented: true, publishable: true, decided_at: now })));
    const unchanged = await ok(
      await owner(path(), { ...request, photoUploadIds: [await upload()] }),
      "ProductionResult",
    );
    expect(unchanged).toMatchObject({ outcome: "unchanged" });
    expect(storage.keys("tmp/")).toHaveLength(1);
  });

  it("사진이 있는 완료 요청은 표시와 키를 남기지 않음", async () => {
    await ok(await pay());
    const p = await detail();
    const key = newRequestKey();
    const input = { baseRevision: p.revision, mark: "completed" };
    const upload = `upl_${"x".repeat(20)}`;
    await expectProblem(await owner(path(), { ...input, photoUploadIds: [newUuid()] }, { key }), "validation_failed");
    const excess = await expectProblem(
      await owner(
        path(),
        { ...input, photoUploadIds: Array.from({ length: 6 }, (_, index) => upload + index) },
        { key },
      ),
      "validation_failed",
    );
    expect(excess).toMatchObject({ errors: [{ field: "/photoUploadIds", code: "too_many" }] });
    const unavailable = await expectProblem(
      await owner(path(), { ...input, photoUploadIds: [upload] }, { key }),
      "validation_failed",
    );
    expect(unavailable).toMatchObject({ errors: [{ field: "/photoUploadIds/0", code: "upload_not_found" }] });
    expect(await detail()).toEqual(p);
    expect((await isolated.db.query("SELECT 1 FROM request_keys WHERE request_key=$1", [key])).rowCount).toBe(0);
    await result(await owner(path(), input, { key }));
  });

  it("취소 주문에는 같은 표시와 비어 있는 표시의 되돌리기도 409", async () => {
    await ok(await pay());
    const marked = await result(await mark("production_started", (await detail()).revision));
    const order = await ok<{ revision: string }>(await owner(`orders/${shop.orderId}`));
    await ok(
      await owner(`orders/${shop.orderId}/shop-cancel`, {
        baseRevision: order.revision,
        reason: "합성 취소",
      }),
    );
    await expectProblem(await mark("production_started", marked.revision), "invalid_state");
    await expectProblem(await mark("custom_material_ordered", marked.revision, true), "invalid_state");
    expect(await undos()).toEqual([]);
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
    const key = newRequestKey();
    const prior = (await detail()).revision;
    const first = await result(await mark("production_started", prior, false, key));
    await result(await mark("production_started", first.revision, true));
    expect(await ok(await voidPayment())).toMatchObject({ order: { status: "awaiting_payment" } });
    expect(await ok(await owner(`orders/${shop.orderId}`))).toMatchObject({ production: null });
    await ok(await pay("3"));
    const second = await result(await mark("production_started", (await detail()).revision));
    expect(second.productionId).not.toBe(first.productionId);
    await expectProblem(await mark("production_started", prior, false, key), "not_found");
    await result(await mark("production_started", second.revision, true));
    expect(await undos()).toMatchObject([
      { production_id: first.productionId },
      { production_id: second.productionId },
    ]);
  });

  it("사진이 남은 완성 표시는 되돌리지 않음", async () => {
    await ok(await pay());
    const completed = await result(await mark("completed", (await detail()).revision));
    await isolated.db.query(
      `INSERT INTO completion_photos(shop_id,production_id,position,storage_key,content_type,byte_size)
       VALUES($1,$2,1,'synthetic/completed.jpg','image/jpeg',1)`,
      [shop.shopId, completed.productionId],
    );
    await expectProblem(await mark("completed", completed.revision, true), "invalid_state");
    expect(await undos()).toEqual([]);
    expect((await detail()).completedAt).toBe(completed.completedAt);
  });

  it("함수를 직접 실행해도 다른 사장님, 낡은 revision과 만료를 거절하고 직접 쓰기를 막음", async () => {
    await ok(await pay());
    await isolated.db.query(
      "UPDATE productions SET production_started_at=clock_timestamp()-interval '6 minutes' WHERE order_id=$1",
      [shop.orderId],
    );
    const production = await detail();
    const db = connect();
    const direct = async (ownerId: string, revision: string, undo = true) =>
      (
        await db.query("SELECT public.change_production_mark($1,$2,$3,$4,'production_started',$5) AS code", [
          shop.shopId,
          shop.orderId,
          ownerId,
          revision,
          undo,
        ])
      ).rows;
    try {
      expect(await direct(newUuid(), production.revision)).toEqual([{ code: "not_found" }]);
      expect(await direct(shop.ownerId, "old")).toEqual([{ code: "version_conflict" }]);
      expect(await direct(shop.ownerId, production.revision)).toEqual([{ code: "undo_window_passed" }]);
      await expect(
        db.query("UPDATE productions SET production_started_at=NULL WHERE id=$1", [production.productionId]),
      ).rejects.toMatchObject({ code: "42501" });
      await expect(db.query("INSERT INTO production_undos DEFAULT VALUES")).rejects.toMatchObject({ code: "42501" });
    } finally {
      await db.close();
    }
    expect(await undos()).toEqual([]);
  });

  it.each(markers.slice(0, 2))("%s: 취소 카드가 표시·되돌림 앞의 환불액으로 취소되지 않음", async (kind) => {
    await ok(await pay());
    await isolated.db.query(
      "INSERT INTO refund_tiers(shop_id,operating_rules_id,hours_before_min,refund_pct) VALUES($1,$2,0,50)",
      [shop.shopId, shop.operatingRulesId],
    );
    const other = kind === "production_started" ? "custom_material_ordered" : "production_started";
    const before = await card("cancel");
    expect(before.cancel?.refund?.amount).toBe(35000);
    const marked = await result(await mark(kind, (await detail()).revision));
    const shown = await confirmCard(before.cardKey);
    expect(shown.headers.get("Siljang-Outcome")).toBe("card_stale");
    expect(JSON.stringify(await shown.json())).toContain("17,500원");
    const both = await result(await mark(other, marked.revision));
    const one = await result(await mark(other, both.revision, true));
    const later = await card("cancel");
    expect(later.cancel?.refund?.amount).toBe(17500);
    await result(await mark(kind, one.revision, true));
    const restored = await confirmCard(later.cardKey);
    expect(restored.headers.get("Siljang-Outcome")).toBe("card_stale");
    expect(JSON.stringify(await restored.json())).toContain("35,000원");
    expect((await isolated.db.query("SELECT status FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
      { status: "confirmed" },
    ]);
  });

  async function applyAfterLock(action: () => Promise<unknown>, attempted: () => Promise<Response>) {
    // 별도 트랜잭션이 주문 행을 잠근 동안 두 명령이 모두 락 대기에 들어갔는지 확인한다.
    const db = isolated.connect();
    let locked!: () => void;
    let release!: () => void;
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const blocker = db
      .transaction(async (tx) => {
        await tx.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [shop.orderId]);
        locked();
        await released;
      })
      .finally(() => db.close());
    const waiters = async (count: number) =>
      vi.waitFor(
        async () => {
          const waiting = await isolated.db.query(
            "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
          );
          expect(waiting.rowCount).toBeGreaterThanOrEqual(count);
        },
        { timeout: 3000, interval: 20 },
      );
    let first: Promise<unknown> | undefined;
    let second: Promise<Response> | undefined;
    try {
      await holding;
      first = action();
      await waiters(1);
      second = attempted();
      await waiters(2);
    } finally {
      release();
      await blocker;
      await first;
    }
    if (!second) throw new Error("제작 명령이 시작되지 않음");
    const result = await second;
    expect(
      (await isolated.db.query("SELECT deadlocks::int FROM pg_stat_database WHERE datname=current_database()")).rows,
    ).toEqual([{ deadlocks: 0 }]);
    return result;
  }

  it.each([false, true].flatMap((undo) => ["customer", "shop", "void"].map((op) => ({ undo, op }))))(
    "$op 취소와 제작 명령(되돌리기=$undo)이 같은 주문 잠금에서 직렬화",
    async ({ undo, op }) => {
      await ok(await pay());
      const kind = "production_started";
      const initial = await detail();
      const production = undo ? await result(await mark(kind, initial.revision)) : initial;
      const cancelCard = op === "customer" ? await card("cancel") : undefined;
      const order = await ok<{ revision: string }>(await owner(`orders/${shop.orderId}`));
      const after = await applyAfterLock(
        async () => {
          if (cancelCard) {
            expect((await confirmCard(cancelCard.cardKey)).headers.get("Siljang-Outcome")).toBe("order_cancelled");
          } else if (op === "shop") {
            await ok(
              await owner(`orders/${shop.orderId}/shop-cancel`, { baseRevision: order.revision, reason: "합성 취소" }),
            );
          } else if (undo) {
            await expectProblem(await voidPayment(), "invalid_state");
          } else {
            await ok(await voidPayment());
          }
        },
        () => mark(kind, production.revision, undo),
      );
      if (op === "void" && undo) {
        await result(after);
        expect(await undos()).toHaveLength(1);
      } else {
        await expectProblem(after, op === "void" ? "not_found" : "invalid_state");
        expect(await undos()).toEqual([]);
      }
    },
  );

  it.each([false, true].flatMap((undo) => ["same", "up"].map((direction) => ({ undo, direction }))))(
    "$direction 변경 반영은 옛 revision의 제작 명령(되돌리기=$undo)을 막음",
    async ({ undo, direction }) => {
      await ok(await pay());
      const kind = "production_started";
      const initial = await detail();
      const before = undo ? await result(await mark(kind, initial.revision)) : initial;
      const request = await card("change_request");
      expect((await confirmCard(request.cardKey)).headers.get("Siljang-Outcome")).toBe("change_requested");
      const changeId = (await isolated.db.query("SELECT id FROM change_requests WHERE order_id=$1", [shop.orderId]))
        .rows[0]?.id;
      expect((await detail()).revision).toBe(before.revision);
      const accept = () =>
        owner(`change-requests/${changeId}/decision`, {
          decision: "accept",
          baseRevision: "1",
          amountDirection: direction,
          ...(direction === "up" ? { amountDifference: 5000 } : {}),
        });
      let apply = accept;
      if (direction === "up") {
        const accepted = await ok<{ changeRequest: { status: string }; paymentRequest: { paymentRequestId: string } }>(
          await accept(),
        );
        expect(accepted.changeRequest.status).toBe("awaiting_difference");
        expect((await detail()).revision).toBe(before.revision);
        apply = () =>
          owner(`payment-requests/${accepted.paymentRequest.paymentRequestId}/reconciliation`, {
            result: "received",
            baseRevision: "1",
          });
      }
      const after = await applyAfterLock(
        async () => {
          await ok(await apply());
        },
        () => mark(kind, before.revision, undo),
      );
      await expectProblem(after, "version_conflict");
      const current = await detail();
      expect(current.revision).not.toBe(before.revision);
      const pickup = (await isolated.db.query("SELECT pickup_day::text AS day FROM orders WHERE id=$1", [shop.orderId]))
        .rows[0]?.day;
      const day = await ok<{ items: { production: Production }[] }>(
        await owner(`production-days/${pickup}`),
        "ProductionDay",
      );
      expect(day.items[0]?.production.revision).toBe(current.revision);
      const updated = await result(await mark(kind, current.revision, undo));
      if (undo) expect(updated).toMatchObject({ productionStartedAt: null, changedAfterStart: true });
    },
  );
});

describeDb("0084 제작 되돌림 역채움", () => {
  it("0083 이력을 같은 가게 주문과 연결하고 원래 제작 ID를 보존", async () => {
    const isolated = await isolatedTestDb({ lastMigration: 83 });
    try {
      const shop = await createShop(isolated.db, "합성 이행");
      const production = newUuid();
      await isolated.db.query("INSERT INTO productions(id,shop_id,order_id) VALUES($1,$2,$3)", [
        production,
        shop.shopId,
        shop.orderId,
      ]);
      await isolated.db.query(
        `INSERT INTO production_undos(shop_id,production_id,mark,marked_at,undone_at)
         VALUES($1,$2,'production_started',now()-interval '1 minute',now())`,
        [shop.shopId, production],
      );
      await isolated.db.query(
        readFileSync(new URL("../../../db/migrations/0084_production_marks.sql", import.meta.url), "utf8"),
      );
      await isolated.db.query("DELETE FROM productions WHERE id=$1", [production]);
      expect((await isolated.db.query("SELECT shop_id,order_id,production_id FROM production_undos")).rows).toEqual([
        { shop_id: shop.shopId, order_id: shop.orderId, production_id: production },
      ]);
    } finally {
      await isolated.close();
    }
  }, 30000);
});
