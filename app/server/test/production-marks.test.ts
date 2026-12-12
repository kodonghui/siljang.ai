import { readFileSync } from "node:fs";
import { load } from "exifreader";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { showConfirmCard } from "../src/confirm-card-store";
import { createCustomerNoticeHandler } from "../src/customer-notices";
import type { DbConnector, Queryable, RequestDb } from "../src/db";
import { eventKeys } from "../src/event-keys";
import { runDueJobs } from "../src/job-runner";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { createOwnerScope } from "../src/owner-scope";
import { ApiError } from "../src/problem";
import { purgeOrder } from "../src/purge-order";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { newUploadId, tempKey } from "../src/uploads";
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
  let ownerNow: (() => Date) | undefined;
  let sendEnabled: boolean;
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
    ownerNow = undefined;
    sendEnabled = false;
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
    options: { key?: string; anonymous?: boolean; failLog?: boolean; connect?: DbConnector } = {},
  ) {
    return createApp({
      connect: options.connect ?? (options.failLog ? failingAccessInsert(connect) : connect),
      scopes: {
        owner: async () => {
          if (options.anonymous) throw new ApiError("unauthenticated");
          return createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId });
        },
      },
      services: {
        fieldCrypto: fc,
        storage,
        customerNoticeSendEnabled: sendEnabled,
        ...(ownerNow === undefined ? {} : { now: ownerNow }),
      },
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
    expect(body).toMatchObject({ outcome });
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

  async function upload(bytes = photoFixture("jpg", "metadata"), purpose = "completion_photo", ownerId = shop.ownerId) {
    const form = new FormData();
    form.append("purpose", purpose);
    form.append("file", new File([bytes], "synthetic.jpg", { type: "image/jpeg" }));
    const response = await createApp({
      ownerAccount: async () => createOwnerScope(ownerId),
      services: { storage, limiters: { UPLOAD_RATE_LIMITER: new MemoryLimiter(30) }, now: () => now },
    }).request("/api/owner/uploads", { method: "POST", body: form }, testEnv());
    const body = (await response.json()) as { uploadId: string };
    expect(response.status, JSON.stringify(body)).toBe(201);
    return body.uploadId;
  }

  async function completionSkill(
    endpoint: "event" | "card" | "message",
    extra: object,
    options: { userId?: string; badAuth?: boolean; badBody?: boolean; unavailable?: boolean } = {},
  ) {
    const key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    return createApp({
      connect: options.unavailable
        ? () => {
            throw new Error("synthetic database unavailable");
          }
        : connect,
      services: { now: () => now, fieldCrypto: fc },
      logSink: logs.sink,
    }).request(
      `https://siljang.example/api/kakao/skills/${endpoint}`,
      {
        method: "POST",
        headers: { "content-type": "application/json", "Siljang-Skill-Key": options.badAuth ? "invalid" : key },
        body: JSON.stringify({
          bot: options.badBody ? {} : { id: shop.botId },
          userRequest: {
            utterance: "",
            params: endpoint === "event" ? extra : {},
            block: { id: endpoint === "card" ? "blk-card" : "notice" },
            user: { id: options.userId ?? shop.userKey, type: "botUserKey" },
          },
          action: { id: "synthetic-completion", params: {}, clientExtra: endpoint === "card" ? extra : {} },
        }),
      },
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );
  }

  type PhotoMessage = {
    template: {
      outputs: {
        carousel?: { items: { thumbnail: { imageUrl: string } }[] };
        textCard?: { buttons: { extra: { cardKey: string; choice: string } }[] };
      }[];
    };
  };
  const readPhotoMessage = async (response: Response) => ok<PhotoMessage>(response, "SkillTemplateResponse");
  const photoUrls = (message: PhotoMessage) =>
    message.template.outputs.flatMap((output) => output.carousel?.items.map((item) => item.thumbnail.imageUrl) ?? []);
  const photoButtons = (message: PhotoMessage) =>
    message.template.outputs.flatMap((output) => output.textCard?.buttons ?? []);
  async function queuedPhotos(count = 1) {
    await ok(await pay());
    await isolated.db.query("UPDATE shops SET completion_photo_enabled=true WHERE id=$1", [shop.shopId]);
    const p = await detail();
    const uploads: string[] = [];
    for (let i = 0; i < count; i++) uploads.push(await upload());
    const result = await ok(
      await owner(path(), { mark: "completed", baseRevision: p.revision, photoUploadIds: uploads }),
      "ProductionResult",
    );
    expect(result).toMatchObject({ completionPhotoNotice: "deferred" });
    const rows = await isolated.db.query<{ id: string }>(
      "SELECT id FROM notifications WHERE order_id=$1 AND kind='completion_photo'",
      [shop.orderId],
    );
    const noticeId = rows.rows[0]?.id;
    if (!noticeId) throw new Error("missing completion notice");
    return noticeId;
  }
  async function isolateCompletionNotice() {
    await isolated.db.query(
      "UPDATE notifications SET status='dropped',next_attempt_at=NULL WHERE shop_id=$1 AND kind<>'completion_photo'",
      [shop.shopId],
    );
  }
  async function recordHandover() {
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE productions SET handed_over_at=$2,handover_kind='pickup' WHERE order_id=$1", [
        shop.orderId,
        now,
      ]);
      await tx.query("UPDATE orders SET status='received',finished_at=$2 WHERE id=$1", [shop.orderId, now]);
    });
  }
  const cardCount = async () =>
    (await isolated.db.query("SELECT id FROM confirm_cards WHERE order_id=$1 AND kind='photo_consent'", [shop.orderId]))
      .rowCount;
  const consentRows = async () =>
    (
      await isolated.db.query("SELECT consented,publishable,decided_at FROM photo_consents WHERE order_id=$1", [
        shop.orderId,
      ])
    ).rows;

  it.each(["event", "card"] as const)("TASK-135: API 스킬 %s의 401·422·기본 500", async (endpoint) => {
    for (const [status, options] of [
      [401, { badAuth: true }],
      [422, { badBody: true }],
      [500, { unavailable: true }],
    ] as const) {
      const response = await completionSkill(endpoint, {}, options);
      expect(response.status).toBe(status);
      expectSchema("Problem", await response.json());
    }
  });

  it("TASK-135: 동시 완성은 한 행만 만들고 모의 발송 결과 확인 뒤에만 sent를 응답한다", async () => {
    await ok(await pay());
    await isolateCompletionNotice();
    await isolated.db.query("UPDATE customers SET channel_friend=true WHERE id=$1", [shop.customerId]);
    await isolated.db.query("UPDATE kakao_channels SET event_status='ready',event_checked_at=$2 WHERE id=$1", [
      shop.channelId,
      now,
    ]);
    await isolated.db.query("UPDATE shops SET completion_photo_enabled=true WHERE id=$1", [shop.shopId]);
    sendEnabled = true;
    const p = await detail();
    const body = { mark: "completed", baseRevision: p.revision, photoUploadIds: [await upload()] };
    const keys = [newRequestKey(), newRequestKey()];
    const results = await Promise.all(
      keys.map(async (key) =>
        ok<{ outcome: string; completionPhotoNotice: string }>(await owner(path(), body, { key }), "ProductionResult"),
      ),
    );
    expect(results.map(({ outcome }) => outcome).sort()).toEqual(["done", "unchanged"]);
    expect(results.map(({ completionPhotoNotice }) => completionPhotoNotice)).toEqual(["deferred", "deferred"]);
    expect(storage.keys(`shops/${shop.shopId}/completion_photo/`)).toHaveLength(1);
    const notices = await isolated.db.query<{ id: string; status: string }>(
      "SELECT id,status FROM notifications WHERE shop_id=$1 AND kind='completion_photo'",
      [shop.shopId],
    );
    expect(notices.rows).toHaveLength(1);
    expect(notices.rows[0]?.status).toBe("pending");
    now = new Date(now.getTime() + 5000);
    const requestNotice = vi.fn().mockResolvedValue({ kind: "accepted", taskId: newUuid() });
    const checkDelivery = vi.fn().mockResolvedValue({ kind: "delivered" });
    const tick = () =>
      runDueJobs({
        db: isolated.db,
        now,
        log: () => {},
        clock: () => 0,
        jobs: [
          {
            name: "customer_notice",
            every: "minute",
            sources: ["notification_send", "notification_check"],
            handler: createCustomerNoticeHandler({
              enabled: true,
              now: () => now,
              events: () => ({ requestNotice, checkDelivery }),
            }),
          },
        ],
      });
    await tick();
    expect(requestNotice).toHaveBeenCalledOnce();
    expect(requestNotice.mock.calls[0]?.[0]).toMatchObject({ noticeKey: notices.rows[0]?.id });
    const winning = keys[results.findIndex(({ outcome }) => outcome === "done")];
    if (!winning) throw new Error("missing successful completion request key");
    expect(await ok(await owner(path(), body, { key: winning }))).toMatchObject({ completionPhotoNotice: "deferred" });
    now = new Date(now.getTime() + 60_000);
    await tick();
    expect(checkDelivery).toHaveBeenCalledOnce();
    expect(await ok(await owner(path(), body, { key: winning }))).toMatchObject({ completionPhotoNotice: "sent" });
  });

  it("TASK-135: 앞선 안내를 이월로 한 번 전하고, 만료한 카드는 사진을 새로 서명해 거절까지 저장한다", async () => {
    const noticeId = await queuedPhotos(5);
    await isolateCompletionNotice();
    expect(await cardCount()).toBe(0);
    now = new Date(now.getTime() + 40 * 60_000);
    const first = await readPhotoMessage(await completionSkill("message", {}));
    const photos = photoUrls(first);
    expect(photos).toHaveLength(5);
    expect(await cardCount()).toBe(1);
    const buttons = photoButtons(first);
    const card = buttons[0]?.extra;
    if (!card) throw new Error("missing completion card");
    expect((await completionSkill("event", { noticeKey: noticeId })).headers.get("Siljang-Outcome")).toBe(
      "notice_gone",
    );
    expect(await consentRows()).toEqual([]);
    await expect(
      isolated.db.query(
        `INSERT INTO portfolio_items(shop_id,photo_consent_id,completion_photo_id)
        SELECT shop_id,$2,id FROM completion_photos WHERE shop_id=$1 LIMIT 1`,
        [shop.shopId, newUuid()],
      ),
    ).rejects.toMatchObject({ code: "23503" });
    now = new Date(now.getTime() + 30 * 60_000);
    const foreign = await completionSkill("card", card, { userId: "synthetic-foreign-customer" });
    expect(foreign.headers.get("Siljang-Outcome")).toBe("card_not_yours");
    const expired = await completionSkill("card", card);
    expect(expired.headers.get("Siljang-Outcome")).toBe("card_expired");
    const renewed = await readPhotoMessage(expired);
    expect(photoUrls(renewed)).toHaveLength(5);
    expect(photoUrls(renewed)).not.toEqual(photos);
    expect(await consentRows()).toEqual([]);
    const repeat = await readPhotoMessage(await completionSkill("card", card));
    expect(photoButtons(repeat)).toEqual(photoButtons(renewed));
    expect(await cardCount()).toBe(2);
    const decline = photoButtons(renewed).find(({ extra }) => extra.choice === "decline")?.extra;
    if (!decline) throw new Error("missing decline button");
    expect((await completionSkill("card", decline)).headers.get("Siljang-Outcome")).toBe("photo_consent_saved");
    expect(await consentRows()).toEqual(
      Array.from({ length: 5 }, () => ({ consented: false, publishable: false, decided_at: now })),
    );
    await expect(
      isolated.db.query(
        `INSERT INTO portfolio_items(shop_id,photo_consent_id,completion_photo_id)
        SELECT shop_id,id,completion_photo_id FROM photo_consents WHERE order_id=$1 LIMIT 1`,
        [shop.orderId],
      ),
    ).rejects.toMatchObject({ code: "23503", constraint: "portfolio_items_consent_live_fk" });
    now = new Date(now.getTime() + 3000);
    expect(photoUrls(await readPhotoMessage(await completionSkill("message", {})))).toEqual([]);
  });

  it.each(["disabled", "late", "no-photo"] as const)("TASK-135: %s 완성은 발신 대기를 만들지 않는다", async (mode) => {
    await ok(await pay());
    if (mode !== "disabled")
      await isolated.db.query("UPDATE shops SET completion_photo_enabled=true WHERE id=$1", [shop.shopId]);
    const p = await detail();
    // 주문의 예약 날짜와 결제는 유지한 채 API의 시계만 픽업 뒤로 보낸다.
    if (mode === "late") {
      const order = (
        await isolated.db.query<{ pickup_at: Date }>("SELECT pickup_at FROM orders WHERE id=$1", [shop.orderId])
      ).rows[0];
      if (!order) throw new Error("missing order");
      now = order.pickup_at;
      ownerNow = () => now;
    }
    const uploads = mode === "no-photo" ? [] : [await upload()];
    expect(
      await ok(
        await owner(path(), { mark: "completed", baseRevision: p.revision, photoUploadIds: uploads }),
        "ProductionResult",
      ),
    ).toMatchObject({ outcome: "done", completionPhotoNotice: "not_sent" });
    expect(
      (
        await isolated.db.query("SELECT id FROM notifications WHERE order_id=$1 AND kind='completion_photo'", [
          shop.orderId,
        ])
      ).rows,
    ).toEqual([]);
  });

  it("TASK-135: 업로드 검사·복사·접속기록 실패는 완성, 사진, 안내, 원본 소비를 롤백한다", async () => {
    await ok(await pay());
    await isolated.db.query("UPDATE shops SET completion_photo_enabled=true WHERE id=$1", [shop.shopId]);
    const p = await detail();
    const good = await upload();
    const wrong = await upload(photoFixture("jpg"), "design_image");
    const input = { mark: "completed", baseRevision: p.revision };
    expect(
      await expectProblem(await owner(path(), { ...input, photoUploadIds: [good, wrong] }), "validation_failed"),
    ).toMatchObject({ errors: [{ field: "/photoUploadIds/1", code: "upload_wrong_purpose" }] });
    const ownerScope = createOwnerScope(shop.ownerId);
    const foreign = await upload(photoFixture("jpg"), "completion_photo", newUuid());
    const expired = newUploadId("completion_photo", new Date(now.getTime() - 60 * 60_000));
    await storage.put(tempKey(ownerScope, expired), photoFixture("jpg"), "image/jpeg");
    const otherType = newUploadId("completion_photo", now);
    await storage.put(tempKey(ownerScope, otherType), Uint8Array.of(1), "text/plain");
    for (const id of [foreign, expired, otherType]) {
      expect(
        await expectProblem(await owner(path(), { ...input, photoUploadIds: [id] }), "validation_failed"),
      ).toMatchObject({ errors: [{ field: "/photoUploadIds/0", code: "upload_not_found" }] });
    }
    const photos = { ...input, photoUploadIds: [good] };
    const originalTemporary = storage.keys("tmp/");
    storage.failOn.add("copy");
    await expectProblem(await owner(path(), photos), "storage_unavailable");
    storage.failOn.delete("copy");
    await expectProblem(await owner(path(), photos, { failLog: true }), "internal");
    expect(await detail()).toEqual(p);
    expect(storage.keys("tmp/")).toEqual(originalTemporary);
    expect(storage.keys(`shops/${shop.shopId}/completion_photo/`)).toEqual([]);
    expect(
      (
        await isolated.db.query("SELECT id FROM notifications WHERE order_id=$1 AND kind='completion_photo'", [
          shop.orderId,
        ])
      ).rows,
    ).toEqual([]);
    expect(await ok(await owner(path(), photos), "ProductionResult")).toMatchObject({ outcome: "done" });
  });

  it.each(["pickup", "settings", "received"] as const)(
    "TASK-135: 대기 뒤 %s가 바뀌면 새 안내를 보여주지 않는다",
    async (mode) => {
      const id = await queuedPhotos();
      await isolateCompletionNotice();
      if (mode === "settings")
        await isolated.db.query("UPDATE shops SET completion_photo_enabled=false WHERE id=$1", [shop.shopId]);
      if (mode === "pickup") {
        const order = (
          await isolated.db.query<{ pickup_at: Date }>("SELECT pickup_at FROM orders WHERE id=$1", [shop.orderId])
        ).rows[0];
        if (!order) throw new Error("missing order");
        now = order.pickup_at;
      }
      if (mode === "received") {
        now = new Date(now.getTime() + 2000);
        await recordHandover();
      }
      expect(photoUrls(await readPhotoMessage(await completionSkill("message", {})))).toEqual([]);
      expect((await completionSkill("event", { noticeKey: id })).headers.get("Siljang-Outcome")).toBe("notice_gone");
      expect(await cardCount()).toBe(0);
    },
  );

  it.each(["cancelled", "ended", "deleted-photo", "received"] as const)(
    "TASK-135: 카드를 보여준 뒤 %s가 되면 현재 동의 대상만 받는다",
    async (mode) => {
      await queuedPhotos();
      await isolateCompletionNotice();
      const message = await readPhotoMessage(await completionSkill("message", {}));
      const extra = photoButtons(message)[0]?.extra;
      if (!extra) throw new Error("missing completion card");
      if (mode === "received") {
        now = new Date(now.getTime() + 2000);
        await recordHandover();
      } else if (mode === "ended") {
        await isolated.db.query("UPDATE consultations SET status='ended',ended_at=$2 WHERE id=$1", [
          shop.consultationId,
          now,
        ]);
      } else if (mode === "deleted-photo") {
        await isolated.db.query("DELETE FROM completion_photos WHERE shop_id=$1", [shop.shopId]);
      } else {
        const order = await ok<{ revision: string }>(await owner(`orders/${shop.orderId}`));
        await ok(
          await owner(`orders/${shop.orderId}/shop-cancel`, { baseRevision: order.revision, reason: "합성 취소" }),
        );
      }
      const response = await completionSkill("card", extra);
      expect(response.headers.get("Siljang-Outcome")).toBe(
        mode === "received" ? "photo_consent_saved" : "not_allowed_now",
      );
      expect(await consentRows()).toHaveLength(mode === "received" ? 1 : 0);
    },
  );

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
    await isolated.db.query("UPDATE notifications SET status='pending',attempts=1,next_attempt_at=$2 WHERE id=$1", [
      notice.id,
      now,
    ]);
    const displayed = await completionSkill("event", { noticeKey: notice.id });
    expect(displayed.headers.get("Siljang-Outcome")).toBe("notice_shown");
    const message = await readPhotoMessage(displayed);
    expect(photoUrls(message)).toHaveLength(2);
    expect(JSON.stringify(message)).toContain("가게 포트폴리오와 예약 링크 페이지");
    const repeatEvent = await readPhotoMessage(await completionSkill("event", { noticeKey: notice.id }));
    expect(photoUrls(repeatEvent)).not.toEqual(photoUrls(message));
    expect(photoButtons(repeatEvent)).toEqual(photoButtons(message));
    expect(
      (await completionSkill("event", { noticeKey: notice.id }, { userId: "synthetic-foreign-customer" })).headers.get(
        "Siljang-Outcome",
      ),
    ).toBe("notice_gone");
    await isolated.db.query("UPDATE notifications SET attempts=2 WHERE id=$1", [notice.id]);
    expect((await completionSkill("event", { noticeKey: notice.id })).headers.get("Siljang-Outcome")).toBe(
      "notice_gone",
    );
    await isolated.db.query("UPDATE notifications SET status='deferred',next_attempt_at=NULL WHERE id=$1", [notice.id]);
    await isolateCompletionNotice();
    expect(photoUrls(await readPhotoMessage(await completionSkill("message", {})))).toEqual([]);
    const [confirm, decline] = photoButtons(message);
    if (!confirm || !decline) throw new Error("missing completion buttons");
    const answer = await completionSkill("card", confirm.extra);
    expect(answer.headers.get("Siljang-Outcome")).toBe("photo_consent_saved");
    await ok(answer, "SkillTemplateResponse");
    expect((await completionSkill("card", decline.extra)).headers.get("Siljang-Outcome")).toBe("card_used");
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
    await isolated.db.query(
      `INSERT INTO portfolio_items(shop_id,photo_consent_id,completion_photo_id)
        SELECT shop_id,id,completion_photo_id FROM photo_consents WHERE order_id=$1`,
      [shop.orderId],
    );
    const agreed = (
      await isolated.db.query<{ id: string }>("SELECT id FROM photo_consents WHERE order_id=$1 ORDER BY id LIMIT 1", [
        shop.orderId,
      ])
    ).rows[0];
    if (!agreed) throw new Error("missing consent");
    await expect(
      isolated.db.query("UPDATE photo_consents SET publishable=false,withdrawn_at=$2 WHERE id=$1", [agreed.id, now]),
    ).rejects.toMatchObject({ code: "23503", constraint: "portfolio_items_consent_live_fk" });
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE portfolio_items SET consent_live=NULL,unpublished_at=$2,unpublish_reason='consent_withdrawn' WHERE photo_consent_id=$1",
        [agreed.id, now],
      );
      await tx.query("UPDATE photo_consents SET publishable=false,withdrawn_at=$2 WHERE id=$1", [agreed.id, now]);
    });
    expect((await completionSkill("card", confirm.extra)).headers.get("Siljang-Outcome")).toBe("card_used");
    expect(await consentRows()).toContainEqual({ consented: true, publishable: false, decided_at: now });
    for (const id of uploads) expect(logs.lines.join("\n")).not.toContain(id);
    for (const photo of photos) expect(logs.lines.join("\n")).not.toContain(photo);
    await recordHandover();
    const purge = shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), isolated.db);
    expect(await purge.transaction((tx) => purgeOrder(tx, shop.orderId, new Date(now.getTime() + 31 * 86400000)))).toBe(
      1,
    );
    expect(await consentRows()).toHaveLength(2);
    expect(
      (await isolated.db.query("SELECT id FROM portfolio_items WHERE shop_id=$1", [shop.shopId])).rows,
    ).toHaveLength(2);
    expect((await isolated.db.query("SELECT id FROM file_deletions WHERE shop_id=$1", [shop.shopId])).rows).toEqual([]);
    expect(storage.keys(`shops/${shop.shopId}/completion_photo/`)).toEqual(photos);
    expect(
      (
        await isolated.db.query("SELECT payload FROM confirm_cards WHERE order_id=$1 AND kind='photo_consent'", [
          shop.orderId,
        ])
      ).rows,
    ).toEqual([{ payload: {} }]);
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

  function gate() {
    let open: () => void = () => {};
    const reached = new Promise<void>((resolve) => {
      open = resolve;
    });
    return { reached, open };
  }

  async function whileOrderLocked<T>(work: (tx: Queryable) => Promise<T>) {
    const db = isolated.connect();
    try {
      return await db.transaction(async (tx) => {
        await tx.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [shop.orderId]);
        return work(tx);
      });
    } finally {
      await db.close();
    }
  }

  const waitForLock = (queryPart: string) =>
    vi.waitFor(
      async () => {
        const locks = await isolated.db.query(
          "SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query LIKE $1",
          [`%${queryPart}%`],
        );
        expect(locks.rowCount).toBeGreaterThan(0);
      },
      { timeout: 1800, interval: 25 },
    );

  const photoRequest = async () => ({
    mark: "completed",
    baseRevision: (await detail()).revision,
    photoUploadIds: [await upload()],
  });

  it("리뷰 P2: 사진 복사 중 같은 가게의 수신과 다른 주문 명령이 먼저 끝난다", async () => {
    await ok(await pay());
    const other = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,price_list_id,operating_rules_id,
         pickup_at,pickup_day,amount,remake_of_order_id,confirmed_at)
         SELECT $2,shop_id,'REMAKE',customer_id,consultation_id,kind,'confirmed',price_list_id,operating_rules_id,
         pickup_at,pickup_day,0,id,confirmed_at FROM orders WHERE id=$1`,
        [shop.orderId, other],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,flavor_option_id,
          allergy_consent,allergy_consent_version,allergy_consent_at,amount)
          SELECT shop_id,$2,1,'remake',price_list_id,pickup_at,size_option_id,flavor_option_id,
          allergy_consent,allergy_consent_version,allergy_consent_at,0 FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId, other],
      );
      await tx.query("INSERT INTO productions(shop_id,order_id) VALUES($1,$2)", [shop.shopId, other]);
    });
    const secondary = (await ok<{ production: Production }>(await owner(`orders/${other}`))).production;
    const copyStarted = gate(),
      release = gate();
    const copy = storage.copy.bind(storage);
    vi.spyOn(storage, "copy").mockImplementation(async (from, to) => {
      copyStarted.open();
      await release.reached;
      return copy(from, to);
    });
    const primary = owner(path(), await photoRequest());
    let inbound: Promise<Response> | undefined;
    let otherMark: Promise<Response> | undefined;
    try {
      await copyStarted.reached;
      inbound = completionSkill("message", {});
      otherMark = owner(path(false, other), { mark: "production_started", baseRevision: secondary.revision });
      let statuses: number[] | undefined;
      void Promise.all([inbound, otherMark]).then((responses) => {
        statuses = responses.map((response) => response.status);
      });
      await vi.waitFor(() => expect(statuses).toEqual([200, 200]), { timeout: 1800, interval: 25 });
    } finally {
      release.open();
      await Promise.all([primary, inbound, otherMark]);
    }
    expect((await primary).status).toBe(200);
  });

  it("리뷰 P2: 차액 변경 수락이 주문을 먼저 잡아도 사진 완성과 교착하지 않는다", async () => {
    await ok(await pay());
    const request = await card("change_request");
    if (!request) throw new Error("missing change request card");
    expect((await confirmCard(request.cardKey)).headers.get("Siljang-Outcome")).toBe("change_requested");
    const change = (
      await isolated.db.query<{ id: string }>("SELECT id FROM change_requests WHERE order_id=$1", [shop.orderId])
    ).rows[0];
    if (!change) throw new Error("missing change");
    const input = await photoRequest();
    const accepting = gate(),
      release = gate();
    const changing = owner(
      `change-requests/${change.id}/decision`,
      {
        decision: "accept",
        baseRevision: "1",
        amountDirection: "up",
        amountDifference: 5000,
      },
      {
        connect: () => {
          const db = connect();
          return {
            ...db,
            transaction: (fn) =>
              db.transaction(async (tx) => {
                await tx.query("SELECT id FROM customers WHERE shop_id=$1 AND id=$2 FOR UPDATE", [
                  shop.shopId,
                  shop.customerId,
                ]);
                await tx.query("SELECT id FROM consultations WHERE shop_id=$1 AND id=$2 FOR UPDATE", [
                  shop.shopId,
                  shop.consultationId,
                ]);
                await tx.query("SELECT id FROM orders WHERE shop_id=$1 AND id=$2 FOR UPDATE", [
                  shop.shopId,
                  shop.orderId,
                ]);
                accepting.open();
                await release.reached;
                return fn(tx);
              }),
          };
        },
      },
    );
    let completion: Promise<Response> | undefined;
    try {
      await accepting.reached;
      completion = owner(path(), input);
      await waitForLock("change_production_mark");
    } finally {
      release.open();
    }
    if (!completion) throw new Error("missing completion request");
    expect((await changing).status).toBe(200);
    expect((await completion).status).toBe(200);
    expect(
      (await isolated.db.query("SELECT deadlocks::int FROM pg_stat_database WHERE datname=current_database()")).rows,
    ).toEqual([{ deadlocks: 0 }]);
  });

  it("리뷰 P2: 사진 복사 중 차액 수락이 손님을 잡으면 교착 없이 수락만 성공한다", async () => {
    await ok(await pay());
    await isolated.db.query("UPDATE shops SET completion_photo_enabled=true WHERE id=$1", [shop.shopId]);
    const request = await card("change_request");
    if (!request) throw new Error("missing change request card");
    expect((await confirmCard(request.cardKey)).headers.get("Siljang-Outcome")).toBe("change_requested");
    const change = (
      await isolated.db.query<{ id: string }>("SELECT id FROM change_requests WHERE order_id=$1", [shop.orderId])
    ).rows[0];
    if (!change) throw new Error("missing change");
    const copyStarted = gate(),
      release = gate();
    const copy = storage.copy.bind(storage);
    vi.spyOn(storage, "copy").mockImplementation(async (from, to) => {
      copyStarted.open();
      await release.reached;
      return copy(from, to);
    });
    const photo = owner(path(), await photoRequest());
    let accept: Promise<Response> | undefined;
    try {
      await copyStarted.reached;
      accept = owner(`change-requests/${change.id}/decision`, {
        decision: "accept",
        baseRevision: "1",
        amountDirection: "up",
        amountDifference: 5000,
      });
      await waitForLock("decide_owner_change");
    } finally {
      release.open();
    }
    if (!accept) throw new Error("missing change decision request");
    expect((await accept).status).toBe(200);
    await expectProblem(await photo, "request_in_progress");
    expect(storage.keys(`shops/${shop.shopId}/completion_photo/`)).toHaveLength(0);
    expect(
      (await isolated.db.query("SELECT deadlocks::int FROM pg_stat_database WHERE datname=current_database()")).rows,
    ).toEqual([{ deadlocks: 0 }]);
  });

  it.each([true, false])(
    "리뷰 P2: 커밋 응답 유실(commit=%s)은 커밋 결과를 기다려 복사 파일을 정리한다",
    async (commit) => {
      await ok(await pay());
      const prepared = gate(),
        settleWrite = gate();
      const writer = connect();
      let pending: Promise<unknown> | undefined;
      const uncertain: DbConnector = () => {
        const next = connect();
        let initial = true;
        let reset = false;
        return {
          ...next,
          async close() {
            reset = true;
            await next.close();
          },
          query: (sql, params) => {
            if (sql.includes("DELETE FROM request_keys")) return Promise.reject(new Error("synthetic connection lost"));
            return next.query(sql, params);
          },
          async transaction<T>(fn: (tx: Queryable) => Promise<T>): Promise<T> {
            if (!initial) {
              if (!reset) throw new Error("synthetic connection cannot be reused");
              return next.transaction(fn);
            }
            initial = false;
            pending = writer
              .transaction(async (tx) => {
                const result = await fn(tx);
                prepared.open();
                await settleWrite.reached;
                if (!commit) throw new Error("synthetic rollback");
                return result;
              })
              .catch(() => {});
            await prepared.reached;
            throw new Error("synthetic commit response lost");
          },
        } satisfies RequestDb;
      };
      const response = owner(path(), await photoRequest(), { connect: uncertain });
      try {
        await prepared.reached;
        await waitForLock("SELECT id FROM orders WHERE shop_id=$1 AND id=$2 FOR UPDATE");
        expect(storage.keys(`shops/${shop.shopId}/completion_photo/`)).toHaveLength(1);
      } finally {
        settleWrite.open();
        await pending;
        await writer.close();
      }
      await expectProblem(await response, "internal");
      const kept = (
        await isolated.db.query<{ storage_key: string }>("SELECT storage_key FROM completion_photos WHERE shop_id=$1", [
          shop.shopId,
        ])
      ).rows;
      expect(kept).toHaveLength(commit ? 1 : 0);
      expect(storage.keys(`shops/${shop.shopId}/completion_photo/`)).toEqual(kept.map((photo) => photo.storage_key));
    },
  );

  it("리뷰 P3: 이벤트가 잠긴 주문을 기다렸다가 현재 사진을 표시한다", async () => {
    const notice = await queuedPhotos();
    await isolated.db.query("UPDATE notifications SET status='pending',attempts=1,next_attempt_at=$2 WHERE id=$1", [
      notice,
      now,
    ]);
    let event: Promise<Response> | undefined;
    await whileOrderLocked(async () => {
      event = completionSkill("event", { noticeKey: notice });
      await waitForLock("FOR UPDATE");
    }).catch(async (error) => {
      await event;
      throw error;
    });
    if (!event) throw new Error("missing event request");
    const response = await event;
    expect(response.headers.get("Siljang-Outcome")).toBe("notice_shown");
    expect(photoUrls(await readPhotoMessage(response))).toHaveLength(1);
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
