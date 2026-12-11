import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import type { RequestDb } from "../src/db";
import { runPurge } from "../src/purge-runner";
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
  async function cancel(at = ago(39)) {
    await db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='expired',issued_at=$2::timestamptz-interval '1 day',delivered_at=$2::timestamptz-interval '1 day',due_at=$2,due_cap_at=$2,expired_at=$2 WHERE id=$1",
        [shop.paymentRequestId, at],
      );
      await tx.query("UPDATE orders SET status='payment_overdue' WHERE id=$1", [shop.orderId]);
      expect(
        (
          await tx.query("SELECT public.cancel_unpaid_overdue_order($1,$2,$3) AS allowed", [
            shop.shopId,
            shop.orderId,
            at,
          ])
        ).rows,
      ).toEqual([{ allowed: true }]);
    });
  }
  it("거절 뒤 다른 손님 건의 답 시각을 복구하고 그 시각부터 정확히 30일 뒤 삭제", async () => {
    const id = await handoff();
    await reject();
    const before = await stored();
    expect(before?.finished_at).toBeNull();
    await answer(id, ago(29));
    expect((await sweep()).failed).toBe(0);
    expect(await stored()).toEqual({ ...before, finished_at: ago(29) });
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
      expect(await Promise.all([finish(), finish(shop, shop.orderId, second)])).toContain(true);
      expect((await stored())?.finished_at).toEqual(ago(8));
      expect(await finish()).toBe(false);
    } finally {
      await second.close();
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
    const failing: RequestDb = {
      query: (sql, params) => {
        if (sql.includes("find_settled_orders")) throw new Error("permission denied");
        return purge.query(sql, params);
      },
      transaction: purge.transaction.bind(purge),
      close: async () => {},
      abort: purge.abort.bind(purge),
    };
    expect((await sweep(now, failing)).failed).toBe(1);
    expect((await stored())?.personal_data_purged_at).toEqual(now);
  });
});
