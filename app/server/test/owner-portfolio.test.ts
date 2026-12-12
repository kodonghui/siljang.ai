import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { showConfirmCard } from "../src/confirm-card-store";
import { pgConnector } from "../src/db";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { OWNER_COOKIE } from "../src/owner-oauth";
import { createOwnerSession } from "../src/owner-session";
import { purgeConsultation } from "../src/purge-consultation";
import { purgeOrder } from "../src/purge-order";
import { requestHash } from "../src/request-key";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { createConsentWithdrawalFixture } from "./support/consent-withdrawal-fixture";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newRequestKey, newUuid, TEST_DATABASE_URL, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { MemoryLimiter } from "./support/rate-limit";

const NOW = new Date("2026-11-28T06:00:00Z");
const LIST = "/api/owner/portfolio";
const ITEMS = `${LIST}/items`;

describeDb("TASK-146 포트폴리오 게시·내림과 철회", () => {
  let suite: Awaited<ReturnType<typeof isolatedTestDb>>;
  let fixture: Awaited<ReturnType<typeof createConsentWithdrawalFixture>>;
  const role = `portfolio_${newUuid().replaceAll("-", "")}`;
  const runtimeUrl = new URL(TEST_DATABASE_URL);
  const env = testEnv({ FILE_URL_KEY: TEST_HASH_KEY });

  beforeAll(async () => {
    suite = await isolatedTestDb();
    const database = (await suite.db.query<{ name: string }>("SELECT current_database() AS name")).rows[0];
    if (database === undefined) throw new Error("시험 데이터베이스 이름이 없어요");
    runtimeUrl.pathname = `/${database.name}`;
    runtimeUrl.username = role;
    runtimeUrl.password = "";
    await suite.db.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await suite.db.query(
      readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
        ':"runtime_role"',
        `"${role}"`,
      ),
    );
  }, 30000);
  beforeEach(async () => {
    fixture = await createConsentWithdrawalFixture(suite.db, NOW);
    await suite.db.query("UPDATE portfolio_items SET published_at=$2 WHERE shop_id=$1", [fixture.shop.shopId, NOW]);
  });
  afterAll(async () => {
    await suite?.close();
    const admin = testDb();
    try {
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
    } finally {
      await admin.close();
    }
  });

  const connect = () => pgConnector(new Secret(runtimeUrl.toString()));
  function app(authorized = true) {
    const { shop } = fixture;
    return createApp({
      connect,
      ...(authorized
        ? { scopes: { owner: async () => createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }) } }
        : {}),
      services: { now: () => NOW, limiters: { PUBLIC_BOOKING_RATE_LIMITER: new MemoryLimiter(60) } },
      logSink: () => {},
    });
  }
  const writeHeaders = (key = newRequestKey()) => ({
    "content-type": "application/json",
    "idempotency-key": key,
    "CF-Connecting-IP": "203.0.113.42",
  });
  const owner = (target = app(), settings = env) =>
    target.request(LIST, { headers: { "CF-Connecting-IP": "203.0.113.42" } }, settings);
  const publish = (
    source: string,
    photoId: string,
    headers: Record<string, string> = writeHeaders(),
    target = app(),
    settings = env,
  ) => target.request(ITEMS, { method: "POST", headers, body: JSON.stringify({ source, photoId }) }, settings);
  const remove = (
    id: string,
    headers: Record<string, string> = writeHeaders(),
    target = app(),
    settings = env,
    body?: string,
  ) =>
    target.request(`${ITEMS}/${id}`, { method: "DELETE", headers, ...(body === undefined ? {} : { body }) }, settings);
  async function publicPhotos() {
    const slug = (
      await suite.db.query<{ booking_slug: string }>("SELECT booking_slug FROM shops WHERE id=$1", [
        fixture.shop.shopId,
      ])
    ).rows[0]?.booking_slug;
    const response = await app().request(`/api/public/shops/${slug}`, {}, env);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return ((await response.json()) as { portfolio: { imageUrl: string }[] }).portfolio;
  }
  async function card() {
    const { shop } = fixture;
    const db = shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" }), suite.db);
    return showConfirmCard(db, {
      kind: "consent_withdrawal",
      orderId: shop.orderId,
      customerId: shop.customerId,
      consultationId: shop.consultationId,
      now: NOW,
    });
  }
  async function press(
    cardKey: string,
    options: { wrongUser?: boolean; noKey?: boolean; invalid?: boolean; target?: ReturnType<typeof app> } = {},
  ) {
    const { shop } = fixture;
    const key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    return (options.target ?? app()).request(
      "/api/kakao/skills/card",
      {
        method: "POST",
        headers: { "content-type": "application/json", ...(options.noKey ? {} : { "Siljang-Skill-Key": key }) },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "동의 철회",
            block: { id: "blk-card" },
            user: { id: options.wrongUser ? "synthetic-other" : shop.userKey, type: "botUserKey" },
          },
          action: { id: "card", params: {}, clientExtra: { cardKey, choice: options.invalid ? "invalid" : "confirm" } },
        }),
      },
      env,
    );
  }

  it("SPEC-063 #1·#2: 실제 게시와 카드 철회가 공개 조회에 반영되고 같은 카드의 첫 응답을 재사용한다", async () => {
    const shown = await card();
    expect((await publicPhotos()).length).toBe(1);
    const added = await publish("review_photo", fixture.reviewPhoto);
    expect(added.status).toBe(201);
    expectSchema("PortfolioResult", await added.json());
    const published = await publicPhotos();
    expect(published).toHaveLength(2);
    for (const photo of published) {
      const exp = Number(new URL(photo.imageUrl).searchParams.get("exp"));
      expect(exp * 1000 - NOW.getTime()).toBeLessThanOrEqual(300000);
    }
    const wrong = await press(shown.cardKey, { wrongUser: true });
    expect(wrong.headers.get("Siljang-Outcome")).toBe("card_not_yours");
    const first = await press(shown.cardKey);
    expect(first.status).toBe(200);
    expect(first.headers.get("Siljang-Outcome")).toBe("consent_withdrawn");
    const body = await first.json();
    expect(JSON.stringify(body)).toContain("사진 게시 동의를 철회했어요. 5분 안에 사진이 내려가요");
    const repeated = await press(shown.cardKey);
    expect(await repeated.json()).toEqual(body);
    expect(await publicPhotos()).toEqual([]);
    expect(
      (
        await suite.db.query("SELECT consented,publishable,withdrawn_at FROM photo_consents WHERE shop_id=$1", [
          fixture.shop.shopId,
        ])
      ).rows,
    ).toEqual(Array.from({ length: 2 }, () => ({ consented: true, publishable: false, withdrawn_at: NOW })));
    expect(
      (
        await suite.db.query(
          "SELECT unpublished_at,unpublish_reason,consent_live FROM portfolio_items WHERE shop_id=$1",
          [fixture.shop.shopId],
        )
      ).rows,
    ).toEqual(
      Array.from({ length: 2 }, () => ({
        unpublished_at: NOW,
        unpublish_reason: "consent_withdrawn",
        consent_live: null,
      })),
    );
    await expectProblem(await publish("review_photo", fixture.reviewPhoto), "photo_consent_missing");
  });

  it("SPEC-063 #2·#3: 완성 사진 동의는 후기 사진에 전용할 수 없고 비동의 후기 게시 0건", async () => {
    const { shop, completionPhoto, completionConsent, reviewPhoto, reviewConsent } = fixture;
    await suite.db.query("DELETE FROM portfolio_items WHERE shop_id=$1", [shop.shopId]);
    expect((await publish("completion_photo", completionPhoto)).status).toBe(201);
    expect(await publicPhotos()).toHaveLength(1);
    await expect(
      suite.db.query(
        "INSERT INTO portfolio_items(shop_id,photo_consent_id,review_photo_id,consent_live) VALUES($1,$2,$3,true)",
        [shop.shopId, completionConsent, reviewPhoto],
      ),
    ).rejects.toMatchObject({ code: "23503", constraint: "portfolio_items_consent_review_photo_fk" });
    await suite.db.query("UPDATE photo_consents SET consented=false,publishable=false WHERE id=$1", [reviewConsent]);
    await expectProblem(await publish("review_photo", reviewPhoto), "photo_consent_missing");
    expect(
      (
        await suite.db.query("SELECT id FROM portfolio_items WHERE shop_id=$1 AND review_photo_id=$2", [
          shop.shopId,
          reviewPhoto,
        ])
      ).rowCount,
    ).toBe(0);
  });

  it("API-067·068·069 응답과 요청 키, 접속기록", async () => {
    const id = fixture.reviewPhoto;
    const listed = await owner();
    expect(listed.status).toBe(200);
    expectSchema("Portfolio", await listed.json());
    const headers = writeHeaders();
    const added = await publish("review_photo", id, headers);
    expect(added.status).toBe(201);
    const { item } = (await added.json()) as { item: { portfolioItemId: string } };
    const replay = await publish("review_photo", id, headers);
    expect(replay.status).toBe(201);
    expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
    await expectProblem(await publish("completion_photo", fixture.completionPhoto, headers), "idempotency_key_reused");
    const unchanged = await publish("review_photo", id);
    expect(unchanged.status).toBe(200);
    expect(await unchanged.json()).toMatchObject({
      outcome: "unchanged",
      item: { portfolioItemId: item.portfolioItemId },
    });
    const removed = await remove(item.portfolioItemId);
    expect(removed.status).toBe(200);
    expectSchema("PortfolioResult", await removed.clone().json());
    expect(await removed.json()).toMatchObject({ outcome: "done" });
    expect(await (await remove(item.portfolioItemId)).json()).toMatchObject({ outcome: "unchanged" });
    const pendingHeaders = writeHeaders();
    const pendingHash = await requestHash(new Secret(TEST_HASH_KEY), "API-069", [item.portfolioItemId], null);
    await suite.db.query(
      `INSERT INTO request_keys(actor_kind,actor_id,request_key,command,request_hash,state,processing_expires_at)
       VALUES('owner',$1,$2,'API-069',$3,'processing',clock_timestamp() + interval '30 seconds')`,
      [fixture.shop.ownerId, pendingHeaders["idempotency-key"], pendingHash],
    );
    await expectProblem(await remove(item.portfolioItemId, pendingHeaders), "request_in_progress");
    await expectProblem(await remove("invalid"), "not_found");
    await expectProblem(await remove(newUuid()), "not_found");
    await expectProblem(await remove(item.portfolioItemId, writeHeaders(), app(), env, "{}"), "validation_failed");
    const noRequestKey = { "content-type": "application/json", "CF-Connecting-IP": "203.0.113.42" };
    await expectProblem(await publish("review_photo", id, noRequestKey), "validation_failed");
    await expectProblem(await remove(item.portfolioItemId, noRequestKey), "validation_failed");
    await expectProblem(await publish("review_photo", fixture.completionPhoto), "validation_failed");
    for (const response of [
      await owner(app(false)),
      await publish("review_photo", id, headers, app(false)),
      await remove(item.portfolioItemId, headers, app(false)),
    ])
      await expectProblem(response, "unauthenticated");
    const accountId = BigInt(`0x${newUuid().replaceAll("-", "").slice(0, 13)}`).toString();
    const session = await createOwnerSession(suite.db, { accountId, friend: false }, NOW, false);
    await expectProblem(
      await app(false).request(LIST, { headers: { cookie: `${OWNER_COOKIE}=${session.token}` } }, env),
      "shop_not_registered",
    );
    const broken = { ...env };
    delete broken.FILE_URL_KEY;
    await expectProblem(await owner(app(), broken), "internal");
    await expectProblem(await publish("review_photo", id, writeHeaders(), app(), broken), "internal");
    await expectProblem(await remove(item.portfolioItemId, writeHeaders(), app(), broken), "internal");
    expect(
      (
        await suite.db.query(
          "SELECT api_id,action,count(*)::int AS count FROM access_logs WHERE shop_id=$1 GROUP BY api_id,action ORDER BY api_id,action",
          [fixture.shop.shopId],
        )
      ).rows,
    ).toEqual([
      { api_id: "API-067", action: "read", count: 1 },
      { api_id: "API-068", action: "change", count: 1 },
      { api_id: "API-068", action: "read", count: 2 },
      { api_id: "API-069", action: "change", count: 1 },
      { api_id: "API-069", action: "read", count: 1 },
    ]);
  });

  it("API-071 인증·입력·실행 실패와 재시도에서 내림·철회·카드가 함께 확정된다", async () => {
    const shown = await card();
    expect((await press(shown.cardKey, { noKey: true })).status).toBe(401);
    expect((await press(shown.cardKey, { invalid: true })).status).toBe(422);
    const broken = createApp({
      connect: () => {
        throw new Error("synthetic connection failure");
      },
      logSink: () => {},
    });
    await expectProblem(await press(shown.cardKey, { target: broken }), "internal");
    await suite.db.query(
      "CREATE FUNCTION fail_portfolio_withdrawal() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'synthetic failure'; END $$",
    );
    await suite.db.query(
      "CREATE TRIGGER fail_portfolio_withdrawal BEFORE UPDATE OF withdrawn_at ON photo_consents FOR EACH ROW EXECUTE FUNCTION fail_portfolio_withdrawal()",
    );
    try {
      const failed = await press(shown.cardKey);
      expect(failed.headers.get("Siljang-Outcome")).toBe("retry_needed");
      expect(await publicPhotos()).toHaveLength(1);
      expect(
        (await suite.db.query("SELECT used_at FROM confirm_cards WHERE card_key=$1", [shown.cardKey])).rows,
      ).toEqual([{ used_at: null }]);
    } finally {
      await suite.db.query("DROP TRIGGER fail_portfolio_withdrawal ON photo_consents");
      await suite.db.query("DROP FUNCTION fail_portfolio_withdrawal()");
    }
    expect((await press(shown.cardKey)).headers.get("Siljang-Outcome")).toBe("consent_withdrawn");
  });

  it.each(["publish", "withdraw"] as const)("경합에서 %s가 먼저 대기해도 철회가 이긴다", async (first) => {
    const shown = await card();
    const observe = suite.connect();
    const pending: Promise<Response>[] = [];
    async function waitForBlockedRequests(count: number) {
      for (let attempt = 0; attempt < 100; attempt++) {
        const lockState = (
          await observe.query<{ blocked: number }>(
            "SELECT count(*)::int AS blocked FROM pg_stat_activity WHERE datname=current_database() AND usename=$1 AND wait_event_type='Lock'",
            [role],
          )
        ).rows[0];
        if (lockState?.blocked === count) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error("게시와 철회가 잠금에서 대기하지 않음");
    }
    const add = () => publish("review_photo", fixture.reviewPhoto);
    const withdraw = () => press(shown.cardKey);
    try {
      await suite.db.transaction(async (tx) => {
        await tx.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [fixture.shop.orderId]);
        pending.push(Promise.resolve(first === "publish" ? add() : withdraw()));
        await waitForBlockedRequests(1);
        pending.push(Promise.resolve(first === "withdraw" ? add() : withdraw()));
        await waitForBlockedRequests(2);
      });
      const answers = await Promise.all(pending);
      const [published, withdrawn] = first === "publish" ? answers : answers.reverse();
      expect(withdrawn?.headers.get("Siljang-Outcome")).toBe("consent_withdrawn");
      if (first === "publish") expect(published?.status).toBe(201);
      else if (published !== undefined) await expectProblem(published, "photo_consent_missing");
      expect(await publicPhotos()).toEqual([]);
    } finally {
      await Promise.allSettled(pending);
      await observe.close();
    }
  });

  it("제한 역할은 기능 함수로만 접근하며 내부 조회와 직접 쓰기 권한이 없다", async () => {
    const db = connect();
    try {
      await expect(db.query("SELECT * FROM public.portfolio_photo_details")).rejects.toMatchObject({ code: "42501" });
      await expect(db.query("UPDATE photo_consents SET withdrawn_at=now()")).rejects.toMatchObject({ code: "42501" });
      await expect(db.query("UPDATE portfolio_items SET unpublished_at=now()")).rejects.toMatchObject({
        code: "42501",
      });
      const result = await db.query("SELECT * FROM public.read_owner_portfolio($1,$2,$3,NULL)", [
        fixture.shop.shopId,
        newUuid(),
        NOW,
      ]);
      expect(result.rows).toEqual([]);
    } finally {
      await db.close();
    }
  });

  it("주문과 상담의 실제 30일 정리 뒤 사진은 남고 주문 참조는 사장님 목록에서 빠진다", async () => {
    const { shop, reviewPhoto } = fixture;
    const earlier = new Date(NOW.getTime() - 31 * 86400000);
    await suite.db.query("UPDATE orders SET finished_at=$2 WHERE id=$1", [shop.orderId, earlier]);
    await suite.db.query("UPDATE consultations SET status='ended',ended_at=$2 WHERE id=$1", [
      shop.consultationId,
      earlier,
    ]);
    const db = shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), suite.db);
    expect(await db.transaction((tx) => purgeOrder(tx, shop.orderId, NOW))).toBe(1);
    expect(await db.transaction((tx) => purgeConsultation(tx, shop.consultationId, NOW))).toBe(1);

    const listed = await (await owner()).json();
    expectSchema("Portfolio", listed);
    expect(listed).toMatchObject({
      items: [{ photoId: fixture.completionPhoto }],
      candidates: [{ order: null }, { order: null }],
    });
    expect(await publicPhotos()).toHaveLength(1);
    const published = await publish("review_photo", reviewPhoto);
    expect(published.status).toBe(201);
    expect(await publicPhotos()).toHaveLength(2);
    const { item } = (await published.json()) as { item: { portfolioItemId: string } };
    expect((await remove(item.portfolioItemId)).status).toBe(200);
    expect(await publicPhotos()).toHaveLength(1);
    expect(
      (
        await suite.db.query(
          "SELECT id FROM photo_consents WHERE shop_id=$1 AND withdrawn_at IS NULL AND publishable",
          [shop.shopId],
        )
      ).rowCount,
    ).toBe(2);
  });
});
