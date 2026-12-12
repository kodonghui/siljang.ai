import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { showConfirmCard } from "../src/confirm-card-store";
import { type DbConnector, pgConnector } from "../src/db";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { ApiError } from "../src/problem";
import { purgeOrder } from "../src/purge-order";
import { claimRequestKey, requestHash } from "../src/request-key";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newRequestKey, newUuid, TEST_DATABASE_URL, TEST_HASH_KEY, testDb, testEnv } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

const NOW = new Date("2026-11-29T06:00:00Z");
describeDb("사장님 신고 상세와 에스컬레이션 전환 (API-064·083)", () => {
  let db: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, handoffId: string, guestId: string;
  const role = `owner_issue_${newUuid().replaceAll("-", "")}`;
  let runtime: DbConnector;
  beforeAll(async () => {
    db = await isolatedTestDb();
    await db.db.query(`CREATE ROLE "${role}" LOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS`);
    await db.db.query(
      readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
        ':"runtime_role"',
        `"${role}"`,
      ),
    );
    const url = new URL(TEST_DATABASE_URL);
    url.pathname = `/${(await db.db.query<{ name: string }>("SELECT current_database() AS name")).rows[0]?.name}`;
    url.username = role;
    url.password = "";
    runtime = () => pgConnector(new Secret(url.toString()));
  }, 30000);
  afterAll(async () => {
    await db?.close();
    const admin = testDb();
    try {
      await admin.query(`DROP ROLE IF EXISTS "${role}"`);
    } finally {
      await admin.close();
    }
  });
  beforeEach(async () => {
    shop = await createShop(db.db, "합성 신고 가게");
    const paid = newUuid();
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
    });
    ({ id: handoffId, reporter: guestId } = await newGuestHandoff());
  });

  async function newGuestHandoff() {
    const id = newUuid();
    const reporter = newUuid();
    const consultation = newUuid();
    const source = newUuid();
    await db.db.transaction(async (tx) => {
      await tx.query(
        "INSERT INTO customers(id,shop_id,kakao_channel_id,kakao_user_key) VALUES($1,$2,$3,$1::uuid::text)",
        [reporter, shop.shopId, shop.channelId],
      );
      await tx.query("INSERT INTO consultations(id,shop_id,customer_id,status) VALUES($1,$2,$3,'awaiting_owner')", [
        consultation,
        shop.shopId,
        reporter,
      ]);
      await tx.query(
        "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked) VALUES($1,$2,$3,'inbound','customer','text',$1::uuid::text,'선물 받은 케이크에 이물질이 있어요')",
        [source, shop.shopId, consultation],
      );
      await tx.query(
        "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason,order_id,created_at) VALUES($1,$2,$3,$4,'other_user',$5,$6)",
        [id, shop.shopId, consultation, source, shop.orderId, new Date(NOW.getTime() - 20 * 3600_000)],
      );
    });
    return { id, reporter };
  }

  const app = (authenticated = true, target = shop, connect = runtime, clock = NOW) =>
    createApp({
      connect,
      scopes: {
        owner: async () => {
          if (!authenticated) throw new ApiError("unauthenticated");
          return createShopScope(target.shopId, { kind: "owner", ownerId: target.ownerId });
        },
      },
      services: { now: () => clock },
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
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );
  const get = (id: string, client = app()) =>
    client.request(
      `https://siljang.example/api/owner/issue-reports/${id}`,
      { headers },
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );
  async function revision(id = handoffId) {
    const res = await app().request(
      `https://siljang.example/api/owner/handoffs/${id}`,
      { headers },
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );
    expect(res.status).toBe(200);
    return ((await res.json()) as { revision: string }).revision;
  }

  async function compensationReport(orderId = shop.orderId, at = NOW) {
    const id = newUuid();
    await db.db.transaction(async (tx) => {
      const details = newUuid();
      const card = newUuid();
      await tx.query(
        `INSERT INTO issue_details(id,shop_id,consultation_id,order_id,description,status)
         VALUES($1,$2,$3,$4,'합성 신고 내용','reported')`,
        [details, shop.shopId, shop.consultationId, orderId],
      );
      await tx.query(
        `INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,order_id,kind,payload,created_at,expires_at,card_key,order_version)
         VALUES($1,$2,$3,$4,$5,'issue_report','{}',$6::timestamptz-interval '1 minute',$6,$1::uuid::text,1)`,
        [card, shop.shopId, shop.consultationId, shop.customerId, orderId, at],
      );
      await tx.query(
        `INSERT INTO issue_reports(id,shop_id,order_id,issue_details_id,card_id,late,reported_at)
         VALUES($1,$2,$3,$4,$5,false,$6)`,
        [id, shop.shopId, orderId, details, card, at],
      );
      await tx.query("UPDATE orders SET finished_at=NULL WHERE id=$1", [orderId]);
      await tx.query("UPDATE handoffs SET status='closed_no_answer',closed_at=$2 WHERE id=$1", [handoffId, at]);
      await tx.query(
        `INSERT INTO owner_tasks(shop_id,issue_report_id,event_key,kind,opened_at,wait_due_at,wait_status)
         VALUES($1,$2,$2::uuid::text,'issue_report',$3,$3,'waiting')`,
        [shop.shopId, id, at],
      );
    });
    const shown = await get(id);
    expect(shown.status).toBe(200);
    return { id, baseRevision: ((await shown.json()) as { revision: string }).revision };
  }

  const decide = async (id: string, body: object, key: string | null = newRequestKey(), client = app()) =>
    client.request(
      `https://siljang.example/api/owner/issue-reports/${id}/compensation`,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          ...(key === null ? {} : { "Idempotency-Key": key }),
        },
        body: JSON.stringify(body),
      },
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );

  it("API-065의 환불은 받은 금액을 사용하고 같은 키로 재생한다", async () => {
    const { id, baseRevision } = await compensationReport();
    await db.db.query("UPDATE payment_requests SET arrived_amount=45000 WHERE id=$1", [shop.paymentRequestId]);
    expect(await (await get(id)).json()).toMatchObject({
      refundableAmount: 45000,
      originalOrder: null,
      firstReport: null,
    });
    const body = { baseRevision, problemKind: "other", compensation: "partial_refund", refundAmount: 20000 };
    const key = newRequestKey();
    await expectProblem(await decide(id, body, key, app(true, shop, failingAccessInsert(runtime))), "internal");
    expect((await db.db.query("SELECT id FROM refunds WHERE issue_report_id=$1", [id])).rowCount).toBe(0);
    const saved = await decide(id, body, key);
    expect(saved.status, await saved.clone().text()).toBe(200);
    const result = await saved.json();
    expectSchema("CompensationResult", result);
    expect(result).toMatchObject({
      issueReport: { status: "closed", paidAmount: 45000, refundableAmount: 25000 },
      refund: { cause: "compensation", amount: 20000, calculatedAmount: 20000, basis: { receivedAmount: 45000 } },
    });
    const replayed = await decide(id, body, key);
    expect(replayed.headers.get("Idempotency-Replayed")).toBe("true");
    expect(await replayed.json()).toEqual(result);
    await expectProblem(await decide(id, { ...body, refundAmount: 21000 }, key), "idempotency_key_reused");
    await expectProblem(await decide(id, body), "already_decided");
    expect((await db.db.query("SELECT id FROM refunds WHERE issue_report_id=$1", [id])).rowCount).toBe(1);
    expect(await (await get(id)).json()).toMatchObject({ refundableAmount: 25000 });

    const next = await compensationReport();
    expect(await (await get(next.id)).json()).toMatchObject({ refundableAmount: 25000 });
    const excess = await expectProblem(
      await decide(next.id, { ...body, baseRevision: next.baseRevision, refundAmount: 25001 }),
      "validation_failed",
    );
    expect(excess.errors).toEqual([{ field: "/refundAmount", code: "exceeds_received" }]);
    const full = await decide(next.id, {
      baseRevision: next.baseRevision,
      problemKind: "other",
      compensation: "full_refund",
    });
    expect(full.status, await full.clone().text()).toBe(200);
    const fullResult = await full.json();
    expectSchema("CompensationResult", fullResult);
    expect(fullResult).toMatchObject({ issueReport: { refundableAmount: 0 }, refund: { amount: 25000 } });
    expect(await (await get(id)).json()).toMatchObject({ refundableAmount: 0 });
    await db.db.query("UPDATE payment_requests SET arrived_amount=44000 WHERE id=$1", [shop.paymentRequestId]);
    expect(await (await get(id)).json()).toMatchObject({ paidAmount: 44000, refundableAmount: 0 });
  });

  it("API-065의 확인과 가게 범위, 연결 신고 닫기 및 종료 시각 복원을 확인한다", async () => {
    const { id, baseRevision } = await compensationReport();
    const follow = await compensationReport();
    await db.db.query("UPDATE issue_reports SET follows_report_id=$2 WHERE id=$1", [follow.id, id]);
    const linked = await get(follow.id);
    expect(linked.status).toBe(200);
    const linkedBody = await linked.json();
    expectSchema("IssueReport", linkedBody);
    expect(linkedBody).toMatchObject({ firstReport: { issueReportId: id, status: "reported" } });
    const body = { baseRevision, problemKind: "spoiled", compensation: "none" };
    await expectProblem(await decide(id, body, undefined, app(false)), "unauthenticated");
    await expectProblem(await decide("wrong-id", body), "not_found");
    await expectProblem(
      await decide(id, body, undefined, app(true, await createShop(db.db, "다른 합성 가게"))),
      "not_found",
    );
    await expectProblem(await decide(id, body, null), "validation_failed");
    await expectProblem(await decide(id, { ...body, baseRevision: "old" }), "version_conflict");
    expect(await expectProblem(await decide(id, body), "confirmation_required")).toMatchObject({
      confirm: [{ kind: "no_compensation_standard" }],
    });
    const confirmed = { ...body, confirm: ["no_compensation_standard"] };
    await expectProblem(await decide(id, confirmed), "validation_failed");
    const input = { ...confirmed, noCompensationReason: "합성 사유" };
    await expectProblem(await decide(id, input, undefined, app(true, shop, failingAccessInsert(runtime))), "internal");
    const saved = await decide(id, input);
    expect(saved.status, await saved.clone().text()).toBe(200);
    expectSchema("CompensationResult", await saved.json());
    await expectProblem(await decide(follow.id, { ...body, baseRevision: follow.baseRevision }), "already_decided");
    expect(await (await get(follow.id)).json()).toMatchObject({
      firstReport: { issueReportId: id, status: "closed" },
    });
    expect((await db.db.query("SELECT status FROM issue_reports WHERE id=$1", [follow.id])).rows).toEqual([
      { status: "closed" },
    ]);
    expect(
      (await db.db.query("SELECT id FROM owner_tasks WHERE shop_id=$1 AND closed_at IS NULL", [shop.shopId])).rowCount,
    ).toBe(0);
    expect((await db.db.query("SELECT finished_at FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
      { finished_at: NOW },
    ]);
    expect((await db.db.query("SELECT kind,body FROM notifications WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { kind: "compensation", body: "문제 신고 처리가 끝났어요." },
    ]);
  });

  it("재제작 신고는 원래 주문을 다시 열고 그 주문에만 보상 환불을 기록한다", async () => {
    const remake = newUuid();
    await db.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,price_list_id,operating_rules_id,
          pickup_at,pickup_day,amount,remake_of_order_id,confirmed_at,finished_at)
         SELECT $2,shop_id,'REMAKE65',customer_id,consultation_id,kind,status,price_list_id,operating_rules_id,
          pickup_at,pickup_day,0,id,confirmed_at,finished_at FROM orders WHERE id=$1`,
        [shop.orderId, remake],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,flavor_option_id,
          allergy_consent,allergy_consent_version,allergy_consent_at,amount)
         SELECT shop_id,$2,1,'remake',price_list_id,pickup_at,size_option_id,flavor_option_id,
          allergy_consent,allergy_consent_version,allergy_consent_at,0 FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId, remake],
      );
      await tx.query(
        `INSERT INTO productions(shop_id,order_id,completed_at,handed_over_at,handover_kind,created_at)
         SELECT shop_id,$2,completed_at,handed_over_at,handover_kind,created_at FROM productions WHERE order_id=$1`,
        [shop.orderId, remake],
      );
    });
    const { id, baseRevision } = await compensationReport(remake);
    const original = await db.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId]);
    const originalOrder = { orderId: shop.orderId, orderNo: original.rows[0]?.order_no };
    expect(await (await get(id)).json()).toMatchObject({
      order: { orderId: remake, orderNo: "REMAKE65" },
      originalOrder,
      refundableAmount: 35000,
    });
    expect((await db.db.query("SELECT finished_at FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
      { finished_at: null },
    ]);
    const saved = await decide(id, {
      baseRevision,
      problemKind: "other",
      compensation: "partial_refund",
      refundAmount: 20000,
    });
    expect(saved.status, await saved.clone().text()).toBe(200);
    const result = await saved.json();
    expectSchema("CompensationResult", result);
    expect(result).toMatchObject({
      issueReport: { order: { orderId: remake }, paidAmount: 35000, originalOrder, refundableAmount: 15000 },
      refund: { order: { orderId: shop.orderId }, amount: 20000, basis: { remakeOrder: { orderId: remake } } },
    });
    expect((await db.db.query("SELECT order_id FROM refunds WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { order_id: shop.orderId },
    ]);
  });

  it("미결정 입금 환불과 보상 전액 환불이 경합해도 주문의 원금을 넘지 않는다", async () => {
    const { id, baseRevision } = await compensationReport();
    await db.db.query("UPDATE payment_requests SET arrived_amount=45000 WHERE id=$1", [shop.paymentRequestId]);
    await db.db.query(
      `INSERT INTO owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,wait_status,wait_due_at,opened_at,detail)
       VALUES($1,$2,$3,$4,'refund_decision','waiting',$5,$5,'{"cause":"over_received"}')`,
      [shop.shopId, newUuid(), shop.orderId, shop.paymentRequestId, NOW],
    );
    await db.db.query(
      "INSERT INTO ledger_links(shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref) VALUES($1,$2,'합성 장부','{}',$3)",
      [shop.shopId, newUuid(), newUuid()],
    );
    const revision = await db.db.query<{ lock_version: number }>("SELECT lock_version FROM orders WHERE id=$1", [
      shop.orderId,
    ]);
    const normalRefund = app().request(
      `https://siljang.example/api/owner/orders/${shop.orderId}/refunds`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", "Idempotency-Key": newRequestKey() },
        body: JSON.stringify({
          baseRevision: String(revision.rows[0]?.lock_version),
          cause: "over_received",
          paymentRequestId: shop.paymentRequestId,
          decision: "full",
          amount: 10000,
        }),
      },
      testEnv(),
    );
    const [general, compensation] = await Promise.all([
      normalRefund,
      decide(id, { baseRevision, problemKind: "other", compensation: "full_refund" }),
    ]);
    expect(compensation.status, await compensation.clone().text()).toBe(200);
    expect([201, 409]).toContain(general.status);
    const outcome = await compensation.json();
    expectSchema("CompensationResult", outcome);
    expect(outcome).toMatchObject({ refund: { decision: "full", amount: general.status === 201 ? 35000 : 45000 } });
    expect(
      (await db.db.query("SELECT sum(amount)::int AS amount FROM refunds WHERE shop_id=$1", [shop.shopId])).rows,
    ).toEqual([{ amount: 45000 }]);
    expect(
      (await db.db.query("SELECT id FROM ledger_writes WHERE shop_id=$1 AND event_kind='refund'", [shop.shopId]))
        .rowCount,
    ).toBe(general.status === 201 ? 2 : 1);
    const late = await compensationReport();
    const noBalance = await expectProblem(
      await decide(late.id, {
        baseRevision: late.baseRevision,
        problemKind: "other",
        compensation: "full_refund",
      }),
      "validation_failed",
    );
    expect(noBalance.errors).toEqual([{ field: "/refundAmount", code: "exceeds_received" }]);
  });

  it("그 밖의 보상은 비공개 메모를 안내에 싣지 않고 뒤에 온 신고는 따로 결정한다", async () => {
    const { id, baseRevision } = await compensationReport();
    const input = {
      baseRevision,
      problemKind: "foreign_matter",
      compensation: "other_compensation",
      otherCompensationAmount: 30000,
    };
    await expectProblem(await decide(id, input), "validation_failed");
    const saved = await decide(id, { ...input, otherCompensationNote: "합성 메모" });
    expect(saved.status, await saved.clone().text()).toBe(200);
    const result = await saved.json();
    expectSchema("CompensationResult", result);
    expect(result).toMatchObject({
      issueReport: { otherCompensationNote: "합성 메모", otherCompensationAmount: 30000 },
      refund: null,
    });
    expect((await db.db.query("SELECT body FROM notifications WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { body: "사장님이 직접 연락해 보상을 처리해 드려요" },
    ]);
    expect((await db.db.query("SELECT id FROM ledger_writes WHERE shop_id=$1", [shop.shopId])).rowCount).toBe(0);
    const late = await compensationReport();
    const revision = await db.db.query<{ revision: string }>(
      "UPDATE issue_reports SET follows_report_id=$2 WHERE id=$1 RETURNING xmin::text AS revision",
      [late.id, id],
    );
    const next = await decide(late.id, {
      baseRevision: revision.rows[0]?.revision,
      problemKind: "other",
      compensation: "none",
    });
    expect(next.status, await next.clone().text()).toBe(200);
  });

  it("환불 안내는 주문자에게 남기고 첫 신고자와 함께 닫힌 신고자를 결정 및 재생에 기록한다", async () => {
    const response = await post(await revision());
    expect(response.status).toBe(201);
    const { issueReport } = (await response.json()) as { issueReport: { issueReportId: string; revision: string } };
    const linked = await newGuestHandoff();
    const linkedResponse = await post(await revision(linked.id), undefined, { id: linked.id });
    expect(linkedResponse.status, await linkedResponse.clone().text()).toBe(201);
    const linkedReport = (await linkedResponse.json()) as { issueReport: { issueReportId: string } };
    const body = { baseRevision: issueReport.revision, problemKind: "other", compensation: "full_refund" };
    const key = newRequestKey();
    for (const action of ["change", "read"]) {
      const saved = await decide(issueReport.issueReportId, body, key);
      expect(saved.status, await saved.clone().text()).toBe(200);
      const audit = (
        await db.db.query<{ subject_ids: string[] }>(
          "SELECT subject_ids FROM access_logs WHERE shop_id=$1 AND api_id='API-065' AND action=$2",
          [shop.shopId, action],
        )
      ).rows;
      expect(audit).toHaveLength(1);
      expect(audit[0]?.subject_ids.slice().sort()).toEqual([shop.customerId, guestId, linked.reporter].sort());
    }
    expect(
      (
        await db.db.query("SELECT resolved_with_report_id FROM issue_reports WHERE id=$1", [
          linkedReport.issueReport.issueReportId,
        ])
      ).rows,
    ).toEqual([{ resolved_with_report_id: issueReport.issueReportId }]);
    expect(
      (await db.db.query("SELECT kind, customer_id, body FROM notifications WHERE shop_id=$1", [shop.shopId])).rows,
    ).toEqual([
      { kind: "refund", customer_id: shop.customerId, body: expect.stringContaining("은행, 계좌번호, 예금주") },
    ]);
    expect((await db.db.query("SELECT status FROM handoffs WHERE id=$1", [handoffId])).rows).toEqual([
      { status: "open" },
    ]);
  });

  it("첫 에스컬레이션 신고와 주문자 신고를 닫으면 주문자 상담에 보상 안내 한 건을 남긴다", async () => {
    const primary = await post(await revision());
    expect(primary.status).toBe(201);
    const { issueReport } = (await primary.json()) as { issueReport: { issueReportId: string; revision: string } };
    const first = await compensationReport();
    const second = await compensationReport();
    await db.db.query("UPDATE issue_reports SET follows_report_id=$1 WHERE id IN ($2,$3)", [
      issueReport.issueReportId,
      first.id,
      second.id,
    ]);
    const saved = await decide(issueReport.issueReportId, {
      baseRevision: issueReport.revision,
      problemKind: "other",
      compensation: "none",
    });
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(
      (await db.db.query("SELECT kind,customer_id,consultation_id FROM notifications WHERE shop_id=$1", [shop.shopId]))
        .rows,
    ).toEqual([{ kind: "compensation", customer_id: shop.customerId, consultation_id: shop.consultationId }]);
    expect(
      (await db.db.query("SELECT id FROM issue_reports WHERE shop_id=$1 AND status='closed'", [shop.shopId])).rowCount,
    ).toBe(3);
  });

  it("진행 중인 요청 키는 신고 업무를 바꾸지 않는다", async () => {
    const { id, baseRevision } = await compensationReport();
    const body = { baseRevision, problemKind: "other", compensation: "none" };
    const key = newRequestKey();
    await claimRequestKey(
      db.db,
      { actor: { kind: "owner", id: shop.ownerId }, requestKey: key },
      "API-065",
      await requestHash(new Secret(TEST_HASH_KEY), "API-065", [id], body),
    );
    await expectProblem(await decide(id, body, key), "request_in_progress");
    expect((await db.db.query("SELECT status FROM issue_reports WHERE id=$1", [id])).rows).toEqual([
      { status: "reported" },
    ]);
    expect((await db.db.query("SELECT id FROM notifications WHERE shop_id=$1", [shop.shopId])).rowCount).toBe(0);
  });

  it("SPEC-060 #1·#2 재제작은 확정 자리와 제작을 만들고 인도 뒤 원래 장부에만 기록한다", async () => {
    await issueTestBookingLink(db.db, shop);
    await db.db.query(
      "INSERT INTO reference_photos(shop_id,draft_id,message_id,position,storage_key,content_type,byte_size) VALUES($1,$2,$3,1,'synthetic/remake-reference.png','image/png',10)",
      [shop.shopId, shop.draftId, shop.messageId],
    );
    await db.db.query(
      "INSERT INTO ledger_links(shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref) VALUES($1,$2,'합성 장부','{}',$3)",
      [shop.shopId, newUuid(), newUuid()],
    );
    const { id, baseRevision } = await compensationReport();
    const body = {
      baseRevision,
      problemKind: "other",
      compensation: "remake",
      remakePickupAt: "2026-12-04T06:00:00Z",
    };
    const key = newRequestKey();
    await expectProblem(await decide(id, body, key, app(true, shop, failingAccessInsert(runtime))), "internal");
    expect((await db.db.query("SELECT id FROM orders WHERE remake_of_order_id=$1", [shop.orderId])).rowCount).toBe(0);
    const created = await decide(id, body, key);
    expect(created.status, await created.clone().text()).toBe(200);
    const outcome = (await created.json()) as { remakeOrder: { orderId: string; revision: string } };
    expectSchema("CompensationResult", outcome);
    const remakeId = outcome.remakeOrder.orderId;
    const referencePhotos = [{ url: expect.stringContaining("/api/files/v1/") }];
    expect(outcome).toMatchObject({
      issueReport: { status: "closed", remakeOrder: { orderId: remakeId } },
      remakeOrder: {
        status: "confirmed",
        amount: 0,
        remakeOf: { orderId: shop.orderId },
        pickupAt: "2026-12-04T15:00:00+09:00",
        details: [{ source: "remake", amount: 0 }],
        paymentRequests: [],
        payments: [],
        refunds: [],
        referencePhotos,
      },
    });
    const replay = await decide(id, body, key);
    expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
    expect(await replay.json()).toEqual({ ...outcome, remakeOrder: { ...outcome.remakeOrder, referencePhotos } });
    await expectProblem(await decide(id, body), "already_decided");
    const day = await app().request(
      "https://siljang.example/api/owner/production-days/2026-12-04",
      { headers },
      testEnv(),
    );
    expect(day.status).toBe(200);
    expect(await day.json()).toMatchObject({
      items: [{ order: { orderId: remakeId }, isRemake: true, summary: { referencePhotoCount: 1 } }],
    });
    const detail = await app().request(
      `https://siljang.example/api/owner/orders/${remakeId}`,
      { headers },
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );
    expect(detail.status, await detail.clone().text()).toBe(200);
    expect(await detail.json()).toMatchObject({ referencePhotos });
    expect((await db.db.query("SELECT day::text,status FROM slot_holds WHERE order_id=$1", [remakeId])).rows).toEqual([
      { day: "2026-12-04", status: "fixed" },
    ]);
    expect((await db.db.query("SELECT kind,body FROM notifications WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { kind: "compensation", body: "문제 신고 결과 재제작이 정해졌어요. 새 픽업 일시: 2026-12-04 15:00" },
    ]);
    expect((await db.db.query("SELECT finished_at FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
      { finished_at: null },
    ]);
    const handover = await app().request(
      `https://siljang.example/api/owner/orders/${remakeId}/handover`,
      {
        method: "POST",
        headers: { ...headers, "Content-Type": "application/json", "Idempotency-Key": newRequestKey() },
        body: JSON.stringify({
          baseRevision: outcome.remakeOrder.revision,
          kind: "pickup",
          confirm: ["not_pickup_day"],
        }),
      },
      testEnv({ FILE_URL_KEY: TEST_HASH_KEY }),
    );
    expect(handover.status, await handover.clone().text()).toBe(200);
    expect(
      (
        await db.db.query(
          `SELECT r.order_id,w.event_kind FROM ledger_writes w JOIN ledger_rows r ON r.id=w.ledger_row_id
        WHERE w.shop_id=$1 ORDER BY w.created_at`,
          [shop.shopId],
        )
      ).rows,
    ).toEqual([
      { order_id: shop.orderId, event_kind: "remake" },
      { order_id: shop.orderId, event_kind: "remake" },
    ]);
    expect(
      (await db.db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='review_request'", [shop.shopId]))
        .rowCount,
    ).toBe(0);
    const later = new Date();
    const second = await compensationReport(remakeId, later);
    const repeated = await decide(
      second.id,
      { ...body, baseRevision: second.baseRevision, remakePickupAt: new Date(+later + 5 * 86_400_000).toISOString() },
      undefined,
      app(true, shop, runtime, later),
    );
    expect(repeated.status, await repeated.clone().text()).toBe(200);
    expect(await repeated.json()).toMatchObject({ remakeOrder: { remakeOf: { orderId: shop.orderId } } });
  });

  it.each([true, false])(
    "에스컬레이션 신고의 재제작 픽업 일시를 주문자에게 한 번 안내한다 (주문자 신고: %s)",
    async (linkedOrderer) => {
      await issueTestBookingLink(db.db, shop);
      const primary = await post(await revision());
      expect(primary.status).toBe(201);
      const { issueReport } = (await primary.json()) as { issueReport: { issueReportId: string; revision: string } };
      if (linkedOrderer) {
        const linked = await compensationReport();
        await db.db.query("UPDATE issue_reports SET follows_report_id=$1 WHERE id=$2", [
          issueReport.issueReportId,
          linked.id,
        ]);
      }
      const input = {
        baseRevision: issueReport.revision,
        problemKind: "other",
        compensation: "remake",
        remakePickupAt: "2026-12-04T06:00:00Z",
      };
      const key = newRequestKey();
      const saved = await decide(issueReport.issueReportId, input, key);
      expect(saved.status, await saved.clone().text()).toBe(200);
      expect((await decide(issueReport.issueReportId, input, key)).headers.get("idempotency-replayed")).toBe("true");
      expect(
        (
          await db.db.query("SELECT kind,customer_id,consultation_id,body FROM notifications WHERE shop_id=$1", [
            shop.shopId,
          ])
        ).rows,
      ).toEqual([
        {
          kind: "compensation",
          customer_id: shop.customerId,
          consultation_id: shop.consultationId,
          body: "문제 신고 결과 재제작이 정해졌어요. 새 픽업 일시: 2026-12-04 15:00",
        },
      ]);
    },
  );

  it("재제작 픽업 일시와 휴무·수용 한도를 저장 전에 확인한다", async () => {
    await issueTestBookingLink(db.db, shop);
    await db.db.query("INSERT INTO calendar_days(shop_id,day,closed,capacity) VALUES($1,'2026-12-04',true,1)", [
      shop.shopId,
    ]);
    await db.db.query(
      `INSERT INTO slot_holds(shop_id,day,order_id,hold_key,status,fixed_at)
       VALUES($1,'2026-12-04',$2,$3,'fixed',$4)`,
      [shop.shopId, shop.orderId, newUuid(), NOW],
    );
    const { id, baseRevision } = await compensationReport();
    const body = {
      baseRevision,
      problemKind: "other",
      compensation: "remake",
      remakePickupAt: "2026-12-04T15:00:00+09:00",
    };
    const key = newRequestKey();
    const outside = await expectProblem(
      await decide(id, { ...body, remakePickupAt: "2027-03-01T15:00:00+09:00" }),
      "validation_failed",
    );
    expect(outside.errors).toEqual([{ field: "/remakePickupAt", code: "outside_window" }]);
    await expectProblem(
      await decide(id, { ...body, remakePickupAt: "2026-02-30T15:00:00+09:00" }),
      "validation_failed",
    );
    expect(await expectProblem(await decide(id, body, key), "confirmation_required")).toMatchObject({
      confirm: [
        { kind: "closed_day", day: "2026-12-04" },
        { kind: "overbooking", day: "2026-12-04" },
      ],
    });
    expect((await db.db.query("SELECT id FROM orders WHERE remake_of_order_id=$1", [shop.orderId])).rowCount).toBe(0);
    const saved = await decide(id, { ...body, confirm: ["closed_day", "overbooking"] }, key);
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(
      (
        await db.db.query("SELECT status,overbooked FROM slot_holds WHERE shop_id=$1 AND order_id<>$2", [
          shop.shopId,
          shop.orderId,
        ])
      ).rows,
    ).toEqual([{ status: "fixed", overbooked: true }]);
  });

  it("SPEC-060 #3 생성 뒤 40일에도 원래 주문을 보존하고 손님의 재제작 취소는 그 주문 돈으로 계산한다", async () => {
    await issueTestBookingLink(db.db, shop);
    await linkTestChannel(db.db, shop.channelId);
    const dayMs = 86_400_000;
    const start = new Date(Date.now() - 41 * dayMs);
    await db.db.transaction(async (tx) => {
      await tx.query("UPDATE productions SET created_at=$2,completed_at=$2,handed_over_at=$2 WHERE order_id=$1", [
        shop.orderId,
        start,
      ]);
      await tx.query(
        "UPDATE payment_requests SET issued_at=$2,paid_at=$2,arrived_at=$2,arrived_amount=50000 WHERE id=$1",
        [shop.paymentRequestId, start],
      );
      await tx.query("UPDATE payments SET confirmed_at=$2 WHERE order_id=$1", [shop.orderId, start]);
      await tx.query("UPDATE orders SET requested_at=$2,confirmed_at=$2,finished_at=$2 WHERE id=$1", [
        shop.orderId,
        start,
      ]);
    });
    const { id, baseRevision } = await compensationReport(shop.orderId, start);
    const created = await decide(
      id,
      {
        baseRevision,
        problemKind: "other",
        compensation: "remake",
        remakePickupAt: new Date(+start + 45 * dayMs).toISOString(),
      },
      undefined,
      app(true, shop, runtime, start),
    );
    expect(created.status, await created.clone().text()).toBe(200);
    const { remakeOrder } = (await created.json()) as { remakeOrder: { orderId: string } };
    const at = new Date(+start + 40 * dayMs);
    const scope = shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), db.db);
    expect(await scope.transaction((tx) => purgeOrder(tx, shop.orderId, at))).toBe(0);
    const conn = runtime(new Secret(TEST_DATABASE_URL));
    const card = await showConfirmCard(
      shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "owner_wait" }), conn),
      {
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        kind: "cancel",
        orderId: remakeOrder.orderId,
        now: at,
      },
    ).finally(() => conn.close());
    const skillKey = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    const cancelled = await app(true, shop, runtime, at).request(
      "https://siljang.example/api/kakao/skills/card",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Siljang-Skill-Key": skillKey },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "취소 확인",
            block: { id: "blk-card" },
            user: { id: shop.userKey, type: "botUserKey" },
          },
          action: { id: "synthetic-card", params: {}, clientExtra: { cardKey: card.cardKey, choice: "confirm" } },
        }),
      },
      testEnv(),
    );
    expect(cancelled.headers.get("Siljang-Outcome"), await cancelled.clone().text()).toBe("order_cancelled");
    const preview = await app(true, shop, runtime, at).request(
      `https://siljang.example/api/owner/orders/${remakeOrder.orderId}/refund-preview?cause=customer_cancel`,
      { headers },
      testEnv(),
    );
    expect(preview.status, await preview.clone().text()).toBe(200);
    expect(await preview.json()).toMatchObject({
      order: { orderId: shop.orderId },
      receivedAmount: 50000,
      basis: { remakeOrder: { orderId: remakeOrder.orderId } },
    });
    expect(
      (
        await db.db.query(
          "SELECT order_id FROM owner_tasks WHERE shop_id=$1 AND kind='refund_decision' AND closed_at IS NULL",
          [shop.shopId],
        )
      ).rows,
    ).toEqual([{ order_id: remakeOrder.orderId }]);
    expect(
      (await db.db.query("SELECT finished_at,personal_data_purged_at FROM orders WHERE id=$1", [shop.orderId])).rows,
    ).toEqual([{ finished_at: null, personal_data_purged_at: null }]);
  });

  it("개인정보 정리는 진행 중인 보상 결정을 건너뛰고 결정 시각부터 30일을 판정한다", async () => {
    const { id, baseRevision } = await compensationReport();
    let entered!: () => void;
    let release!: () => void;
    const enteredPromise = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const releasePromise = new Promise<void>((resolve) => {
      release = resolve;
    });
    const paused: DbConnector = (url) => {
      const conn = runtime(url);
      return {
        query: (sql, params) => conn.query(sql, params),
        transaction: (fn) =>
          conn.transaction((tx) =>
            fn({
              async query(sql, params) {
                if (sql.includes("INSERT INTO access_logs")) {
                  entered();
                  await releasePromise;
                }
                return tx.query(sql, params);
              },
            }),
          ),
        abort: () => conn.abort(),
        close: () => conn.close(),
      };
    };
    const result = decide(
      id,
      { baseRevision, problemKind: "other", compensation: "none" },
      undefined,
      app(true, shop, paused),
    );
    const scope = createShopScope(shop.shopId, { kind: "job", job: "purge" });
    const purge = (at: Date) => shopRequestDb(scope, db.db).transaction((tx) => purgeOrder(tx, shop.orderId, at));
    const cutoff = new Date(+NOW + 30 * 86400_000);
    try {
      await Promise.race([
        enteredPromise,
        result.then((res) => {
          throw new Error(`decision finished early: ${res.status}`);
        }),
      ]);
      expect(await purge(cutoff)).toBe(0);
    } finally {
      release();
    }
    expect((await result).status).toBe(200);
    expect(await purge(new Date(+cutoff - 1))).toBe(0);
    expect(await purge(cutoff)).toBe(1);
    await expectProblem(await decide(id, { baseRevision, problemKind: "other", compensation: "none" }), "not_found");
  });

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

  it("전환·두 재요청·상세 조회에서 주문자와 신고자를 접속기록에 남긴다", async () => {
    const version = await revision();
    const failing = app(true, shop, failingAccessInsert(runtime));
    await expectProblem(await post(version, undefined, { client: failing }), "internal");
    expect((await db.db.query("SELECT id FROM issue_reports WHERE shop_id=$1", [shop.shopId])).rowCount).toBe(0);
    expect((await db.db.query("SELECT id FROM owner_tasks WHERE shop_id=$1", [shop.shopId])).rowCount).toBe(0);
    expect(
      (await db.db.query("SELECT finished_at FROM orders WHERE id=$1", [shop.orderId])).rows[0]?.finished_at,
    ).toBeInstanceOf(Date);
    const key = newRequestKey();
    const description = "선물로 받은 케이크의 포장 안에 이물질이 있었어요";
    const created = await post(version, description, { key });
    expect(created.status).toBe(201);
    const { issueReport } = (await created.json()) as { issueReport: { issueReportId: string } };
    expect((await post(version)).status).toBe(200);
    expect((await post(version, description, { key })).status).toBe(201);
    await expectProblem(await post(version, undefined, { client: failing }), "internal");
    await expectProblem(await post(version, description, { client: failing, key }), "internal");
    const rows = (
      await db.db.query<{ action: string; subject_ids: string[] }>(
        "SELECT action,subject_ids FROM access_logs WHERE shop_id=$1 AND api_id='API-083' ORDER BY accessed_at",
        [shop.shopId],
      )
    ).rows;
    expect(rows).toHaveLength(3);
    expect(rows.map((row) => row.action)).toEqual(["change", "read", "read"]);
    for (const row of rows) expect(new Set(row.subject_ids)).toEqual(new Set([shop.customerId, guestId]));

    const detail = await get(issueReport.issueReportId);
    expect(detail.status).toBe(200);
    const body = await detail.json();
    expect(body).toMatchObject({ description });
    expect(JSON.stringify(body)).not.toContain(guestId);
    await expectProblem(await get(issueReport.issueReportId, failing), "internal");
    const detailLogs = (
      await db.db.query<{ action: string; subject_ids: string[] }>(
        "SELECT action,subject_ids FROM access_logs WHERE shop_id=$1 AND api_id='API-064'",
        [shop.shopId],
      )
    ).rows;
    expect(detailLogs).toHaveLength(1);
    expect(detailLogs[0]?.action).toBe("read");
    expect(new Set(detailLogs[0]?.subject_ids)).toEqual(new Set([shop.customerId, guestId]));
  });

  it("전환으로 열린 주문은 정리를 건너뛰고 보관 전환 뒤 신고 상세는 404다", async () => {
    const created = await post(await revision());
    expect(created.status).toBe(201);
    const id = ((await created.json()) as { issueReport: { issueReportId: string } }).issueReport.issueReportId;
    const scope = shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), db.db);
    const future = new Date(NOW.getTime() + 31 * 86_400_000);
    const purge = () => scope.transaction((tx) => purgeOrder(tx, shop.orderId, future));
    expect(await purge()).toBe(0);
    expect((await get(id)).status).toBe(200);
    await db.db.query("UPDATE orders SET finished_at=$2 WHERE id=$1", [shop.orderId, NOW]);
    expect(await purge()).toBe(1);
    expect(
      (await db.db.query("SELECT description FROM issue_details WHERE shop_id=$1", [shop.shopId])).rows[0]?.description,
    ).toBeTruthy();
    await expectProblem(await get(id), "not_found");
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
  it("같은 건을 동시에 전환하면 신고와 할 일을 하나씩만 만든다", async () => {
    const version = await revision();
    const results = await Promise.all([post(version), post(version)]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 201]);
    expect((await db.db.query("SELECT id FROM issue_reports WHERE shop_id=$1", [shop.shopId])).rowCount).toBe(1);
    expect((await db.db.query("SELECT id FROM owner_tasks WHERE shop_id=$1", [shop.shopId])).rowCount).toBe(1);
  });

  it("API-083 같은 키 처리 중 409, 서버 실패는 변경을 되돌리고 default 500", async () => {
    const current = await revision();
    const key = newRequestKey();
    const description = "합성 신고 설명";
    await claimRequestKey(
      db.db,
      { actor: { kind: "owner", id: shop.ownerId }, requestKey: key },
      "API-083",
      await requestHash(new Secret(TEST_HASH_KEY), "API-083", [handoffId], { baseRevision: current, description }),
    );
    await expectProblem(await post(current, description, { key }), "request_in_progress");
    // 사장님 전환 뒤 상세를 읽는 단계에서 실패하면 앞의 신고·할 일이 같은 트랜잭션으로 돌아간다.
    await db.db.query(`REVOKE EXECUTE ON FUNCTION public.read_owner_issue_report(uuid,uuid,uuid) FROM "${role}"`);
    try {
      await expectProblem(await post(current), "internal");
      expect((await db.db.query("SELECT id FROM issue_reports WHERE shop_id=$1", [shop.shopId])).rowCount).toBe(0);
      expect((await db.db.query("SELECT id FROM owner_tasks WHERE shop_id=$1", [shop.shopId])).rowCount).toBe(0);
    } finally {
      await db.db.query(`GRANT EXECUTE ON FUNCTION public.read_owner_issue_report(uuid,uuid,uuid) TO "${role}"`);
    }
  });

  it("열린 신고에 이어서 남기고 상세의 신고 사진은 서명 주소만 표시한다", async () => {
    const first = await post(await revision());
    expect(first.status).toBe(201);
    const firstReport = ((await first.json()) as { issueReport: { issueReportId: string } }).issueReport.issueReportId;
    const photoKey = `shops/${shop.shopId}/issue/${newUuid()}/1`;
    await db.db.query(
      `INSERT INTO issue_photos(shop_id,issue_details_id,position,storage_key,content_type,byte_size)
      SELECT shop_id,issue_details_id,1,$2,'image/png',4 FROM issue_reports WHERE id=$1`,
      [firstReport, photoKey],
    );
    const shown = await get(firstReport);
    expect(shown.status).toBe(200);
    const shownBody = (await shown.json()) as { photos: { url: string }[] };
    expectSchema("IssueReport", shownBody);
    const url = new URL(shownBody.photos[0]?.url ?? "");
    expect(url.searchParams.has("sig")).toBe(true);
    expect(JSON.stringify(shownBody)).not.toContain(photoKey);
    await expectProblem(await get(firstReport, app(true, shop, failingAccessInsert(runtime))), "internal");

    const fresh = newUuid();
    const message = newUuid();
    await db.db.transaction(async (tx) => {
      await tx.query("UPDATE handoffs SET status='closed_no_answer',closed_at=$2 WHERE id=$1", [handoffId, NOW]);
      await tx.query(
        `INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked)
          SELECT $2,shop_id,consultation_id,'inbound','customer','text',$2::uuid::text,'합성 두 번째 문의'
          FROM handoffs WHERE id=$1`,
        [handoffId, message],
      );
      await tx.query(
        `INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason,order_id,created_at)
         SELECT $2,shop_id,consultation_id,$4,reason,order_id,$3 FROM handoffs WHERE id=$1`,
        [handoffId, fresh, NOW, message],
      );
    });
    handoffId = fresh;
    const second = await post(await revision());
    expect(second.status, await second.clone().text()).toBe(201);
    expect(await second.json()).toMatchObject({ issueReport: { late: true } });
    const again = await get(firstReport);
    expect(await again.json()).toMatchObject({ followUps: [{ issueReportId: expect.any(String) }] });
  });
});
