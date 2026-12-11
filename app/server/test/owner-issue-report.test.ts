import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { ApiError } from "../src/problem";
import { createShopScope } from "../src/shop-scope";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newRequestKey, newUuid, testEnv } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, type ShopFixture } from "./support/shops";

const NOW = new Date("2026-11-29T06:00:00Z");
describeDb("사장님 신고 상세와 에스컬레이션 전환 (API-064·083)", () => {
  let db: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, handoffId: string;
  beforeAll(async () => {
    db = await isolatedTestDb();
  }, 30000);
  afterAll(async () => {
    await db?.close();
  });
  beforeEach(async () => {
    shop = await createShop(db.db, "합성 신고 가게");
    handoffId = newUuid();
    const paid = newUuid();
    const guest = newUuid();
    const consultation = newUuid();
    const source = newUuid();
    const received = new Date(NOW.getTime() - 40 * 3600_000);
    await db.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_at=$2,arrived_amount=amount WHERE id=$1",
        [shop.paymentRequestId, received],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
        [paid, shop.shopId, shop.orderId, shop.paymentRequestId, received],
      );
      await tx.query(
        "UPDATE orders SET status='received',confirmed_at=$2,confirmed_payment_id=$3,finished_at=$2 WHERE id=$1",
        [shop.orderId, received, paid],
      );
      await tx.query(
        "INSERT INTO productions(shop_id,order_id,completed_at,handed_over_at,handover_kind,created_at) VALUES($1,$2,$3,$3,'pickup',$3)",
        [shop.shopId, shop.orderId, received],
      );
      await tx.query(
        "INSERT INTO customers(id,shop_id,kakao_channel_id,kakao_user_key) VALUES($1,$2,$3,$1::uuid::text)",
        [guest, shop.shopId, shop.channelId],
      );
      await tx.query("INSERT INTO consultations(id,shop_id,customer_id,status) VALUES($1,$2,$3,'awaiting_owner')", [
        consultation,
        shop.shopId,
        guest,
      ]);
      await tx.query(
        "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked) VALUES($1,$2,$3,'inbound','customer','text',$1::uuid::text,'선물 받은 케이크에 이물질이 있어요')",
        [source, shop.shopId, consultation],
      );
      await tx.query(
        "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason,order_id,created_at) VALUES($1,$2,$3,$4,'other_user',$5,$6)",
        [handoffId, shop.shopId, consultation, source, shop.orderId, new Date(NOW.getTime() - 20 * 3600_000)],
      );
    });
  });

  const app = (authenticated = true, target = shop, connect = db.connect) =>
    createApp({
      connect,
      scopes: {
        owner: async () => {
          if (!authenticated) throw new ApiError("unauthenticated");
          return createShopScope(target.shopId, { kind: "owner", ownerId: target.ownerId });
        },
      },
      services: { now: () => NOW },
      logSink: () => {},
    });
  const headers = { "CF-Connecting-IP": "203.0.113.24" };
  const post = (
    baseRevision: string,
    description = "선물 받은 케이크에 이물질이 있었습니다",
    options: { key?: string | null; id?: string; client?: ReturnType<typeof app> } = {},
  ) =>
    (options.client ?? app()).request(
      `https://siljang.example/api/owner/handoffs/${options.id ?? handoffId}/issue-report`,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          ...(options.key === null ? {} : { "Idempotency-Key": options.key ?? newRequestKey() }),
        },
        body: JSON.stringify({ baseRevision, description }),
      },
      testEnv(),
    );
  const get = (id: string, client = app()) =>
    client.request(`https://siljang.example/api/owner/issue-reports/${id}`, { headers }, testEnv());
  async function revision() {
    const res = await app().request(`https://siljang.example/api/owner/handoffs/${handoffId}`, { headers }, testEnv());
    expect(res.status).toBe(200);
    return ((await res.json()) as { revision: string }).revision;
  }

  it("201 접수, 200 상세와 재요청, 사장님만·기한은 건 시각·별도 알림 없음 (A38)", async () => {
    const key = newRequestKey();
    const before = await revision();
    const created = await post(before, undefined, { key });
    expect(created.status, await created.clone().text()).toBe(201);
    const result = (await created.json()) as { issueReport: { issueReportId: string } };
    expectSchema("IssueFromHandoffResult", result);
    expect(result).toMatchObject({
      outcome: "done",
      handoff: { status: "open" },
      issueReport: {
        late: false,
        reportedBy: "owner_from_handoff",
        photos: [],
        paidAmount: 35000,
        handoff: { handoffId },
        problemKind: null,
        compensation: null,
      },
    });
    const id = result.issueReport.issueReportId;
    const detail = await get(id);
    expect(detail.status).toBe(200);
    expectSchema("IssueReport", await detail.json());
    await expectProblem(await get(id, app(false)), "unauthenticated");
    await expectProblem(await get(id, app(true, await createShop(db.db, "다른 합성 가게"))), "not_found");
    await expectProblem(await get("wrong-id"), "not_found");
    const replay = await post(before, undefined, { key });
    expect(replay.status).toBe(201);
    expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
    await expectProblem(await post(before, "다른 설명", { key }), "idempotency_key_reused");
    const unchanged = await post("stale", "다른 설명");
    expect(unchanged.status).toBe(200);
    expect(await unchanged.json()).toMatchObject({ outcome: "unchanged", issueReport: { issueReportId: id } });
    expect((await db.db.query("SELECT status FROM issue_details WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { status: "reported" },
    ]);
    expect((await db.db.query("SELECT kind FROM owner_tasks WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { kind: "issue_report" },
    ]);
    for (const sql of [
      "SELECT id FROM owner_alerts WHERE shop_id=$1",
      "SELECT id FROM notifications WHERE shop_id=$1",
      "SELECT id FROM ledger_writes WHERE shop_id=$1",
    ])
      expect((await db.db.query(sql, [shop.shopId])).rowCount).toBe(0);
  });

  it("요청 키와 입력, 401·404·409 응답은 계약대로 반환한다", async () => {
    await expectProblem(await post("a", undefined, { client: app(false) }), "unauthenticated");
    await expectProblem(await post("a", undefined, { id: newUuid() }), "not_found");
    await expectProblem(await post("a", undefined, { id: "wrong-id" }), "not_found");
    await expectProblem(await post("a", "가".repeat(1001)), "validation_failed");
    await expectProblem(await post("a", undefined, { key: null }), "validation_failed");
    await expectProblem(await post("stale"), "version_conflict");
    await db.db.query("UPDATE handoffs SET reason='edibility' WHERE id=$1", [handoffId]);
    await expectProblem(await post(await revision()), "invalid_state");
    expect((await db.db.query("SELECT id FROM issue_reports WHERE shop_id=$1", [shop.shopId])).rowCount).toBe(0);
  });
});
