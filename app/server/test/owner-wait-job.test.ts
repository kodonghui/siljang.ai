import { readFileSync } from "node:fs";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it } from "vitest";
import { eventKeys } from "../src/event-keys";
import { createHandoffTask } from "../src/handoff-task";
import { runDueJobs } from "../src/job-runner";
import { JOB_HANDLERS, ownerWaitJobHandler, runnableJobs } from "../src/jobs";
import { deferredKakaoBatch, markDeferredKakaoMessages } from "../src/kakao-deferred";
import { createOwnerWaitHandler } from "../src/owner-wait-job";
import { createShopScope, type ShopDb, shopRequestDb } from "../src/shop-scope";
import { describeDb, newUuid, testDb } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, issueTestBookingLink, type ShopFixture } from "./support/shops";

const EVENING = new Date("2026-11-17T11:30:00Z");
const LATE = new Date("2026-11-18T01:30:00Z");
const WEEK = new Date("2026-11-24T11:30:00Z");
const CUTOFF = new Date("2026-11-18T09:00:00Z");
const PICKUP = new Date("2026-11-20T06:00:00Z");
const before = (at: Date) => new Date(at.getTime() - 1);

describeDb("사장님 답 기다림(SPEC-024, A28)", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>;
  let shop: ShopFixture;
  const role = `wait075_${newUuid().replaceAll("-", "")}`;
  beforeAll(async () => {
    const admin = testDb();
    await admin
      .query(`CREATE ROLE "${role}" NOLOGIN NOINHERIT NOSUPERUSER NOCREATEROLE NOBYPASSRLS`)
      .finally(() => admin.close());
  });
  afterAll(async () => {
    const admin = testDb();
    await admin.query(`DROP ROLE IF EXISTS "${role}"`).finally(() => admin.close());
  });
  beforeEach(async () => {
    isolated = await isolatedTestDb();
    await isolated.db.query(
      readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
        ':"runtime_role"',
        `"${role}"`,
      ),
    );
    shop = await createShop(isolated.db, "합성 답 기다림 가게");
    await issueTestBookingLink(isolated.db, shop);
  }, 30000);
  afterEach(async () => {
    await isolated?.close();
  });

  const scope = () => shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "owner_wait" }), isolated.db);

  async function run(now: Date, idle = false, allClosures = false) {
    const connection = isolated.connect();
    const errors: unknown[] = [];
    await connection.query(`SET ROLE "${role}"`);
    const summary = await runDueJobs({
      db: connection,
      jobs: runnableJobs(
        undefined,
        allClosures
          ? {
              ...JOB_HANDLERS,
              owner_wait: ownerWaitJobHandler(["handoff", "custom_order", "change_request", "payment_claim"]),
            }
          : JOB_HANDLERS,
      ).filter((job) => job.name === "owner_wait" || (idle && job.name === "consultation_idle")),
      now,
      log: (level, fields) => {
        if (level === "warn" || level === "error") errors.push(fields);
      },
    }).finally(() => connection.close());
    expect(summary.jobs.owner_wait?.failed ?? 0, JSON.stringify(errors)).toBe(0);
  }

  async function setPickup(custom: boolean, requested = EVENING) {
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE order_details SET pickup_at=$2 WHERE order_id=$1 AND version=1", [shop.orderId, PICKUP]);
      await tx.query(
        `UPDATE orders SET kind=$4,status=$5,requested_at=$2,pickup_at=$3,pickup_day='2026-11-20' WHERE id=$1`,
        [shop.orderId, requested, PICKUP, custom ? "custom" : "standard", custom ? "requested" : "awaiting_payment"],
      );
    });
  }

  async function openHandoff() {
    const id = newUuid();
    await isolated.db.query(
      "UPDATE consultations SET status='awaiting_owner',last_customer_message_at=$2 WHERE id=$1",
      [shop.consultationId, EVENING],
    );
    await isolated.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason,created_at) VALUES($1,$2,$3,$4,'cannot_answer',$5)",
      [id, shop.shopId, shop.consultationId, shop.messageId, EVENING],
    );
    const task = await scope().transaction((tx) => createHandoffTask(tx, id, EVENING));
    return { id, task };
  }

  async function taskState(id: string) {
    return (
      await isolated.db.query(
        "SELECT wait_status,wait_due_at,late_notice_at,realerted_at,closed_at FROM owner_tasks WHERE id=$1",
        [id],
      )
    ).rows[0];
  }

  async function notices() {
    return (
      await isolated.db.query(
        "SELECT kind,body,status,created_at FROM notifications WHERE shop_id=$1 ORDER BY created_at",
        [shop.shopId],
      )
    ).rows;
  }

  async function alerts() {
    return (
      await isolated.db.query(
        "SELECT created_at FROM owner_alerts WHERE shop_id=$1 AND kind='task_realert' ORDER BY created_at",
        [shop.shopId],
      )
    ).rows;
  }

  it("제한 함수는 만료 전 건, 다른 가게의 건, 일반 할 일의 닫힘을 거부한다", async () => {
    const { id, task } = await openHandoff();
    const otherShop = await createShop(isolated.db, "합성 별도 가게");
    const roleDb = isolated.connect();
    try {
      await roleDb.query(`SET ROLE "${role}"`);
      expect(
        (
          await roleDb.query(
            `SELECT NOT EXISTS (
          SELECT FROM pg_proc p CROSS JOIN LATERAL aclexplode(coalesce(p.proacl, acldefault('f',p.proowner))) acl
          LEFT JOIN pg_roles r ON r.oid=acl.grantee
          WHERE p.oid='public.close_owner_wait_tasks(uuid,text,uuid,timestamptz)'::regprocedure
          AND (acl.grantee=0 OR r.rolname IN ('anon','authenticated','service_role'))
        ) AS restricted`,
          )
        ).rows,
      ).toEqual([{ restricted: true }]);
      await expect(roleDb.query("UPDATE owner_tasks SET closed_at=$2 WHERE id=$1", [task, WEEK])).rejects.toMatchObject(
        { code: "42501" },
      );
      await expect(
        roleDb.query("UPDATE handoffs SET status='closed_no_answer',closed_at=$2 WHERE id=$1", [id, before(WEEK)]),
      ).rejects.toMatchObject({ code: "42501" });
      const close = async (shopId: string, kind: string, subject: string, now: Date) =>
        (
          await roleDb.query("SELECT public.close_owner_wait_tasks($1,$2,$3,$4) AS closed", [
            shopId,
            kind,
            subject,
            now,
          ])
        ).rows[0]?.closed;
      expect(await close(shop.shopId, "handoff", id, before(WEEK))).toBe(false);
      expect(await close(otherShop.shopId, "handoff", id, WEEK)).toBe(false);
      expect(await close(shop.shopId, "license_on_hold", task, WEEK)).toBe(false);
      await isolated.db.query("UPDATE handoffs SET status='closed_no_answer',closed_at=$2 WHERE id=$1", [
        id,
        before(WEEK),
      ]);
      expect(await close(shop.shopId, "handoff", id, before(WEEK))).toBe(false);
      const farFuture = new Date("2099-01-01T00:00:00Z");
      await isolated.db.query("UPDATE handoffs SET closed_at=$2 WHERE id=$1", [id, farFuture]);
      expect(await close(shop.shopId, "handoff", id, farFuture)).toBe(false);
      expect(await taskState(task)).toMatchObject({ wait_status: "waiting", closed_at: null });
    } finally {
      await roleDb.close();
    }
  });

  it("기본 등록부는 에스컬레이션과 일반 결제 확인 상한을 마감에 닫는다", async () => {
    const { id, task } = await openHandoff();
    const jobs = runnableJobs().filter((job) => job.name === "owner_wait");
    await runDueJobs({ db: isolated.db, jobs, now: WEEK, log: () => {} });
    expect(await taskState(task)).toMatchObject({ wait_status: "closed_no_answer", closed_at: WEEK });
    expect((await isolated.db.query("SELECT status FROM handoffs WHERE id=$1", [id])).rows[0]?.status).toBe(
      "closed_no_answer",
    );
    expect(await notices()).toEqual([expect.objectContaining({ kind: "no_answer_closed" })]);
    expect(await alerts()).toEqual([]);
    expect(jobs[0]?.sources).toEqual(["owner_task_wait", "handoff_open", "payment_claim_cap"]);
  });

  it("기한이 지난 옛 인계 53건을 기본 실행기에서 한 번에 최대 50건씩 닫고 안내도 건마다 한 번만 남긴다", async () => {
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        `INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked,created_at)
         SELECT id,$1,$2,'inbound','customer','text',id::text,'합성 질문',$3
         FROM (SELECT gen_random_uuid() AS id FROM generate_series(1,53)) seeds`,
        [shop.shopId, shop.consultationId, EVENING],
      );
      await tx.query(
        `INSERT INTO handoffs(shop_id,consultation_id,source_message_id,reason,requested_day,created_at)
         SELECT $1,$2,id,'closed_day',DATE '2026-12-01'+row_number() OVER (ORDER BY id)::int,$3
         FROM messages WHERE shop_id=$1 AND body_masked='합성 질문' AND created_at=$3`,
        [shop.shopId, shop.consultationId, EVENING],
      );
      await tx.query(
        `INSERT INTO owner_tasks(shop_id,kind,event_key,handoff_id,wait_status,wait_due_at,opened_at)
         SELECT shop_id,'handoff','task:handoff:'||id::text,id,'waiting',$2,$3
         FROM handoffs WHERE shop_id=$1`,
        [shop.shopId, LATE, EVENING],
      );
    });
    const jobs = runnableJobs().filter((job) => job.name === "owner_wait");
    const runtime = isolated.connect();
    try {
      await runtime.query(`SET ROLE "${role}"`);
      const closed = async () =>
        (
          await isolated.db.query(
            "SELECT count(*)::int AS n FROM handoffs WHERE shop_id=$1 AND status='closed_no_answer'",
            [shop.shopId],
          )
        ).rows[0]?.n;
      for (const [index, count] of [50, 53, 53].entries()) {
        const result = await runDueJobs({
          db: runtime,
          jobs,
          now: new Date(WEEK.getTime() + index * 60000),
          log: () => {},
          clock: () => 0,
        });
        expect(result.jobs.owner_wait?.failed).toBe(0);
        expect(result.jobs.owner_wait?.done).toBe(index === 0 ? 50 : index === 1 ? 3 : 0);
        expect(await closed()).toBe(count);
        expect(await notices()).toHaveLength(count);
      }
      expect(
        (
          await isolated.db.query(
            "SELECT count(DISTINCT event_key)::int AS n FROM notifications WHERE shop_id=$1 AND kind='no_answer_closed'",
            [shop.shopId],
          )
        ).rows,
      ).toEqual([{ n: 53 }]);
      expect(await alerts()).toEqual([]);
    } finally {
      await runtime.close();
    }
  });

  it("기본 실행기에서 응답 경로가 없는 맞춤 주문은 마감 후에도 지연 안내를 유지한다", async () => {
    await setPickup(true);
    const task = newUuid();
    await isolated.db.query(
      "INSERT INTO owner_tasks(id,shop_id,kind,event_key,order_id,wait_status,wait_due_at,opened_at) VALUES($1,$2,'custom_order',$3,$4,'waiting',$5,$6)",
      [task, shop.shopId, eventKeys.task("custom_order", shop.orderId), shop.orderId, CUTOFF, EVENING],
    );
    await run(CUTOFF);
    expect(await taskState(task)).toMatchObject({ wait_status: "late", closed_at: null });
    expect((await isolated.db.query("SELECT status FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
      { status: "requested" },
    ]);
    expect(
      (await scope().transaction((tx) => deferredKakaoBatch(tx, shop.customerId, { now: CUTOFF }))).messages.map(
        (m) => m.text,
      ),
    ).toEqual([expect.stringContaining("사장님")]);
  });

  it("#1 답하는 시간을 다음 날에 이어 세고 설정 변경 전의 값을 사용한다", async () => {
    const { task } = await openHandoff();
    await isolated.db.query("UPDATE shops SET owner_wait_minutes=30 WHERE id=$1", [shop.shopId]);
    expect(await taskState(task)).toMatchObject({ wait_due_at: LATE });
    await run(before(LATE));
    expect(await notices()).toEqual([]);
    await run(LATE);
    expect(await notices()).toEqual([expect.objectContaining({ kind: "delay_notice", created_at: LATE })]);
  });

  it("#2와 #6 지연 안내와 다시 알림은 같은 시각에 한 번씩만 만들고 할 일은 열린 상태로 둔다", async () => {
    const { task } = await openHandoff();
    await Promise.all([run(LATE), run(LATE)]);
    await run(new Date(LATE.getTime() + 86_400_000));
    expect(await taskState(task)).toMatchObject({
      wait_status: "late",
      late_notice_at: LATE,
      realerted_at: LATE,
      closed_at: null,
    });
    expect(await notices()).toHaveLength(1);
    expect(await alerts()).toEqual([{ created_at: LATE }]);
  });

  it("이미 끝난 맞춤 주문 할 일이 한 묶음보다 많아도 다음 기다림의 안내를 만든다", async () => {
    const { task } = await openHandoff();
    await isolated.db.query(
      `INSERT INTO owner_tasks(shop_id,kind,event_key,order_id,wait_status,wait_due_at,opened_at)
       SELECT $1,'custom_order','task:custom_order:'||gen_random_uuid()::text,$2,'waiting',$3,$3
       FROM generate_series(1,51)`,
      [shop.shopId, shop.orderId, EVENING],
    );
    await run(LATE);
    expect(await taskState(task)).toMatchObject({ wait_status: "late" });
    expect(await notices()).toEqual([expect.objectContaining({ kind: "delay_notice" })]);
  });

  it("선물 받은 손님의 인계에서 파생된 신고에는 지연 안내와 다시 알림을 더하지 않는다", async () => {
    const reportAt = new Date("2026-11-21T11:30:00Z");
    const lateAt = new Date("2026-11-22T01:30:00Z");
    const recipient = newUuid(),
      consultation = newUuid(),
      message = newUuid(),
      handoff = newUuid();
    const details = newUuid(),
      report = newUuid(),
      reportTask = newUuid(),
      payment = newUuid();
    await setPickup(false);
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_at=$2,arrived_amount=amount WHERE id=$1",
        [shop.paymentRequestId, PICKUP],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
        [payment, shop.shopId, shop.orderId, shop.paymentRequestId, PICKUP],
      );
      await tx.query(
        "UPDATE orders SET status='received',confirmed_at=$2,confirmed_payment_id=$3,finished_at=$2 WHERE id=$1",
        [shop.orderId, PICKUP, payment],
      );
      await tx.query(
        "INSERT INTO productions(shop_id,order_id,handed_over_at,handover_kind) VALUES($1,$2,$3,'pickup')",
        [shop.shopId, shop.orderId, PICKUP],
      );
      await tx.query(
        "INSERT INTO customers(id,shop_id,kakao_channel_id,kakao_user_key) VALUES($1,$2,$3,$1::uuid::text)",
        [recipient, shop.shopId, shop.channelId],
      );
      await tx.query(
        "INSERT INTO consultations(id,shop_id,customer_id,status,opened_at,last_customer_message_at) VALUES($1,$2,$3,'awaiting_owner',$4,$4)",
        [consultation, shop.shopId, recipient, reportAt],
      );
      await tx.query(
        `INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked,trace_id,created_at)
         VALUES($1,$2,$3,'inbound','customer','text',$1::uuid::text,'선물 받은 케이크를 확인해 주세요','synthetic-wait',$4)`,
        [message, shop.shopId, consultation, reportAt],
      );
      await tx.query(
        "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,order_id,reason,created_at) VALUES($1,$2,$3,$4,$5,'other_user',$6)",
        [handoff, shop.shopId, consultation, message, shop.orderId, reportAt],
      );
      await tx.query(
        "INSERT INTO issue_details(id,shop_id,consultation_id,order_id,description,status) VALUES($1,$2,$3,$4,'합성 신고 내용','reported')",
        [details, shop.shopId, consultation, shop.orderId],
      );
      await tx.query(
        "INSERT INTO issue_reports(id,shop_id,order_id,issue_details_id,late,reported_by,handoff_id,reported_at) VALUES($1,$2,$3,$4,false,'owner_from_handoff',$5,$6)",
        [report, shop.shopId, shop.orderId, details, handoff, reportAt],
      );
      await tx.query(
        `INSERT INTO owner_tasks(id,shop_id,kind,event_key,issue_report_id,wait_status,wait_due_at,opened_at)
         VALUES($1,$2,'issue_report',$3,$4,'waiting',$5,$6)`,
        [reportTask, shop.shopId, eventKeys.task("issue_report", report), report, lateAt, reportAt],
      );
    });
    const handoffTask = await scope().transaction((tx) => createHandoffTask(tx, handoff, reportAt));

    await run(lateAt);
    expect(await taskState(reportTask)).toMatchObject({
      wait_status: "waiting",
      late_notice_at: null,
      realerted_at: null,
    });
    expect(await taskState(handoffTask)).toMatchObject({
      wait_status: "late",
      late_notice_at: lateAt,
      realerted_at: lateAt,
    });
    expect(
      (
        await isolated.db.query(
          "SELECT event_key,customer_id,consultation_id,order_id FROM notifications WHERE shop_id=$1 AND kind='delay_notice'",
          [shop.shopId],
        )
      ).rows,
    ).toEqual([
      {
        event_key: eventKeys.notice(handoffTask, "delay_notice"),
        customer_id: recipient,
        consultation_id: consultation,
        order_id: null,
      },
    ]);
    expect(
      (
        await isolated.db.query("SELECT owner_task_id FROM owner_alerts WHERE shop_id=$1 AND kind='task_realert'", [
          shop.shopId,
        ])
      ).rows,
    ).toEqual([{ owner_task_id: handoffTask }]);
  });

  it("앱 역할은 마감 전 맞춤 주문을 직접 취소할 수 없다", async () => {
    await setPickup(true);
    const roleDb = isolated.connect();
    try {
      await roleDb.query(`SET ROLE "${role}"`);
      await expect(
        roleDb.query(
          "UPDATE orders SET status='cancelled',cancel_kind='no_answer',cancelled_at=$2,finished_at=$2 WHERE id=$1",
          [shop.orderId, before(CUTOFF)],
        ),
      ).rejects.toMatchObject({ code: "42501" });
      const result = await roleDb.query("SELECT public.close_owner_wait_tasks($1,'custom_order',$2,$3) AS closed", [
        shop.shopId,
        shop.orderId,
        before(CUTOFF),
      ]);
      expect(result.rows).toEqual([{ closed: false }]);
      expect((await isolated.db.query("SELECT status FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
        { status: "requested" },
      ]);
    } finally {
      await roleDb.close();
    }
  });

  it("#3 픽업일의 현지 주문 마감에 맞춤 주문을 닫고 안내를 한 번 남긴다", async () => {
    await setPickup(true);
    const id = newUuid();
    await isolated.db.query(
      "INSERT INTO owner_tasks(id,shop_id,kind,event_key,order_id,wait_status,wait_due_at,opened_at) VALUES($1,$2,'custom_order',$3,$4,'waiting',$5,$6)",
      [id, shop.shopId, eventKeys.task("custom_order", shop.orderId), shop.orderId, PICKUP, EVENING],
    );
    await run(before(CUTOFF), false, true);
    expect(await notices()).toEqual([]);
    await run(CUTOFF, false, true);
    await run(PICKUP, false, true);
    expect(
      (await isolated.db.query("SELECT status,cancel_kind,accepted_at FROM orders WHERE id=$1", [shop.orderId]))
        .rows[0],
    ).toEqual({ status: "cancelled", cancel_kind: "no_answer", accepted_at: null });
    expect(await taskState(id)).toMatchObject({ wait_status: "closed_no_answer", closed_at: CUTOFF });
    expect(await notices()).toEqual([expect.objectContaining({ kind: "no_answer_closed", status: "deferred" })]);
    expect(await alerts()).toEqual([]);
    expect(
      (await isolated.db.query("SELECT count(*)::int AS n FROM slot_holds WHERE order_id=$1", [shop.orderId])).rows,
    ).toEqual([{ n: 0 }]);
  });

  it("주문 마감 이후 남긴 요청은 픽업 시각에 닫는다", async () => {
    const requested = new Date(CUTOFF.getTime() + 60000);
    await setPickup(true, requested);
    await run(before(PICKUP), false, true);
    expect(await notices()).toEqual([]);
    await run(PICKUP, false, true);
    expect(await notices()).toEqual([expect.objectContaining({ kind: "no_answer_closed", created_at: PICKUP })]);
  });

  it.each([false, true])("변경 마감: 후속 경로 활성화=%s, 원래 자리와 금액 보존", async (allClosures) => {
    await setPickup(false);
    const deadline = new Date(PICKUP.getTime() - 48 * 3600000);
    const change = newUuid(),
      card = newUuid(),
      task = newUuid(),
      paid = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_at=$2,arrived_amount=amount WHERE id=$1",
        [shop.paymentRequestId, EVENING],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
        [paid, shop.shopId, shop.orderId, shop.paymentRequestId, EVENING],
      );
      await tx.query("UPDATE orders SET status='confirmed',confirmed_at=$2,confirmed_payment_id=$3 WHERE id=$1", [
        shop.orderId,
        EVENING,
        paid,
      ]);
      await tx.query("INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day FROM orders WHERE id=$1", [
        shop.orderId,
      ]);
      await tx.query(
        `INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status,fixed_at)
         SELECT shop_id,pickup_day,id,$2,$3,'fixed',$4 FROM orders WHERE id=$1`,
        [shop.orderId, shop.paymentRequestId, eventKeys.hold(shop.orderId, shop.paymentRequestId), EVENING],
      );
      await tx.query(
        "INSERT INTO confirm_cards(id,shop_id,consultation_id,customer_id,card_key,kind,order_id,order_version,payload,created_at,expires_at) VALUES($1,$2,$3,$4,$5,'change_request',$6,1,'{}',$7,$8)",
        [
          card,
          shop.shopId,
          shop.consultationId,
          shop.customerId,
          `ck_${card}`,
          shop.orderId,
          EVENING,
          new Date(EVENING.getTime() + 1800000),
        ],
      );
      await tx.query(
        "INSERT INTO change_requests(id,shop_id,order_id,card_id,base_version,changes) VALUES($1,$2,$3,$4,1,'{}')",
        [change, shop.shopId, shop.orderId, card],
      );
      await tx.query("UPDATE change_requests SET created_at=$2 WHERE id=$1", [change, EVENING]);
      await tx.query(
        "INSERT INTO owner_tasks(id,shop_id,kind,event_key,change_request_id,wait_status,wait_due_at,opened_at) VALUES($1,$2,'change_request',$3,$4,'waiting',$5,$6)",
        [task, shop.shopId, eventKeys.task("change_request", change), change, deadline, EVENING],
      );
    });
    const slots = () => isolated.db.query("SELECT * FROM slot_holds WHERE order_id=$1", [shop.orderId]);
    const originalSlots = (await slots()).rows;
    expect(originalSlots).toHaveLength(1);
    await run(before(deadline), false, allClosures);
    expect(await notices()).toEqual([]);
    await run(deadline, false, allClosures);
    await run(new Date(deadline.getTime() + 60000), false, allClosures);
    expect((await slots()).rows).toEqual(originalSlots);
    expect(
      (await isolated.db.query("SELECT status,amount,pickup_at FROM orders WHERE id=$1", [shop.orderId])).rows[0],
    ).toEqual({ status: "confirmed", amount: 35000, pickup_at: PICKUP });
    expect(
      (await isolated.db.query("SELECT status,closed_at,decided_at FROM change_requests WHERE id=$1", [change]))
        .rows[0],
    ).toEqual({
      status: allClosures ? "closed_no_answer" : "requested",
      closed_at: allClosures ? deadline : null,
      decided_at: null,
    });
    expect(await taskState(task)).toMatchObject({ wait_status: allClosures ? "closed_no_answer" : "late" });
    expect(await notices()).toEqual([
      expect.objectContaining({ kind: allClosures ? "no_answer_closed" : "delay_notice" }),
    ]);
    expect(await alerts()).toHaveLength(allClosures ? 0 : 1);
    if (!allClosures)
      expect(
        (await scope().transaction((tx) => deferredKakaoBatch(tx, shop.customerId, { now: deadline }))).messages,
      ).toHaveLength(1);
  });

  it("#4 7일째 에스컬레이션을 닫고 문의 끊김 이후에 닫힘 안내만 전한다", async () => {
    const { id, task } = await openHandoff();
    await isolated.db.query(
      "UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=$2,finished_at=$2 WHERE id=$1",
      [shop.orderId, EVENING],
    );
    await isolated.db.query("UPDATE payment_requests SET status='expired',expired_at=$2 WHERE id=$1", [
      shop.paymentRequestId,
      EVENING,
    ]);
    await run(before(WEEK));
    expect(await taskState(task)).toMatchObject({ wait_status: "late" });
    await run(WEEK, true);
    await run(new Date(WEEK.getTime() + 60000), true);
    expect((await isolated.db.query("SELECT status,closed_at FROM handoffs WHERE id=$1", [id])).rows[0]).toEqual({
      status: "closed_no_answer",
      closed_at: WEEK,
    });
    expect(await taskState(task)).toMatchObject({ wait_status: "closed_no_answer", closed_at: WEEK });
    expect(await notices()).toContainEqual(expect.objectContaining({ kind: "no_answer_closed" }));
    const messages = await scope().transaction(async (tx) => {
      const batch = await deferredKakaoBatch(tx, shop.customerId, { now: WEEK });
      await markDeferredKakaoMessages(tx, shop.customerId, batch.messages, WEEK);
      return batch.messages;
    });
    expect(messages.map((message) => message.text)).toEqual([expect.stringContaining("다시 물어봐")]);
    expect(
      (await scope().transaction((tx) => deferredKakaoBatch(tx, shop.customerId, { now: WEEK }))).messages,
    ).toEqual([]);
    expect(
      (await isolated.db.query("SELECT status FROM consultations WHERE id=$1", [shop.consultationId])).rows[0]?.status,
    ).toBe("ended");
  });

  async function openPaymentClaim() {
    await isolated.db.query(
      "UPDATE payment_requests SET status='claimed',issued_at=$2,delivered_at=$3,claimed_at=$3,due_at=$4,due_cap_at=$5 WHERE id=$1",
      [shop.paymentRequestId, new Date(EVENING.getTime() - 60000), EVENING, LATE, CUTOFF],
    );
    await isolated.db.query(
      "INSERT INTO calendar_days(shop_id,day) SELECT shop_id,pickup_day FROM orders WHERE id=$1",
      [shop.orderId],
    );
    await isolated.db.query(
      `INSERT INTO slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status)
       SELECT shop_id,pickup_day,id,$2,$3,'held' FROM orders WHERE id=$1`,
      [shop.orderId, shop.paymentRequestId, eventKeys.hold(shop.orderId, shop.paymentRequestId)],
    );
    const task = newUuid();
    await isolated.db.query(
      "INSERT INTO owner_tasks(id,shop_id,kind,event_key,payment_request_id,wait_status,wait_due_at,opened_at) VALUES($1,$2,'payment_claim',$3,$4,'waiting',$5,$6)",
      [task, shop.shopId, eventKeys.task("payment_claim", shop.paymentRequestId), shop.paymentRequestId, LATE, EVENING],
    );
    return task;
  }

  it("기한이 지난 주문의 결제 확인 요청도 지연 안내와 재알림을 받는다", async () => {
    const task = await openPaymentClaim();
    await isolated.db.query("UPDATE orders SET status='payment_overdue' WHERE id=$1", [shop.orderId]);
    await run(LATE);
    expect(await taskState(task)).toMatchObject({ wait_status: "late" });
    expect(await notices()).toEqual([expect.objectContaining({ kind: "delay_notice" })]);
    expect(await alerts()).toHaveLength(1);
  });

  it("주문 잠금을 얻기 전에 확인 요청이 처리되면 예전 상태로 지연 안내를 남기지 않는다", async () => {
    const task = await openPaymentClaim();
    const runtime = isolated.connect();
    const owner = isolated.connect();
    let processed = false;
    try {
      await runtime.query(`SET ROLE "${role}"`);
      const scoped = shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "owner_wait" }), runtime);
      await scoped.transaction(async (tx) => {
        await tx.run("SELECT id FROM owner_tasks WHERE shop_id=$1 AND id=$2 FOR UPDATE", [task]);
        const observe: ShopDb = {
          ...tx,
          run: async <R>(sql: string, params?: readonly unknown[]) => {
            // 처음 읽은 claimed 상태와 주문 잠금 사이에 사장님 응답을 완료한다.
            if (!processed && sql.includes("FROM orders WHERE") && sql.includes("FOR KEY SHARE")) {
              await owner.transaction(async (other) => {
                await other.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [shop.orderId]);
                await other.query(
                  "UPDATE payment_requests SET status='mismatch',arrived_at=$2,arrived_amount=amount-1,mismatch_amount=amount-1,mismatch_at=$2 WHERE id=$1",
                  [shop.paymentRequestId, LATE],
                );
              });
              processed = true;
            }
            return tx.run<R>(sql, params);
          },
        };
        await createOwnerWaitHandler(["handoff", "payment_claim"]).run(
          observe,
          {
            source: "owner_task_wait",
            shopId: shop.shopId,
            id: task,
            dueAt: LATE,
          },
          { job: "owner_wait", now: LATE },
        );
      });
    } finally {
      await owner.close();
      await runtime.close();
    }
    expect(processed).toBe(true);
    expect(await taskState(task)).toMatchObject({
      wait_status: "waiting",
      late_notice_at: null,
      realerted_at: null,
    });
    expect(await notices()).toEqual([]);
    expect(await alerts()).toEqual([]);
  });

  it.each([false, true])(
    "#5 및 A28 결제 확인 요청, 전체 후속 경로 활성화=%s (일반 결제 상한은 항상 활성)",
    async (allClosures) => {
      const task = await openPaymentClaim();
      await run(LATE, false, allClosures);
      await run(before(CUTOFF), false, allClosures);
      expect(await taskState(task)).toMatchObject({ wait_status: "late", closed_at: null });
      expect(await notices()).toEqual([expect.objectContaining({ kind: "delay_notice" })]);
      expect(await alerts()).toHaveLength(1);
      await run(CUTOFF, false, allClosures);
      await run(new Date(CUTOFF.getTime() + 60000), false, allClosures);
      expect(
        (await isolated.db.query("SELECT status,expired_at FROM payment_requests WHERE id=$1", [shop.paymentRequestId]))
          .rows[0],
      ).toEqual({ status: "expired", expired_at: CUTOFF });
      expect(await taskState(task)).toMatchObject({
        wait_status: "closed_no_answer",
        closed_at: CUTOFF,
      });
      expect(await notices()).toHaveLength(1);
      expect(await alerts()).toHaveLength(1);
      expect((await isolated.db.query("SELECT status FROM orders WHERE id=$1", [shop.orderId])).rows[0]?.status).toBe(
        "payment_overdue",
      );
      expect(
        (await isolated.db.query("SELECT status,release_reason FROM slot_holds WHERE order_id=$1", [shop.orderId]))
          .rows[0],
      ).toEqual({ status: "released", release_reason: "payment_overdue" });
      expect(
        (await scope().transaction((tx) => deferredKakaoBatch(tx, shop.customerId, { now: CUTOFF }))).messages,
      ).toHaveLength(0);
    },
  );

  it("사장님이 먼저 답하면 같은 시각에도 지연이나 닫힘 안내를 만들지 않는다", async () => {
    const { id, task } = await openHandoff();
    await isolated.db.query(
      "UPDATE handoffs SET status='answered',answer_text='합성 답변',answered_at=$2 WHERE id=$1",
      [id, LATE],
    );
    await run(LATE);
    await run(WEEK);
    expect(await taskState(task)).toMatchObject({ wait_status: "answered", closed_at: LATE });
    expect(await notices()).toEqual([]);
    expect(await alerts()).toEqual([]);
  });
});
