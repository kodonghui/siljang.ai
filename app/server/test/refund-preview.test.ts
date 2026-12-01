import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { ApiError } from "../src/problem";
import { createShopScope } from "../src/shop-scope";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newUuid, testEnv } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, type ShopFixture } from "./support/shops";

const now = new Date("2026-11-24T00:00:00Z");
describeDb("환불 미리보기 API-049", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture;
  beforeAll(async () => {
    isolated = await isolatedTestDb();
  }, 30000);
  beforeEach(async () => {
    shop = await createShop(isolated.db, "합성 환불 가게");
  });
  afterAll(async () => {
    await isolated?.close();
  });
  const call = (id: string, query = "?cause=customer_cancel", authorized = true, failLog = false) =>
    createApp({
      connect: failLog ? failingAccessInsert(() => isolated.connect()) : () => isolated.connect(),
      scopes: {
        owner: async () => {
          if (!authorized) throw new ApiError("unauthenticated");
          return createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId });
        },
      },
      services: { now: () => now },
      logSink: () => {},
    }).request(
      `https://siljang.example/api/owner/orders/${id}/refund-preview${query}`,
      { headers: { "CF-Connecting-IP": "203.0.113.24" } },
      testEnv(),
    );
  it("결제 전 취소를 0원으로 반환하고 접속기록을 남긴다", async () => {
    const response = await call(shop.orderId),
      body = await response.json();
    expect(response.status).toBe(200);
    expectSchema("RefundPreview", body);
    expect(body).toMatchObject({ cause: "customer_cancel", receivedAmount: 0, calculatedAmount: 0 });
    expect((await isolated.db.query("SELECT api_id FROM access_logs WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
      { api_id: "API-049" },
    ]);
  });
  it("로그인이 없으면401이다", async () => {
    await expectProblem(await call(shop.orderId, undefined, false), "unauthenticated");
  });
  it("다른 가게 주문은404다", async () => {
    const other = await createShop(isolated.db, "다른 가게");
    await expectProblem(await call(other.orderId), "not_found");
  });
  it("사유가 없으면422다", async () => {
    await expectProblem(await call(shop.orderId, ""), "validation_failed");
  });
  it("접속기록이 실패하면 환불 내역을 반환하지 않고 500이다", async () => {
    await expectProblem(await call(shop.orderId, undefined, true, true), "internal");
  });
  it("초과 입금과 이전에 셈한 환불 뒤 추가 입금을 각각 계산한다", async () => {
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=now(),arrived_amount=36000,arrived_at=now() WHERE id=$1",
        [shop.paymentRequestId],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,now())",
        [newUuid(), shop.shopId, shop.orderId, shop.paymentRequestId],
      );
    });
    const query = `?cause=over_received&paymentRequestId=${shop.paymentRequestId}`;
    const first = await call(shop.orderId, query);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ receivedAmount: 36000, confirmedAmount: 35000, calculatedAmount: 1000 });
    await isolated.db.query(
      `INSERT INTO refunds(id,shop_id,order_id,cause,payment_request_id,event_key,decision,amount,calculated_amount,calc_basis)
      VALUES($1,$2,$3,'over_received',$4,$5,'partial',1000,1000,'{}')`,
      [
        newUuid(),
        shop.shopId,
        shop.orderId,
        shop.paymentRequestId,
        `refund:${shop.paymentRequestId}:over_received:36000`,
      ],
    );
    await isolated.db.query("UPDATE payment_requests SET arrived_amount=41000,arrived_at=now() WHERE id=$1", [
      shop.paymentRequestId,
    ]);
    const second = await call(shop.orderId, query);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ receivedAmount: 41000, refundedAmount: 1000, calculatedAmount: 5000 });
  });
  it("다른 가게 결제 안내를 참조하면 422다", async () => {
    const other = await createShop(isolated.db, "다른 가게");
    await expectProblem(
      await call(shop.orderId, `?cause=over_received&paymentRequestId=${other.paymentRequestId}`),
      "validation_failed",
    );
  });
  it("확인 요청 중 취소한 뒤 확인된 입금은 취소 환불에서 빠지지 않는다", async () => {
    await isolated.db.query(
      "UPDATE payment_requests SET amount=50000,status='closed',claimed_at=$2,closed_at=$2,close_reason='order_cancelled',arrived_amount=50000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    await isolated.db.query("UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=$2 WHERE id=$1", [
      shop.orderId,
      now,
    ]);
    const response = await call(shop.orderId);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ receivedAmount: 50000, calculatedAmount: 50000, minAmount: 50000 });
  });
  it("확인 요청 중 취소 후 첫 입금이 안내액을 넘어도 취소 환불에 전액 반영한다", async () => {
    await isolated.db.query(
      "UPDATE payment_requests SET amount=50000,status='closed',claimed_at=$2,closed_at=$2,close_reason='order_cancelled',arrived_amount=55000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    await isolated.db.query("UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=$2 WHERE id=$1", [
      shop.orderId,
      now,
    ]);
    const response = await call(shop.orderId);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ receivedAmount: 55000, calculatedAmount: 55000, minAmount: 55000 });
    await expectProblem(
      await call(shop.orderId, `?cause=paid_after_cancel&paymentRequestId=${shop.paymentRequestId}`),
      "validation_failed",
    );
  });
  it("취소 환불에 셈한 확인 요청 입금 이후 다시 들어온 돈은 별도 환불이다", async () => {
    await isolated.db.query(
      "UPDATE payment_requests SET amount=50000,status='closed',claimed_at=$2,closed_at=$2,close_reason='order_cancelled',arrived_amount=55000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    await isolated.db.query("UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=$2 WHERE id=$1", [
      shop.orderId,
      now,
    ]);
    await isolated.db.query(
      `INSERT INTO refunds(id,shop_id,order_id,cause,payment_request_id,cancelled_order_id,event_key,decision,amount,calculated_amount,calc_basis)
       VALUES($1,$2,$3,'customer_cancel',$4,$3,$5,'full',55000,55000,'{}')`,
      [newUuid(), shop.shopId, shop.orderId, shop.paymentRequestId, `refund:${shop.orderId}:customer_cancel`],
    );
    await isolated.db.query("UPDATE payment_requests SET arrived_amount=95000,arrived_at=$2 WHERE id=$1", [
      shop.paymentRequestId,
      now,
    ]);
    const cancel = await call(shop.orderId);
    expect(cancel.status).toBe(200);
    expect(await cancel.json()).toMatchObject({ calculatedAmount: 0, basis: { excludedAmount: 95000 } });
    const extra = await call(shop.orderId, `?cause=over_received&paymentRequestId=${shop.paymentRequestId}`);
    expect(extra.status).toBe(200);
    expect(await extra.json()).toMatchObject({ calculatedAmount: 40000 });
  });
  it.each(["order_cancelled", "superseded"])(
    "%s로 닫힌 첫 안내에 환불 결정 뒤 다시 들어온 입금은 새 초과 입금으로 계산한다",
    async (reason) => {
      await isolated.db.query(
        "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason=$3,arrived_amount=40000,arrived_at=$2 WHERE id=$1",
        [shop.paymentRequestId, now, reason],
      );
      if (reason === "order_cancelled")
        await isolated.db.query(
          "UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=$2 WHERE id=$1",
          [shop.orderId, now],
        );
      await isolated.db.query(
        `INSERT INTO refunds(id,shop_id,order_id,cause,payment_request_id,event_key,decision,amount,calculated_amount,calc_basis)
       VALUES($1,$2,$3,'paid_after_cancel',$4,$5,'full',40000,40000,'{}')`,
        [newUuid(), shop.shopId, shop.orderId, shop.paymentRequestId, `refund:${shop.paymentRequestId}:first`],
      );
      await isolated.db.query("UPDATE payment_requests SET arrived_amount=80000,arrived_at=$2 WHERE id=$1", [
        shop.paymentRequestId,
        now,
      ]);
      const response = await call(shop.orderId, `?cause=over_received&paymentRequestId=${shop.paymentRequestId}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        receivedAmount: 80000,
        refundedAmount: 40000,
        calculatedAmount: 40000,
      });
    },
  );
  it("다시 낸 안내로 닫힌 첫 안내라도 주문 취소 뒤 첫 입금은 취소 후 입금, 환불 뒤 재입금은 초과 입금이다", async () => {
    await isolated.db.query("UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=$2 WHERE id=$1", [
      shop.orderId,
      now,
    ]);
    await isolated.db.query(
      "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='superseded',arrived_amount=40000,arrived_at=$3 WHERE id=$1",
      [shop.paymentRequestId, now, new Date(now.getTime() + 60000)],
    );
    const after = `?cause=paid_after_cancel&paymentRequestId=${shop.paymentRequestId}`;
    const extra = `?cause=over_received&paymentRequestId=${shop.paymentRequestId}`;
    const first = await call(shop.orderId, after);
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ calculatedAmount: 40000 });
    await expectProblem(await call(shop.orderId, extra), "validation_failed");
    await isolated.db.query(
      `INSERT INTO refunds(id,shop_id,order_id,cause,payment_request_id,event_key,decision,amount,calculated_amount,calc_basis)
       VALUES($1,$2,$3,'paid_after_cancel',$4,$5,'full',40000,40000,'{}')`,
      [newUuid(), shop.shopId, shop.orderId, shop.paymentRequestId, `refund:${shop.paymentRequestId}:first`],
    );
    await isolated.db.query("UPDATE payment_requests SET arrived_amount=80000,arrived_at=$2 WHERE id=$1", [
      shop.paymentRequestId,
      new Date(now.getTime() + 120000),
    ]);
    const second = await call(shop.orderId, extra);
    expect(second.status).toBe(200);
    expect(await second.json()).toMatchObject({ calculatedAmount: 40000 });
  });
  it("다시 낸 안내로 닫힌 첫 안내의 취소 전 입금은 주문 취소 뒤에도 기존 초과 입금으로 계산한다", async () => {
    await isolated.db.query("UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=$2 WHERE id=$1", [
      shop.orderId,
      "2026-11-24T00:00:00.000900Z",
    ]);
    await isolated.db.query(
      "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='superseded',arrived_amount=40000,arrived_at=$3 WHERE id=$1",
      [shop.paymentRequestId, new Date(now.getTime() - 120000), "2026-11-24T00:00:00.000500Z"],
    );
    const extra = await call(shop.orderId, `?cause=over_received&paymentRequestId=${shop.paymentRequestId}`);
    expect(extra.status).toBe(200);
    expect(await extra.json()).toMatchObject({ calculatedAmount: 40000 });
    await expectProblem(
      await call(shop.orderId, `?cause=paid_after_cancel&paymentRequestId=${shop.paymentRequestId}`),
      "validation_failed",
    );
  });
  it("맞추는 중인 입금은 초과 입금 환불 미리보기로 처리하지 않는다", async () => {
    await isolated.db.query(
      "UPDATE payment_requests SET status='mismatch',mismatch_amount=10000,mismatch_at=$2,arrived_amount=10000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    await expectProblem(
      await call(shop.orderId, `?cause=over_received&paymentRequestId=${shop.paymentRequestId}`),
      "validation_failed",
    );
  });
  it("맞추는 중 취소된 주문의 첫 환불 전 재입금은 취소 환불에 넣고, 결정 뒤에는 새 입금만 돌려준다", async () => {
    await isolated.db.query(
      "UPDATE payment_requests SET status='closed',claimed_at=$2,mismatch_amount=30000,mismatch_at=$2,closed_at=$2,close_reason='order_cancelled',arrived_amount=50000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    await isolated.db.query(
      "UPDATE orders SET status='cancelled',cancel_kind='shop',cancel_reason='합성 가게 사정',cancelled_at=$2 WHERE id=$1",
      [shop.orderId, now],
    );
    const first = await call(shop.orderId, "?cause=shop_cancel");
    expect(first.status).toBe(200);
    expect(await first.json()).toMatchObject({ receivedAmount: 50000, calculatedAmount: 50000 });
    await isolated.db.query(
      `INSERT INTO refunds(id,shop_id,order_id,cause,payment_request_id,cancelled_order_id,event_key,decision,amount,calculated_amount,calc_basis)
       VALUES($1,$2,$3,'shop_cancel',$4,$3,$5,'full',50000,50000,'{}')`,
      [newUuid(), shop.shopId, shop.orderId, shop.paymentRequestId, `refund:${shop.orderId}:shop_cancel`],
    );
    await isolated.db.query("UPDATE payment_requests SET arrived_amount=70000,arrived_at=$2 WHERE id=$1", [
      shop.paymentRequestId,
      now,
    ]);
    const extra = await call(shop.orderId, `?cause=over_received&paymentRequestId=${shop.paymentRequestId}`);
    expect(extra.status).toBe(200);
    expect(await extra.json()).toMatchObject({ calculatedAmount: 20000 });
  });
  it("확인 요청 없이 취소 전에 맞추던 입금은 취소 후 입금으로 중복 계산하지 않는다", async () => {
    await isolated.db.query("UPDATE operating_rules SET cancellation_fee_krw=5000 WHERE id=$1", [
      shop.operatingRulesId,
    ]);
    await isolated.db.query(
      "UPDATE payment_requests SET status='closed',mismatch_amount=31000,mismatch_at=$2,closed_at=$2,close_reason='order_cancelled',arrived_amount=31000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    await isolated.db.query("UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=$2 WHERE id=$1", [
      shop.orderId,
      now,
    ]);
    const cancel = await call(shop.orderId);
    expect(cancel.status).toBe(200);
    expect(await cancel.json()).toMatchObject({ calculatedAmount: 26000 });
    await expectProblem(
      await call(shop.orderId, `?cause=paid_after_cancel&paymentRequestId=${shop.paymentRequestId}`),
      "validation_failed",
    );
  });
  it("SPEC-016 #3 맞추는 중 31000원은 가게 사정 취소에 전액 반영한다", async () => {
    await isolated.db.query(
      "UPDATE payment_requests SET status='mismatch',mismatch_amount=31000,mismatch_at=$2,arrived_amount=31000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    const response = await call(shop.orderId, "?cause=shop_cancel");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ receivedAmount: 31000, calculatedAmount: 31000 });
  });
  it("SPEC-016 #8 수수료가 바탕보다 커서 0원인 근거를 응답한다", async () => {
    await isolated.db.query("UPDATE operating_rules SET cancellation_fee_krw=5000 WHERE id=$1", [
      shop.operatingRulesId,
    ]);
    await isolated.db.query(
      "UPDATE payment_requests SET status='mismatch',mismatch_amount=3000,mismatch_at=$2,arrived_amount=3000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    const response = await call(shop.orderId);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      calculatedAmount: 0,
      basis: { receivedAmount: 3000, excludedAmount: 0, cancellationFeeKrw: 5000 },
    });
  });
  it.each([
    ["취소 직전 제작 시작", "2026-11-23T23:59:59Z", 0, 0],
    ["취소 직후 제작 시작", "2026-11-24T00:00:00.000900Z", 50000, null],
  ])("%s은 DB의 마이크로초 시간으로 환불 단계를 고른다", async (_label, startedAt, expected, expectedPct) => {
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at='2026-11-24T00:00:00.000500Z',pickup_at='2026-11-27T00:00:00Z',pickup_day='2026-11-27' WHERE id=$1",
        [shop.orderId],
      );
      await tx.query("UPDATE order_details SET pickup_at='2026-11-27T00:00:00Z' WHERE order_id=$1", [shop.orderId]);
      await tx.query(
        "UPDATE payment_requests SET status='closed',close_reason='order_cancelled',closed_at='2026-11-24T00:00:00.000500Z',mismatch_amount=50000,mismatch_at='2026-11-23T23:00:00Z',arrived_amount=50000,arrived_at='2026-11-23T23:00:00Z' WHERE id=$1",
        [shop.paymentRequestId],
      );
      await tx.query("INSERT INTO productions(shop_id,order_id,production_started_at) VALUES($1,$2,$3)", [
        shop.shopId,
        shop.orderId,
        startedAt,
      ]);
      await tx.query(
        "INSERT INTO refund_tiers(shop_id,operating_rules_id,hours_before_min,hours_before_max,refund_pct) VALUES($1,$2,0,72,0),($1,$2,72,NULL,50)",
        [shop.shopId, shop.operatingRulesId],
      );
    });
    const response = await call(shop.orderId);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ calculatedAmount: expected, basis: { tierRefundPct: expectedPct } });
  });
  it("여러 결제 안내의 합계가 1억 원을 넘으면 직접 처리 안내와 422다", async () => {
    const nextId = newUuid();
    await isolated.db.query(
      "UPDATE payment_requests SET amount=10000000,status='closed',closed_at=$2,close_reason='superseded',arrived_amount=100000000,arrived_at=$2 WHERE id=$1",
      [shop.paymentRequestId, now],
    );
    const boundary = await call(shop.orderId);
    expect(boundary.status).toBe(200);
    const boundaryBody = (await boundary.json()) as { receivedAmount: number };
    expect(boundaryBody.receivedAmount).toBe(100_000_000);
    expectSchema("RefundPreview", boundaryBody);
    await isolated.db.query(
      `INSERT INTO payment_requests(id,shop_id,order_id,kind,event_key,status,amount,payment_account_id,issued_at,due_at,due_cap_at,paid_at,arrived_amount,arrived_at)
      VALUES($1,$2,$3,'reissue',$4,'paid',10000000,$5,$6,$6::timestamptz+interval '1 hour',$6::timestamptz+interval '1 hour',$6,10000000,$6)`,
      [nextId, shop.shopId, shop.orderId, `pay:${nextId}:reissue`, shop.paymentAccountId, now],
    );
    await isolated.db.query(
      "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,10000000,$5)",
      [newUuid(), shop.shopId, shop.orderId, nextId, now],
    );
    const response = await call(shop.orderId);
    expect(response.status).toBe(422);
    const body = await response.json();
    expect(body).toMatchObject({
      code: "validation_failed",
      detail: "금액이 커서 자동 계산할 수 없어요. 직접 처리해 주세요",
      errors: [{ field: "/", code: "out_of_range" }],
    });
    expectSchema("Problem", body);
  });
  it("재제작만 취소해도 원래 주문 차액 입금의 초과 입금 사유는 유지된다", async () => {
    const paid = newUuid(),
      card = newUuid(),
      change = newUuid(),
      difference = newUuid(),
      remake = newUuid();
    const later = new Date(now.getTime() + 60000);
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_amount=35000,arrived_at=$2 WHERE id=$1",
        [shop.paymentRequestId, now],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
        [paid, shop.shopId, shop.orderId, shop.paymentRequestId, now],
      );
      await tx.query("UPDATE orders SET status='confirmed',confirmed_at=$2,confirmed_payment_id=$3 WHERE id=$1", [
        shop.orderId,
        now,
        paid,
      ]);
      await tx.query(
        `INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at)
        VALUES($1,$2,$3,$4,'synthetic_change_12345678','change_request',$5,1,'{}',$6,$6::timestamptz+interval '30 minutes')`,
        [card, shop.shopId, shop.consultationId, shop.customerId, shop.orderId, now],
      );
      await tx.query(
        `INSERT INTO change_requests(id,shop_id,order_id,card_id,base_version,changes,status,amount_delta,decided_at,closed_at)
        VALUES($1,$2,$3,$4,1,'{}','closed_no_difference',20000,$5,$5)`,
        [change, shop.shopId, shop.orderId, card, now],
      );
      await tx.query(
        `INSERT INTO payment_requests(id,shop_id,order_id,kind,change_request_id,event_key,status,amount,needs_amount_confirm,payment_account_id,issued_at,due_at,due_cap_at,closed_at,close_reason,mismatch_amount,mismatch_at,arrived_amount,arrived_at)
        VALUES($1,$2,$3,'difference',$4,$5,'closed',20000,true,$6,$7,$7::timestamptz+interval '1 hour',$7::timestamptz+interval '1 hour',$7,'change_closed',15000,$8,15000,$8)`,
        [difference, shop.shopId, shop.orderId, change, `pay:${change}:difference`, shop.paymentAccountId, now, later],
      );
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,version,price_list_id,operating_rules_id,pickup_at,pickup_day,amount,remake_of_order_id,cancelled_at,cancel_kind)
        SELECT $2,shop_id,'REMAKE1',customer_id,consultation_id,kind,'cancelled',1,price_list_id,operating_rules_id,pickup_at,pickup_day,0,id,$3,'customer' FROM orders WHERE id=$1`,
        [shop.orderId, remake, now],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount)
        SELECT shop_id,$2,1,'remake',price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,0 FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId, remake],
      );
    });
    for (const id of [shop.orderId, remake]) {
      const extra = await call(id, `?cause=over_received&paymentRequestId=${difference}`);
      expect(extra.status).toBe(200);
      expect(await extra.json()).toMatchObject({ calculatedAmount: 15000 });
      await expectProblem(
        await call(id, `?cause=paid_after_cancel&paymentRequestId=${difference}`),
        "validation_failed",
      );
    }
  });
  it.each(["change_closed", "expired", "order_cancelled"])(
    "%s 차액 안내에 입금된 뒤 주문이 취소돼도 기존 차액 환불을 볼 수 있다",
    async (closed) => {
      const paid = newUuid(),
        card = newUuid(),
        change = newUuid(),
        difference = newUuid();
      await isolated.db.transaction(async (tx) => {
        await tx.query(
          "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_amount=35000,arrived_at=$2 WHERE id=$1",
          [shop.paymentRequestId, now],
        );
        await tx.query(
          "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
          [paid, shop.shopId, shop.orderId, shop.paymentRequestId, now],
        );
        await tx.query(
          "UPDATE orders SET status='cancelled',confirmed_at=$2,confirmed_payment_id=$3,cancel_kind='shop',cancel_reason='합성 가게 사정',cancelled_at=$2 WHERE id=$1",
          [shop.orderId, now, paid],
        );
        await tx.query(
          `INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at)
        VALUES($1,$2,$3,$4,'synthetic_change_12345678','change_request',$5,1,'{}',$6,$6::timestamptz+interval '30 minutes')`,
          [card, shop.shopId, shop.consultationId, shop.customerId, shop.orderId, now],
        );
        await tx.query(
          `INSERT INTO change_requests(id,shop_id,order_id,card_id,base_version,changes,status,amount_delta,decided_at,closed_at)
        VALUES($1,$2,$3,$4,1,'{}',CASE WHEN $6='order_cancelled' THEN 'closed_by_cancel' ELSE 'closed_no_difference' END,20000,$5,$5)`,
          [change, shop.shopId, shop.orderId, card, now, closed],
        );
        await tx.query(
          `INSERT INTO payment_requests(id,shop_id,order_id,kind,change_request_id,event_key,status,amount,needs_amount_confirm,payment_account_id,issued_at,due_at,due_cap_at,closed_at,close_reason,expired_at,mismatch_amount,mismatch_at,arrived_amount,arrived_at)
        VALUES($1,$2,$3,'difference',$4,$5,CASE WHEN $8='expired' THEN 'expired' ELSE 'closed' END,20000,true,$6,$7,$7::timestamptz+interval '1 hour',$7::timestamptz+interval '1 hour',CASE WHEN $8='expired' THEN NULL ELSE $7 END,CASE WHEN $8='expired' THEN NULL ELSE $8 END,CASE WHEN $8='expired' THEN $7 ELSE NULL END,15000,$7,15000,$7)`,
          [
            difference,
            shop.shopId,
            shop.orderId,
            change,
            `pay:${change}:difference`,
            shop.paymentAccountId,
            now,
            closed,
          ],
        );
      });
      const response = await call(shop.orderId, `?cause=over_received&paymentRequestId=${difference}`);
      if (closed === "order_cancelled") {
        await expectProblem(response, "validation_failed");
        await expectProblem(
          await call(shop.orderId, `?cause=paid_after_cancel&paymentRequestId=${difference}`),
          "validation_failed",
        );
        const cancel = await call(shop.orderId, "?cause=shop_cancel");
        expect(cancel.status).toBe(200);
        expect(await cancel.json()).toMatchObject({ receivedAmount: 50000, calculatedAmount: 50000 });
        return;
      }
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ receivedAmount: 50000, calculatedAmount: 15000 });
      await expectProblem(
        await call(shop.orderId, `?cause=paid_after_cancel&paymentRequestId=${difference}`),
        "validation_failed",
      );
      await isolated.db.query(
        `INSERT INTO owner_tasks(id,shop_id,kind,event_key,order_id,payment_request_id,wait_status,wait_due_at,opened_at)
         VALUES($1,$2,'refund_decision',$3,$4,$5,'waiting',$6::timestamptz+interval '1 hour',$6)`,
        [newUuid(), shop.shopId, `task:refund:${difference}:over_received`, shop.orderId, difference, now],
      );
      await isolated.db.query("UPDATE payment_requests SET arrived_amount=16000,arrived_at=$2 WHERE id=$1", [
        difference,
        new Date(now.getTime() + 60000),
      ]);
      const again = await call(shop.orderId, `?cause=over_received&paymentRequestId=${difference}`);
      expect(again.status).toBe(200);
      expect(await again.json()).toMatchObject({ calculatedAmount: 16000 });
      await isolated.db.query("DELETE FROM owner_tasks WHERE shop_id=$1 AND payment_request_id=$2", [
        shop.shopId,
        difference,
      ]);
      await isolated.db.query("UPDATE payment_requests SET arrived_amount=15000 WHERE id=$1", [difference]);
      await expectProblem(
        await call(shop.orderId, `?cause=over_received&paymentRequestId=${difference}`),
        "validation_failed",
      );
      const afterCancel = await call(shop.orderId, `?cause=paid_after_cancel&paymentRequestId=${difference}`);
      expect(afterCancel.status).toBe(200);
      expect(await afterCancel.json()).toMatchObject({ calculatedAmount: 15000 });
      const cancel = await call(shop.orderId, "?cause=shop_cancel");
      expect(cancel.status).toBe(200);
      expect(await cancel.json()).toMatchObject({ calculatedAmount: 35000 });
    },
  );
  it("첫 결제 뒤 차액을 맞추는 중인 입금은 초과 입금으로 보지 않는다", async () => {
    const paid = newUuid(),
      card = newUuid(),
      change = newUuid(),
      difference = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_amount=35000,arrived_at=$2 WHERE id=$1",
        [shop.paymentRequestId, now],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
        [paid, shop.shopId, shop.orderId, shop.paymentRequestId, now],
      );
      await tx.query("UPDATE orders SET status='confirmed',confirmed_at=$2,confirmed_payment_id=$3 WHERE id=$1", [
        shop.orderId,
        now,
        paid,
      ]);
      await tx.query(
        `INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at)
        VALUES($1,$2,$3,$4,'synthetic_change_12345678','change_request',$5,1,'{}',$6,$6::timestamptz+interval '30 minutes')`,
        [card, shop.shopId, shop.consultationId, shop.customerId, shop.orderId, now],
      );
      await tx.query(
        `INSERT INTO change_requests(id,shop_id,order_id,card_id,base_version,changes,status,amount_delta,decided_at)
        VALUES($1,$2,$3,$4,1,'{}','awaiting_difference',20000,$5)`,
        [change, shop.shopId, shop.orderId, card, now],
      );
      await tx.query(
        `INSERT INTO payment_requests(id,shop_id,order_id,kind,change_request_id,event_key,status,amount,needs_amount_confirm,payment_account_id,issued_at,due_at,due_cap_at,mismatch_amount,mismatch_at,arrived_amount,arrived_at)
        VALUES($1,$2,$3,'difference',$4,$5,'mismatch',20000,true,$6,$7,$7::timestamptz+interval '1 hour',$7::timestamptz+interval '1 hour',10000,$7,10000,$7)`,
        [difference, shop.shopId, shop.orderId, change, `pay:${change}:difference`, shop.paymentAccountId, now],
      );
    });
    await expectProblem(
      await call(shop.orderId, `?cause=over_received&paymentRequestId=${difference}`),
      "validation_failed",
    );
  });
});
