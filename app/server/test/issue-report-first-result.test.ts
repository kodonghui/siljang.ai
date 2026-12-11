/** 합성 신고의 수집·접수 및 저장된 카드 첫 결과를 검사한다. */
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import {
  prepareConfirmCardInTransaction,
  pressConfirmCard,
  readConfirmCardDelivery,
  showConfirmCard,
} from "../src/confirm-card-store";
import { CustomerNoticeTemporarilyUnavailable } from "../src/customer-notice-content";
import { createCustomerNoticeHandler } from "../src/customer-notices";
import type { Queryable, RequestDb } from "../src/db";
import { kakaoConfirmCardReply } from "../src/kakao-confirm-card";
import { kakaoConsultationMessage } from "../src/kakao-consultation-message";
import { deferredKakaoBatch, markDeferredKakaoMessages } from "../src/kakao-deferred";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { purgeOrder } from "../src/purge-order";
import { Secret } from "../src/settings";
import { createShopScope, type ShopDb, shopRequestDb } from "../src/shop-scope";
import { expectSchema } from "./support/contract";
import { describeDb, newUuid, TEST_HASH_KEY, testEnv } from "./support/db";
import { newFieldKey } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

import { MemoryStore } from "./support/storage";

const NOW = new Date("2026-11-28T06:00:00Z");
describeDb("신고 카드의 실제 저장 첫 결과와 재전달(TASK-147)", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, key: string, detailsId: string;
  beforeAll(async () => {
    isolated = await isolatedTestDb();
  }, 30000);
  beforeEach(async () => {
    shop = await createShop(isolated.db, "합성 신고 첫 결과 가게");
    await issueTestBookingLink(isolated.db, shop);
    await linkTestChannel(isolated.db, shop.channelId);
    const paid = newUuid();
    const confirmed = new Date(NOW.getTime() - 4 * 3600000);
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_at=$2,arrived_amount=amount WHERE id=$1",
        [shop.paymentRequestId, confirmed],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
        [paid, shop.shopId, shop.orderId, shop.paymentRequestId, confirmed],
      );
      await tx.query(
        "UPDATE orders SET status='received',confirmed_at=$2,confirmed_payment_id=$3,finished_at=$4 WHERE id=$1",
        [shop.orderId, confirmed, paid, new Date(NOW.getTime() - 3 * 3600000)],
      );
      await tx.query(
        "INSERT INTO productions(shop_id,order_id,completed_at,handed_over_at,handover_kind,created_at) VALUES($1,$2,$3,$3,'pickup',$4)",
        [shop.shopId, shop.orderId, new Date(NOW.getTime() - 3 * 3600000), confirmed],
      );
    });
    key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    detailsId = newUuid();
    await isolated.db.query(
      "INSERT INTO issue_details(id,shop_id,consultation_id,order_id,description,health_concern) VALUES($1,$2,$3,$4,'합성 신고 설명',true)",
      [detailsId, shop.shopId, shop.consultationId, shop.orderId],
    );
    for (const position of [1, 2])
      await isolated.db.query(
        "INSERT INTO issue_photos(shop_id,issue_details_id,position,storage_key,content_type,byte_size) VALUES($1,$2,$3,$4,'image/jpeg',1)",
        [shop.shopId, detailsId, position, `synthetic-issue-${newUuid()}`],
      );
  });
  afterAll(async () => {
    await isolated?.close();
  });
  const scoped = () => shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" }), isolated.db);
  // 실제 BEGIN 안의 관리용 연결도 보되 ShopRequestDb의 트랜잭션 표지를 그대로 사용한다.
  const withRawScope = <T>(work: (db: ShopDb, raw: Queryable) => Promise<T>): Promise<T> => {
    let active: Queryable | undefined;
    const observed: RequestDb = {
      query: <R>(sql: string, params?: readonly unknown[]) => isolated.db.query<R>(sql, params),
      transaction: (fn) =>
        isolated.db.transaction((raw) => {
          active = raw;
          return fn(raw);
        }),
      abort: () => isolated.db.abort(),
      close: async () => {},
    };
    return shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" }), observed).transaction(
      (db) => {
        if (active === undefined) throw new Error("합성 시험의 실제 트랜잭션 연결이 없어요");
        return work(db, active);
      },
    );
  };
  const prepare = () =>
    showConfirmCard(scoped(), {
      customerId: shop.customerId,
      consultationId: shop.consultationId,
      kind: "issue_report",
      orderId: shop.orderId,
      sourceMessageId: shop.messageId,
      now: NOW,
    });
  it("모은 신고를 실제 접수하고 같은 카드를 반복해도 한 건만 남긴다", async () => {
    const card = await prepare();
    const call = (user: string) =>
      createApp({ connect: isolated.connect, services: { now: () => NOW }, logSink: () => {} }).request(
        "/api/kakao/skills/card",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "Siljang-Skill-Key": key },
          body: JSON.stringify({
            bot: { id: shop.botId },
            userRequest: { utterance: "문제 신고", block: { id: "blk-card" }, user: { id: user, type: "botUserKey" } },
            action: { id: "issue-confirm", params: {}, clientExtra: { cardKey: card.cardKey, choice: "confirm" } },
          }),
        },
        testEnv(),
      );
    const refused = await call(newUuid());
    expect(await refused.text()).toContain("카드를 받은 분만");
    expect((await isolated.db.query("SELECT id FROM issue_reports WHERE shop_id=$1", [shop.shopId])).rowCount).toBe(0);
    const first = await call(shop.userKey);
    expect(first.status).toBe(200);
    expect(first.headers.get("Siljang-Outcome")).toBe("issue_reported");
    const body: unknown = await first.json();
    expectSchema("SkillTemplateResponse", body);
    const again = await call(shop.userKey);
    expect(await again.json()).toEqual(body);
    expect((await isolated.db.query("SELECT late FROM issue_reports WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { late: false },
    ]);
    expect((await isolated.db.query("SELECT kind FROM owner_tasks WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { kind: "issue_report" },
    ]);
    expect((await isolated.db.query("SELECT kind FROM owner_alerts WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { kind: "new_task" },
    ]);
  });

  it("열린 신고가 있는 주문은 인도 30일 뒤 개인정보 정리를 건너뛴다", async () => {
    const card = await prepare();
    const answer = await pressConfirmCard(scoped(), {
      customerId: shop.customerId,
      consultationId: shop.consultationId,
      cardKey: card.cardKey,
      choice: "confirm",
      now: NOW,
    });
    expect(answer.outcome).toBe("issue_reported");
    const result = await shopRequestDb(
      createShopScope(shop.shopId, { kind: "job", job: "purge" }),
      isolated.db,
    ).transaction((tx) => purgeOrder(tx, shop.orderId, new Date(NOW.getTime() + 31 * 86_400_000)));
    expect(result).toBe(0);
    expect(
      (await isolated.db.query("SELECT finished_at,personal_data_purged_at FROM orders WHERE id=$1", [shop.orderId]))
        .rows,
    ).toEqual([{ finished_at: null, personal_data_purged_at: null }]);
  });

  it("늦은 접수 안내는 같고 같은 주문의 새 신고를 첫 신고에 잇는다", async () => {
    const press = (cardKey: string, now: Date) =>
      pressConfirmCard(scoped(), {
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        cardKey,
        choice: "confirm",
        now,
      });
    const first = await press((await prepare()).cardKey, NOW);
    const later = new Date(NOW.getTime() + 30 * 3600_000);
    await isolated.db.query(
      "INSERT INTO issue_details(shop_id,consultation_id,order_id,description) VALUES($1,$2,$3,'추가 합성 설명')",
      [shop.shopId, shop.consultationId, shop.orderId],
    );
    const second = await showConfirmCard(scoped(), {
      customerId: shop.customerId,
      consultationId: shop.consultationId,
      kind: "issue_report",
      orderId: shop.orderId,
      now: later,
    });
    const compared = await press(second.cardKey, later);
    expect(compared.text).toEqual(first.text);
    expect(compared.text).not.toContain("기한");
    const reports = (
      await isolated.db.query(
        "SELECT id,late,follows_report_id FROM issue_reports WHERE shop_id=$1 ORDER BY reported_at",
        [shop.shopId],
      )
    ).rows;
    expect(reports).toHaveLength(2);
    expect(reports[0]).toMatchObject({ late: false, follows_report_id: null });
    expect(reports[1]).toMatchObject({ late: true, follows_report_id: reports[0]?.id });
  });

  it("신고와 경합하는 후기 발송 선점이 신고 커밋 뒤 후기 부탁을 폐기한다", async () => {
    const card = await prepare();
    const notice = newUuid();
    await isolated.db.query(
      `INSERT INTO notifications(id,shop_id,customer_id,consultation_id,order_id,kind,event_key,template_key,body,status,scheduled_for,next_attempt_at)
       VALUES($1,$2,$3,$4,$5,'review_request',$6,'review_request:v1','합성 후기 부탁','pending',$7,$7)`,
      [notice, shop.shopId, shop.customerId, shop.consultationId, shop.orderId, `notice:${notice}:review_request`, NOW],
    );
    const sender = isolated.connect();
    let reached: (() => void) | undefined;
    const waiting = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const observed: RequestDb = {
      ...sender,
      query: sender.query.bind(sender),
      abort: sender.abort.bind(sender),
      close: sender.close.bind(sender),
      transaction: (work) =>
        sender.transaction((tx) =>
          work({
            query: (sql, params) => {
              if (sql.includes("FROM orders o JOIN notifications n") && sql.includes("FOR UPDATE OF o")) reached?.();
              return tx.query(sql, params);
            },
          }),
        ),
    };
    const handler = createCustomerNoticeHandler({
      enabled: true,
      now: () => NOW,
      events: () => {
        throw new Error("실제 발신 금지");
      },
    });
    let sending: Promise<unknown> | undefined;
    try {
      await withRawScope(async (db, raw) => {
        const cardId = (
          await raw.query<{ id: string }>("SELECT id FROM confirm_cards WHERE shop_id=$1 AND card_key=$2", [
            shop.shopId,
            card.cardKey,
          ])
        ).rows[0]?.id;
        const report = await db.run("SELECT * FROM submit_customer_issue($1,$2,$3,$4,$5,$6,$7)", [
          shop.customerId,
          shop.consultationId,
          shop.orderId,
          detailsId,
          cardId,
          NOW,
        ]);
        expect(report.rowCount).toBe(1);
        sending = shopRequestDb(
          createShopScope(shop.shopId, { kind: "job", job: "customer_notice" }),
          observed,
        ).transaction((tx) =>
          handler.lease(
            tx,
            { id: notice, shopId: shop.shopId, source: "notification_send", dueAt: NOW },
            { job: "customer_notice", now: NOW, leaseUntil: new Date(NOW.getTime() + 120_000) },
          ),
        );
        await Promise.race([waiting, sending]);
      });
      expect(await sending).toBeNull();
      expect((await isolated.db.query("SELECT status,attempts FROM notifications WHERE id=$1", [notice])).rows).toEqual(
        [{ status: "dropped", attempts: 0 }],
      );
    } finally {
      await sender.close();
    }
  });

  it("API070 신고 사진은 메타데이터를 지워 저장하고 다섯 장까지만 받는다 (G10)", async () => {
    const image = new Uint8Array(readFileSync(new URL("./fixtures/photos/metadata.png", import.meta.url)));
    const store = new MemoryStore();
    const network = vi
      .spyOn(globalThis, "fetch")
      .mockImplementation(async () => new Response(image, { headers: { "Content-Type": "image/png" } }));
    const env = testEnv({ FIELD_KEY_CURRENT: "1", FIELD_KEY_V1: newFieldKey() });
    const sendPhoto = (index: number, count = 1) =>
      createApp({
        connect: () => isolated.connect(),
        services: { now: () => new Date(NOW.getTime() + index * 1000), storage: store },
        logSink: () => {},
      }).request(
        "/api/kakao/skills/message",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "Siljang-Skill-Key": key },
          body: JSON.stringify({
            bot: { id: shop.botId },
            userRequest: {
              utterance: `https://t1.daumcdn.net/synthetic/issue-${index}.png`,
              block: { id: "conversation" },
              user: { id: shop.userKey, type: "botUserKey" },
            },
            action: {
              id: "issue-photo",
              params:
                count === 1
                  ? {}
                  : {
                      issue_photos: JSON.stringify({
                        privacyAgreement: "Y",
                        imageQuantity: String(count),
                        secureUrls: `List(${Array.from({ length: count }, (_, i) => `https://t1.daumcdn.net/synthetic/issue-${index}-${i}.png`).join(", ")})`,
                        expire: new Date(NOW.getTime() + 120_000).toISOString(),
                      }),
                    },
            },
          }),
        },
        env,
      );
    try {
      network.mockResolvedValueOnce(new Response("합성 정리 실패", { headers: { "Content-Type": "image/png" } }));
      expect(await (await sendPhoto(0)).text()).toContain("사진을 다시 보내 주세요");
      expect(store.objects.size).toBe(0);
      const uploaded = await sendPhoto(1, 4);
      expect(uploaded.headers.get("Siljang-Outcome")).toBe("photo_received");
      expect(await uploaded.text()).toContain("사진 3장을 받았어요. 신고 사진은 5장까지라 1장은 받지 못했어요");
      expect(network).toHaveBeenCalledTimes(4);
      await sendPhoto(1, 4);
      expect(network).toHaveBeenCalledTimes(4);
      expect(await (await sendPhoto(4)).text()).toContain("신고 사진은 5장까지");
      expect(store.objects.size).toBe(3);
      for (const stored of store.objects.values()) expect(stored.body.byteLength).toBeLessThan(image.byteLength);
      expect(
        (
          await isolated.db.query("SELECT position FROM issue_photos WHERE issue_details_id=$1 ORDER BY position", [
            detailsId,
          ])
        ).rows.map((row) => row.position),
      ).toEqual([1, 2, 3, 4, 5]);
    } finally {
      network.mockRestore();
    }
  });

  it("30분 경계에서는 지금 값의 새 카드만 보내고 명령을 실행하지 않는다", async () => {
    const card = await prepare(),
      at = new Date(NOW.getTime() + 30 * 60000);
    const execute = vi.fn(async () => ({ outcome: "issue_reported", text: "합성 신고 접수" }));
    const answer = await pressConfirmCard(
      scoped(),
      {
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        cardKey: card.cardKey,
        choice: "confirm",
        now: at,
      },
      execute,
    );
    expect(answer.outcome).toBe("card_expired");
    expect(execute).not.toHaveBeenCalled();
    expect(answer.card?.cardKey).not.toBe(card.cardKey);
    expect(answer.card?.issueReport?.expiresAt).toBe(new Date(at.getTime() + 30 * 60000).toISOString());
    const response = kakaoConfirmCardReply(
      { json: (body, status = 200, headers = {}) => Response.json(body, { status, headers }) },
      answer,
    );
    expect(JSON.stringify(await response.json())).toContain("시간이 지나 새 카드를 보내 드려요");
  });
  it("늦은 신고도 표시하며 신고 기한/원인/보상을 카드에서 판정하지 않는다", async () => {
    const at = new Date(NOW.getTime() + 30 * 86400000);
    const card = await showConfirmCard(scoped(), {
      customerId: shop.customerId,
      consultationId: shop.consultationId,
      kind: "issue_report",
      orderId: shop.orderId,
      now: at,
    });
    expect(card.issueReport?.receivedAt).toBe(new Date(NOW.getTime() - 3 * 3600000).toISOString());
    for (const name of ["late", "compensation", "problemKind"]) expect(card.issueReport).not.toHaveProperty(name);
    expect(card.issueReport?.expiresAt).toBe(new Date(at.getTime() + 30 * 60000).toISOString());
  });
  it("자료가 잠시 없어지면 전송 참조를 보류하고 복구 뒤 같은 카드를 읽는다", async () => {
    const card = await prepare();
    await isolated.db.query("UPDATE issue_details SET status='abandoned' WHERE id=$1", [detailsId]);
    const read = () =>
      scoped().transaction((tx) =>
        readConfirmCardDelivery(tx, {
          customerId: shop.customerId,
          consultationId: shop.consultationId,
          sourceMessageId: shop.messageId,
          now: NOW,
        }),
      );
    await expect(read()).rejects.toBeInstanceOf(CustomerNoticeTemporarilyUnavailable);
    await isolated.db.query("UPDATE issue_details SET status='collecting' WHERE id=$1", [detailsId]);
    expect((await read()).card?.cardKey).toBe(card.cardKey);
  });
  it("다른 상담의 모은 자료로 정상 카드를 만들거나 원문을 보이지 않는다", async () => {
    const other = newUuid();
    await isolated.db.query(
      "INSERT INTO consultations(id,shop_id,customer_id,status,ended_at) VALUES($1,$2,$3,'ended',$4)",
      [other, shop.shopId, shop.customerId, NOW],
    );
    await isolated.db.query("UPDATE issue_details SET consultation_id=$2 WHERE id=$1", [detailsId, other]);
    const result = await scoped().transaction((tx) =>
      prepareConfirmCardInTransaction(tx, {
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        kind: "issue_report",
        orderId: shop.orderId,
        now: NOW,
      }),
    );
    expect(result).toMatchObject({ unavailable: true });
    expect(JSON.stringify(result)).not.toContain("합성 신고 설명");
    expect(
      (await isolated.db.query("SELECT count(*)::int AS n FROM confirm_cards WHERE shop_id=$1", [shop.shopId])).rows[0]
        ?.n,
    ).toBe(0);
  });
  it("최소 역할은 한 카드만 읽고 원문 전체·다른 범위를 막으며 함수 권한이 없으면 보류한다", async () => {
    await prepare();
    const other = await createShop(isolated.db, "다른 합성 신고 자료 가게");
    const role = `issue147_${newUuid().replaceAll("-", "")}`;
    let positive = false,
      revoked = false;
    await expect(
      withRawScope(async (db, raw) => {
        await raw.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
        await raw.query(
          readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
            ':"runtime_role"',
            `"${role}"`,
          ),
        );
        const input = {
          customerId: shop.customerId,
          consultationId: shop.consultationId,
          sourceMessageId: shop.messageId,
          now: NOW,
        };
        await raw.query(`SET LOCAL ROLE "${role}"`);
        expect(
          (
            await raw.query(`SELECT has_column_privilege(current_user,'issue_details','description','UPDATE') AS description,
          has_column_privilege(current_user,'issue_details','health_concern','UPDATE') AS health,
          has_column_privilege(current_user,'issue_details','order_id','UPDATE') AS target,
          has_column_privilege(current_user,'issue_details','updated_at','UPDATE') AS clock,
          has_column_privilege(current_user,'issue_details','description','SELECT') AS raw_description,
          has_function_privilege(current_user,'read_prepared_issue_card(uuid,uuid,uuid,uuid)','EXECUTE') AS source`)
          ).rows[0],
        ).toEqual({
          description: false,
          health: false,
          target: false,
          clock: false,
          raw_description: false,
          source: true,
        });
        expect(
          (
            await raw.query(`SELECT p.prosecdef AS definer,p.proconfig AS config,
              EXISTS(SELECT 1 FROM aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
                WHERE a.grantee=0 AND a.privilege_type='EXECUTE') AS public_execute
              FROM pg_proc p WHERE p.oid='read_prepared_issue_card(uuid,uuid,uuid,uuid)'::regprocedure`)
          ).rows[0],
        ).toEqual({ definer: true, config: ["search_path=pg_catalog"], public_execute: false });
        for (const args of [
          [other.shopId, shop.customerId, shop.consultationId, shop.orderId],
          [shop.shopId, other.customerId, shop.consultationId, shop.orderId],
          [shop.shopId, shop.customerId, other.consultationId, shop.orderId],
          [shop.shopId, shop.customerId, shop.consultationId, other.orderId],
        ])
          expect((await raw.query("SELECT * FROM read_prepared_issue_card($1,$2,$3,$4)", args)).rows).toEqual([]);
        expect((await readConfirmCardDelivery(db, input)).card?.issueReport?.description).toBe("합성 신고 설명");
        positive = true;
        await raw.query("SET LOCAL ROLE NONE");
        await raw.query(`REVOKE EXECUTE ON FUNCTION read_prepared_issue_card(uuid,uuid,uuid,uuid) FROM "${role}"`);
        await raw.query(`SET LOCAL ROLE "${role}"`);
        revoked = true;
        await readConfirmCardDelivery(db, input);
      }),
    ).rejects.toBeInstanceOf(CustomerNoticeTemporarilyUnavailable);
    expect(positive).toBe(true);
    expect(revoked).toBe(true);
  });
  it("조회 실행 권한이 빠진 카드만 보류하고 일반 안내를 전한 뒤 복구된 카드를 다시 읽는다", async () => {
    const card = await prepare(),
      cardMessage = newUuid(),
      notice = newUuid(),
      role = `issue147_batch_${newUuid().replaceAll("-", "")}`;
    await isolated.db.query("UPDATE consultations SET ai_disclosed_at=$2 WHERE id=$1", [
      shop.consultationId,
      new Date(NOW.getTime() - 3000),
    ]);
    await isolated.db.query(
      "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,trace_id,body_masked,delivery,created_at) VALUES($1,$2,$3,'outbound','system','card',$4,'합성 신고 카드 참조','deferred',$5)",
      [cardMessage, shop.shopId, shop.consultationId, shop.messageId, new Date(NOW.getTime() - 2000)],
    );
    await isolated.db.query(
      "INSERT INTO notifications(id,shop_id,customer_id,consultation_id,kind,event_key,template_key,body,status,created_at) VALUES($1,$2,$3,$4,'owner_reply',$5,'owner_reply','함께 전할 합성 일반 안내','deferred',$6)",
      [
        notice,
        shop.shopId,
        shop.customerId,
        shop.consultationId,
        `notice:${notice}:owner_reply`,
        new Date(NOW.getTime() - 1000),
      ],
    );
    await withRawScope(async (db, raw) => {
      await raw.query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
      await raw.query(
        readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
          ':"runtime_role"',
          `"${role}"`,
        ),
      );
      await raw.query(`SET LOCAL ROLE "${role}"`);
      expect((await deferredKakaoBatch(db, shop.customerId, { now: NOW })).messages.map((n) => n.id)).toEqual([
        cardMessage,
        notice,
      ]);
      await raw.query("SET LOCAL ROLE NONE");
      await raw.query(`REVOKE EXECUTE ON FUNCTION read_prepared_issue_card(uuid,uuid,uuid,uuid) FROM "${role}"`);
      await raw.query(`SET LOCAL ROLE "${role}"`);
      const batch = await deferredKakaoBatch(db, shop.customerId, { now: NOW });
      expect(batch.messages.map((n) => n.id)).toEqual([notice]);
      expect(JSON.stringify(batch)).not.toContain("합성 신고 설명");
      expect((await raw.query("SELECT delivery FROM messages WHERE id=$1", [cardMessage])).rows).toEqual([
        { delivery: "deferred" },
      ]);
      await markDeferredKakaoMessages(db, shop.customerId, batch.messages, NOW);
      expect((await raw.query("SELECT status,sent_at FROM notifications WHERE id=$1", [notice])).rows).toEqual([
        { status: "delivered_on_reply", sent_at: NOW },
      ]);
      await raw.query("SET LOCAL ROLE NONE");
      await raw.query(`GRANT EXECUTE ON FUNCTION read_prepared_issue_card(uuid,uuid,uuid,uuid) TO "${role}"`);
      await raw.query(`SET LOCAL ROLE "${role}"`);
      const recovered = await deferredKakaoBatch(db, shop.customerId, { now: NOW });
      expect(recovered.messages.map((n) => n.id)).toEqual([cardMessage]);
      expect(recovered.messages[0]?.card?.cardKey).toBe(card.cardKey);
      expect((await raw.query("SELECT used_at FROM confirm_cards WHERE card_key=$1", [card.cardKey])).rows).toEqual([
        { used_at: null },
      ]);
      await raw.query("SET LOCAL ROLE NONE");
      await raw.query(`DROP OWNED BY "${role}"`);
      await raw.query(`DROP ROLE "${role}"`);
    });
  });
  it("모은 자료의1000자 그래핌도 진료 안내와 세 출력으로 표시한다", async () => {
    const description = `가${"\u0301".repeat(999)}`;
    await isolated.db.query("UPDATE issue_details SET description=$2 WHERE id=$1", [detailsId, description]);
    const card = await prepare();
    expect(card.issueReport?.description).toBe(description);
    const body = kakaoConsultationMessage({ state: "normal", contents: [card] });
    expectSchema("SkillTemplateResponse", body);
    expect(body.template?.outputs).toHaveLength(3);
    expect(JSON.stringify(body)).toContain(description);
  });
  it("실제 모은 신고 자료와 받은 날을 준비 값으로 연결하고 원문을 카드 payload에 복사하지 않는다", async () => {
    const card = await prepare();
    expect(card.issueReport).toMatchObject({
      description: "합성 신고 설명",
      photoCount: 2,
      showMedicalNotice: true,
      receivedAt: new Date(NOW.getTime() - 3 * 3600000).toISOString(),
      timeZone: "Asia/Seoul",
      expiresAt: new Date(NOW.getTime() + 30 * 60000).toISOString(),
    });
    const payload = (
      await isolated.db.query("SELECT payload FROM confirm_cards WHERE shop_id=$1 AND card_key=$2", [
        shop.shopId,
        card.cardKey,
      ])
    ).rows[0]?.payload;
    expect(JSON.stringify(payload)).not.toContain("합성 신고 설명");
    const delivery = await scoped().transaction((tx) =>
      readConfirmCardDelivery(tx, {
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        sourceMessageId: shop.messageId,
        now: NOW,
      }),
    );
    expect(delivery.card?.issueReport).toEqual(card.issueReport);
  });
  it.each(["description", "health", "photo"] as const)(
    "같은 주문 버전이어도 모은 신고 자료가 바뀌면 새 카드만 보내고 명령을 실행하지 않는다(%s)",
    async (field) => {
      const card = await prepare();
      if (field === "description")
        await isolated.db.query("UPDATE issue_details SET description='바뀐 합성 신고 설명' WHERE id=$1", [detailsId]);
      if (field === "health")
        await isolated.db.query("UPDATE issue_details SET health_concern=false WHERE id=$1", [detailsId]);
      if (field === "photo")
        await isolated.db.query(
          "INSERT INTO issue_photos(shop_id,issue_details_id,position,storage_key,content_type,byte_size) VALUES($1,$2,3,$3,'image/jpeg',1)",
          [shop.shopId, detailsId, `synthetic-issue-${newUuid()}`],
        );
      const execute = vi.fn(async () => ({ outcome: "issue_reported", text: "합성 신고 접수" }));
      const answer = await pressConfirmCard(
        scoped(),
        {
          customerId: shop.customerId,
          consultationId: shop.consultationId,
          cardKey: card.cardKey,
          choice: "confirm",
          now: NOW,
        },
        execute,
      );
      expect(answer.outcome).toBe("card_stale");
      expect(execute).not.toHaveBeenCalled();
      expect(answer.card?.cardKey).not.toBe(card.cardKey);
      expect(answer.card?.issueReport).toMatchObject({
        photoCount: field === "photo" ? 3 : 2,
        showMedicalNotice: field !== "health",
        description: field === "description" ? "바뀐 합성 신고 설명" : "합성 신고 설명",
      });
    },
  );
  it.each(["신고를 받았어요. 사장님이 보시고 정하실 거예요", "이전 합성 신고 접수 안내"])(
    "API071 재클릭과 카드 재전달이 현재/이전 첫 결과만 보이고 명령은 한 번이다(%s)",
    async (text) => {
      const sourceMessageId = newUuid();
      const card = await showConfirmCard(scoped(), {
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        kind: "issue_report",
        orderId: shop.orderId,
        sourceMessageId,
        now: NOW,
      });
      const execute = vi.fn(async () => ({ outcome: "issue_reported", text }));
      const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("합성 신고 첫 결과의 실제 발신 금지"));
      try {
        const call = () =>
          createApp({
            connect: () => isolated.connect(),
            services: { now: () => NOW, confirmCardCommand: execute },
            logSink: () => {},
          }).request(
            "/api/kakao/skills/card",
            {
              method: "POST",
              headers: { "Content-Type": "application/json", "Siljang-Skill-Key": key },
              body: JSON.stringify({
                bot: { id: shop.botId },
                userRequest: {
                  utterance: "문제 신고",
                  block: { id: "blk-card" },
                  user: { id: shop.userKey, type: "botUserKey" },
                },
                action: {
                  id: "synthetic-issue-first",
                  params: {},
                  clientExtra: { cardKey: card.cardKey, choice: "confirm" },
                },
              }),
            },
            testEnv(),
          );
        const first = await call(),
          repeated = await call();
        const initial: unknown = await first.json(),
          again: unknown = await repeated.json();
        const delivery = await scoped().transaction((tx) =>
          readConfirmCardDelivery(tx, {
            customerId: shop.customerId,
            consultationId: shop.consultationId,
            sourceMessageId,
            now: NOW,
          }),
        );
        expect(first.headers.get("Siljang-Outcome")).toBe("issue_reported");
        expect(repeated.headers.get("Siljang-Outcome")).toBe("card_used");
        expectSchema("SkillTemplateResponse", initial);
        expectSchema("SkillTemplateResponse", again);
        expect.soft(again).toEqual(initial);
        expect.soft(again).toHaveProperty("template.outputs", [{ simpleText: { text } }]);
        expect.soft(delivery).toEqual({ text });
        expect(execute).toHaveBeenCalledTimes(1);
        expect(network).not.toHaveBeenCalled();
      } finally {
        network.mockRestore();
      }
    },
  );
});
