import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app";
import { testEnv } from "./support/db";

describe("운영자 시연 기능 접근", () => {
  it.each([
    { APP_ENV: "production", ENABLE_OPERATOR_DEMO: "true" },
    { APP_ENV: "staging" },
    { APP_ENV: "development", ENABLE_OPERATOR_DEMO: "true" },
  ])("%j에서는 시연 경로를 세션과 연결에 앞서 404로 닫는다", async (env) => {
    const operatorAccount = vi.fn();
    const connect = vi.fn(() => {
      throw new Error("시연 경로에서 연결을 열면 안 됨");
    });
    const app = createApp({ connect, operatorAccount });
    for (const [method, path] of [
      ["GET", ""],
      ["POST", "/seed"],
      ["POST", "/clear"],
      ["POST", "/message"],
      ["POST", "/deposit"],
      ["POST", "/job"],
      ["DELETE", ""],
    ] as const) {
      expect((await app.request(`/api/operator/demo${path}`, { method }, env)).status).toBe(404);
    }
    expect(operatorAccount).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it("스테이징 설정만으로는 조회와 명령에 접근할 수 없다", async () => {
    const app = createApp();
    const env = { ...testEnv(), APP_ENV: "staging", ENABLE_OPERATOR_DEMO: "true" };
    expect((await app.request("/api/operator/demo", {}, env)).status).toBe(401);
    expect((await app.request("/api/operator/demo/seed", { method: "POST" }, env)).status).toBe(401);
  });
});

import { readdirSync, readFileSync } from "node:fs";
import { afterAll, beforeAll } from "vitest";
import type { RequestDb } from "../src/db";
import { DEMO_SHOP_ID } from "../src/demo-config";
import worker from "../src/index";
import { describeDb, newRequestKey, testDb } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { seedOperatorSession } from "./support/operator";
import { createShop, snapshotShop } from "./support/shops";

it("장부 이행 0057·0058 뒤의 다음 번호를 시연 이행에 사용한다", () => {
  const files = readdirSync(new URL("../../../db/migrations/", import.meta.url));
  expect(files.filter((file) => file.endsWith("_operator_demo.sql"))).toEqual(["0059_operator_demo.sql"]);
});

it.each(["seed", "clear"])("운영 설정의 %s 명령은 입력을 읽기 전에 404를 반환한다", (action) => {
  const script = fileURLToPath(new URL("../../../tools/operator-demo.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [script, action], {
    env: { APP_ENV: "production", ENABLE_OPERATOR_DEMO: "true" },
    encoding: "utf8",
    timeout: 3000,
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toBe("404 Not Found\n");
});

it("운영 화면 경로도 정적 자산에 앞서 404를 반환한다", async () => {
  const fetchAsset = vi.fn(async () => new Response("app"));
  const url = new Request("https://demo.example/operator/demo");
  const disabled = await worker.fetch(url, {
    APP_ENV: "production",
    ENABLE_OPERATOR_DEMO: "true",
    ASSETS: { fetch: fetchAsset },
  });
  expect(disabled.status).toBe(404);
  expect(fetchAsset).not.toHaveBeenCalled();
  const enabled = await worker.fetch(url, {
    APP_ENV: "staging",
    ENABLE_OPERATOR_DEMO: "true",
    ASSETS: { fetch: fetchAsset },
  });
  expect(await enabled.text()).toBe("app");
  expect(fetchAsset).toHaveBeenCalledTimes(1);
});

describeDb("로컬 PostgreSQL 제한 역할과 실제 운영자 세션의 시연 도구", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>;
  const role = "siljang_runtime";
  const defaultRoles = ["anon", "authenticated", "service_role"];
  const createdRoles: string[] = [];
  const demoGrants = (requested: string) =>
    readFileSync(new URL("../../../tools/staging-operator-demo-grants.sql", import.meta.url), "utf8").replaceAll(
      ":'runtime_role'",
      `'${requested}'`,
    );
  const now = new Date("2026-11-29T06:00:00Z");
  const { fc: fieldCrypto } = singleKeyCrypto();
  const env = testEnv({ APP_ENV: "staging", ENABLE_OPERATOR_DEMO: "true" });
  let cookie: string;
  let operatorId: string;

  function connect(): RequestDb {
    const db = isolated.connect();
    const ready = db.query(`SET ROLE "${role}"`);
    return {
      query: async (sql, params) => {
        await ready;
        return db.query(sql, params);
      },
      transaction: async (work) => {
        await ready;
        return db.transaction(work);
      },
      abort: () => db.abort(),
      close: async () => {
        await ready.catch(() => {});
        await db.close();
      },
    };
  }
  const app = createApp({ connect, services: { now: () => now, fieldCrypto } });
  const origin = "https://demo.example";
  function post(action: string, body: object = {}, key = newRequestKey(), requestOrigin = origin) {
    return app.request(
      `${origin}/api/operator/demo/${action}`,
      {
        method: "POST",
        body: JSON.stringify(body),
        headers: {
          cookie,
          origin: requestOrigin,
          "content-type": "application/json",
          "Idempotency-Key": key,
          "cf-connecting-ip": "192.0.2.15",
        },
      },
      env,
    );
  }
  async function ok(response: Response) {
    const body = await response.json();
    expect(response.status, JSON.stringify(body)).toBe(200);
    return body as {
      seeded: boolean;
      orders: { status: string; paymentStatus: string; paymentRequestId: string }[];
      deposits: { amount: number }[];
      result: { card: unknown };
    };
  }

  beforeAll(async () => {
    isolated = await isolatedTestDb();
    for (const name of [role, ...defaultRoles]) {
      if ((await isolated.db.query("SELECT rolname FROM pg_roles WHERE rolname=$1", [name])).rowCount === 0) {
        await isolated.db.query(`CREATE ROLE "${name}" NOLOGIN`);
        createdRoles.push(name);
      }
    }
    await isolated.db.query(
      readFileSync(new URL("../../../tools/staging-login-callback-grants.sql", import.meta.url), "utf8").replaceAll(
        ':"runtime_role"',
        `"${role}"`,
      ),
    );
    await isolated.db.query(demoGrants(role));
    ({ cookie, operatorId } = await seedOperatorSession(isolated.db, now));
  }, 30000);
  afterAll(async () => {
    await isolated?.close();
    const admin = testDb();
    try {
      for (const name of createdRoles) await admin.query(`DROP ROLE IF EXISTS "${name}"`);
    } finally {
      await admin.close();
    }
  });

  it("기능이 켜져도 기존 운영자 조회의 응답을 보존한다", async () => {
    const me = await app.request(`${origin}/api/operator/me`, { headers: { cookie } }, env);
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ operatorId, displayName: "합성 운영자" });
    expect((await app.request(`${origin}/api/operator/demo`, { headers: { cookie } }, env)).status).toBe(200);
  });

  it("빈 상태의 삭제 명령은 가게와 사장님을 생성하지 않는다", async () => {
    expect((await post("clear")).status).toBe(404);
    expect((await isolated.db.query("SELECT id FROM shops WHERE id=$1", [DEMO_SHOP_ID])).rowCount).toBe(0);
    expect((await isolated.db.query("SELECT id FROM owners WHERE kakao_account_id=-990001")).rowCount).toBe(0);
  });

  it("권한 적용이 지정 밖 역할을 거절한다", async () => {
    for (const name of defaultRoles) {
      await expect(isolated.db.query(demoGrants(name))).rejects.toMatchObject({ code: "22012" });
      await isolated.db.query("ROLLBACK");
    }
  });

  it("기본 역할에 유효한 선행 권한이 있으면 적용을 되돌린다", async () => {
    await isolated.db.query("GRANT SELECT (amount) ON public.operator_demo_deposits TO anon");
    try {
      await expect(isolated.db.query(demoGrants(role))).rejects.toMatchObject({ code: "42501" });
      await isolated.db.query("ROLLBACK");
    } finally {
      await isolated.db.query("REVOKE SELECT (amount) ON public.operator_demo_deposits FROM anon");
    }
    for (const name of defaultRoles) {
      const rights = await isolated.db.query(
        `SELECT has_any_column_privilege($1,'public.operator_demo_deposits','SELECT,INSERT,UPDATE,REFERENCES') AS table_access,
          has_function_privilege($1,'public.operator_demo_lock(uuid)','EXECUTE') AS lock_access,
          has_function_privilege($1,'public.operator_demo_fixtures(uuid,text,timestamptz,boolean)','EXECUTE') AS fixture_access`,
        [name],
      );
      expect(rights.rows).toEqual([{ table_access: false, lock_access: false, fixture_access: false }]);
    }
  });

  it("시연 기록의 생성·재생·수신·대조·예약 작업과 삭제를 다른 가게 밖에서 실행한다", async () => {
    const realShop = await createShop(isolated.db, "[시연] 이름만 비슷한 일반 가게");
    await isolated.db.query(
      `UPDATE payment_requests SET issued_at=$2::timestamptz-interval '2 days', delivered_at=$2::timestamptz-interval '2 days',
         due_at=$2::timestamptz-interval '1 hour',due_cap_at=$2::timestamptz+interval '1 day' WHERE id=$1`,
      [realShop.paymentRequestId, now],
    );
    const before = await snapshotShop(isolated.db, realShop);
    const link = await app.request(`${origin}/api/operator/demo`, { headers: { cookie } }, env);
    expect(await ok(link)).toMatchObject({ seeded: false, orders: [], deposits: [] });
    expect((await post("seed", {}, newRequestKey(), "https://elsewhere.example")).status).toBe(401);
    const [first, second] = await Promise.all([post("seed"), post("seed")]);
    const state = await ok(first);
    expect(await ok(second)).toEqual(state);
    expect(state.orders.map((row: { status: string }) => row.status)).toEqual([
      "awaiting_payment",
      "confirmed",
      "received",
    ]);
    const account = (
      await isolated.db.query<{ account_number_enc: string }>(
        "SELECT account_number_enc FROM payment_accounts WHERE shop_id=$1",
        [DEMO_SHOP_ID],
      )
    ).rows[0]?.account_number_enc;
    expect(
      await fieldCrypto.open(account ?? "", { purpose: "payment_accounts.account_number", shopId: DEMO_SHOP_ID }),
    ).toBe("000000000000");

    const outside = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("시연의 외부 호출 금지"));
    try {
      const result = await ok(await post("message", { utterance: "합성 상담을 시작해요", guest: 0 }));
      expect(result.result.card).toMatchObject({ version: "2.0" });
      expect(
        (
          await isolated.db.query("SELECT body_masked FROM messages WHERE shop_id=$1 AND body_masked=$2", [
            DEMO_SHOP_ID,
            "합성 상담을 시작해요",
          ])
        ).rowCount,
      ).toBe(1);
      const deposit = { paymentRequestId: state.orders[0]?.paymentRequestId, amount: 34000 };
      const key = newRequestKey();
      expect((await ok(await post("deposit", deposit, key))).deposits).toHaveLength(1);
      const replay = await post("deposit", deposit, key);
      expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
      expect(await ok(replay)).toMatchObject({ replayed: true, deposits: [{ amount: 34000 }] });
      expect((await post("deposit", { ...deposit, amount: 35000 }, key)).status).toBe(422);
      expect((await post("deposit", { ...deposit, paymentRequestId: realShop.paymentRequestId })).status).toBe(404);
      const overdue = await ok(await post("job", { job: "payment_due" }));
      expect(overdue.result).toEqual({ job: "payment_due", changed: 1 });
      expect(overdue.orders[0]).toMatchObject({ status: "payment_overdue", paymentStatus: "expired" });
      expect(
        (
          await isolated.db.query(
            "SELECT status,release_reason FROM slot_holds WHERE shop_id=$1 AND payment_request_id=$2",
            [DEMO_SHOP_ID, deposit.paymentRequestId],
          )
        ).rows,
      ).toEqual([{ status: "released", release_reason: "payment_overdue" }]);
      expect(
        (
          await isolated.db.query(
            "SELECT id FROM owner_tasks WHERE shop_id=$1 AND payment_request_id=$2 AND kind='payment_overdue'",
            [DEMO_SHOP_ID, deposit.paymentRequestId],
          )
        ).rowCount,
      ).toBe(1);
      expect((await ok(await post("job", { job: "payment_due" }))).result).toEqual({ job: "payment_due", changed: 0 });
      expect((await ok(await post("job", { job: "day_before_notice" }))).result).toMatchObject({ changed: 1 });
      expect((await ok(await post("job", { job: "day_before_notice" }))).result).toMatchObject({ changed: 0 });
      expect((await ok(await post("clear"))).seeded).toBe(false);
      expect((await ok(await post("clear"))).deposits).toEqual([]);
      const queue = await app.request(`${origin}/api/operator/shops?status=pending`, { headers: { cookie } }, env);
      expect(queue.status).toBe(200);
      const queueText = await queue.text();
      expect(queueText).toContain(realShop.shopId);
      expect(queueText).not.toContain(DEMO_SHOP_ID);
      expect(await snapshotShop(isolated.db, realShop)).toEqual(before);
      expect(
        (
          await isolated.db.query(
            "SELECT action FROM access_logs WHERE shop_id=$1 AND operator_id=$2 AND api_id='API-085'",
            [DEMO_SHOP_ID, operatorId],
          )
        ).rowCount,
      ).toBe(11);
      expect(outside).not.toHaveBeenCalled();
    } finally {
      outside.mockRestore();
    }
  });
});
