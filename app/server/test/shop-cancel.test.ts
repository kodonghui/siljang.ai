import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { prepareAmountCardForNotice } from "../src/amount-confirm";
import { createApp } from "../src/app";
import { pressConfirmCard, showConfirmCard } from "../src/confirm-card-store";
import { createPaymentRequestNotice } from "../src/customer-notice-store";
import { createDayBeforeNotice } from "../src/day-before-notice";
import { deferredKakaoMessages } from "../src/kakao-deferred";
import { expirePaymentInTransaction } from "../src/payment-overdue";
import { ApiError } from "../src/problem";
import { purgeOrder } from "../src/purge-order";
import { paymentRefundCause, readRefundPaymentFacts } from "../src/refund-ledger-store";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newRequestKey, newUuid, testDb, testEnv } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createTestRole, roleConnection } from "./support/purge-role";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

describeDb("TASK-124 / API-048 가게 사정 취소", () => {
  const role = `cancel124_${newUuid().replaceAll("-", "")}`;
  const purgeRole = `cancel124_purge_${newUuid().replaceAll("-", "")}`;
  const { fc } = singleKeyCrypto();
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, now: Date;
  const reason = "합성 취소 사유 010-0000-9999";
  const logs: string[] = [];
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    await createTestRole(isolated.db, role, "app");
    await createTestRole(isolated.db, purgeRole, "purge");
  }, 30000);
  afterAll(async () => {
    await isolated?.close();
    const db = testDb();
    try {
      await db.query(`DROP ROLE IF EXISTS "${role}", "${purgeRole}"`);
    } finally {
      await db.close();
    }
  });
  beforeEach(async () => {
    shop = await createShop(isolated.db, "합성 취소");
    await issueTestBookingLink(isolated.db, shop);
    await linkTestChannel(isolated.db, shop.channelId);
    now = new Date(Date.now() + 1000);
    logs.length = 0;
    await isolated.db.query(
      "INSERT INTO ledger_links(shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref) VALUES($1,$2,'합성 장부','{}',$3)",
      [shop.shopId, newUuid(), newUuid()],
    );
  });
  const connect = () => roleConnection(isolated.connect(), role);
  const scope = () => createShopScope(shop.shopId, { kind: "job", job: "owner_wait" });
  const scoped = (db = isolated.db) => shopRequestDb(scope(), db);
  const identity = () => ({ customerId: shop.customerId, consultationId: shop.consultationId });
  function call(
    path: string,
    body?: unknown,
    key = newRequestKey(),
    options: { login?: boolean; failLog?: boolean } = {},
  ) {
    return createApp({
      connect: options.failLog ? failingAccessInsert(connect) : connect,
      scopes: {
        owner: async () => {
          if (options.login === false) throw new ApiError("unauthenticated");
          return createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId });
        },
      },
      services: { now: () => now, fieldCrypto: fc },
      logSink: (line) => logs.push(line),
    }).request(
      `https://siljang.example/api/owner/${path}`,
      {
        method: body === undefined ? "GET" : "POST",
        headers: { "content-type": "application/json", "idempotency-key": key, "CF-Connecting-IP": "203.0.113.24" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      testEnv(),
    );
  }
  const cancel = (
    id = shop.orderId,
    body: unknown = { baseRevision: "1", reason },
    key = newRequestKey(),
    options = {},
  ) => call(`orders/${id}/shop-cancel`, body, key, options);
  async function result(r: Response) {
    expect(r.status, await r.clone().text()).toBe(200);
    const body = await r.json();
    expectSchema("ShopCancelResult", body);
    return body as {
      outcome: string;
      order: { revision: string; status: string; cancelReason: string };
      refundPreview: { calculatedAmount: number; order: { orderId: string } } | null;
    };
  }
  async function paid(amount = 50000, complete = true) {
    const id = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE quotes SET amount=$2 WHERE id=$1", [shop.quoteId, amount]);
      await tx.query("UPDATE order_details SET amount=$2 WHERE order_id=$1", [shop.orderId, amount]);
      await tx.query("UPDATE orders SET amount=$2 WHERE id=$1", [shop.orderId, amount]);
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,amount=$3,arrived_amount=$3,arrived_at=$2 WHERE id=$1",
        [shop.paymentRequestId, now, amount],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,$5,$6)",
        [id, shop.shopId, shop.orderId, shop.paymentRequestId, amount, now],
      );
      await tx.query("UPDATE orders SET status='confirmed',confirmed_payment_id=$2,confirmed_at=$3 WHERE id=$1", [
        shop.orderId,
        id,
        now,
      ]);
      await tx.query(
        "INSERT INTO productions(shop_id,order_id,production_started_at,completed_at) VALUES($1,$2,$3,$4)",
        [shop.shopId, shop.orderId, complete ? now : null, complete ? now : null],
      );
    });
  }
  async function hold(status: "held" | "fixed", payment = shop.paymentRequestId, nextDay = false) {
    await isolated.db.query(
      "INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day+$2::int FROM orders WHERE id=$1 ON CONFLICT DO NOTHING",
      [shop.orderId, nextDay ? 1 : 0],
    );
    await isolated.db.query(
      `INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status,fixed_at)
        SELECT shop_id,pickup_day+$4::int,id,$2::uuid,'hold:'||id::text||':'||$2::uuid::text,$3,$5 FROM orders WHERE id=$1`,
      [shop.orderId, payment, status, nextDay ? 1 : 0, status === "fixed" ? now : null],
    );
  }
  async function task(
    kind: string,
    paymentId: string | null = null,
    change: string | null = null,
    cause: string | null = null,
  ) {
    const id = newUuid();
    const wait = !["arrival_check", "payment_overdue"].includes(kind);
    await isolated.db.query(
      `INSERT INTO owner_tasks(id,shop_id,event_key,order_id,payment_request_id,change_request_id,kind,wait_status,wait_due_at,opened_at,detail)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,CASE WHEN $11::text IS NULL THEN NULL ELSE jsonb_build_object('cause',$11::text) END)`,
      [
        id,
        shop.shopId,
        `task:${kind}:${id}`,
        shop.orderId,
        paymentId,
        change,
        kind,
        wait ? "waiting" : null,
        wait ? new Date(+now + 3600000) : null,
        now,
        cause,
      ],
    );
    return id;
  }
  const incoming = (amount: number, rev = "2", payment = shop.paymentRequestId) =>
    call(`payment-requests/${payment}/reconciliation`, { baseRevision: rev, result: "arrived", arrivedAmount: amount });
  async function counts() {
    const row = (
      await isolated.db.query(
        `SELECT
      (SELECT count(*)::int FROM refunds WHERE shop_id=$1) AS refunds,
      (SELECT count(*)::int FROM notifications WHERE shop_id=$1 AND kind='cancelled') AS notices,
      (SELECT count(*)::int FROM owner_tasks WHERE shop_id=$1 AND kind='refund_decision' AND closed_at IS NULL) AS tasks,
      (SELECT count(*)::int FROM ledger_writes WHERE shop_id=$1 AND event_kind='cancelled') AS writes`,
        [shop.shopId],
      )
    ).rows[0];
    if (!row) throw new Error("합성 주문 집계 누락");
    return row;
  }
  it("SPEC-048 #1 확정·제작 완료 주문: 전액, 한 번만 안내·할 일·장부, 계산 공유", async () => {
    await paid();
    const key = newRequestKey();
    const first = await result(await cancel(shop.orderId, { baseRevision: "1", reason }, key));
    expect(first).toMatchObject({
      outcome: "done",
      order: { status: "cancelled", cancelReason: reason },
      refundPreview: { calculatedAmount: 50000 },
    });
    const preview = await call(`orders/${shop.orderId}/refund-preview?cause=shop_cancel`);
    expect(preview.status).toBe(200);
    expect(first.refundPreview).toEqual(await preview.json());
    expect(first.refundPreview).toMatchObject({ revision: first.order.revision });
    const tasks = await call("tasks?status=open");
    expect(tasks.status).toBe(200);
    expect(await tasks.json()).toMatchObject({
      items: [
        {
          kind: "refund_decision",
          refundTarget: { cause: "shop_cancel", paymentRequestId: null, changeRequestId: null },
        },
      ],
    });
    expect((await cancel(shop.orderId, { baseRevision: "1", reason }, key)).headers.get("idempotency-replayed")).toBe(
      "true",
    );
    expect((await result(await cancel())).outcome).toBe("unchanged");
    expect(await counts()).toEqual({ refunds: 0, notices: 1, tasks: 1, writes: 1 });
    expect(JSON.stringify(logs)).not.toContain(reason);
  });
  it("SPEC-048 #2 금액 불일치 31,000원 취소 및 입금 안내 연결", async () => {
    await isolated.db.query(
      "UPDATE payment_requests SET status='mismatch',mismatch_amount=31000,mismatch_at=$2,arrived_amount=31000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    const c = await result(await cancel());
    expect(c.refundPreview?.calculatedAmount).toBe(31000);
    expect(
      (
        await isolated.db.query(
          "SELECT payment_request_id,detail FROM owner_tasks WHERE shop_id=$1 AND kind='refund_decision'",
          [shop.shopId],
        )
      ).rows,
    ).toEqual([{ payment_request_id: shop.paymentRequestId, detail: { cause: "shop_cancel" } }]);
  });
  it("SPEC-048 #3 재제작 취소: 원래 주문 돈·장부, 재제작의 환불 결정 업무", async () => {
    await paid();
    const remake = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,version,price_list_id,operating_rules_id,pickup_at,pickup_day,amount,remake_of_order_id,confirmed_at)
        SELECT $2,shop_id,'REMAKE1',customer_id,consultation_id,kind,'confirmed',1,price_list_id,operating_rules_id,pickup_at,pickup_day,0,id,$3 FROM orders WHERE id=$1`,
        [shop.orderId, remake, now],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount)
        SELECT shop_id,$2,1,'remake',price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,0 FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId, remake],
      );
    });
    const c = await result(await cancel(remake));
    expect(c.refundPreview).toMatchObject({
      calculatedAmount: 50000,
      order: { orderId: shop.orderId },
      basis: { remakeOrder: { orderId: remake } },
    });
    expect((await isolated.db.query("SELECT order_id FROM ledger_rows WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { order_id: shop.orderId },
    ]);
    expect(
      (
        await isolated.db.query("SELECT order_id FROM owner_tasks WHERE shop_id=$1 AND kind='refund_decision'", [
          shop.shopId,
        ])
      ).rows,
    ).toEqual([{ order_id: remake }]);
  });
  it("계약 오류·접속기록 실패를 되돌림", async () => {
    await expectProblem(
      await cancel(shop.orderId, { baseRevision: "1", reason }, newRequestKey(), { login: false }),
      "unauthenticated",
    );
    await expectProblem(await cancel(newUuid()), "not_found");
    await expectProblem(await cancel(shop.orderId, { baseRevision: "2", reason }), "version_conflict");
    await expectProblem(await cancel(shop.orderId, { baseRevision: "1", reason: "" }), "validation_failed");
    await expectProblem(
      await cancel(shop.orderId, { baseRevision: "1", reason }, newRequestKey(), { failLog: true }),
      "internal",
    );
    expect(await counts()).toEqual({ refunds: 0, notices: 0, tasks: 0, writes: 0 });
    expect((await isolated.db.query("SELECT status FROM orders WHERE id=$1", [shop.orderId])).rows[0]).toEqual({
      status: "awaiting_payment",
    });
  });
  it.each(["received", "no_pickup", "rejected", "cancelled"] as const)("취소 불가 주문 상태: %s", async (status) => {
    if (status === "received" || status === "no_pickup") {
      await paid();
      await isolated.db.transaction(async (tx) => {
        await tx.query("UPDATE orders SET status=$2 WHERE id=$1", [shop.orderId, status]);
        if (status === "received")
          await tx.query("UPDATE productions SET handed_over_at=$2,handover_kind='pickup' WHERE order_id=$1", [
            shop.orderId,
            now,
          ]);
        else await tx.query("UPDATE productions SET no_pickup_at=$2 WHERE order_id=$1", [shop.orderId, now]);
      });
    } else if (status === "rejected")
      await isolated.db.query("UPDATE orders SET status='rejected',kind='custom',rejected_at=$2 WHERE id=$1", [
        shop.orderId,
        now,
      ]);
    else
      await isolated.db.query(
        "UPDATE orders SET status='cancelled',cancel_kind='no_payment',cancelled_at=$2 WHERE id=$1",
        [shop.orderId, now],
      );
    await expectProblem(await cancel(), status === "cancelled" ? "already_decided" : "invalid_state");
    expect(await counts()).toEqual({ refunds: 0, notices: 0, tasks: 0, writes: 0 });
  });
  it("취소 이전에 선점된 안내도 선점이 풀리면 폐기하고 취소 안내만 전할 대상으로 둔다", async () => {
    await paid();
    const leaseUntil = new Date(+now + 3000);
    const ids = [newUuid(), newUuid(), newUuid()];
    for (const [i, kind] of ["order_confirmed", "payment_mismatch", "completion_photo"].entries())
      await isolated.db.query(
        `INSERT INTO notifications(id,shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at,reply_claim_id,reply_claim_until)
        VALUES($1,$2,$3,$4,$5,$6,$7,'synthetic:v1','합성 이전 안내','deferred',$8,$9,$10)`,
        [
          ids[i],
          shop.shopId,
          `notice:${ids[i]}:${kind}`,
          shop.customerId,
          shop.consultationId,
          shop.orderId,
          kind,
          now,
          newUuid(),
          leaseUntil,
        ],
      );
    await result(await cancel());
    expect((await isolated.db.query("SELECT status FROM notifications WHERE id=ANY($1::uuid[])", [ids])).rows).toEqual(
      ids.map(() => ({ status: "deferred" })),
    );
    const displayed = await scoped().transaction((db) =>
      deferredKakaoMessages(db, shop.customerId, { now: new Date(+leaseUntil + 1), fields: () => fc }),
    );
    expect(displayed.some((m) => ids.includes(m.id))).toBe(false);
    expect((await isolated.db.query("SELECT status FROM notifications WHERE id=ANY($1::uuid[])", [ids])).rows).toEqual(
      ids.map(() => ({ status: "dropped" })),
    );
  });
  it("SPEC-015: 차액의 새 날 자리와 기존 확정 자리, 변경 업무를 함께 닫고 제작 행은 유지", async () => {
    await paid();
    await hold("fixed");
    const change = newUuid(),
      card = newUuid(),
      payment = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at)
        VALUES($1,$2,$3,$4,$5,'change_request',$6,1,'{}',$7,$7::timestamptz+interval '30 minutes')`,
        [card, shop.shopId, shop.consultationId, shop.customerId, newRequestKey(), shop.orderId, now],
      );
      await tx.query(
        `INSERT INTO change_requests(id,shop_id,order_id,card_id,base_version,changes,new_pickup_at,status,amount_delta,decided_at,created_at)
        SELECT $2,shop_id,id,$3,1,'{}',pickup_at+interval '1 day','awaiting_difference',5000,$4,$4 FROM orders WHERE id=$1`,
        [shop.orderId, change, card, now],
      );
      await tx.query(
        `INSERT INTO payment_requests(id,shop_id,order_id,kind,change_request_id,event_key,amount,needs_amount_confirm,payment_account_id,issued_at,due_at,due_cap_at)
        VALUES($1,$2,$3,'difference',$4,$5,5000,true,$6,$7,$7::timestamptz+interval '2 hours',$7::timestamptz+interval '2 hours')`,
        [payment, shop.shopId, shop.orderId, change, `pay:${change}:difference`, shop.paymentAccountId, now],
      );
    });
    await hold("held", payment, true);
    await task("change_request", null, change);
    const c = await result(await cancel());
    expect(c.refundPreview?.calculatedAmount).toBe(50000);
    expect(
      (
        await isolated.db.query("SELECT status,release_reason FROM slot_holds WHERE order_id=$1 ORDER BY day", [
          shop.orderId,
        ])
      ).rows,
    ).toEqual([
      { status: "released", release_reason: "order_cancelled" },
      { status: "released", release_reason: "order_cancelled" },
    ]);
    expect(
      (await isolated.db.query("SELECT status,lock_version FROM change_requests WHERE id=$1", [change])).rows[0],
    ).toEqual({ status: "closed_by_cancel", lock_version: 2 });
    expect(
      (await isolated.db.query("SELECT status,version,close_reason FROM payment_requests WHERE id=$1", [payment]))
        .rows[0],
    ).toEqual({ status: "closed", version: 2, close_reason: "order_cancelled" });
    expect(
      (await isolated.db.query("SELECT wait_status,closed_at FROM owner_tasks WHERE change_request_id=$1", [change]))
        .rows[0],
    ).toEqual({ wait_status: "answered", closed_at: now });
    expect(
      (await isolated.db.query("SELECT completed_at FROM productions WHERE order_id=$1", [shop.orderId])).rows[0],
    ).toEqual({ completed_at: now });
    expect(await scoped().transaction((db) => createDayBeforeNotice(db, shop.orderId, now))).toBe(false);
  });
  it("맞춤 요청, 열린 할 일, 결제 전 취소: 환불 없음", async () => {
    await isolated.db.transaction(async (tx) => {
      await tx.query("DELETE FROM payment_requests WHERE id=$1", [shop.paymentRequestId]);
      await tx.query("UPDATE orders SET kind='custom',status='requested' WHERE id=$1", [shop.orderId]);
    });
    await task("custom_order");
    expect((await result(await cancel())).refundPreview).toBeNull();
    expect(
      (await isolated.db.query("SELECT wait_status,closed_at FROM owner_tasks WHERE shop_id=$1", [shop.shopId])).rows,
    ).toEqual([{ wait_status: "answered", closed_at: now }]);
  });
  it.each(["claimed", "expired", "open", "voided", "rejected"] as const)(
    "SPEC-071: %s 취소 뒤 새 입금의 DB·TS 원인 정합",
    async (state) => {
      const old = new Date(+now - 1000);
      if (state !== "open")
        await isolated.db.query("UPDATE payment_requests SET claimed_at=$2 WHERE id=$1", [shop.paymentRequestId, old]);
      if (state === "claimed") {
        await isolated.db.query("UPDATE payment_requests SET status='claimed' WHERE id=$1", [shop.paymentRequestId]);
        await task("payment_claim", shop.paymentRequestId);
      }
      if (state === "expired") {
        await isolated.db.transaction(async (tx) => {
          await tx.query("UPDATE payment_requests SET status='expired',expired_at=$2 WHERE id=$1", [
            shop.paymentRequestId,
            old,
          ]);
          await tx.query("UPDATE orders SET status='payment_overdue' WHERE id=$1", [shop.orderId]);
        });
        await task("payment_overdue", shop.paymentRequestId);
      }
      if (state === "voided")
        await isolated.db.query(
          `INSERT INTO payments(shop_id,order_id,payment_request_id,amount,confirmed_at,voided_at,void_reason)
            VALUES($1,$2,$3,35000,$4,$5,'합성 확인 취소')`,
          [shop.shopId, shop.orderId, shop.paymentRequestId, old, now],
        );
      if (state === "rejected")
        await isolated.db.query("UPDATE payment_requests SET claim_rejected_at=$2 WHERE id=$1", [
          shop.paymentRequestId,
          old,
        ]);
      expect((await result(await cancel())).refundPreview).toBeNull();
      const claim = state === "claimed" || state === "expired";
      expect(
        (await isolated.db.query("SELECT kind FROM owner_tasks WHERE shop_id=$1 AND closed_at IS NULL", [shop.shopId]))
          .rows,
      ).toEqual(claim ? [{ kind: "arrival_check" }] : []);
      expect((await incoming(20000)).status).toBe(200);
      expect((await incoming(10000, "3")).status).toBe(200);
      const expected = claim ? "shop_cancel" : "paid_after_cancel";
      const facts = await scoped().transaction((db) => readRefundPaymentFacts(db, shop.orderId));
      expect(facts).toHaveLength(1);
      const fact = facts[0];
      if (!fact) throw new Error("합성 결제 안내 누락");
      expect(paymentRefundCause(fact)).toBe(expected);
      expect(facts[0]).toMatchObject({ arrived: 30000, open_causes: [expected] });
      const p = await call(
        `orders/${shop.orderId}/refund-preview?cause=${expected}&paymentRequestId=${shop.paymentRequestId}`,
      );
      expect(p.status).toBe(200);
      expect(await p.json()).toMatchObject({ calculatedAmount: 30000 });
    },
  );
  it("매칭된 취소 환불 뒤에는 더 들어온 몫만 새 업무로 계산", async () => {
    await isolated.db.query(
      "UPDATE payment_requests SET status='mismatch',mismatch_amount=31000,mismatch_at=$2,arrived_amount=31000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    const c = await result(await cancel());
    const d = await call(`orders/${shop.orderId}/refunds`, {
      baseRevision: c.order.revision,
      cause: "shop_cancel",
      decision: "full",
      amount: 31000,
    });
    expect(d.status, await d.clone().text()).toBe(201);
    expect((await incoming(20000)).status).toBe(200);
    const p = await call(
      `orders/${shop.orderId}/refund-preview?cause=over_received&paymentRequestId=${shop.paymentRequestId}`,
    );
    expect(p.status).toBe(200);
    expect(await p.json()).toMatchObject({ calculatedAmount: 20000 });
    expect((await counts()).tasks).toBe(1);
  });
  it("기존 별도 환불 업무와 계산값 0원 취소 업무 한 건을 보존", async () => {
    await isolated.db.query(
      "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='superseded',arrived_amount=35000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    await task("refund_decision", shop.paymentRequestId, null, "over_received");
    const c = await result(await cancel());
    expect(c.refundPreview?.calculatedAmount).toBe(0);
    expect((await counts()).tasks).toBe(2);
  });
  it("이미 받은 금액 전부를 별도 환불로 정했으면 새 결정 업무 없음", async () => {
    await isolated.db.query(
      "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='superseded',arrived_amount=35000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    await task("refund_decision", shop.paymentRequestId, null, "over_received");
    const d = await call(`orders/${shop.orderId}/refunds`, {
      baseRevision: "1",
      cause: "over_received",
      paymentRequestId: shop.paymentRequestId,
      decision: "full",
      amount: 35000,
    });
    expect(d.status, await d.clone().text()).toBe(201);
    expect(
      (await result(await cancel(shop.orderId, { baseRevision: "2", reason }))).refundPreview?.calculatedAmount,
    ).toBe(0);
    expect(await counts()).toEqual({ refunds: 1, notices: 1, tasks: 0, writes: 1 });
  });
  it("확정 결제의 더 들어온 돈은 기존 업무, 차액 확인 요청 입금은 취소 업무로 따로", async () => {
    await paid();
    expect((await incoming(10000, "1")).status).toBe(200);
    const change = newUuid(),
      card = newUuid(),
      payment = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at)
        VALUES($1,$2,$3,$4,$5,'change_request',$6,1,'{}',$7,$7::timestamptz+interval '30 minutes')`,
        [card, shop.shopId, shop.consultationId, shop.customerId, newRequestKey(), shop.orderId, now],
      );
      await tx.query(
        `INSERT INTO change_requests(id,shop_id,order_id,card_id,base_version,changes,status,amount_delta,decided_at,created_at)
        VALUES($1,$2,$3,$4,1,'{}','awaiting_difference',5000,$5,$5)`,
        [change, shop.shopId, shop.orderId, card, now],
      );
      await tx.query(
        `INSERT INTO payment_requests(id,shop_id,order_id,kind,change_request_id,event_key,status,amount,needs_amount_confirm,payment_account_id,issued_at,due_at,due_cap_at,amount_confirmed_at,delivered_at,claimed_at)
        VALUES($1,$2,$3,'difference',$4,$5,'claimed',5000,true,$6,$7,$7::timestamptz+interval '2 hours',$7::timestamptz+interval '2 hours',$7,$7,$7)`,
        [payment, shop.shopId, shop.orderId, change, `pay:${change}:difference`, shop.paymentAccountId, now],
      );
    });
    await task("payment_claim", payment);
    const c = await result(await cancel(shop.orderId, { baseRevision: "2", reason }));
    expect(c.refundPreview?.calculatedAmount).toBe(50000);
    expect((await incoming(5000, "2", payment)).status).toBe(200);
    const facts = await scoped().transaction((db) => readRefundPaymentFacts(db, shop.orderId));
    expect(facts.map((f) => [f.id, paymentRefundCause(f), f.open_causes]).sort()).toEqual(
      [
        [shop.paymentRequestId, "over_received", ["over_received"]],
        [payment, "shop_cancel", ["shop_cancel"]],
      ].sort(),
    );
    expect((await counts()).tasks).toBe(2);
    expect(await (await call(`orders/${shop.orderId}/refund-preview?cause=shop_cancel`)).json()).toMatchObject({
      calculatedAmount: 55000,
    });
  });
  it("같은 취소 업무가 미리 있으면 아무것도 쓰지 않고 거절", async () => {
    await task("refund_decision", null, null, "shop_cancel");
    await expectProblem(await cancel(), "invalid_state");
    expect(await counts()).toEqual({ refunds: 0, notices: 0, tasks: 1, writes: 0 });
  });
  it("취소 사유는 안내·장부·요청 키·할 일에 싣지 않고 정기 삭제가 권한 추가 없이 지움", async () => {
    await isolated.db.query(
      "INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text) VALUES($1,$2,'shop_cancel_compensation',99,'보상','가게 사정','합성 보상 조문')",
      [shop.shopId, shop.operatingRulesId],
    );
    await hold("held");
    await scoped().transaction((db) => createPaymentRequestNotice(db, shop.paymentRequestId, now));
    const key = newRequestKey();
    const c = await result(await cancel(shop.orderId, { baseRevision: "1", reason }, key));
    expect(c.refundPreview).toBeNull();
    expect(
      (
        await isolated.db.query("SELECT kind,status,body FROM notifications WHERE shop_id=$1 ORDER BY kind", [
          shop.shopId,
        ])
      ).rows,
    ).toMatchObject([
      { kind: "cancelled", status: "deferred", body: expect.stringContaining("합성 보상 조문") },
      { kind: "payment_request", status: "dropped" },
    ]);
    const data = await isolated.db.query(
      `SELECT to_jsonb(n) AS data FROM notifications n WHERE shop_id=$1 UNION ALL
      SELECT to_jsonb(w) FROM ledger_writes w WHERE shop_id=$1 UNION ALL
      SELECT to_jsonb(t) FROM owner_tasks t WHERE shop_id=$1 UNION ALL
      SELECT response_ref FROM request_keys WHERE actor_id=$2`,
      [shop.shopId, shop.ownerId],
    );
    expect(JSON.stringify(data.rows)).not.toContain(reason);
    expect(
      (
        await isolated.db.query("SELECT has_column_privilege($1,'orders','cancel_reason','UPDATE') AS allowed", [
          purgeRole,
        ])
      ).rows[0],
    ).toEqual({ allowed: false });
    expect(
      (await isolated.db.query("SELECT public.settled_order_at($1,$2) AS at", [shop.shopId, shop.orderId])).rows[0],
    ).toEqual({ at: now });
    await isolated.db.query("UPDATE orders SET finished_at=$2 WHERE id=$1", [shop.orderId, now]);
    now = new Date(+now + 31 * 86400000);
    const purge = roleConnection(isolated.connect(), purgeRole);
    try {
      const runPurge = () =>
        shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "purge" }), purge).transaction((db) =>
          purgeOrder(db, shop.orderId, now),
        );
      const [purged, replay] = await Promise.all([
        runPurge(),
        cancel(shop.orderId, { baseRevision: "1", reason }, key),
      ]);
      await expectProblem(replay, "not_found");
      expect(purged || (await runPurge())).toBe(1);
    } finally {
      await purge.close();
    }
    expect(
      (await isolated.db.query("SELECT cancel_reason,personal_data_purged_at FROM orders WHERE id=$1", [shop.orderId]))
        .rows[0],
    ).toMatchObject({ cancel_reason: null, personal_data_purged_at: expect.any(Date) });
    await expectProblem(await cancel(), "not_found");
  });
  it.each(["payment_claim", "cancel", "change_request"] as const)(
    "취소 전 %s 카드 그대로 보존, 누르면 명령 없음",
    async (kind) => {
      if (kind === "change_request") await paid(35000, false);
      const old = await showConfirmCard(scoped(), {
        ...identity(),
        kind,
        orderId: shop.orderId,
        now,
        ...(kind === "change_request" ? { proposedChanges: { lettering: "합성 변경" } } : {}),
      });
      const cards = () =>
        isolated.db.query("SELECT used_at,outcome,payload FROM confirm_cards WHERE shop_id=$1 ORDER BY id", [
          shop.shopId,
        ]);
      const before = await cards();
      await result(await cancel());
      expect((await cards()).rows).toEqual(before.rows);
      const execute = vi.fn();
      const answer = await pressConfirmCard(
        scoped(),
        { ...identity(), cardKey: old.cardKey, choice: "confirm", now },
        execute,
      );
      expect(answer.outcome).toBe("not_allowed_now");
      expect(execute).not.toHaveBeenCalled();
      expect((await cards()).rows).toEqual(before.rows);
    },
  );
  async function amountCard() {
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE orders SET kind='custom',accepted_at=$2,accepted_version=1 WHERE id=$1", [
        shop.orderId,
        now,
      ]);
      await tx.query(
        "UPDATE payment_requests SET requested_amount=25000,needs_amount_confirm=true,delivered_at=NULL,due_at=due_cap_at WHERE id=$1",
        [shop.paymentRequestId],
      );
    });
    await hold("held");
    const notice = await scoped().transaction((db) => createPaymentRequestNotice(db, shop.paymentRequestId, now));
    if (!notice) throw new Error("합성 새 금액 안내 없음");
    const card = await scoped().transaction((db) => prepareAmountCardForNotice(db, notice.id, shop.customerId, now));
    if (!card) throw new Error("합성 새 금액 카드 없음");
    return card.card_key;
  }
  it.each(["confirm", "decline"] as const)("옛 새 금액 카드 %s: 취소 뒤 변경 없음", async (choice) => {
    const key = await amountCard();
    await result(await cancel());
    const before = await isolated.db.query("SELECT used_at,outcome,payload FROM confirm_cards WHERE shop_id=$1", [
      shop.shopId,
    ]);
    const outcome = await pressConfirmCard(scoped(), { ...identity(), cardKey: key, choice, now });
    expect(outcome.outcome).toBe("not_allowed_now");
    expect(
      (await isolated.db.query("SELECT used_at,outcome,payload FROM confirm_cards WHERE shop_id=$1", [shop.shopId]))
        .rows,
    ).toEqual(before.rows);
    expect(
      (
        await isolated.db.query(
          "SELECT status,amount_confirmed_at,amount_declined_at FROM payment_requests WHERE id=$1",
          [shop.paymentRequestId],
        )
      ).rows,
    ).toEqual([{ status: "closed", amount_confirmed_at: null, amount_declined_at: null }]);
  });
  it("실제 결제 확인과 취소의 경합은 주문 revision으로 직렬화", async () => {
    await hold("held");
    const [cancelled, confirmed] = await Promise.all([
      cancel(),
      call(`payment-requests/${shop.paymentRequestId}/reconciliation`, { baseRevision: "1", result: "received" }),
    ]);
    if (confirmed.status === 200) {
      await expectProblem(cancelled, "version_conflict");
      const revision = String(
        (await isolated.db.query("SELECT lock_version FROM orders WHERE id=$1", [shop.orderId])).rows[0]?.lock_version,
      );
      expect(
        (await result(await cancel(shop.orderId, { baseRevision: revision, reason }))).refundPreview?.calculatedAmount,
      ).toBe(35000);
    } else {
      expect(confirmed.status, await confirmed.clone().text()).toBe(409);
      expect((await result(cancelled)).refundPreview).toBeNull();
    }
    expect((await isolated.db.query("SELECT status FROM orders WHERE id=$1", [shop.orderId])).rows[0]).toEqual({
      status: "cancelled",
    });
    expect((await counts()).notices).toBe(1);
  });
  it("실제 손님 입금 알리기와 취소의 경합: 먼저 요청됐을 때만 들어온 입금 대조", async () => {
    await hold("held");
    const card = await showConfirmCard(scoped(), { ...identity(), kind: "payment_claim", orderId: shop.orderId, now });
    const [cancelled, claim] = await Promise.all([
      cancel(),
      pressConfirmCard(scoped(), { ...identity(), cardKey: card.cardKey, choice: "confirm", now }),
    ]);
    await result(cancelled);
    expect(["not_allowed_now", "payment_claimed"]).toContain(claim.outcome);
    const tasks = (
      await isolated.db.query("SELECT kind FROM owner_tasks WHERE shop_id=$1 AND closed_at IS NULL", [shop.shopId])
    ).rows;
    expect(tasks).toEqual(claim.outcome === "payment_claimed" ? [{ kind: "arrival_check" }] : []);
  });
  it("새 금액 카드와 취소의 경합: 확인 또는 취소 이후 거절, 닫힌 결제 안내 유지", async () => {
    const key = await amountCard();
    const [cancelled, answer] = await Promise.all([
      cancel(),
      pressConfirmCard(scoped(), { ...identity(), cardKey: key, choice: "confirm", now }),
    ]);
    await result(cancelled);
    expect(["not_allowed_now", "amount_confirmed"]).toContain(answer.outcome);
    expect(
      (
        await isolated.db.query("SELECT status,amount_confirmed_at FROM payment_requests WHERE id=$1", [
          shop.paymentRequestId,
        ])
      ).rows,
    ).toEqual([{ status: "closed", amount_confirmed_at: answer.outcome === "amount_confirmed" ? now : null }]);
  });
  it("0078 제한 함수 권한과 삭제 전후 CHECK: 이전 버전의 기존 행을 유지하며 적용", async () => {
    const oldDb = await isolatedTestDb({ lastMigration: 77 });
    try {
      const former = await createShop(oldDb.db, "합성 이전 주문");
      await oldDb.db.query(
        "UPDATE orders SET status='cancelled',cancel_kind='shop',cancelled_at=$2,cancel_reason=$3 WHERE id=$1",
        [former.orderId, now, reason],
      );
      await oldDb.db.query(
        readFileSync(new URL("../../../db/migrations/0078_shop_cancel.sql", import.meta.url), "utf8"),
      );
      const state = await oldDb.db.query("SELECT cancel_reason FROM orders WHERE id=$1", [former.orderId]);
      expect(state.rows).toEqual([{ cancel_reason: reason }]);
      await expect(
        oldDb.db.query("UPDATE orders SET cancel_reason=NULL WHERE id=$1", [former.orderId]),
      ).rejects.toMatchObject({ code: "23514" });
      expect(
        (await oldDb.db.query("SELECT convalidated FROM pg_constraint WHERE conname='orders_shop_cancel_reason_chk'"))
          .rows,
      ).toEqual([{ convalidated: true }]);
    } finally {
      await oldDb.close();
    }
    const privileges = (
      await isolated.db.query(
        `SELECT has_function_privilege($1,'public.cancel_order_by_shop(uuid,uuid,integer,timestamptz,text,timestamptz)','EXECUTE') AS app,
        has_function_privilege($2,'public.cancel_order_by_shop(uuid,uuid,integer,timestamptz,text,timestamptz)','EXECUTE') AS purge,
        (SELECT proacl::text FROM pg_proc WHERE oid='public.cancel_order_by_shop(uuid,uuid,integer,timestamptz,text,timestamptz)'::regprocedure) AS acl`,
        [role, purgeRole],
      )
    ).rows[0];
    expect(privileges).toMatchObject({ app: true, purge: false });
    expect(privileges?.acl).not.toMatch(/[{,]=X/);
  });
  it("0078: 공개 역할에 설정했던 기본 실행 권한도 회수", async () => {
    const oldDb = await isolatedTestDb({ lastMigration: 77 });
    try {
      await oldDb.db
        .transaction(async (tx) => {
          await tx.query(`DO $$ DECLARE role_name text; BEGIN
          FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role','siljang_runtime','siljang_purge'] LOOP
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN EXECUTE format('CREATE ROLE %I',role_name); END IF;
          END LOOP;
        END $$;
        ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC,anon,authenticated,service_role,siljang_runtime,siljang_purge;`);
          await tx.query(readFileSync(new URL("../../../db/migrations/0078_shop_cancel.sql", import.meta.url), "utf8"));
          const fn = "public.cancel_order_by_shop(uuid,uuid,integer,timestamptz,text,timestamptz)";
          expect(
            (await tx.query("SELECT prosecdef,proconfig FROM pg_proc WHERE oid=$1::regprocedure", [fn])).rows,
          ).toEqual([{ prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"] }]);
          for (const role of ["anon", "authenticated", "service_role", "siljang_runtime", "siljang_purge"]) {
            expect(
              (
                await tx.query(
                  "SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed,has_function_privilege($1,'public.purge_shop_cancel_reason()','EXECUTE') AS trigger",
                  [role, fn],
                )
              ).rows,
            ).toEqual([{ allowed: role === "siljang_runtime", trigger: false }]);
          }
          throw new Error("rollback synthetic roles");
        })
        .catch((e) => {
          if (!(e instanceof Error) || e.message !== "rollback synthetic roles") throw e;
        });
    } finally {
      await oldDb.close();
    }
  });
  it("기한 실행기와 동시 취소, 요청 키가 다른 취소도 부수 효과 한 번", async () => {
    await hold("held");
    await isolated.db.query(
      "UPDATE payment_requests SET issued_at=$2::timestamptz-interval '2 hours',delivered_at=$2::timestamptz-interval '2 hours',due_at=$2::timestamptz-interval '1 hour',due_cap_at=$2::timestamptz-interval '1 hour' WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    const [a, b] = await Promise.all([
      cancel(),
      scoped().transaction((db) => expirePaymentInTransaction(db, shop.paymentRequestId, now)),
    ]);
    if (b) {
      await expectProblem(a, "version_conflict");
      const revision = String(
        (await isolated.db.query("SELECT lock_version FROM orders WHERE id=$1", [shop.orderId])).rows[0]?.lock_version,
      );
      await result(await cancel(shop.orderId, { baseRevision: revision, reason }));
    } else await result(a);
    const [c, d] = await Promise.all([cancel(), cancel()]);
    expect((await result(c)).outcome).toBe("unchanged");
    expect((await result(d)).outcome).toBe("unchanged");
    expect(await counts()).toEqual({ refunds: 0, notices: 1, tasks: 0, writes: 1 });
  });
});
