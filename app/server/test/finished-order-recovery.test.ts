import { readFileSync } from "node:fs";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { RequestDb } from "../src/db";
import { cancelOverdueOrderInTransaction } from "../src/payment-overdue";
import { runPurge } from "../src/purge-runner";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { describeDb, newUuid, testDb } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { createTestRole, roleConnection } from "./support/purge-role";
import { createShop, type ShopFixture } from "./support/shops";
import { MemoryStore } from "./support/storage";

const DAY = 86_400_000;
// 실제 DB 시각보다 과거인 합성 종료/실행 시각.
const now = new Date(Date.now() - DAY);
const ago = (days: number) => new Date(+now - days * DAY);

describeDb("A22 주문 보존 시계 누락 복구", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>;
  let db: RequestDb;
  let purge: RequestDb;
  let app: RequestDb;
  let shop: ShopFixture;
  const purgeRole = `finish_purge_${newUuid().replaceAll("-", "")}`;
  const appRole = `finish_app_${newUuid().replaceAll("-", "")}`;
  beforeAll(async () => {
    isolated = await isolatedTestDb();
    db = isolated.db;
    await createTestRole(db, purgeRole, "purge");
    await createTestRole(db, appRole, "app");
    purge = roleConnection(isolated.connect(), purgeRole);
    app = roleConnection(isolated.connect(), appRole);
  }, 30_000);
  afterAll(async () => {
    await purge?.close();
    await app?.close();
    await isolated?.close();
    const admin = testDb();
    try {
      await admin.query(`DROP ROLE IF EXISTS "${purgeRole}", "${appRole}"`);
    } finally {
      await admin.close();
    }
  });
  beforeEach(async () => {
    shop = await createShop(db, "합성 보존 시계 가게");
  });
  const stored = async (f = shop) =>
    (
      await db.query("SELECT finished_at,updated_at,lock_version,personal_data_purged_at FROM orders WHERE id=$1", [
        f.orderId,
      ])
    ).rows[0];
  const finish = async (f = shop, id = f.orderId, connection = purge, at = now) =>
    (await connection.query("SELECT public.finish_settled_order($1,$2,$3) AS finished", [f.shopId, id, at])).rows[0]
      ?.finished;
  const sweep = (at = now, connection = purge) =>
    runPurge(connection, { now: at, storage: () => new MemoryStore(), log: () => {} });

  async function handoff(at = ago(40)) {
    const customer = newUuid(),
      consultation = newUuid(),
      message = newUuid(),
      id = newUuid();
    await db.transaction(async (tx) => {
      await tx.query("INSERT INTO customers(id,shop_id,kakao_channel_id,kakao_user_key) VALUES($1,$2,$3,$4)", [
        customer,
        shop.shopId,
        shop.channelId,
        newUuid(),
      ]);
      await tx.query("INSERT INTO consultations(id,shop_id,customer_id,status) VALUES($1,$2,$3,'awaiting_owner')", [
        consultation,
        shop.shopId,
        customer,
      ]);
      await tx.query(
        "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kakao_message_id) VALUES($1,$2,$3,'inbound','customer',$4)",
        [message, shop.shopId, consultation, newUuid()],
      );
      await tx.query(
        "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,order_id,reason,created_at) VALUES($1,$2,$3,$4,$5,'other_user',$6)",
        [id, shop.shopId, consultation, message, shop.orderId, at],
      );
      await tx.query(
        "INSERT INTO owner_tasks(shop_id,kind,event_key,handoff_id,wait_status,wait_due_at,opened_at) VALUES($1,'handoff',$2,$3,'waiting',$4,$4)",
        [shop.shopId, `task:handoff:${id}`, id, at],
      );
    });
    return id;
  }
  async function answer(id: string, at: Date) {
    await app.transaction(async (tx) => {
      await tx.query(
        "UPDATE handoffs SET status='answered',answered_at=$3,answer_text='합성 답변' WHERE shop_id=$1 AND id=$2",
        [shop.shopId, id, at],
      );
      await tx.query("SELECT public.close_answered_handoff_tasks($1,$2)", [shop.shopId, id]);
    });
  }
  async function reject(at = ago(39)) {
    await db.transaction(async (tx) => {
      await tx.query("DELETE FROM payment_requests WHERE order_id=$1", [shop.orderId]);
      await tx.query("UPDATE orders SET kind='custom',status='rejected',rejected_at=$2 WHERE id=$1", [
        shop.orderId,
        at,
      ]);
      await tx.query(
        "INSERT INTO owner_tasks(shop_id,kind,event_key,order_id,wait_status,wait_due_at,opened_at) VALUES($1,'custom_order',$2,$3,'waiting',$4,$4)",
        [shop.shopId, `task:custom_order:${shop.orderId}`, shop.orderId, at],
      );
      await tx.query("SELECT public.close_answered_custom_order_tasks($1,$2,$3)", [shop.shopId, shop.orderId, at]);
    });
  }
  async function cancel(at = ago(39), automatic = false) {
    await db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='expired',issued_at=$2::timestamptz-interval '1 day',delivered_at=$2::timestamptz-interval '1 day',due_at=$2,due_cap_at=$2,expired_at=$2 WHERE id=$1",
        [shop.paymentRequestId, at],
      );
      await tx.query("UPDATE orders SET status='payment_overdue' WHERE id=$1", [shop.orderId]);
      if (automatic) {
        await tx.query("UPDATE order_details SET pickup_at=$2 WHERE order_id=$1", [shop.orderId, at]);
        await tx.query(
          "UPDATE orders SET pickup_at=$2,pickup_day=($2::timestamptz AT TIME ZONE 'Asia/Seoul')::date WHERE id=$1",
          [shop.orderId, at],
        );
      }
    });
    const scope = createShopScope(
      shop.shopId,
      automatic ? { kind: "job", job: "payment_due" } : { kind: "owner", ownerId: shop.ownerId },
    );
    expect(
      await shopRequestDb(scope, app).transaction((tx) =>
        cancelOverdueOrderInTransaction(
          tx,
          shop.orderId,
          at,
          automatic
            ? undefined
            : { ownerId: shop.ownerId, input: { baseRevision: "1", decision: "cancel", confirm: [] } },
        ),
      ),
    ).toBe(true);
  }
  it("거절 뒤 다른 손님 건의 답 시각을 복구하고 그 시각부터 정확히 30일 뒤 삭제", async () => {
    const id = await handoff();
    await reject();
    const before = await stored();
    expect(before?.finished_at).toBeNull();
    await answer(id, ago(29));
    expect((await sweep()).failed).toBe(0);
    expect(await stored()).toEqual({ ...before, finished_at: ago(29) });
    expect(
      (
        await db.query(
          "SELECT count,detail->>'settled_done' AS recovered FROM ops_events WHERE kind='purge_run' AND detail->>'settled_done'='1'",
        )
      ).rows,
    ).toEqual([{ count: 0, recovered: "1" }]);
    expect(await finish()).toBe(false);
    const cutoff = new Date(+ago(29) + 30 * DAY);
    expect((await sweep(new Date(+cutoff - 1))).failed).toBe(0);
    expect((await stored())?.personal_data_purged_at).toBeNull();
    expect((await sweep(cutoff)).failed).toBe(0);
    expect((await stored())?.personal_data_purged_at).toEqual(cutoff);
    expect((await db.query("SELECT finished_at FROM kept_records WHERE order_id=$1", [shop.orderId])).rows).toEqual([
      { finished_at: ago(29) },
    ]);
  });
  it("7일 닫힘 뒤 다음 삭제 실행에서 실제 닫힘 시각을 복구", async () => {
    const id = await handoff();
    await reject();
    const closed = ago(33);
    expect(
      (
        await app.query("SELECT public.close_owner_wait_tasks($1,'handoff',$2,$3) AS allowed", [
          shop.shopId,
          id,
          closed,
        ])
      ).rows,
    ).toEqual([{ allowed: true }]);
    expect((await sweep()).failed).toBe(0);
    expect((await stored())?.finished_at).toEqual(closed);
    expect((await stored())?.personal_data_purged_at).toEqual(now);
  });
  it("닫히지 않은 건은 보류하고 결제 없어 취소 뒤 마지막 답 시각을 복구", async () => {
    const id = await handoff();
    await cancel();
    expect(await finish()).toBe(false);
    expect((await sweep()).failed).toBe(0);
    expect((await stored())?.finished_at).toBeNull();
    await answer(id, ago(10));
    expect((await sweep()).failed).toBe(0);
    expect((await stored())?.finished_at).toEqual(ago(10));
  });
  it("픽업 자동 취소에서도 다른 손님 건의 닫힘까지 기다린다", async () => {
    const id = await handoff();
    await cancel(ago(39), true);
    expect((await stored())?.finished_at).toBeNull();
    await answer(id, ago(10));
    expect(await finish()).toBe(true);
    expect((await stored())?.finished_at).toEqual(ago(10));
  });
  it("새 금액을 거절한 주문도 미기록 상태에서 마지막 업무 시각을 복구", async () => {
    const id = await handoff();
    const at = ago(39);
    await db.transaction(async (tx) => {
      await tx.query("UPDATE orders SET kind='custom',accepted_at=$2,accepted_version=version WHERE id=$1", [
        shop.orderId,
        ago(40),
      ]);
      await tx.query(
        "UPDATE payment_requests SET needs_amount_confirm=true,requested_amount=amount-1000,delivered_at=NULL,issued_at=$2::timestamptz-interval '1 day',due_at=$2,due_cap_at=$2,status='closed',close_reason='order_cancelled',closed_at=$2,amount_declined_at=$2 WHERE id=$1",
        [shop.paymentRequestId, at],
      );
    });
    expect(
      (
        await app.query("SELECT public.finish_declined_amount($1,$2,$3,$4) AS allowed", [
          shop.shopId,
          shop.orderId,
          shop.paymentRequestId,
          at,
        ])
      ).rows,
    ).toEqual([{ allowed: true }]);
    expect((await stored())?.finished_at).toBeNull();
    await answer(id, ago(10));
    expect(await finish()).toBe(true);
    expect((await stored())?.finished_at).toEqual(ago(10));
  });
  it("할 일이 빠져 있어도 열린 에스컬레이션 자체와 열린 결제 안내는 각각 보류한다", async () => {
    const id = await handoff();
    await reject();
    await db.query("DELETE FROM owner_tasks WHERE handoff_id=$1", [id]);
    expect(await finish()).toBe(false);
    await answer(id, ago(10));
    await db.query(
      "INSERT INTO payment_requests(id,shop_id,order_id,kind,event_key,status,amount,payment_account_id,issued_at,due_at,due_cap_at) VALUES($1,$2,$3,'first',$4,'open',35000,$5,$6,$7,$7)",
      [
        shop.paymentRequestId,
        shop.shopId,
        shop.orderId,
        `pay:${shop.orderId}:first`,
        shop.paymentAccountId,
        ago(20),
        ago(2),
      ],
    );
    expect(await finish()).toBe(false);
    await db.query(
      "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='order_cancelled' WHERE id=$1",
      [shop.paymentRequestId, ago(5)],
    );
    expect(await finish()).toBe(true);
    expect((await stored())?.finished_at).toEqual(ago(5));
  });
  it("답 없어 닫힌 미기록 주문은 다른 열린 일이 모두 닫힌 뒤에만 복구", async () => {
    const id = await handoff();
    await db.transaction(async (tx) => {
      await tx.query("DELETE FROM payment_requests WHERE order_id=$1", [shop.orderId]);
      await tx.query(
        "UPDATE orders SET kind='custom',status='cancelled',cancel_kind='no_answer',cancelled_at=$2 WHERE id=$1",
        [shop.orderId, ago(39)],
      );
    });
    expect(await finish()).toBe(false);
    await answer(id, ago(8));
    expect(await finish()).toBe(true);
    expect((await stored())?.finished_at).toEqual(ago(8));
  });
  it("결제 확인·입금 대조가 남은 취소 주문은 환불 업무가 없어도 보류", async () => {
    await db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='order_cancelled',arrived_amount=amount,arrived_at=$2 WHERE id=$1",
        [shop.paymentRequestId, ago(20)],
      );
      await tx.query("UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=$2 WHERE id=$1", [
        shop.orderId,
        ago(20),
      ]);
    });
    expect(await finish()).toBe(false);
    await db.query(
      "INSERT INTO refunds(shop_id,order_id,payment_request_id,cancelled_order_id,cause,event_key,decision,amount,calculated_amount,calc_basis,decided_at) VALUES($1,$2,$3,$2,'customer_cancel',$4,'none',0,0,'{}',$5)",
      [shop.shopId, shop.orderId, shop.paymentRequestId, `refund:${shop.orderId}:customer_cancel`, ago(12)],
    );
    expect(await finish()).toBe(true);
    expect((await stored())?.finished_at).toEqual(ago(12));
  });
  async function paid(status: "received" | "no_pickup" | "cancelled") {
    const paymentId = newUuid();
    await db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_at=$2,arrived_amount=amount WHERE id=$1",
        [shop.paymentRequestId, ago(25)],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) SELECT $1,shop_id,order_id,id,amount,$3 FROM payment_requests WHERE id=$2",
        [paymentId, shop.paymentRequestId, ago(25)],
      );
      await tx.query(
        "UPDATE orders SET status=$2,confirmed_at=$3,confirmed_payment_id=$4,cancelled_at=CASE WHEN $2='cancelled' THEN $5::timestamptz END,cancel_kind=CASE WHEN $2='cancelled' THEN 'customer' END WHERE id=$1",
        [shop.orderId, status, ago(25), paymentId, ago(20)],
      );
      if (status !== "cancelled")
        await tx.query(
          "INSERT INTO productions(shop_id,order_id,handed_over_at,handover_kind,no_pickup_at) VALUES($1,$2,CASE WHEN $3='received' THEN $4::timestamptz END,CASE WHEN $3='received' THEN 'pickup' END,CASE WHEN $3='no_pickup' THEN $4::timestamptz END)",
          [shop.shopId, shop.orderId, status, ago(20)],
        );
    });
  }
  it.each(["received", "no_pickup"] as const)("정상 결제의 %s는 제작 기록의 실제 시각부터 보존", async (status) => {
    await paid(status);
    expect(await finish()).toBe(true);
    expect((await stored())?.finished_at).toEqual(ago(20));
  });
  it("확인된 결제의 취소는 환불 결정과 실제 송금까지 기다린다", async () => {
    await paid("cancelled");
    expect(await finish()).toBe(false);
    const refundId = newUuid();
    await db.query(
      "INSERT INTO refunds(id,shop_id,order_id,cancelled_order_id,cause,event_key,decision,amount,calculated_amount,calc_basis,decided_at,method) VALUES($1,$2,$3,$3,'customer_cancel',$4,'full',35000,35000,'{}',$5,'bank_transfer')",
      [refundId, shop.shopId, shop.orderId, `refund:${shop.orderId}:customer_cancel`, ago(15)],
    );
    expect(await finish()).toBe(false);
    await db.query("UPDATE refunds SET sent_at=$2 WHERE id=$1", [refundId, ago(12)]);
    expect(await finish()).toBe(true);
    expect((await stored())?.finished_at).toEqual(ago(12));
  });
  it("열린 신고·변경·간접 할 일은 하나씩 모두 종료해야 한다", async () => {
    await paid("received");
    const issueCard = newUuid(),
      changeCard = newUuid(),
      details = newUuid(),
      issue = newUuid(),
      change = newUuid(),
      task = newUuid();
    await db.transaction(async (tx) => {
      for (const [id, kind] of [
        [issueCard, "issue_report"],
        [changeCard, "change_request"],
      ]) {
        await tx.query(
          "INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7,1,'{}',now()+interval '15 minutes')",
          [id, shop.shopId, shop.consultationId, shop.customerId, newUuid(), kind, shop.orderId],
        );
      }
      await tx.query(
        "INSERT INTO issue_details(id,shop_id,consultation_id,order_id,status,description) VALUES($1,$2,$3,$4,'reported','합성 신고')",
        [details, shop.shopId, shop.consultationId, shop.orderId],
      );
      await tx.query(
        "INSERT INTO issue_reports(id,shop_id,order_id,issue_details_id,card_id,late,reported_at) VALUES($1,$2,$3,$4,$5,false,$6)",
        [issue, shop.shopId, shop.orderId, details, issueCard, ago(19)],
      );
      await tx.query(
        "INSERT INTO change_requests(id,shop_id,order_id,card_id,base_version,changes,created_at) VALUES($1,$2,$3,$4,1,'{}',$5)",
        [change, shop.shopId, shop.orderId, changeCard, ago(19)],
      );
      await tx.query(
        "INSERT INTO owner_tasks(id,shop_id,kind,event_key,change_request_id,wait_status,wait_due_at,opened_at) VALUES($1,$2,'change_request',$3,$4,'waiting',$5,$5)",
        [task, shop.shopId, `task:change_request:${change}`, change, ago(19)],
      );
    });
    expect(await finish()).toBe(false);
    await db.query(
      "UPDATE issue_reports SET status='closed',compensation='none',problem_kind='other',decided_at=$2,closed_at=$2 WHERE id=$1",
      [issue, ago(15)],
    );
    expect(await finish()).toBe(false);
    await db.query("UPDATE change_requests SET status='rejected',decided_at=$2 WHERE id=$1", [change, ago(13)]);
    expect(await finish()).toBe(false);
    await db.query("UPDATE owner_tasks SET wait_status='answered',closed_at=$2 WHERE id=$1", [task, ago(12)]);
    expect(await finish()).toBe(true);
    expect((await stored())?.finished_at).toEqual(ago(12));
  });
  it("오래된 열린 주문이 후보 한 건의 배치를 차지하지 않는다", async () => {
    const blocker = await handoff();
    await reject();
    const other = shop;
    shop = await createShop(db, "복구할 다음 가게");
    const id = await handoff(ago(25));
    await reject(ago(24));
    await answer(id, ago(20));
    // 이전의 완료 후보는 이미 기록되어 있어 제외된다.
    const found = await purge.query("SELECT * FROM public.find_settled_orders($1,1,'{}')", [now]);
    expect(found.rows).toEqual([{ shop_id: shop.shopId, id: shop.orderId, due_at: ago(20) }]);
    expect(
      (await runPurge(purge, { now, storage: () => new MemoryStore(), log: () => {}, limits: { batch: 1, rounds: 1 } }))
        .failed,
    ).toBe(0);
    expect((await stored())?.finished_at).toEqual(ago(20));
    expect((await stored(other))?.finished_at).toBeNull();
    expect((await db.query("SELECT status FROM handoffs WHERE id=$1", [blocker])).rows).toEqual([{ status: "open" }]);
  });
  it("덧붙은 질문에만 연결된 열린 건·직접 할 일도 각각 보류", async () => {
    const id = await handoff();
    await reject();
    await db.transaction(async (tx) => {
      const message = newUuid();
      await tx.query("UPDATE handoffs SET order_id=NULL WHERE id=$1", [id]);
      await tx.query(
        "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kakao_message_id) SELECT $1,shop_id,consultation_id,'inbound','customer',$3 FROM handoffs WHERE id=$2",
        [message, id, newUuid()],
      );
      await tx.query(
        "INSERT INTO handoff_questions(shop_id,handoff_id,message_id,reason,order_id) VALUES($1,$2,$3,'other_user',$4)",
        [shop.shopId, id, message, shop.orderId],
      );
      await tx.query(
        "INSERT INTO owner_tasks(shop_id,kind,event_key,order_id,opened_at) VALUES($1,'payment_overdue',$2,$3,$4)",
        [shop.shopId, `task:payment_overdue:${shop.orderId}`, shop.orderId, ago(20)],
      );
    });
    expect(await finish()).toBe(false);
    await answer(id, ago(10));
    expect(await finish()).toBe(false);
    await db.query("UPDATE owner_tasks SET closed_at=$2 WHERE order_id=$1 AND kind='payment_overdue'", [
      shop.orderId,
      ago(5),
    ]);
    expect(await finish()).toBe(true);
    expect((await stored())?.finished_at).toEqual(ago(5));
  });
  it("재제작 주문이 먼저 끝나고 원래 주문은 마지막 재제작의 끝 시각을 사용", async () => {
    await paid("received");
    const id = newUuid();
    await db.transaction(async (tx) => {
      await tx.query(
        "INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,price_list_id,operating_rules_id,pickup_at,pickup_day,amount,confirmed_at,remake_of_order_id) SELECT $1,shop_id,'R'||substr(upper(replace($1::uuid::text,'-','')),1,7),customer_id,consultation_id,kind,'received',price_list_id,operating_rules_id,pickup_at,pickup_day,0,$3,id FROM orders WHERE id=$2",
        [id, shop.orderId, ago(10)],
      );
      await tx.query(
        "INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,amount) SELECT shop_id,$1,1,'remake',price_list_id,pickup_at,size_option_id,flavor_option_id,allergy_consent,allergy_consent_version,allergy_consent_at,0 FROM order_details WHERE order_id=$2",
        [id, shop.orderId],
      );
      await tx.query(
        "INSERT INTO productions(shop_id,order_id,handed_over_at,handover_kind) VALUES($1,$2,$3,'pickup')",
        [shop.shopId, id, ago(8)],
      );
    });
    expect(await finish()).toBe(false);
    expect((await sweep()).failed).toBe(0);
    expect((await db.query("SELECT finished_at FROM orders WHERE id=$1", [id])).rows).toEqual([
      { finished_at: ago(8) },
    ]);
    expect((await stored())?.finished_at).toEqual(ago(8));
  });
  it("가게 격리, 앱 역할의 함수·열 권한 없음, 기존 값 불변", async () => {
    const id = await handoff();
    await reject();
    await answer(id, ago(8));
    const other = await createShop(db, "다른 가게");
    expect(await finish(other, shop.orderId)).toBe(false);
    await expect(finish(shop, shop.orderId, app)).rejects.toMatchObject({ code: "42501" });
    await expect(app.query("SELECT * FROM public.find_settled_orders($1,10,'{}')", [now])).rejects.toMatchObject({
      code: "42501",
    });
    await expect(
      purge.query("SELECT public.settled_order_at($1,$2)", [shop.shopId, shop.orderId]),
    ).rejects.toMatchObject({ code: "42501" });
    await expect(
      purge.query("UPDATE orders SET finished_at=$2 WHERE id=$1", [shop.orderId, now]),
    ).rejects.toMatchObject({ code: "42501" });
    expect(await finish()).toBe(true);
    const before = await stored();
    expect(await finish()).toBe(false);
    expect(await stored()).toEqual(before);
  });
  it("주문 잠금이 있으면 기다리지 않고 건너뛰고 두 실행도 한 번만 기록", async () => {
    const id = await handoff();
    await reject();
    await answer(id, ago(8));
    const locker = isolated.connect(),
      second = roleConnection(isolated.connect(), purgeRole);
    try {
      await locker.transaction(async (tx) => {
        await tx.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [shop.orderId]);
        expect(await finish()).toBe(false);
      });
      expect((await Promise.all([finish(), finish(shop, shop.orderId, second)])).sort()).toEqual([false, true]);
      expect((await stored())?.finished_at).toEqual(ago(8));
      expect(await finish()).toBe(false);
    } finally {
      await second.close();
      await locker.close();
    }
  });
  it("닫힘 트랜잭션의 에스컬레이션·할 일 잠금은 기다리지 않고 다음 판정에서 복구한다", async () => {
    const id = await handoff();
    await reject();
    const locker = isolated.connect();
    try {
      await locker.transaction(async (tx) => {
        await tx.query("UPDATE handoffs SET status='answered',answered_at=$2,answer_text='합성 답변' WHERE id=$1", [
          id,
          ago(8),
        ]);
        await tx.query("SELECT public.close_answered_handoff_tasks($1,$2)", [shop.shopId, id]);
        expect(await finish()).toBe(false);
        // 역순으로 주문을 잡는 실제 업무도 복구 트랜잭션이 끝나면 계속할 수 있다.
        await tx.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [shop.orderId]);
      });
      expect(await finish()).toBe(true);
      expect((await stored())?.finished_at).toEqual(ago(8));
    } finally {
      await locker.close();
    }
  });
  it("복구 함수 권한이 없을 때 기존 30일 삭제를 계속", async () => {
    await db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='closed',closed_at=$2,close_reason='order_cancelled' WHERE id=$1",
        [shop.paymentRequestId, ago(31)],
      );
      await tx.query(
        "UPDATE orders SET status='cancelled',cancel_kind='no_payment',cancelled_at=$2,finished_at=$2 WHERE id=$1",
        [shop.orderId, ago(31)],
      );
    });
    const finder = "public.find_settled_orders(timestamptz,integer,uuid[])";
    await db.query(`REVOKE EXECUTE ON FUNCTION ${finder} FROM "${purgeRole}"`);
    try {
      expect((await sweep()).failed).toBe(1);
      expect((await stored())?.personal_data_purged_at).toEqual(now);
      expect(
        (
          await db.query(
            "SELECT count,detail->>'failed' AS deleted_failed,detail->>'settled_failed' AS settled_failed FROM ops_events WHERE kind='purge_run' AND detail->>'settled_failed'='1'",
          )
        ).rows,
      ).toEqual([{ count: 1, deleted_failed: "0", settled_failed: "1" }]);
    } finally {
      await db.query(`GRANT EXECUTE ON FUNCTION ${finder} TO "${purgeRole}"`);
    }
  });
});

describeDb("0073 전용 역할의 이행 권한", () => {
  it("기본 실행 권한이 있던 공개 역할과 앱 역할에서 회수하고 삭제 역할에만 자동 부여", async () => {
    const isolated = await isolatedTestDb({ lastMigration: 72 });
    const rollback = new Error("rollback roles");
    try {
      await expect(
        isolated.db.transaction(async (tx) => {
          await tx.query(`DO $$ DECLARE r text; BEGIN
          FOREACH r IN ARRAY ARRAY['anon','authenticated','service_role','siljang_runtime','siljang_purge'] LOOP
          IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname=r) THEN EXECUTE format('CREATE ROLE %I NOINHERIT',r); END IF;
          END LOOP; END $$;
          ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC,anon,authenticated,service_role,siljang_runtime,siljang_purge;`);
          await tx.query(
            readFileSync(new URL("../../../db/migrations/0073_finished_order_recovery.sql", import.meta.url), "utf8"),
          );
          for (const fn of [
            "public.settled_order_at(uuid,uuid)",
            "public.finish_settled_order(uuid,uuid,timestamptz)",
            "public.find_settled_orders(timestamptz,integer,uuid[])",
          ]) {
            for (const role of ["anon", "authenticated", "service_role", "siljang_runtime", "siljang_purge"]) {
              const allowed = role === "siljang_purge" && !fn.includes(".settled_order_at");
              expect(
                (await tx.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [role, fn])).rows,
              ).toEqual([{ allowed }]);
            }
            expect(
              (
                await tx.query(
                  "SELECT count(*)::int AS n FROM pg_proc p,LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a WHERE p.oid=$1::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE'",
                  [fn],
                )
              ).rows,
            ).toEqual([{ n: 0 }]);
          }
          expect(
            (
              await tx.query(
                "SELECT has_column_privilege('siljang_purge','orders','remake_of_order_id','SELECT') AS allowed,has_column_privilege('siljang_purge','orders','finished_at','UPDATE') AS direct",
              )
            ).rows,
          ).toEqual([{ allowed: true, direct: false }]);
          throw rollback;
        }),
      ).rejects.toBe(rollback);
    } finally {
      await isolated.close();
    }
  }, 30000);
});
