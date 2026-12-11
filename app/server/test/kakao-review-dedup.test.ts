import { readFileSync } from "node:fs";
import { afterAll, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { readPreparedConsentWithdrawalCard } from "../src/consent-withdrawal-card-presentation";
import { type DbConnector, pgConnector } from "../src/db";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { recentKakaoInboundCount } from "../src/kakao-skill-store";
import type { ImageBinding } from "../src/photo-normalizer";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import type { ObjectStore } from "../src/storage";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newUuid, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { lockPhotoCustomer, photoFailureConnector, photoGate } from "./support/photo-faults";
import { createShop, issueTestBookingLink, linkTestChannel } from "./support/shops";
import { MemoryStore } from "./support/storage";

const NOW = new Date("2026-11-22T03:00:00Z");
const ACK = { version: "2.0", template: { outputs: [{ simpleText: { text: "후기를 남겨 주셔서 고마워요" } }] } };

describeDb("API-072 업무 중복과 트랜잭션(TASK-028)", () => {
  const db = testDb();
  afterAll(() => db.close());

  async function fixture(received = true) {
    const shop = await createShop(db, "후기 중복 시험 가게");
    await issueTestBookingLink(db, shop);
    await linkTestChannel(db, shop.channelId);
    const payment = newUuid();
    if (received) {
      await db.transaction(async (tx) => {
        await tx.query(
          "UPDATE payment_requests SET status='paid', arrived_amount=amount, arrived_at=$2, paid_at=$2 WHERE id=$1",
          [shop.paymentRequestId, NOW],
        );
        await tx.query(
          "INSERT INTO payments (id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES ($1,$2,$3,$4,35000,$5)",
          [payment, shop.shopId, shop.orderId, shop.paymentRequestId, NOW],
        );
        await tx.query(
          "UPDATE orders SET status='received', confirmed_at=$2, confirmed_payment_id=$3, finished_at=$2 WHERE id=$1",
          [shop.orderId, NOW, payment],
        );
        await tx.query(
          "INSERT INTO productions (shop_id,order_id,completed_at,handed_over_at,handover_kind) VALUES ($1,$2,$3,$3,'pickup')",
          [shop.shopId, shop.orderId, NOW],
        );
      });
    }
    const order = await db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId]);
    const key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    let at = NOW;
    const send = (
      options: {
        user?: string;
        text?: string;
        orderNo?: string;
        connect?: DbConnector;
        photos?: string;
        storage?: ObjectStore;
        omitOrderNo?: boolean;
        images?: ImageBinding;
        kakaoSkillTimeoutMs?: number;
        consent?: unknown;
        badParams?: boolean;
        badKey?: boolean;
      } = {},
    ) =>
      createApp({
        ...(options.connect ? { connect: options.connect } : {}),
        ...(options.kakaoSkillTimeoutMs === undefined ? {} : { kakaoSkillTimeoutMs: options.kakaoSkillTimeoutMs }),
        services: {
          ...(options.images === undefined ? {} : { images: options.images }),
          now: () => at,
          fieldCrypto: singleKeyCrypto().fc,
          ...(options.storage === undefined ? {} : { storage: options.storage }),
        },
        logSink: () => {},
      }).request(
        "/api/kakao/skills/review",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "Siljang-Skill-Key": options.badKey ? "invalid" : key },
          body: JSON.stringify({
            bot: { id: shop.botId },
            userRequest: {
              utterance: "후기 남기기",
              block: { id: "review" },
              user: { id: options.user ?? shop.userKey, type: "botUserKey" },
            },
            action: {
              id: "review",
              params: options.badParams
                ? []
                : {
                    review_text: options.text ?? "합성 후기 글",
                    ...(options.photos ? { review_photos: options.photos } : {}),
                    ...(options.consent === undefined ? {} : { photo_consent: options.consent }),
                  },
              clientExtra: options.omitOrderNo ? {} : { orderNo: options.orderNo ?? order.rows[0]?.order_no },
            },
          }),
        },
        testEnv(),
      );
    return {
      shop,
      send,
      advance: () => {
        at = new Date(at.getTime() + 2001);
      },
    };
  }

  function photoPlugin(count = 1) {
    return JSON.stringify({
      privacyAgreement: "Y",
      imageQuantity: String(count),
      secureUrls: `List(${Array.from({ length: count }, (_, i) => `https://t1.daumcdn.net/synthetic/review${i}.png`).join(",")})`,
      expire: new Date(NOW.getTime() + 300_000).toISOString(),
    });
  }
  it.each(["turn", "finish"] as const)(
    "즉시 후기 사진의 %s 예외는 자기 선점을 풀고 저장한 후기는 보존한다",
    async (stage) => {
      const h = await fixture();
      const image = new Uint8Array(readFileSync(new URL("./fixtures/photos/metadata.png", import.meta.url)));
      vi.stubGlobal("fetch", async () => new Response(image));
      try {
        const response = await h.send({
          photos: photoPlugin(),
          storage: new MemoryStore(),
          connect: photoFailureConnector(stage),
        });
        expect(response.headers.get("Siljang-Outcome")).toBe("server_error");
        expect(
          (
            await db.query(
              "SELECT kakao_callback_claim_until FROM messages WHERE shop_id=$1 AND direction='inbound' AND trace_id LIKE 'kakao%photo:%'",
              [h.shop.shopId],
            )
          ).rows,
        ).toEqual([{ kakao_callback_claim_until: null }]);
        expect((await db.query("SELECT id FROM reviews WHERE shop_id=$1", [h.shop.shopId])).rowCount).toBe(
          stage === "finish" ? 1 : 0,
        );
        expect(
          (
            await db.query("SELECT id FROM messages WHERE shop_id=$1 AND direction='outbound' AND kind='photo'", [
              h.shop.shopId,
            ])
          ).rowCount,
        ).toBe(stage === "finish" ? 1 : 0);
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
  it("즉시 후기의 느린 정리는 실패로 답하고 글이나 사진을 나중에 저장하지 않는다", async () => {
    const h = await fixture(),
      entered = photoGate(),
      finish = photoGate();
    const store = new MemoryStore();
    const webp = new Uint8Array(readFileSync(new URL("./fixtures/photos/rotated.webp", import.meta.url)));
    const clean = new Uint8Array(readFileSync(new URL("./fixtures/photos/clean.webp", import.meta.url)));
    vi.stubGlobal("fetch", async () => new Response(webp));
    const transformer = {
      transform: () => transformer,
      output: async () => {
        entered.release();
        await finish.promise;
        return { response: () => new Response(clean, { headers: { "Content-Type": "image/webp" } }) };
      },
    };
    const pending = h.send({
      photos: photoPlugin(),
      storage: store,
      images: { input: () => transformer },
      kakaoSkillTimeoutMs: 500,
    });
    try {
      await entered.promise;
      expect((await pending).headers.get("Siljang-Outcome")).toBe("photo_download_failed");
    } finally {
      finish.release();
      await pending;
      vi.unstubAllGlobals();
    }
    expect((await db.query("SELECT id FROM reviews WHERE shop_id=$1", [h.shop.shopId])).rowCount).toBe(0);
    expect((await db.query("SELECT id FROM review_photos WHERE shop_id=$1", [h.shop.shopId])).rowCount).toBe(0);
    expect(store.objects.size).toBe(0);
  });
  it("후기 확정의 실제 행 잠금 뒤에도 늦은 저장과 55초 선점이 없다", async () => {
    const h = await fixture(),
      store = new MemoryStore();
    const lock = lockPhotoCustomer(store, testDb(), h.shop.shopId);
    const image = new Uint8Array(readFileSync(new URL("./fixtures/photos/metadata.png", import.meta.url)));
    vi.stubGlobal("fetch", async () => new Response(image));
    const pending = h.send({ photos: photoPlugin(), storage: store, kakaoSkillTimeoutMs: 500 });
    try {
      await lock.entered;
      expect((await pending).headers.get("Siljang-Outcome")).toBe("server_error");
      const row = (
        await db.query<{ kakao_callback_claim_until: Date | null }>(
          "SELECT kakao_callback_claim_until FROM messages WHERE shop_id=$1 AND direction='inbound' AND trace_id LIKE 'kakao%photo:%'",
          [h.shop.shopId],
        )
      ).rows[0];
      expect(row?.kakao_callback_claim_until?.getTime() ?? NOW.getTime()).toBeLessThanOrEqual(NOW.getTime() + 500);
    } finally {
      await lock.release();
      await pending;
      vi.unstubAllGlobals();
    }
    expect((await db.query("SELECT id FROM reviews WHERE shop_id=$1", [h.shop.shopId])).rowCount).toBe(0);
    expect((await db.query("SELECT id FROM review_photos WHERE shop_id=$1", [h.shop.shopId])).rowCount).toBe(0);
    expect((await db.query("SELECT id FROM file_deletions WHERE shop_id=$1", [h.shop.shopId])).rowCount).toBe(1);
  });
  it("사진을 두 번 내려받아도 실패하면 글 후기 없이 실패 안내를 반복한다", async () => {
    const h = await fixture();
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetcher);
    try {
      const first = await h.send({ photos: photoPlugin() });
      expect(first.headers.get("Siljang-Outcome")).toBe("photo_download_failed");
      expect(fetcher).toHaveBeenCalledTimes(2);
      const repeated = await h.send({ photos: photoPlugin() });
      expect(repeated.headers.get("Siljang-Outcome")).toBe("duplicate");
      expect(JSON.stringify(await repeated.json())).toContain("다시 보내 주세요");
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect((await db.query("SELECT id FROM reviews WHERE shop_id=$1", [h.shop.shopId])).rowCount).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("받은 자기 주문의 사진 두 장을 G10 뒤 후기에 붙이고 게시 동의를 기본 거절로 남긴다", async () => {
    const h = await fixture();
    const store = new MemoryStore();
    const image = new Uint8Array(readFileSync(new URL("./fixtures/photos/metadata.png", import.meta.url)));
    const fetcher = vi.fn<typeof fetch>(async () => new Response(image));
    vi.stubGlobal("fetch", fetcher);
    try {
      const first = await h.send({ photos: photoPlugin(2), storage: store });
      expect(first.headers.get("Siljang-Outcome")).toBe("review_saved");
      expect(await first.json()).toEqual(ACK);
      const photos = await db.query<{ storage_key: string; byte_size: number }>(
        "SELECT storage_key,byte_size FROM review_photos WHERE shop_id=$1",
        [h.shop.shopId],
      );
      expect(photos.rowCount).toBe(2);
      for (const photo of photos.rows) {
        const saved = store.objects.get(photo.storage_key);
        expect(saved?.body).not.toEqual(image);
        expect(saved?.body.byteLength).toBe(photo.byte_size);
        const stored = Buffer.from(saved?.body ?? []);
        expect(stored.includes("tEXt")).toBe(false);
        expect(stored.includes("iTXt")).toBe(false);
        expect(stored.includes("IDAT")).toBe(true);
      }
      expect(
        (await db.query("SELECT consented,publishable FROM photo_consents WHERE shop_id=$1", [h.shop.shopId])).rows,
      ).toEqual([
        { consented: false, publishable: false },
        { consented: false, publishable: false },
      ]);
      expect((await h.send({ photos: photoPlugin(2), storage: store })).headers.get("Siljang-Outcome")).toBe(
        "duplicate",
      );
      expect(fetcher).toHaveBeenCalledTimes(2);
      expect(
        await recentKakaoInboundCount(
          shopRequestDb(createShopScope(h.shop.shopId, { kind: "job", job: "kakao_callback" }), db),
          h.shop.customerId,
          NOW,
        ),
      ).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it("API-072의 401·422·default는 스킬 결과를 쓰기 전에 Problem으로 반환한다", async () => {
    const h = await fixture();
    await expectProblem(await h.send({ badKey: true }), "skill_key_invalid");
    await expectProblem(await h.send({ badParams: true }), "validation_failed");
    const response = await h.send({
      connect: () => {
        throw new Error("합성 연결 실패");
      },
    });
    await expectProblem(response, "internal");
    expect((await db.query("SELECT id FROM reviews WHERE shop_id=$1", [h.shop.shopId])).rowCount).toBe(0);
  });
  it("G10 정리 실패는 사진이나 후기 없이 다시 보내 달라는 문장으로 답한다", async () => {
    const h = await fixture();
    const storage = new MemoryStore();
    const webp = new Uint8Array(readFileSync(new URL("./fixtures/photos/rotated.webp", import.meta.url)));
    vi.stubGlobal("fetch", async () => new Response(webp));
    const transformer = {
      transform: () => transformer,
      output: async () => ({ response: () => new Response(null, { status: 503 }) }),
    };
    try {
      const response = await h.send({ photos: photoPlugin(), storage, images: { input: () => transformer } });
      expect(response.headers.get("Siljang-Outcome")).toBe("photo_download_failed");
      expect(await response.json()).toEqual({
        version: "2.0",
        template: { outputs: [{ simpleText: { text: "사진을 받지 못했어요. 다시 보내 주세요" } }] },
      });
      expect(storage.calls).not.toContain("put");
      expect((await db.query("SELECT id FROM reviews WHERE shop_id=$1", [h.shop.shopId])).rowCount).toBe(0);
      expect((await db.query("SELECT id FROM review_photos WHERE shop_id=$1", [h.shop.shopId])).rowCount).toBe(0);
    } finally {
      vi.unstubAllGlobals();
    }
  });
  it.each([
    { consent: undefined, count: 1, allowed: false },
    { consent: " 동의 ", count: 2, allowed: false },
    { consent: ["동의", "동의"], count: 2, allowed: false },
    { consent: "동의", count: 2, allowed: true },
  ])(
    "SPEC-062 #2·DEC-18·A26 후기별 답은 사진마다 남고 철회 조회에 연결된다 (%#)",
    async ({ consent, count, allowed }) => {
      const h = await fixture();
      const { shop } = h;
      const completePhoto = newUuid();
      await db.query(
        `INSERT INTO completion_photos(id,shop_id,production_id,position,storage_key,content_type,byte_size)
      SELECT $1,shop_id,id,1,'synthetic/completion.jpg','image/jpeg',1 FROM productions WHERE order_id=$2`,
        [completePhoto, shop.orderId],
      );
      await db.query(
        `INSERT INTO photo_consents(shop_id,order_id,scope,completion_photo_id,consented,publishable)
      VALUES($1,$2,'completion_photo',$3,true,true)`,
        [shop.shopId, shop.orderId, completePhoto],
      );
      const image = new Uint8Array(readFileSync(new URL("./fixtures/photos/metadata.png", import.meta.url)));
      vi.stubGlobal("fetch", async () => new Response(image));
      try {
        const response = await h.send({ photos: photoPlugin(count), storage: new MemoryStore(), consent });
        expect(response.headers.get("Siljang-Outcome")).toBe("review_saved");
        const rows = (
          await db.query(
            `SELECT p.position,pc.consented,pc.publishable FROM review_photos p
        JOIN photo_consents pc ON pc.shop_id=p.shop_id AND pc.review_photo_id=p.id
        WHERE p.shop_id=$1 ORDER BY p.position`,
            [shop.shopId],
          )
        ).rows;
        expect(rows).toEqual(
          Array.from({ length: count }, (_, i) => ({
            position: i + 1,
            consented: allowed,
            publishable: allowed,
          })),
        );
        const source = await shopRequestDb(
          createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" }),
          db,
        ).transaction((tx) =>
          readPreparedConsentWithdrawalCard(tx, {
            orderId: shop.orderId,
            consultationId: shop.consultationId,
            customerId: shop.customerId,
          }),
        );
        expect(source).toMatchObject({
          available: true,
          presentation: { completionPhotoCount: 1, reviewPhotoCount: allowed ? count : 0, publishedCount: 0 },
        });
      } finally {
        vi.unstubAllGlobals();
      }
    },
  );
  it("아직 받지 않은 주문의 사진 주소는 내려받지 않는다", async () => {
    const h = await fixture(false);
    const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetcher);
    try {
      expect((await h.send({ photos: photoPlugin() })).headers.get("Siljang-Outcome")).toBe("review_not_allowed");
      expect(fetcher).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("같은 후기 HTTP 세 번은 실제 후기 버전·수신을 한 번만 쓰고 API-072의 같은 답을 돌려줌", async () => {
    const h = await fixture();
    const results = await Promise.all([h.send(), h.send(), h.send()]);
    expect(results.map((r) => r.headers.get("Siljang-Outcome")).sort()).toEqual([
      "duplicate",
      "duplicate",
      "review_saved",
    ]);
    for (const r of results) {
      const body = await r.json();
      expectSchema("SkillTemplateResponse", body);
      expect(body).toEqual(ACK);
    }
    expect((await db.query("SELECT body,version FROM reviews WHERE order_id=$1", [h.shop.orderId])).rows).toEqual([
      { body: "합성 후기 글", version: 1 },
    ]);
    expect(
      (
        await db.query("SELECT id FROM messages WHERE shop_id=$1 AND consultation_id=$2 AND kind='card'", [
          h.shop.shopId,
          h.shop.consultationId,
        ])
      ).rowCount,
    ).toBe(1);
    expect((await db.query("SELECT id FROM ai_calls WHERE shop_id=$1", [h.shop.shopId])).rowCount).toBe(0);
  });

  it("DB 저장 실패는 수신 키와 후기 함께 롤백해 같은 요청 재시도로 한 번 저장함", async () => {
    const h = await fixture();
    const connect: DbConnector = (dsn) => {
      const conn = pgConnector(dsn);
      return {
        query: conn.query.bind(conn),
        abort: conn.abort.bind(conn),
        close: conn.close.bind(conn),
        transaction: (work) =>
          conn.transaction((tx) =>
            work({
              query: (sql, params) => {
                if (/INSERT INTO reviews/.test(sql)) throw new Error("합성 후기 저장 중단");
                return tx.query(sql, params);
              },
            }),
          ),
      };
    };
    expect((await h.send({ connect })).headers.get("Siljang-Outcome")).toBe("server_error");
    expect((await db.query("SELECT id FROM messages WHERE shop_id=$1 AND kind='card'", [h.shop.shopId])).rowCount).toBe(
      0,
    );
    expect((await h.send()).headers.get("Siljang-Outcome")).toBe("review_saved");
    expect((await h.send()).headers.get("Siljang-Outcome")).toBe("duplicate");
    expect((await db.query("SELECT id FROM reviews WHERE order_id=$1", [h.shop.orderId])).rowCount).toBe(1);
  });

  it("새 수신 구간의 수정은 새 버전 하나이고 이전 버전은 보존함", async () => {
    const h = await fixture();
    expect((await h.send()).headers.get("Siljang-Outcome")).toBe("review_saved");
    h.advance();
    expect((await h.send({ text: "바꾼 합성 후기" })).headers.get("Siljang-Outcome")).toBe("review_saved");
    expect(
      (
        await db.query(
          "SELECT body,version,superseded_at IS NULL AS current FROM reviews WHERE order_id=$1 ORDER BY version",
          [h.shop.orderId],
        )
      ).rows,
    ).toEqual([
      { body: "합성 후기 글", version: 1, current: false },
      { body: "바꾼 합성 후기", version: 2, current: true },
    ]);
  });

  it("주문번호가 없으면 같은 손님에게 전한 최근 후기 부탁의 받은 주문만 사용함", async () => {
    const h = await fixture();
    expect((await h.send({ omitOrderNo: true })).headers.get("Siljang-Outcome")).toBe("review_not_allowed");
    await db.query(
      `INSERT INTO notifications (shop_id,customer_id,consultation_id,order_id,kind,event_key,template_key,body,status,sent_at)
      VALUES ($1,$2,$3,$4,'review_request',$5,'review_request-v1','합성 후기 부탁','delivered_on_reply',$6)`,
      [
        h.shop.shopId,
        h.shop.customerId,
        h.shop.consultationId,
        h.shop.orderId,
        `notice:${h.shop.orderId}:review_request`,
        NOW,
      ],
    );
    expect((await h.send({ omitOrderNo: true })).headers.get("Siljang-Outcome")).toBe("review_saved");
    expect((await db.query("SELECT id FROM reviews WHERE order_id=$1", [h.shop.orderId])).rowCount).toBe(1);
  });

  it("끝난 상담의 받은 주문에도 후기를 남기되 상담을 다시 열지 않음", async () => {
    const h = await fixture();
    await db.query("UPDATE consultations SET status='ended',ended_at=$2 WHERE id=$1", [h.shop.consultationId, NOW]);
    expect((await h.send()).headers.get("Siljang-Outcome")).toBe("review_saved");
    expect((await db.query("SELECT status FROM consultations WHERE shop_id=$1", [h.shop.shopId])).rows).toEqual([
      { status: "ended" },
    ]);
  });

  it.each(["", "x".repeat(1001)])("빈 글/긴 글은 수신 키를 남기지 않아 고쳐서 다시 보낼 수 있음", async (text) => {
    const h = await fixture();
    expect((await h.send({ text })).headers.get("Siljang-Outcome")).toBe("review_invalid");
    expect((await h.send()).headers.get("Siljang-Outcome")).toBe("review_saved");
    expect((await db.query("SELECT id FROM reviews WHERE order_id=$1", [h.shop.orderId])).rowCount).toBe(1);
  });

  it("잘못된 사진 플러그인 값에 글만 저장한 성공으로 답하지 않음", async () => {
    const h = await fixture();
    expect((await h.send({ photos: JSON.stringify({ imageQuantity: "1" }) })).headers.get("Siljang-Outcome")).toBe(
      "review_invalid",
    );
    expect((await db.query("SELECT id FROM reviews WHERE order_id=$1", [h.shop.orderId])).rowCount).toBe(0);
  });

  it.each(["아직 받지 않음", "다른 손님", "다른 주문번호"])("%s 요청은 후기를 남기지 않음", async (reason) => {
    const h = await fixture(reason !== "아직 받지 않음");
    const r = await h.send(
      reason === "다른 손님" ? { user: newUuid() } : reason === "다른 주문번호" ? { orderNo: "ZZZZZZZZ" } : {},
    );
    expect(r.headers.get("Siljang-Outcome")).toBe("review_not_allowed");
    expect((await db.query("SELECT id FROM reviews WHERE shop_id=$1", [h.shop.shopId])).rowCount).toBe(0);
  });
});
