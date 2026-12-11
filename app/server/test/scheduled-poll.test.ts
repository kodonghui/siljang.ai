import { DatabaseError } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { RequestDb } from "../src/db";
import { DUE_SOURCES } from "../src/due-sources";
import { type RunnableJob, runDueJobs } from "../src/job-runner";
import { HANDOFF_WAIT_MS } from "../src/owner-wait-subject";
import { REFUND_SEND_WAIT_MS } from "../src/refund-send-realert";
import { runScheduled } from "../src/scheduled";
import { collectLogs, describeDb, testEnv } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";

const noon = new Date("2026-11-21T03:00:00Z");
const event = (now: Date) => ({ scheduledTime: now.getTime(), cron: "* * * * *" });
const waitFailures = (fields: { errorName: string; dbCode?: string }) => [
  ...Array.from({ length: 4 }, () => ({ level: "error", event: "job_find_failed", job: "owner_wait", ...fields })),
  { level: "warn", event: "job_run", job: "owner_wait", count: 0 },
];
const paymentFailures = (fields: { errorName: string; dbCode?: string }) => [
  ...Array.from({ length: 2 }, () => ({ level: "error", event: "job_find_failed", job: "payment_due", ...fields })),
  { level: "warn", event: "job_run", job: "payment_due", count: 0 },
];
const differenceFailures = (fields: { errorName: string; dbCode?: string }) => [
  ...Array.from({ length: 2 }, () => ({ level: "error", event: "job_find_failed", job: "difference_due", ...fields })),
  { level: "warn", event: "job_run", job: "difference_due", count: 0 },
];
// 세 활성 상담 상태를 찾다가 실패해도 원문 없이 같은 오류 분류만 남긴다.
const idleFailures = (fields: { errorName: string; dbCode?: string }) => [
  ...Array.from({ length: 3 }, () => ({
    level: "error",
    event: "job_find_failed",
    job: "consultation_idle",
    ...fields,
  })),
  { level: "warn", event: "job_run", job: "consultation_idle", count: 0 },
];
const noticeFailures = (fields: { errorName: string; dbCode?: string }) => [
  ...Array.from({ length: 2 }, () => ({ level: "error", event: "job_find_failed", job: "customer_notice", ...fields })),
  { level: "warn", event: "job_run", job: "customer_notice", count: 0 },
];
const dayBeforeFailures = (fields: { errorName: string; dbCode?: string }) => [
  { level: "error", event: "job_find_failed", job: "day_before_notice", ...fields },
  { level: "warn", event: "job_run", job: "day_before_notice", count: 0 },
];
const ledgerFailures = (fields: { errorName: string; dbCode?: string }) => [
  ...Array.from({ length: 2 }, () => ({ level: "error", event: "job_find_failed", job: "ledger_write", ...fields })),
  { level: "warn", event: "job_run", job: "ledger_write", count: 0 },
];

const rollbackFailures = (fields: { errorName: string; dbCode?: string }) => [
  { level: "error", event: "job_find_failed", job: "ledger_rollback", ...fields },
  { level: "warn", event: "job_run", job: "ledger_rollback", count: 0 },
];

const refundSendFailures = (fields: { errorName: string; dbCode?: string }) => [
  { level: "error", event: "job_find_failed", job: "refund_send_realert", ...fields },
  { level: "warn", event: "job_run", job: "refund_send_realert", count: 0 },
];

describe("기본 Cron의 매분 연결 확인", () => {
  it("실행 시각 밖에도 DB 연결 실패를 숨기지 않고 다음 분에 다시 확인할 수 있게 남김", async () => {
    const logs = collectLogs();
    const result = await runScheduled(event(noon), { APP_ENV: "development" }, { logSink: logs.sink });
    expect(result?.jobs.purge?.failed).toBe(1);
    expect(result?.jobs.owner_wait?.failed).toBe(4);
    expect(result?.jobs.payment_due?.failed).toBe(2);
    expect(result?.jobs.difference_due?.failed).toBe(2);
    expect(result?.jobs.consultation_idle?.failed).toBe(3);
    expect(result?.jobs.day_before_notice?.failed).toBe(1);
    expect(result?.jobs.ledger_write?.failed).toBe(2);
    expect(result?.jobs.ledger_rollback?.failed).toBe(1);
    expect(result?.jobs.customer_notice?.failed).toBe(2);
    expect(result?.jobs.refund_send_realert?.failed).toBe(1);
    expect(logs.lines.map((line) => JSON.parse(line))).toEqual([
      { level: "error", event: "job_start_failed", job: "purge", errorName: "DbUnavailableError" },
      ...waitFailures({ errorName: "DbUnavailableError" }),
      ...idleFailures({ errorName: "DbUnavailableError" }),
      ...paymentFailures({ errorName: "DbUnavailableError" }),
      ...differenceFailures({ errorName: "DbUnavailableError" }),
      ...dayBeforeFailures({ errorName: "DbUnavailableError" }),
      ...ledgerFailures({ errorName: "DbUnavailableError" }),
      ...rollbackFailures({ errorName: "DbUnavailableError" }),
      ...noticeFailures({ errorName: "DbUnavailableError" }),
      ...refundSendFailures({ errorName: "DbUnavailableError" }),
    ]);
  });

  it("권한 실패는 SQLSTATE만 남기고 성공 표시는 하지 않으며 연결을 닫음", async () => {
    const logs = collectLogs();
    let closed = 0;
    const db: RequestDb = {
      query: async () => {
        throw Object.assign(new DatabaseError("합성 비공개 오류 내용"), { code: "42501" });
      },
      transaction: async () => {
        throw new Error("조회 실패 뒤 실행하면 안 됨");
      },
      abort: async () => {},
      close: async () => {
        closed += 1;
      },
    };
    const env = testEnv({ DATABASE_URL: "postgresql://fixture@db.example/fixture" });
    const result = await runScheduled(event(noon), env, { connect: () => db, logSink: logs.sink });
    expect(result?.jobs.purge?.failed).toBe(1);
    expect(result?.jobs.owner_wait?.failed).toBe(4);
    expect(result?.jobs.payment_due?.failed).toBe(2);
    expect(result?.jobs.difference_due?.failed).toBe(2);
    expect(result?.jobs.consultation_idle?.failed).toBe(3);
    expect(result?.jobs.day_before_notice?.failed).toBe(1);
    expect(result?.jobs.ledger_write?.failed).toBe(2);
    expect(result?.jobs.ledger_rollback?.failed).toBe(1);
    expect(result?.jobs.customer_notice?.failed).toBe(2);
    expect(result?.jobs.refund_send_realert?.failed).toBe(1);
    expect(closed).toBe(1);
    expect(logs.lines.map((line) => JSON.parse(line))).toEqual([
      { level: "error", event: "job_start_failed", job: "purge", errorName: "DatabaseError", dbCode: "42501" },
      ...waitFailures({ errorName: "DatabaseError", dbCode: "42501" }),
      ...idleFailures({ errorName: "DatabaseError", dbCode: "42501" }),
      ...paymentFailures({ errorName: "DatabaseError", dbCode: "42501" }),
      ...differenceFailures({ errorName: "DatabaseError", dbCode: "42501" }),
      ...dayBeforeFailures({ errorName: "DatabaseError", dbCode: "42501" }),
      ...ledgerFailures({ errorName: "DatabaseError", dbCode: "42501" }),
      ...rollbackFailures({ errorName: "DatabaseError", dbCode: "42501" }),
      ...noticeFailures({ errorName: "DatabaseError", dbCode: "42501" }),
      ...refundSendFailures({ errorName: "DatabaseError", dbCode: "42501" }),
      {
        level: "error",
        event: "job_find_failed",
        job: "kakao_callback_recovery",
        errorName: "DatabaseError",
        dbCode: "42501",
      },
    ]);
  });
});

describeDb("시작 표시 조회와 실제 실행의 분리", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>;
  beforeAll(async () => {
    isolated = await isolatedTestDb();
  }, 30_000);
  afterAll(async () => {
    await isolated?.close();
  });

  it("03시 직전·실행 창 끝·정오에도 시작 표를 읽고 성공을 남기며 잠금·쓰기는 하지 않음", async () => {
    const base = isolated.connect();
    let reads = 0;
    let callbackReads = 0;
    let ownerWaitReads = 0;
    const handoffCutoffs: unknown[] = [];
    const refundSendCutoffs: unknown[] = [];
    let consultationReads = 0;
    let paymentReads = 0;
    let differenceReads = 0;
    let noticeReads = 0;
    let dayBeforeReads = 0;
    let ledgerReads = 0;
    let rollbackReads = 0;
    const db: RequestDb = {
      query: async (sql, params) => {
        if (sql.includes("FROM messages t")) {
          expect(sql).toMatch(/^SELECT t\.shop_id, t\.id, t\.kakao_callback_deadline_at AS due_at/);
          callbackReads += 1;
        } else if (sql.includes("FROM consultations t")) {
          expect(sql).toMatch(/^SELECT t\.shop_id, t\.id, t\.last_customer_message_at AS due_at/);
          consultationReads += 1;
        } else if (sql.includes("FROM notifications t")) {
          expect(sql).toMatch(/^SELECT t\.shop_id, t\.id,/);
          noticeReads += 1;
        } else if (
          sql === DUE_SOURCES.owner_task_wait.find ||
          sql === DUE_SOURCES.payment_claim_cap.find ||
          sql === DUE_SOURCES.change_wait_end.find
        ) {
          ownerWaitReads += 1;
        } else if (sql === DUE_SOURCES.payment_due.find || sql === DUE_SOURCES.payment_overdue_pickup.find) {
          paymentReads += 1;
        } else if (sql === DUE_SOURCES.difference_due.find || sql === DUE_SOURCES.difference_claim_cap.find) {
          differenceReads += 1;
        } else if (sql === DUE_SOURCES.refund_send_wait.find) {
          refundSendCutoffs.push(params?.[0]);
        } else if (sql === DUE_SOURCES.handoff_open.find) {
          handoffCutoffs.push(params?.[0]);
        } else if (sql.includes("FROM orders t")) {
          expect(sql).toMatch(/^SELECT t\.shop_id, t\.id, t\.confirmed_at AS due_at/);
          dayBeforeReads += 1;
        } else if (sql.includes("FROM ledger_writes t")) {
          expect(sql).toMatch(/^SELECT t\.shop_id, t\.id, t\.(next_attempt_at|audit_due_at) AS due_at/);
          ledgerReads += 1;
        } else if (sql.includes("FROM ledger_rollbacks t")) {
          expect(sql).toMatch(/^SELECT t\.shop_id, t\.id, t\.next_attempt_at AS due_at/);
          rollbackReads += 1;
        } else {
          expect(sql).toMatch(/SELECT.*FROM ops_events/s);
          reads += 1;
        }
        return base.query(sql, params);
      },
      transaction: async () => {
        throw new Error("실행 시각 밖에서는 쓰기 트랜잭션을 열면 안 됨");
      },
      abort: () => base.abort(),
      close: async () => {},
    };
    const before = await base.query("SELECT count(*)::int AS n FROM ops_events");
    try {
      for (const time of ["2026-11-21T17:59:59Z", "2026-11-21T21:00:00Z", noon.toISOString()]) {
        const logs = collectLogs();
        const result = await runScheduled(event(new Date(time)), testEnv(), { connect: () => db, logSink: logs.sink });
        expect(result?.dailyStarted).toEqual([]);
        expect(result?.jobs.purge).toEqual({ found: 0, done: 0, skipped: 0, failed: 0 });
        expect(result?.jobs.owner_wait).toEqual({ found: 0, done: 0, skipped: 0, failed: 0 });
        expect(result?.jobs.payment_due).toEqual({ found: 0, done: 0, skipped: 0, failed: 0 });
        expect(result?.jobs.difference_due).toEqual({ found: 0, done: 0, skipped: 0, failed: 0 });
        expect(result?.jobs.consultation_idle).toEqual({ found: 0, done: 0, skipped: 0, failed: 0 });
        expect(result?.jobs.day_before_notice).toEqual({ found: 0, done: 0, skipped: 0, failed: 0 });
        expect(result?.jobs.ledger_write).toEqual({ found: 0, done: 0, skipped: 0, failed: 0 });
        expect(result?.jobs.customer_notice).toEqual({ found: 0, done: 0, skipped: 0, failed: 0 });
        expect(result?.jobs.refund_send_realert).toEqual({ found: 0, done: 0, skipped: 0, failed: 0 });
        expect(logs.lines.map((line) => JSON.parse(line))).toEqual([
          { level: "info", event: "job_polled", job: "purge" },
          { level: "info", event: "kakao_callback_recovery_polled", count: 0 },
        ]);
      }
      expect(reads).toBe(3);
      expect(callbackReads).toBe(3);
      expect(ownerWaitReads).toBe(9);
      expect(paymentReads).toBe(6);
      expect(differenceReads).toBe(6);
      expect(handoffCutoffs).toEqual(
        ["2026-11-21T17:59:59Z", "2026-11-21T21:00:00Z", noon.toISOString()].map(
          (time) => new Date(new Date(time).getTime() - HANDOFF_WAIT_MS),
        ),
      );
      expect(refundSendCutoffs).toEqual(
        ["2026-11-21T17:59:59Z", "2026-11-21T21:00:00Z", noon.toISOString()].map(
          (time) => new Date(new Date(time).getTime() - REFUND_SEND_WAIT_MS),
        ),
      );
      expect(consultationReads).toBe(9);
      expect(noticeReads).toBe(6);
      expect(dayBeforeReads).toBe(3);
      expect(ledgerReads).toBe(6);
      expect(rollbackReads).toBe(3);
      expect((await base.query("SELECT count(*)::int AS n FROM ops_events")).rows).toEqual(before.rows);
    } finally {
      await base.close();
    }
  });

  it("두 실행기가 같은 미시작 표시를 읽어도 잠금 아래 재확인해 한 번만 시작", async () => {
    const first = isolated.connect();
    const second = isolated.connect();
    let reads = 0;
    let release = () => {};
    const bothRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    const polling = (base: RequestDb): RequestDb => ({
      query: async <R>(sql: string, params?: readonly unknown[]) => {
        const result = await base.query<R>(sql, params);
        if (sql.includes("FROM ops_events")) {
          reads += 1;
          if (reads === 2) release();
          await bothRead;
        }
        return result;
      },
      transaction: (fn) => base.transaction(fn),
      abort: () => base.abort(),
      close: () => base.close(),
    });
    const job: RunnableJob = {
      name: "poll_race",
      every: "day",
      at: "03:00",
      timeZone: "Asia/Seoul",
      marker: "purge_run",
      sources: [],
      handler: { mode: "transaction", run: async () => {} },
    };
    const now = new Date("2026-11-22T18:00:00Z");
    const run = (db: RequestDb) => runDueJobs({ db, now, jobs: [job], log: () => {} });
    try {
      const results = await Promise.all([run(polling(first)), run(polling(second))]);
      expect(reads).toBe(2);
      expect(results.flatMap((result) => result.dailyStarted)).toEqual(["poll_race"]);
      expect((await first.query("SELECT count(*)::int AS n FROM ops_events WHERE kind = 'purge_run'")).rows).toEqual([
        { n: 1 },
      ]);
    } finally {
      release();
      await first.close();
      await second.close();
    }
  });
});
