import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { createAiModel } from "../src/ai-model";
import { type Bindings, createApp } from "../src/app";
import { toShopLocal } from "../src/time";
import { testEnv } from "./support/db";

it("API-087 입력 계약이 카드 참조·동작별 필드·한도 설정의 서버 검사와 일치한다", () => {
  const ref = "demo_00000000-0000-4000-8000-000000000001";
  const base = { guest: 0, latest: true };
  const cases: [object, boolean][] = [
    [{ ...base, action: "quote_accept" }, true],
    [{ ...base, action: "amount_confirm_show" }, true],
    [{ guest: 0, cardKey: ref, action: "amount_confirm_show" }, false],
    [{ ...base, action: "amount_confirm_confirm" }, true],
    [{ guest: 0, cardKey: ref, action: "amount_confirm_decline" }, true],
    [{ ...base, action: "amount_confirm_confirm", fields: { depositorName: "합성" } }, false],
    [{ ...base, action: "payment_claim_show" }, true],
    [{ guest: 0, cardKey: ref, action: "payment_claim_show" }, false],
    [{ ...base, action: "payment_claim_confirm" }, true],
    [{ ...base, action: "payment_claim_depositor", fields: { depositorName: "합성 입금자" } }, true],
    [{ ...base, action: "payment_claim_confirm", fields: { depositorName: "합성 입금자" } }, false],

    [{ guest: 0, cardKey: ref, action: "quote_accept" }, false],
    [{ guest: 0, cardKey: ref, action: "order_cancel" }, true],
    [{ guest: 0, cardKey: "invalid raw key", action: "order_cancel" }, false],
    [{ ...base, cardKey: ref, action: "order_cancel" }, false],
    [{ ...base, action: "order_confirm", limitFixture: true }, true],
    [{ ...base, action: "order_cancel", limitFixture: true }, false],
    [{ ...base, action: "order_confirm", limitFixture: false }, false],
    [{ ...base, action: "allergy_accept", fields: { allergyAnswer: "합성\n답" } }, true],
    [{ ...base, action: "allergy_answer", fields: { allergyAnswer: "합성\u0000답" } }, false],
    [{ ...base, action: "allergy_decline", fields: { allergyAnswer: "합성" } }, false],
    [{ ...base, action: "allergy_accept", fields: { customerName: "합성" } }, false],
    [{ ...base, action: "orderer_submit", fields: { customerPhone: "1234" } }, true],
    [{ ...base, action: "orderer_submit", fields: { allergyAnswer: "합성" } }, false],
    [{ ...base, action: "order_cancel", fields: {} }, true],
    [{ ...base, action: "order_cancel", fields: { customerName: "합성" } }, false],
    [{ guest: 4, latest: true, action: "order_cancel" }, false],
  ];
  const validate = contractSchema("OperatorDemoCardActionInput");
  for (const [input, valid] of cases) {
    expect(validate(input), JSON.stringify(input)).toBe(valid);
    if (valid) expect(() => demoCardInput(input as Record<string, unknown>)).not.toThrow();
    else expect(() => demoCardInput(input as Record<string, unknown>)).toThrow();
  }
});

const disabledEnvs = [
  { APP_ENV: "production", ENABLE_OPERATOR_DEMO: "true", ENABLE_OPERATOR_DEMO_PAID_AI: "true" },
  { APP_ENV: "development", ENABLE_OPERATOR_DEMO: "true" },
  { ENABLE_OPERATOR_DEMO: "true" },
  { APP_ENV: "staging" },
  { APP_ENV: "staging", ENABLE_OPERATOR_DEMO: "TRUE" },
  { APP_ENV: "staging", ENABLE_OPERATOR_DEMO: " true " },
];

describe("운영자 시연 기능 접근", () => {
  it.each(disabledEnvs)("%j에서는 시연 경로를 세션과 연결에 앞서 404로 닫는다", async (env) => {
    const operatorAccount = vi.fn();
    const connect = vi.fn(() => {
      throw new Error("시연 경로에서 연결을 열면 안 됨");
    });
    const app = createApp({ connect, operatorAccount });
    for (const [method, path] of [
      ["GET", "/api/operator/demo"],
      ["HEAD", "/api/operator/demo"],
      ["OPTIONS", "/api/operator/demo"],
      ["POST", "/api/operator/demo/seed"],
      ["POST", "/api/operator/demo/clear"],
      ["POST", "/api/operator/demo/message"],
      ["POST", "/api/operator/demo/deposit"],
      ["POST", "/api/operator/demo/reconcile"],
      ["POST", "/api/operator/demo/job"],
      ["POST", "/api/operator/demo/new-consultation"],
      ["POST", "/api/operator/demo/card-action"],
      ["GET", "/api/operator/demo/handoffs?guest=0"],
      ["POST", "/api/operator/demo/owner-answer"],
      ["DELETE", "/api/operator/demo"],
      ["GET", "/api/operator/demo/"],
      ["POST", "/api/operator/demo%2Fseed"],
      ["POST", "/api/operator/Demo/seed"],
    ] as const) {
      expect((await app.request(path, { method }, env)).status, path).toBe(404);
    }
    expect(operatorAccount).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it("스테이징 설정만으로는 조회와 명령에 접근할 수 없다", async () => {
    const app = createApp();
    const env = { ...testEnv(), APP_ENV: "staging", ENABLE_OPERATOR_DEMO: "true" };
    expect((await app.request("/api/operator/demo", {}, env)).status).toBe(401);
    expect((await app.request("/api/operator/demo/seed", { method: "POST" }, env)).status).toBe(401);
    for (const action of ["message", "deposit", "reconcile", "job"])
      expect((await app.request(`/api/operator/demo/${action}`, { method: "POST" }, env)).status).toBe(401);
    expect((await app.request("/api/operator/demo/card-action", { method: "POST" }, env)).status).toBe(401);
    expect((await app.request("/api/operator/demo/handoffs?guest=0", {}, env)).status).toBe(401);
    expect((await app.request("/api/operator/demo/owner-answer", { method: "POST" }, env)).status).toBe(401);
  });
});

import { readdirSync, readFileSync } from "node:fs";
import { afterAll, beforeAll } from "vitest";
import { showConfirmCard } from "../src/confirm-card-store";
import type { RequestDb } from "../src/db";
import {
  DEMO_AI_PENDING_DETAIL,
  DEMO_AI_RESET_DETAIL,
  DEMO_AI_TRACE,
  DEMO_BOT_ID,
  DEMO_CHANNEL_ID,
  DEMO_CONTACT_EMAIL,
  DEMO_KAKAO_ACCOUNT_ID,
  DEMO_OWNER_ID,
  DEMO_SHOP_ID,
} from "../src/demo-config";
import { FieldCryptoError } from "../src/field-crypto";
import worker from "../src/index";
import { KAKAO_CALLBACK_RETRY_SECONDS, SKILL_CALLBACK_MS } from "../src/kakao-callback";
import { claimKakaoCallback } from "../src/kakao-callback-store";
import { handoffTextForFriend } from "../src/kakao-handoff";
import { KAKAO_HANDOFF_TEXT } from "../src/kakao-reply";
import { readDemoAiResult } from "../src/operator-demo-ai";
import { demoCardInput, demoMaskedText, demoPresentation } from "../src/operator-demo-consultation";
import { type OrderCardQuote, readPreparedOrderSummary } from "../src/order-card-presentation";
import { deleteQueuedFile } from "../src/purge-files";
import { Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { anthropicStream, recordingFetch, sseResponse } from "./support/ai-mock";
import { contractSchema, expectSchema } from "./support/contract";
import { collectLogs, describeDb, newRequestKey, newUuid, testDb } from "./support/db";
import { singleKeyCrypto } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { seedOperatorSession } from "./support/operator";
import { createShop, snapshotShop } from "./support/shops";
import { MemoryStore } from "./support/storage";

it("장부 이행 0057·0058 뒤의 다음 번호를 시연 이행에 사용한다", () => {
  const files = readdirSync(new URL("../../../db/migrations/", import.meta.url));
  expect(files.filter((file) => file.endsWith("_operator_demo.sql"))).toEqual(["0059_operator_demo.sql"]);
});

it("읽기와 0059 잠금 함수가 같은 고정 합성 가게를 확인한다", () => {
  const migration = readFileSync(new URL("../../../db/migrations/0059_operator_demo.sql", import.meta.url), "utf8");
  const lock = migration.split("$demo_lock$")[1] ?? "";
  for (const value of [DEMO_SHOP_ID, DEMO_OWNER_ID, DEMO_CHANNEL_ID, DEMO_BOT_ID, DEMO_CONTACT_EMAIL]) {
    expect(lock).toContain(`'${value}'`);
  }
  expect(lock).toContain(`o.kakao_account_id = ${DEMO_KAKAO_ACCOUNT_ID}\n`);
});

it.each(disabledEnvs)("%j에서는 CLI가 입력을 읽기 전에 404를 반환한다", (env) => {
  const script = fileURLToPath(new URL("../../../tools/operator-demo.mjs", import.meta.url));
  for (const action of ["seed", "clear"]) {
    const result = spawnSync(process.execPath, [script, action], { env, encoding: "utf8", timeout: 3000 });
    expect(result.status).toBe(1);
    expect(result.stderr).toBe("404 Not Found\n");
  }
});

it.each(disabledEnvs)("%j에서는 운영자 시연 화면을 정적 자산에 앞서 404로 닫는다", async (env) => {
  const fetchAsset = vi.fn(async () => new Response("app"));
  for (const path of ["/operator/demo", "/operator/demo/", "/operator%2Fdemo", "/operator/Demo"]) {
    for (const method of ["GET", "HEAD", "OPTIONS"]) {
      const response = await worker.fetch(new Request(`https://demo.example${path}`, { method }), {
        ...env,
        ASSETS: { fetch: fetchAsset },
      });
      expect(response.status, `${method} ${path}`).toBe(404);
    }
  }
  expect(fetchAsset).not.toHaveBeenCalled();
});

it("스테이징 시연 화면은 정적 자산을 반환한다", async () => {
  const fetchAsset = vi.fn(async () => new Response("app"));
  const url = new Request("https://demo.example/operator/demo");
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
  let requestTime = now;
  const { fc: fieldCrypto } = singleKeyCrypto();
  let demoQaAllowed = true;
  const env: Bindings = {
    ...testEnv({ APP_ENV: "staging", ENABLE_OPERATOR_DEMO: "true" }),
    DEMO_QA_RATE_LIMITER: { limit: async () => ({ success: demoQaAllowed }) },
  };
  let cookie: string;
  let operatorId: string;

  function connect(withLockTimeout = false): RequestDb {
    const db = isolated.connect();
    const ready = (async () => {
      await db.query(`SET ROLE "${role}"`);
      if (withLockTimeout) await db.query("SET lock_timeout TO '500ms'");
    })();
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
  const logs = collectLogs();
  const app = createApp({
    connect: () => connect(),
    services: { now: () => requestTime, fieldCrypto },
    logSink: logs.sink,
  });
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
      deposits: { id: string; amount: number }[];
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

  it("카드·인계 조회·답변은 인증된 운영자별 한도 초과 시 429와 Retry-After를 준다", async () => {
    demoQaAllowed = false;
    try {
      for (const response of [
        await post("card-action", { guest: 0, latest: true, action: "allergy_accept" }),
        await post("owner-answer", { latestForGuest: 0, answer: "합성 답변" }),
        await app.request(`${origin}/api/operator/demo/handoffs?guest=0`, { headers: { cookie } }, env),
      ]) {
        expect(response.status).toBe(429);
        expect(response.headers.get("Retry-After")).toBe("60");
      }
    } finally {
      demoQaAllowed = true;
    }
  });

  it("기능이 켜져도 기존 운영자 조회의 응답을 보존한다", async () => {
    const me = await app.request(`${origin}/api/operator/me`, { headers: { cookie } }, env);
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({ operatorId, displayName: "합성 운영자" });
    expect(me.headers.get("Siljang-Operator-Demo")).toBe("true");
    for (const disabledEnv of disabledEnvs) {
      const response = await app.request(
        `${origin}/api/operator/me`,
        { headers: { cookie } },
        {
          ...testEnv(),
          APP_ENV: undefined,
          ...disabledEnv,
        },
      );
      expect(response.status).toBe(200);
      expect(response.headers.has("Siljang-Operator-Demo")).toBe(false);
    }
    expect((await app.request(`${origin}/api/operator/demo`, { headers: { cookie } }, env)).status).toBe(200);
  });

  it("시연 상태 조회는 명령의 advisory lock을 기다리지 않는다", async () => {
    const locked = isolated.connect();
    try {
      await locked.query("BEGIN");
      await locked.query("SELECT pg_advisory_xact_lock(hashtextextended('siljang:operator-demo:v1', 0))");
      const probe = createApp({
        connect: () => connect(true),
        services: { now: () => now },
      });
      const response = await probe.request(`${origin}/api/operator/demo`, { headers: { cookie } }, env);
      expect(await ok(response)).toMatchObject({ seeded: false, orders: [], deposits: [] });
    } finally {
      await locked.query("ROLLBACK");
      await locked.close();
    }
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
          has_function_privilege($1,'public.operator_demo_fixtures(uuid,text,timestamptz,boolean)','EXECUTE') AS fixture_access,
          has_function_privilege($1,'public.operator_demo_new_consultation(uuid,uuid,integer)','EXECUTE') AS new_access`,
        [name],
      );
      expect(rights.rows).toEqual([
        { table_access: false, lock_access: false, fixture_access: false, new_access: false },
      ]);
    }
  });

  it.each([
    { table: "refunds", detail: "환불 기록" },
    { table: "ledger_writes", detail: "장부 쓰기 기록" },
    { table: "ledger_rows", detail: undefined },
    { table: "kept_records", detail: undefined },
  ])("$table 기록이 있으면 삭제를 중단하고 시연 자료를 보존한다", async ({ table, detail }) => {
    const seeded = await ok(await post("seed"));
    await ok(await post("deposit", { paymentRequestId: seeded.orders[0]?.paymentRequestId, amount: 34000 }));
    await ok(await post("job", { job: "day_before_notice" }));
    const order = (
      await isolated.db.query<{ id: string }>("SELECT id FROM orders WHERE shop_id=$1 AND order_no='DEMO0002'", [
        DEMO_SHOP_ID,
      ])
    ).rows[0]?.id;
    expect(order).toBeDefined();
    const getState = async () => ok(await app.request(`${origin}/api/operator/demo`, { headers: { cookie } }, env));
    try {
      if (table === "refunds") {
        await isolated.db.query(
          `INSERT INTO refunds (shop_id, order_id, cause, cancelled_order_id, event_key, decision, amount,
             calculated_amount, calc_basis)
           VALUES ($1,$2,'customer_cancel',$2,'refund:'||$2::uuid::text||':customer_cancel','none',0,0,'{}')`,
          [DEMO_SHOP_ID, order],
        );
      } else if (table === "kept_records") {
        await isolated.db.query(
          `INSERT INTO kept_records (shop_id, order_id, finished_at, contract_keep_until)
           VALUES ($1,$2,$3,$3::timestamptz+interval '5 years')`,
          [DEMO_SHOP_ID, order, now],
        );
      } else {
        const ledgerRow = (
          await isolated.db.query<{ id: string }>(
            "INSERT INTO ledger_rows (shop_id, order_id) VALUES ($1,$2) RETURNING id",
            [DEMO_SHOP_ID, order],
          )
        ).rows[0]?.id;
        if (table === "ledger_writes") {
          await isolated.db.query(
            `INSERT INTO ledger_writes (shop_id, ledger_row_id, event_key, event_kind)
             VALUES ($1,$2,'ledger:synthetic-confirmation:confirmed','confirmed')`,
            [DEMO_SHOP_ID, ledgerRow],
          );
        }
      }
      const before = await getState();
      const key = newRequestKey();
      const response = await post("clear", {}, key);
      expect(response.status).toBe(409);
      const problem = (await response.json()) as { code: string; title: string; detail?: string };
      expect(problem.code).toBe("demo_reset_blocked");
      expect(problem.title).toBe("시연 가게에 지우기 범위 밖 기록(장부·보관 기록 등)이 있어 초기화하지 않았어요");
      expect(problem.detail).toBe(detail);
      const replay = await post("clear", {}, key);
      expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
      expect(replay.status).toBe(409);
      const replayedProblem = (await replay.json()) as typeof problem;
      expect(replayedProblem).toMatchObject({ code: problem.code, title: problem.title });
      expect(replayedProblem.detail).toBe(detail);
      expect(await getState()).toEqual(before);
      expect((await isolated.db.query(`SELECT id FROM ${table} WHERE shop_id=$1`, [DEMO_SHOP_ID])).rowCount).toBe(1);
    } finally {
      for (const name of ["ledger_writes", "ledger_rows", "refunds", "kept_records"]) {
        await isolated.db.query(`DELETE FROM ${name} WHERE shop_id=$1`, [DEMO_SHOP_ID]);
      }
      expect((await ok(await post("clear"))).seeded).toBe(false);
    }
  });

  it("TASK-135: 시연 초기화는 사진·동의·포트폴리오를 지우고 기존 파일 삭제로 넘긴다", async () => {
    await ok(await post("seed"));
    const storage = new MemoryStore();
    const key = `shops/${DEMO_SHOP_ID}/completion_photo/${newUuid()}`;
    await storage.put(key, Uint8Array.of(1), "image/jpeg");
    const photo = (
      await isolated.db.query<{ id: string; order_id: string }>(
        `WITH chosen AS (
        SELECT id,order_id FROM productions WHERE shop_id=$1 AND completed_at IS NOT NULL ORDER BY id LIMIT 1
      ), saved AS (
        INSERT INTO completion_photos(shop_id,production_id,position,storage_key,content_type,byte_size)
        SELECT $1,id,1,$2,'image/jpeg',1 FROM chosen RETURNING id
      ) SELECT saved.id,chosen.order_id FROM saved CROSS JOIN chosen`,
        [DEMO_SHOP_ID, key],
      )
    ).rows[0];
    if (photo === undefined) throw new Error("missing synthetic completed order");
    await isolated.db.query(
      `WITH saved AS (
        INSERT INTO photo_consents(shop_id,order_id,scope,completion_photo_id,consented,publishable)
          VALUES($1,$2,'completion_photo',$3,true,true) RETURNING id
      ) INSERT INTO portfolio_items(shop_id,photo_consent_id,completion_photo_id) SELECT $1,id,$3 FROM saved`,
      [DEMO_SHOP_ID, photo.order_id, photo.id],
    );
    expect((await ok(await post("clear"))).seeded).toBe(false);
    for (const [table, column] of [
      ["completion_photos", "id"],
      ["photo_consents", "completion_photo_id"],
      ["portfolio_items", "completion_photo_id"],
    ])
      expect(
        (await isolated.db.query(`SELECT id FROM ${table} WHERE shop_id=$1 AND ${column}=$2`, [DEMO_SHOP_ID, photo.id]))
          .rowCount,
      ).toBe(0);
    const deletion = (
      await isolated.db.query<{ id: string }>(
        "SELECT id FROM file_deletions WHERE shop_id=$1 AND source='completion_photo' AND storage_key=$2",
        [DEMO_SHOP_ID, key],
      )
    ).rows[0];
    if (!deletion) throw new Error("missing synthetic file deletion");
    const purge = shopRequestDb(createShopScope(DEMO_SHOP_ID, { kind: "job", job: "purge" }), isolated.db);
    expect(await deleteQueuedFile(purge, storage, deletion.id, now)).toBe("deleted");
    expect(storage.keys()).toHaveLength(0);
  });

  it("초기화 중 예상 밖 데이터베이스 오류는 내부 정보 없는 500을 반환한다", async () => {
    await ok(await post("seed"));
    // 별도 연결에서 일정 시간만 잠가 0059에서 FK 위반과 다른 오류가 나도록 한다.
    const locked = isolated.connect();
    try {
      await locked.query("BEGIN");
      await locked.query("LOCK TABLE public.operator_demo_deposits IN SHARE MODE");
      const probe = createApp({
        connect: () => connect(true),
        services: { now: () => now },
      });
      const request = new Request(`${origin}/api/operator/demo/clear`, {
        method: "POST",
        body: "{}",
        headers: {
          cookie,
          origin,
          "content-type": "application/json",
          "Idempotency-Key": newRequestKey(),
          "cf-connecting-ip": "192.0.2.15",
        },
      });
      const response = await probe.fetch(request, env);
      expect(response.status).toBe(500);
      const problem = await response.json();
      expect(problem).toMatchObject({ code: "internal" });
      expect(problem).not.toHaveProperty("detail");
    } finally {
      await locked.query("ROLLBACK");
      await locked.close();
      expect((await ok(await post("clear"))).seeded).toBe(false);
    }
  });

  it("시연 기록의 생성·재생·수신·대조·예약 작업과 삭제를 다른 가게 밖에서 실행한다", async () => {
    const realShop = await createShop(isolated.db, "[시연] 이름만 비슷한 일반 가게");
    await isolated.db.query(
      `UPDATE payment_requests SET issued_at=$2::timestamptz-interval '2 days', delivered_at=$2::timestamptz-interval '2 days',
         due_at=$2::timestamptz-interval '1 hour',due_cap_at=$2::timestamptz+interval '1 day' WHERE id=$1`,
      [realShop.paymentRequestId, now],
    );
    const otherCard = (
      await isolated.db.query<{ id: string }>(
        `INSERT INTO confirm_cards(shop_id,consultation_id,customer_id,card_key,kind,draft_id,draft_revision,payload,created_at,expires_at)
       VALUES($1,$2,$3,$4,'order_request',$5,1,'{}',$6,$6::timestamptz+interval '30 minutes') RETURNING id`,
        [realShop.shopId, realShop.consultationId, realShop.customerId, crypto.randomUUID(), realShop.draftId, now],
      )
    ).rows[0];
    const otherHandoff = (
      await isolated.db.query<{ id: string }>(
        "INSERT INTO handoffs(shop_id,consultation_id,source_message_id,reason) VALUES($1,$2,$3,'cannot_answer') RETURNING id",
        [realShop.shopId, realShop.consultationId, realShop.messageId],
      )
    ).rows[0];
    if (!otherCard || !otherHandoff) throw new Error("다른 합성 가게의 기록 없음");
    await isolated.db.query(
      `INSERT INTO production_undos(shop_id,order_id,production_id,mark,marked_at,undone_at)
       VALUES($1,$2,$3,'production_started',$4,$4)`,
      [realShop.shopId, realShop.orderId, newUuid(), now],
    );
    const otherDepositId = newUuid();
    await expect(
      isolated.db.query(
        `INSERT INTO operator_demo_deposits(id,shop_id,payment_request_id,amount,received_at)
       VALUES($1,$2,$3,35000,$4)`,
        [otherDepositId, realShop.shopId, realShop.paymentRequestId, now],
      ),
    ).rejects.toMatchObject({ code: "23514", constraint: "operator_demo_deposits_shop_id_check" });
    const before = await snapshotShop(isolated.db, realShop);
    const countDemoLogs = async () =>
      (
        await isolated.db.query(
          "SELECT action FROM access_logs WHERE shop_id=$1 AND operator_id=$2 AND api_id='API-085'",
          [DEMO_SHOP_ID, operatorId],
        )
      ).rowCount;
    const logsBefore = await countDemoLogs();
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
      expect(
        (await post("card-action", { guest: 0, action: "order_confirm", cardKey: `demo_${otherCard.id}` })).status,
      ).toBe(404);
      expect((await post("owner-answer", { handoffId: otherHandoff.id, answer: "합성 답변" })).status).toBe(404);
      expect(await snapshotShop(isolated.db, realShop)).toEqual(before);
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
      const previous = await isolated.db.query<{ id: string; customer_id: string }>(
        `SELECT c.id,c.customer_id FROM consultations c JOIN customers u ON u.id=c.customer_id
         WHERE c.shop_id=$1 AND u.kakao_user_key=$2 AND c.status NOT IN ('ended','deleted')`,
        [DEMO_SHOP_ID, "siljang-demo-guest-0"],
      );
      expect(previous.rowCount).toBe(1);
      const handoffs = await isolated.db.query<{ id: string }>(
        "SELECT id FROM handoffs WHERE shop_id=$1 AND consultation_id=$2 AND status='open'",
        [DEMO_SHOP_ID, previous.rows[0]?.id],
      );
      expect(handoffs.rowCount).toBeGreaterThan(0);
      await isolated.db.query("UPDATE consultations SET turn_trace_id=$2,turn_started_at=$3 WHERE id=$1", [
        previous.rows[0]?.id,
        "synthetic-busy",
        now,
      ]);
      expect((await post("new-consultation", { guest: 0 })).status).toBe(409);
      await isolated.db.query("UPDATE consultations SET turn_trace_id=NULL,turn_started_at=NULL WHERE id=$1", [
        previous.rows[0]?.id,
      ]);
      const newKey = newRequestKey();
      await ok(await post("new-consultation", { guest: 0 }, newKey));
      expect((await post("new-consultation", { guest: 0 }, newKey)).headers.get("Idempotency-Replayed")).toBe("true");
      expect((await post("new-consultation", { guest: 4 })).status).toBe(422);
      await expect(
        isolated.db.query("SELECT public.operator_demo_new_consultation($1,$2,$3)", [operatorId, realShop.shopId, 0]),
      ).rejects.toThrow();
      await expect(
        isolated.db.query("SELECT public.operator_demo_new_consultation($1,$2,$3)", [operatorId, DEMO_SHOP_ID, 4]),
      ).rejects.toThrow();
      const audit = await isolated.db.query<{ subject_ids: string[] }>(
        "SELECT subject_ids FROM access_logs WHERE shop_id=$1 AND operator_id=$2 AND api_id='API-085' AND action='change' AND request_path='/api/operator/demo/new-consultation' ORDER BY accessed_at DESC LIMIT 1",
        [DEMO_SHOP_ID, operatorId],
      );
      expect(audit.rows[0]?.subject_ids).toEqual([previous.rows[0]?.customer_id]);
      const history = await isolated.db.query<{ id: string; customer_id: string; status: string }>(
        "SELECT id,customer_id,status FROM consultations WHERE shop_id=$1 AND customer_id=$2 ORDER BY opened_at,id",
        [DEMO_SHOP_ID, previous.rows[0]?.customer_id],
      );
      const closedHandoffs = await isolated.db.query(
        "SELECT id FROM handoffs WHERE shop_id=$1 AND consultation_id=$2 AND status='closed_no_answer' AND closed_at IS NOT NULL",
        [DEMO_SHOP_ID, previous.rows[0]?.id],
      );
      expect(closedHandoffs.rowCount).toBe(handoffs.rowCount);
      expect(history.rows).toHaveLength(2);
      expect(history.rows.find((row) => row.id === previous.rows[0]?.id)?.status).toBe("ended");
      expect(history.rows.filter((row) => row.status === "open")).toHaveLength(1);
      await ok(await post("message", { utterance: "새 상담 문의", guest: 0 }));
      const deposit = { paymentRequestId: state.orders[0]?.paymentRequestId, amount: 34000 };
      const key = newRequestKey();
      expect((await ok(await post("deposit", deposit, key))).deposits).toHaveLength(1);
      const replay = await post("deposit", deposit, key);
      expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
      expect(await ok(replay)).toMatchObject({ replayed: true, deposits: [{ amount: 34000 }] });
      expect((await post("deposit", { ...deposit, amount: 35000 }, key)).status).toBe(422);
      expect((await post("deposit", { ...deposit, paymentRequestId: realShop.paymentRequestId })).status).toBe(404);
      expect((await post("reconcile", { depositId: otherDepositId })).status).toBe(404);
      expect((await post("message", { shopId: realShop.shopId, guest: 0, utterance: "합성 문의" })).status).toBe(404);
      expect((await post("job", { job: "unregistered" })).status).toBe(422);
      expect((await post("job", { job: "payment_due", scheduledTime: now.getTime() })).status).toBe(422);
      expect((await post("job", { job: "ledger_write" })).status).toBe(422);
      expect((await post("job", { shopId: realShop.shopId, job: "payment_due" })).status).toBe(404);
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
      expect(
        (
          await isolated.db.query(
            `SELECT a.id FROM owner_alerts a JOIN owner_tasks t ON t.shop_id=a.shop_id AND t.id=a.owner_task_id
             WHERE t.shop_id=$1 AND t.payment_request_id=$2 AND t.kind='payment_overdue' AND a.kind='new_task'`,
            [DEMO_SHOP_ID, deposit.paymentRequestId],
          )
        ).rowCount,
      ).toBe(1);
      expect((await ok(await post("job", { job: "day_before_notice" }))).result).toMatchObject({ changed: 1 });
      expect((await ok(await post("job", { job: "day_before_notice" }))).result).toMatchObject({ changed: 0 });
      const disposition = await isolated.db.query(
        `SELECT public.record_order_disposition(o.shop_id,o.id,s.owner_id,o.lock_version::text,
          'handover','pickup',true) AS outcome FROM orders o JOIN shops s ON s.id=o.shop_id
         WHERE o.shop_id=$1 AND o.status='confirmed'`,
        [DEMO_SHOP_ID],
      );
      expect(disposition.rows).toEqual([{ outcome: "done" }]);
      expect(
        (
          await isolated.db.query("SELECT id FROM notifications WHERE shop_id=$1 AND kind='review_request'", [
            DEMO_SHOP_ID,
          ])
        ).rowCount,
      ).toBe(1);
      for (const table of ["ledger_rows", "ledger_writes", "refunds", "kept_records"]) {
        expect((await isolated.db.query(`SELECT id FROM ${table} WHERE shop_id=$1`, [DEMO_SHOP_ID])).rowCount).toBe(0);
      }
      await isolated.db.query(
        `INSERT INTO production_undos(shop_id,order_id,production_id,mark,marked_at,undone_at)
         SELECT shop_id,order_id,id,'production_started',$2,$2 FROM productions WHERE shop_id=$1`,
        [DEMO_SHOP_ID, now],
      );
      expect(
        (await isolated.db.query("SELECT id FROM production_undos WHERE shop_id=$1", [DEMO_SHOP_ID])).rowCount,
      ).toBeGreaterThan(0);
      expect((await ok(await post("clear"))).seeded).toBe(false);
      for (const table of ["orders", "productions", "notifications"]) {
        expect((await isolated.db.query(`SELECT id FROM ${table} WHERE shop_id=$1`, [DEMO_SHOP_ID])).rowCount).toBe(0);
      }
      expect(
        (await isolated.db.query("SELECT id FROM production_undos WHERE shop_id=$1", [DEMO_SHOP_ID])).rowCount,
      ).toBe(0);
      expect(
        (await isolated.db.query("SELECT id FROM production_undos WHERE shop_id=$1", [realShop.shopId])).rowCount,
      ).toBe(1);
      expect((await ok(await post("clear"))).deposits).toEqual([]);
      const queue = await app.request(`${origin}/api/operator/shops?status=pending`, { headers: { cookie } }, env);
      expect(queue.status).toBe(200);
      const queueText = await queue.text();
      expect(queueText).toContain(realShop.shopId);
      expect(queueText).not.toContain(DEMO_SHOP_ID);
      expect(await snapshotShop(isolated.db, realShop)).toEqual(before);
      expect(await countDemoLogs()).toBe(logsBefore + 14);
      expect(outside).not.toHaveBeenCalled();
    } finally {
      outside.mockRestore();
    }
  });

  it("결제 확인 요청은 기한 상한에 이르면 만료하고 가예약을 해제한다", async () => {
    const seeded = await ok(await post("seed"));
    try {
      const paymentRequestId = seeded.orders[0]?.paymentRequestId;
      expect(paymentRequestId).toBeDefined();
      const dueAt = new Date(+now + 30 * 60_000);
      const dueCapAt = new Date(+now + 60 * 60_000);
      await isolated.db.query("UPDATE payment_requests SET due_at=$3,due_cap_at=$4 WHERE shop_id=$1 AND id=$2", [
        DEMO_SHOP_ID,
        paymentRequestId,
        dueAt,
        dueCapAt,
      ]);
      await ok(await post("card-action", { guest: 1, latest: true, action: "payment_claim_show" }));
      const claimed = await ok(await post("card-action", { guest: 1, latest: true, action: "payment_claim_confirm" }));
      expect(claimed.orders[0]).toMatchObject({ status: "awaiting_payment", paymentStatus: "claimed" });

      requestTime = new Date(+dueCapAt - 1);
      const beforeCap = await ok(await post("job", { job: "payment_due" }));
      expect(beforeCap.result).toEqual({ job: "payment_due", changed: 0 });
      expect(beforeCap.orders[0]).toMatchObject({ status: "awaiting_payment", paymentStatus: "claimed" });

      requestTime = dueCapAt;
      const expired = await ok(await post("job", { job: "payment_due" }));
      expect(expired.result).toEqual({ job: "payment_due", changed: 1 });
      expect(expired.orders[0]).toMatchObject({ status: "payment_overdue", paymentStatus: "expired" });
      expect(
        (
          await isolated.db.query(
            "SELECT status,release_reason FROM slot_holds WHERE shop_id=$1 AND payment_request_id=$2",
            [DEMO_SHOP_ID, paymentRequestId],
          )
        ).rows,
      ).toEqual([{ status: "released", release_reason: "payment_overdue" }]);
      expect(
        (
          await isolated.db.query(
            "SELECT kind,wait_status FROM owner_tasks WHERE shop_id=$1 AND payment_request_id=$2 ORDER BY kind",
            [DEMO_SHOP_ID, paymentRequestId],
          )
        ).rows,
      ).toMatchObject([{ kind: "payment_claim", wait_status: "closed_no_answer" }, { kind: "payment_overdue" }]);
      expect((await ok(await post("job", { job: "payment_due" }))).result).toEqual({ job: "payment_due", changed: 0 });
    } finally {
      requestTime = now;
      await ok(await post("clear"));
    }
  });

  it.each([
    [35_000, "paid", "confirmed", "order_confirmed"],
    [34_000, "mismatch", "awaiting_payment", "payment_mismatch"],
  ] as const)(
    "기록한 %i원은 대조 명령에서만 반영하고 같은 요청 키의 효과는 한 번만 남긴다",
    async (amount, paymentStatus, orderStatus, notice) => {
      const outside = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("시연의 외부 호출 금지"));
      try {
        const state = await ok(await post("seed", { shopId: DEMO_SHOP_ID }));
        const paymentRequestId = state.orders[0]?.paymentRequestId;
        expect(state).toMatchObject({ availableShop: { id: DEMO_SHOP_ID, name: "[시연] 달빛 케이크" } });
        const start = logs.lines.length;
        const markers = ["합성손님로그표식", "010-0000-0009", "demo-log-marker@example.com"];
        await ok(await post("message", { shopId: DEMO_SHOP_ID, guest: 0, utterance: markers.join(" ") }));
        const deposit = await ok(await post("deposit", { shopId: DEMO_SHOP_ID, paymentRequestId, amount }));
        expect(deposit.orders[0]).toMatchObject({ status: "awaiting_payment", paymentStatus: "open" });
        expect(deposit.deposits).toEqual([expect.objectContaining({ amount })]);
        const depositId = deposit.deposits[0]?.id;
        expect(typeof depositId).toBe("string");
        expect((await post("reconcile", { depositId: newUuid() })).status).toBe(404);
        expect((await post("reconcile", { depositId, amount: 1 })).status).toBe(422);
        await isolated.db.query(
          `INSERT INTO ledger_links(shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref)
           VALUES($1,$2,'합성 장부','{}',$3)`,
          [DEMO_SHOP_ID, newUuid(), newUuid()],
        );
        expect((await post("reconcile", { depositId })).status).toBe(409);
        await isolated.db.query("DELETE FROM ledger_links WHERE shop_id=$1", [DEMO_SHOP_ID]);
        const key = newRequestKey();
        const reconciled = await post("reconcile", { shopId: DEMO_SHOP_ID, depositId }, key);
        expect(reconciled.status, logs.lines.slice(start).join("\n")).toBe(200);
        const response = await ok(reconciled);
        expect(response.orders[0]).toMatchObject({ status: orderStatus, paymentStatus });
        const replay = await post("reconcile", { shopId: DEMO_SHOP_ID, depositId }, key);
        expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
        expect((await ok(replay)).deposits).toHaveLength(1);
        expect(
          (
            await isolated.db.query("SELECT kind,status FROM notifications WHERE shop_id=$1 AND kind=$2", [
              DEMO_SHOP_ID,
              notice,
            ])
          ).rows,
        ).toEqual([{ kind: notice, status: "deferred" }]);
        expect(
          (await isolated.db.query("SELECT id FROM ledger_writes WHERE shop_id=$1", [DEMO_SHOP_ID])).rowCount,
        ).toBe(0);
        const audit = await isolated.db.query<{ action: string; subject_ids: string[] }>(
          `SELECT action,subject_ids FROM access_logs WHERE shop_id=$1 AND operator_id=$2
           AND request_path='/api/operator/demo/reconcile' AND api_id='API-085'
           AND subject_ids @> (SELECT jsonb_build_array(customer_id) FROM orders WHERE shop_id=$1 AND order_no='DEMO0001')
           ORDER BY action`,
          [DEMO_SHOP_ID, operatorId],
        );
        expect(audit.rows).toEqual([
          { action: "change", subject_ids: [expect.any(String)] },
          { action: "read", subject_ids: [expect.any(String)] },
        ]);
        const auditRecords = await isolated.db.query(
          "SELECT * FROM access_logs WHERE shop_id=$1 AND operator_id=$2 AND request_path LIKE '/api/operator/demo/%'",
          [DEMO_SHOP_ID, operatorId],
        );
        const operational = logs.lines.slice(start);
        expect(operational.length).toBeGreaterThan(0);
        for (const marker of markers) {
          expect(operational.join("\n")).not.toContain(marker);
          expect(JSON.stringify(auditRecords.rows)).not.toContain(marker);
        }
        expect(outside).not.toHaveBeenCalled();
      } finally {
        outside.mockRestore();
        await ok(await post("clear"));
      }
    },
  );

  it("시연 초기화는 폐기한 미수령 주문과 제작 기록을 지운다", async () => {
    await ok(await post("seed"));
    await isolated.db.transaction(async (tx) => {
      // 시연 기준일과 무관하게 실제 서버 시각으로 픽업 일시가 지난 주문을 만든다.
      await tx.query(
        `WITH moved AS (
           UPDATE orders SET pickup_at=now()-interval '1 hour',
             pickup_day=((now()-interval '1 hour') AT TIME ZONE 'Asia/Seoul')::date
           WHERE shop_id=$1 AND status='confirmed' RETURNING id,pickup_at
         )
         UPDATE order_details d SET pickup_at=m.pickup_at FROM moved m WHERE d.order_id=m.id`,
        [DEMO_SHOP_ID],
      );
    });
    const missed = await isolated.db.query(
      `SELECT public.record_order_disposition(o.shop_id,o.id,s.owner_id,o.lock_version::text,
        'no_pickup',NULL,false) AS outcome FROM orders o JOIN shops s ON s.id=o.shop_id
       WHERE o.shop_id=$1 AND o.status='confirmed'`,
      [DEMO_SHOP_ID],
    );
    expect(missed.rows).toEqual([{ outcome: "done" }]);
    const discarded = await isolated.db.query(
      `SELECT public.record_order_disposition(o.shop_id,o.id,s.owner_id,o.lock_version::text,
        'discard',NULL,false) AS outcome FROM orders o JOIN shops s ON s.id=o.shop_id
       WHERE o.shop_id=$1 AND o.status='no_pickup'`,
      [DEMO_SHOP_ID],
    );
    expect(discarded.rows).toEqual([{ outcome: "done" }]);
    expect((await ok(await post("clear"))).seeded).toBe(false);
    expect((await isolated.db.query("SELECT id FROM productions WHERE shop_id=$1", [DEMO_SHOP_ID])).rowCount).toBe(0);
  });

  it("API-087: 모델 없이 결제 확인 카드를 표시하고 같은 처리기로 입금 알림을 한 번 저장한다", async () => {
    await ok(await post("seed"));
    try {
      const shown = await ok(await post("card-action", { guest: 1, latest: true, action: "payment_claim_show" }));
      expect(shown).toMatchObject({
        result: { outcome: "card_shown" },
        outbound: [
          expect.objectContaining({
            kind: "payment_claim",
            cardKey: expect.stringMatching(/^demo_/),
            buttons: ["결제 확인 요청", "입금자 이름이 달라요", "안 할래요"],
          }),
        ],
      });
      const cardKey = (shown as unknown as { outbound: { cardKey: string }[] }).outbound[0]?.cardKey;
      const body = { guest: 1, cardKey, action: "payment_claim_depositor", fields: { depositorName: "합성 입금자" } };
      const result = await ok(await post("card-action", body));
      expect(result).toMatchObject({
        result: { outcome: "payment_claimed" },
        orders: expect.arrayContaining([
          expect.objectContaining({ orderNo: "DEMO0001", status: "payment_overdue", paymentStatus: "claimed" }),
        ]),
      });
      expect(await ok(await post("card-action", body))).toMatchObject({ result: { outcome: "card_used" } });
      const saved = await isolated.db.query(
        `SELECT p.status,p.depositor_name,p.paid_at,
        (SELECT count(*)::int FROM owner_tasks t WHERE t.shop_id=p.shop_id AND t.payment_request_id=p.id AND t.kind='payment_claim') AS tasks
        FROM payment_requests p JOIN orders o ON o.shop_id=p.shop_id AND o.id=p.order_id WHERE p.shop_id=$1 AND o.order_no='DEMO0001'`,
        [DEMO_SHOP_ID],
      );
      expect(saved.rows).toEqual([{ status: "claimed", depositor_name: "합성 입금자", paid_at: null, tasks: 1 }]);
    } finally {
      await ok(await post("clear"));
    }
  });
  it("API-087: 합성 맞춤 주문 새 금액 확인과 마스킹된 결제 기한을 실제 처리기로 보인다", async () => {
    await ok(await post("seed"));
    try {
      await isolated.db.transaction(async (tx) => {
        const order = (
          await tx.query<{ id: string }>("SELECT id FROM orders WHERE shop_id=$1 AND order_no='DEMO0001'", [
            DEMO_SHOP_ID,
          ])
        ).rows[0];
        if (!order) throw new Error("합성 주문 없음");
        await tx.query(
          "UPDATE quotes q SET amount=25000,order_kind='custom' FROM order_details d WHERE d.order_id=$1 AND d.version=1 AND d.quote_id=q.id",
          [order.id],
        );
        await tx.query("UPDATE order_details SET amount=25000 WHERE order_id=$1 AND version=1", [order.id]);
        await tx.query(
          `INSERT INTO order_details SELECT(jsonb_populate_record(NULL::order_details,to_jsonb(d)||$2::jsonb)).*
          FROM order_details d WHERE d.order_id=$1 AND d.version=1`,
          [
            order.id,
            JSON.stringify({
              id: crypto.randomUUID(),
              version: 2,
              source: "owner_amount_change",
              amount: 35000,
              amount_change_reason: "합성 추가 장식",
            }),
          ],
        );
        await tx.query("UPDATE orders SET kind='custom',version=2,accepted_version=2,accepted_at=$2 WHERE id=$1", [
          order.id,
          now,
        ]);
        await tx.query(
          "UPDATE payment_requests SET requested_amount=25000,needs_amount_confirm=true,delivered_at=NULL,due_at=due_cap_at,card_payment_url='https://pay.example/synthetic-amount' WHERE order_id=$1",
          [order.id],
        );
        await tx.query(
          `INSERT INTO notifications(shop_id,customer_id,consultation_id,order_id,kind,event_key,template_key,body,status)
          SELECT o.shop_id,o.customer_id,o.consultation_id,o.id,'payment_request','notice:'||p.id::text||':payment_request','payment_request:v1','결제 안내를 확인해 주세요','deferred'
          FROM orders o JOIN payment_requests p ON p.order_id=o.id WHERE o.id=$1`,
          [order.id],
        );
      });
      const shown = await ok(await post("card-action", { guest: 1, latest: true, action: "amount_confirm_show" }));
      expectSchema("OperatorDemoCardActionState", shown);
      expect(shown).toMatchObject({
        result: { outcome: "card_shown" },
        outbound: [
          expect.objectContaining({
            title: "새 금액 확인",
            buttons: ["이 금액으로 할게요", "안 할래요"],
            cardKey: expect.stringMatching(/^demo_/),
          }),
        ],
      });
      expect(JSON.stringify(shown)).not.toContain("계좌번호");
      expect(JSON.stringify(shown)).not.toContain("https://pay.example/synthetic-amount");
      const cardKey = (shown as unknown as { outbound: { cardKey: string }[] }).outbound[0]?.cardKey;
      const result = await ok(await post("card-action", { guest: 1, cardKey, action: "amount_confirm_confirm" }));
      expectSchema("OperatorDemoCardActionState", result);
      expect(result).toMatchObject({ result: { outcome: "amount_confirmed" } });
      expect(JSON.stringify(result)).toContain("계좌번호 [MASKED]");
      const due = toShopLocal(new Date(now.getTime() + 12 * 3600000), "Asia/Seoul");
      expect(JSON.stringify(result)).toContain(`${due.date} ${due.time}까지 보내 주세요`);
      expect(JSON.stringify(result)).not.toContain("https://pay.example/synthetic-amount");
    } finally {
      await ok(await post("clear"));
    }
  });
  it("AI 호출 없이 생성한 실제 시연 주문은 사전합성 자료와 함께 안전하게 정리한다", async () => {
    await ok(await post("seed"));
    try {
      await ok(await post("new-consultation", { guest: 0, isFriend: false }));
      const recipient = (
        await isolated.db.query<{ id: string; customer_id: string }>(
          `SELECT c.id,c.customer_id FROM consultations c JOIN customers u ON u.id=c.customer_id
          WHERE c.shop_id=$1 AND u.kakao_user_key='siljang-demo-guest-0' AND c.status='open'`,
          [DEMO_SHOP_ID],
        )
      ).rows[0];
      if (!recipient) throw new Error("합성 상담 없음");
      const original = (
        await isolated.db.query<{ id: string; quote_id: string }>(
          "SELECT d.id,q.id AS quote_id FROM order_drafts d JOIN quotes q ON q.draft_id=d.id WHERE d.shop_id=$1 AND d.status='submitted' LIMIT 1",
          [DEMO_SHOP_ID],
        )
      ).rows[0];
      if (!original) throw new Error("합성 초안 없음");
      const draftId = crypto.randomUUID(),
        quoteId = crypto.randomUUID();
      await isolated.db.query(
        "INSERT INTO order_drafts SELECT (jsonb_populate_record(NULL::order_drafts,to_jsonb(d)||$2::jsonb)).* FROM order_drafts d WHERE d.id=$1",
        [
          original.id,
          JSON.stringify({
            id: draftId,
            consultation_id: recipient.id,
            status: "active",
            pickup_day: "2026-12-03",
            lettering: "합성",
            colors: "분홍",
          }),
        ],
      );
      await isolated.db.query(
        "INSERT INTO quotes SELECT (jsonb_populate_record(NULL::quotes,to_jsonb(q)||$2::jsonb)).* FROM quotes q WHERE q.id=$1",
        [original.quote_id, JSON.stringify({ id: quoteId, draft_id: draftId })],
      );
      await showConfirmCard(
        shopRequestDb(createShopScope(DEMO_SHOP_ID, { kind: "customer", channelId: DEMO_CHANNEL_ID }), isolated.db),
        { kind: "order_request", draftId, customerId: recipient.customer_id, consultationId: recipient.id, now },
      );
      expect(await ok(await post("card-action", { guest: 0, latest: true, action: "order_confirm" }))).toMatchObject({
        result: { outcome: "order_requested" },
      });
      expect(
        (await isolated.db.query("SELECT id FROM orders WHERE shop_id=$1 AND draft_id=$2", [DEMO_SHOP_ID, draftId]))
          .rowCount,
      ).toBe(1);
      expect((await ok(await post("clear"))).seeded).toBe(false);
      expect((await isolated.db.query("SELECT id FROM orders WHERE shop_id=$1", [DEMO_SHOP_ID])).rowCount).toBe(0);
    } finally {
      await post("clear");
    }
  });

  it("새 상담은 닫은 인계 안내만 폐기하고 주문 알림은 보존한다", async () => {
    await ok(await post("seed"));
    try {
      await ok(await post("message", { guest: 2, utterance: "합성 문의" }));
      const old = await isolated.db.query<{ id: string; customer_id: string }>(
        `SELECT c.id,c.customer_id FROM consultations c JOIN customers u ON u.id=c.customer_id
         WHERE c.shop_id=$1 AND u.kakao_user_key='siljang-demo-guest-2' AND c.status NOT IN ('ended','deleted')`,
        [DEMO_SHOP_ID],
      );
      const previous = old.rows[0];
      const handoffNotice = await isolated.db.query<{ id: string }>(
        `INSERT INTO messages(shop_id,consultation_id,direction,author,kind,body_masked,delivery,created_at)
         VALUES($1,$2,'outbound','system','text',$3,'deferred',$4) RETURNING id`,
        [DEMO_SHOP_ID, previous?.id, KAKAO_HANDOFF_TEXT, now],
      );
      const orderNotice = await isolated.db.query<{ id: string }>(
        `INSERT INTO notifications(shop_id,customer_id,consultation_id,order_id,kind,event_key,template_key,body,status,created_at)
         SELECT $1,$2,$3,o.id,'order_confirmed','notice:'||o.id::text||':order_confirmed','order_confirmed','합성 주문 안내','deferred',$4
         FROM orders o WHERE o.shop_id=$1 AND o.customer_id=$2 AND o.status='confirmed' RETURNING id`,
        [DEMO_SHOP_ID, previous?.customer_id, previous?.id, now],
      );
      expect(orderNotice.rowCount).toBe(1);
      await ok(await post("new-consultation", { guest: 2 }));
      const saved = await isolated.db.query<{ delivery: string; body_masked: string }>(
        "SELECT delivery,body_masked FROM messages WHERE id=$1",
        [handoffNotice.rows[0]?.id],
      );
      expect(saved.rows).toEqual([{ delivery: "failed", body_masked: KAKAO_HANDOFF_TEXT }]);
      expect(
        (await isolated.db.query("SELECT status FROM notifications WHERE id=$1", [orderNotice.rows[0]?.id])).rows,
      ).toEqual([{ status: "deferred" }]);
      await ok(await post("message", { guest: 2, utterance: "새 문의" }));
      expect(
        (await isolated.db.query("SELECT status FROM notifications WHERE id=$1", [orderNotice.rows[0]?.id])).rows,
      ).toEqual([{ status: "delivered_on_reply" }]);
    } finally {
      await post("clear");
    }
  });

  it("새 상담에서 같은 문구를 새 요청 키로 받고 같은 키 재전송은 한 번만 처리한다", async () => {
    await ok(await post("seed"));
    try {
      const body = { guest: 0, utterance: "같은 합성 문의" };
      await ok(await post("message", body));
      await ok(await post("new-consultation", { guest: 0 }));
      const key = newRequestKey();
      await ok(await post("message", body, key));
      expect((await post("message", body, key)).headers.get("Idempotency-Replayed")).toBe("true");
      const messages = await isolated.db.query<{ consultation_id: string }>(
        "SELECT consultation_id FROM messages WHERE shop_id=$1 AND direction='inbound' AND body_masked=$2",
        [DEMO_SHOP_ID, body.utterance],
      );
      expect(messages.rowCount).toBe(2);
      expect(new Set(messages.rows.map((row) => row.consultation_id)).size).toBe(2);
    } finally {
      await post("clear");
    }
  });

  it("시연 메시지는 내 주문 원본을 서버에서만 표시하고 다른 손님 번호를 숨긴다", async () => {
    await ok(await post("seed"));
    const outside = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("외부 호출 금지"));
    try {
      await isolated.db.query(
        "UPDATE order_details SET allergy_consent='agreed',allergy_answer='시연비공개알레르기' WHERE shop_id=$1 AND order_id=(SELECT id FROM orders WHERE shop_id=$1 AND order_no='DEMO0002')",
        [DEMO_SHOP_ID],
      );
      for (const realAi of [false, true]) {
        const own = await ok(await post("message", { guest: 2, utterance: "내 주문", realAi }));
        expect(own.result).toMatchObject({ outcome: "card_shown" });
        expect(JSON.stringify(own.result.card)).toContain("DEMO0002");
        expect(JSON.stringify(own.result.card)).toContain("주문 확정");
        expect(JSON.stringify(own.result.card)).not.toContain("시연손님");
        expect(JSON.stringify(own.result.card)).not.toContain("010-0000");
        expect(JSON.stringify(own.result.card)).not.toContain("시연비공개알레르기");
        const foreign = await ok(await post("message", { guest: 0, utterance: "DEMO0002 내 주문", realAi }));
        const missing = await ok(await post("message", { guest: 0, utterance: "ZZZZZZZZ 내 주문", realAi }));
        expect(foreign.result).toEqual(missing.result);
        expect(foreign.result).toMatchObject({ outcome: "answered" });
        expect(JSON.stringify(foreign.result.card)).toContain("찾을 수 없는 주문");
        expect(JSON.stringify(foreign.result.card)).not.toContain("DEMO0002");
        expect(JSON.stringify(foreign.result.card)).not.toContain("35,000");
        // 새 요청의 카카오 수신 지문은 시연 요청 키로 분리된다.
      }
      expect(outside).not.toHaveBeenCalled();
      expect(await isolated.db.query("SELECT id FROM ai_calls WHERE shop_id=$1", [DEMO_SHOP_ID])).toMatchObject({
        rowCount: 0,
      });
      expect(await isolated.db.query("SELECT id FROM handoffs WHERE shop_id=$1", [DEMO_SHOP_ID])).toMatchObject({
        rowCount: 0,
      });
    } finally {
      outside.mockRestore();
      await post("clear");
    }
  });

  it("시연 인계 상세와 공통 답변: 친구는 모의 즉시 전달, 비친구는 다음 수신, 같은 키는 다시 실행하지 않음", async () => {
    await ok(await post("seed"));
    const outside = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("외부 발신 금지"));
    const handoffs = async (guest: number) => {
      const res = await app.request(
        `${origin}/api/operator/demo/handoffs?guest=${guest}`,
        {
          headers: { cookie, "cf-connecting-ip": "192.0.2.15" },
        },
        env,
      );
      expect(res.status).toBe(200);
      const data = await res.json();
      expectSchema("OperatorDemoHandoffs", data);
      return data as {
        handoffs: {
          handoffId: string;
          status: string;
          customerChannelFriend: boolean;
          tasks: { closedAt: string | null }[];
          alerts: unknown[];
        }[];
      };
    };
    try {
      await ok(await post("new-consultation", { guest: 0, isFriend: false }));
      const created = await ok(await post("message", { guest: 0, utterance: "합성 문의" }));
      expect(created).toMatchObject({ guestState: { isFriend: false }, outbound: [{ channelAdd: true }] });
      const list = await handoffs(0);
      expect(list.handoffs).toHaveLength(1);
      const h = list.handoffs[0];
      if (!h) throw new Error("합성 인계가 없음");
      expect(h).toMatchObject({
        status: "open",
        customerChannelFriend: false,
        tasks: [{ closedAt: null }],
        alerts: [expect.any(Object)],
      });
      const answer = { handoffId: h.handoffId, answer: "합성 답변 원문입니다." };
      expect((await post("owner-answer", answer, newRequestKey(), "https://other.example")).status).toBe(401);
      const noKey = await app.request(
        `${origin}/api/operator/demo/owner-answer`,
        {
          method: "POST",
          headers: {
            cookie,
            origin,
            "content-type": "application/json",
            "cf-connecting-ip": "192.0.2.15",
          },
          body: JSON.stringify(answer),
        },
        env,
      );
      expect(noKey.status).toBe(422);
      const key = newRequestKey();
      const done = await ok(await post("owner-answer", answer, key));
      expectSchema("OperatorDemoOwnerAnswerState", done);
      expect(done).toMatchObject({
        result: { delivery: "deferred", simulated: true, handoff: { status: "answered" } },
        outbound: [],
      });
      expect((await post("owner-answer", answer, key)).headers.get("Idempotency-Replayed")).toBe("true");
      expect((await post("owner-answer", { ...answer, answer: "다른 합성 답변" }, key)).status).toBe(422);
      expect(typeof (await handoffs(0)).handoffs[0]?.tasks[0]?.closedAt).toBe("string");
      expect(await ok(await post("message", { guest: 0, utterance: "다음 문의" }))).toMatchObject({
        outbound: [expect.objectContaining({ body: answer.answer }), expect.any(Object)],
      });
      const notices = await isolated.db.query(
        "SELECT status FROM notifications WHERE shop_id=$1 AND kind='owner_reply'",
        [DEMO_SHOP_ID],
      );
      expect(notices.rows).toEqual([{ status: "delivered_on_reply" }]);
      await ok(await post("new-consultation", { guest: 2 }));
      await ok(await post("message", { guest: 2, utterance: "친구 문의" }));
      expect(await ok(await post("owner-answer", { latestForGuest: 2, answer: "친구 합성 답변" }))).toMatchObject({
        result: { delivery: "sent", simulated: true, handoff: { status: "answered" } },
        outbound: [expect.objectContaining({ body: "친구 합성 답변" })],
      });
      expect(
        (
          await post(
            "card-action",
            { guest: 0, latest: true, action: "orderer_submit" },
            newRequestKey(),
            "https://other.example",
          )
        ).status,
      ).toBe(401);
      expect((await post("card-action", { guest: 4, latest: true, action: "order_cancel" })).status).toBe(422);
      expect(outside).not.toHaveBeenCalled();
    } finally {
      outside.mockRestore();
      await post("clear");
    }
  });

  it("실제 AI의 중복 요청·인계·재시도·초기화에서 추가 모델 호출과 카카오 발신을 막는다", async () => {
    const model = "claude-haiku-5-5";
    let start = () => {};
    let release = () => {};
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let providerStatus: number | undefined;
    let paidNow = now;
    let busyConsultation: string | undefined;
    let failMasking = false;
    let invalidOnce = false;
    let forcedOutput: Readonly<Record<string, unknown>> | undefined;
    const vendor = recordingFetch(async () => {
      start();
      await held;
      if (providerStatus !== undefined)
        return Response.json({ type: "error", error: { type: "synthetic_error" } }, { status: providerStatus });
      const invalid = invalidOnce;
      invalidOnce = false;
      return sseResponse(
        anthropicStream(
          model,
          JSON.stringify(
            invalid
              ? { reply: "가".repeat(601) }
              : (forcedOutput ?? {
                  reply: "문구를 적을게요.",
                  draft_patch: { lettering: "생일 축하" },
                }),
          ),
          { input: 100, output: 150, cacheWrite: 800, cacheRead: 0 },
        ),
      );
    });
    const privacyPolicy = {
      transfers: ["anthropic", "supabase", "cloudflare"].map((recipient) => ({
        recipient,
        country: "합성 국가",
        personalData: "마스킹한 합성 대화",
        whenAndHow: "상담 시 암호화 전송",
        purposeAndRetention: "합성 상담 검증",
        howToRefuse: "시연 중단",
      })),
    };
    const wait = vi.fn(async (ms: number) => {
      if (ms === KAKAO_CALLBACK_RETRY_SECONDS * 1000 && busyConsultation !== undefined) {
        const source = await isolated.db.query<{ kakao_callback_claim_until: Date | null }>(
          "SELECT kakao_callback_claim_until FROM messages WHERE shop_id=$1 AND trace_id=$2 AND kakao_callback_enc IS NOT NULL",
          [DEMO_SHOP_ID, DEMO_AI_TRACE],
        );
        expect(source.rows).toEqual([{ kakao_callback_claim_until: null }]);
        await isolated.db.query(
          "UPDATE consultations SET turn_trace_id=NULL,turn_started_at=NULL WHERE shop_id=$1 AND id=$2",
          [DEMO_SHOP_ID, busyConsultation],
        );
        busyConsultation = undefined;
        paidNow = new Date(paidNow.getTime() + ms);
      }
      if (providerStatus === 429)
        await isolated.db.query("UPDATE shops SET daily_ai_cost_limit_krw=0 WHERE id=$1", [DEMO_SHOP_ID]);
    });
    const paid = createApp({
      connect: () => connect(),
      services: {
        now: () => paidNow,
        fieldCrypto: {
          ...fieldCrypto,
          seal: (text, context) => {
            if (failMasking && context.purpose === "masked_values.original" && text === "01099998888")
              throw new FieldCryptoError("합성 마스킹 실패");
            return fieldCrypto.seal(text, context);
          },
        },
        privacyPolicy,
        publicAppOrigin: origin,
        wait,
        aiModel: createAiModel(
          "staging",
          {
            model,
            provider: "anthropic",
            effort: null,
            fx: { rate: "1337.90", date: "2026-11-27" },
            apiKey: new Secret(["synthetic", "provider", "key"].join("-")),
          },
          { fetch: vendor.fetch, now: () => paidNow },
        ),
      },
      logSink: () => {},
    });
    const body = { guest: 0, utterance: "문구는 생일 축하로 해 주세요. 010-1234-5678", realAi: true };
    const key = newRequestKey();
    const paidEnv = { ...env, ENABLE_OPERATOR_DEMO_PAID_AI: "true" };
    const send = (
      requestKey: string,
      input: object = body,
      bindings: Bindings = paidEnv,
      requestOrigin = origin,
      session = cookie,
    ) =>
      paid.request(
        `${origin}/api/operator/demo/message`,
        {
          method: "POST",
          body: JSON.stringify(input),
          headers: {
            cookie: session,
            origin: requestOrigin,
            "content-type": "application/json",
            "Idempotency-Key": requestKey,
            "cf-connecting-ip": "192.0.2.15",
          },
        },
        bindings,
      );
    const outside = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("시연에서 카카오 발신 금지"));
    try {
      expect((await post("message", body)).status).toBe(404);
      expect((await send(newRequestKey(), body, { ...env, ENABLE_OPERATOR_DEMO: "false" })).status).toBe(404);
      expect((await send(newRequestKey(), body, { ...env, APP_ENV: "production" })).status).toBe(404);
      expect((await send(newRequestKey(), body, env, "https://elsewhere.example")).status).toBe(401);
      expect((await send(newRequestKey(), body, env, origin, "")).status).toBe(401);
      expect((await send(newRequestKey())).status).toBe(404);
      expect((await send(newRequestKey(), { ...body, shopId: "another-shop" })).status).toBe(422);
      expect((await send(newRequestKey(), { ...body, callbackUrl: "https://callback.example/fixture" })).status).toBe(
        422,
      );
      expect(vendor.seen).toHaveLength(0);

      await ok(await post("seed"));
      await isolated.db.query("UPDATE privacy_policies SET published_at=$2 WHERE shop_id=$1", [DEMO_SHOP_ID, now]);
      for (const flag of [undefined, "TRUE", "false", " true "]) {
        const disabled = flag === undefined ? env : { ...env, ENABLE_OPERATOR_DEMO_PAID_AI: flag };
        expect((await send(newRequestKey(), body, disabled)).status).toBe(404);
        const state = await paid.request(`${origin}/api/operator/demo`, { headers: { cookie } }, disabled);
        expect(await ok(state)).toMatchObject({ realAiAvailable: false });
      }
      expect(vendor.seen).toHaveLength(0);
      const initial = Promise.resolve(send(key));
      try {
        await Promise.race([
          started,
          initial.then(async (response) => {
            throw new Error(`expected provider start, got ${response.status} ${await response.clone().text()}`);
          }),
        ]);
        const replay = await send(key);
        expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
        expect(await ok(replay)).toMatchObject({ result: { ai: { status: "pending" } } });
        expect((await send(newRequestKey())).status).toBe(409);
        expect((await post("new-consultation", { guest: 0 })).status).toBe(409);
        const clearing = await post("clear");
        expect(clearing.status).toBe(409);
        expect(await clearing.json()).toMatchObject({ detail: DEMO_AI_PENDING_DETAIL });
        paidNow = new Date(now.getTime() + SKILL_CALLBACK_MS);
        expect(await ok(await send(key))).toMatchObject({ result: { ai: { status: "pending" } } });
        const expired = await post("clear");
        expect(expired.status).toBe(409);
        expect(await expired.json()).toMatchObject({ detail: DEMO_AI_PENDING_DETAIL });
        const reserved = (
          await isolated.db.query<{ id: string }>("SELECT id FROM messages WHERE shop_id=$1 AND trace_id=$2", [
            DEMO_SHOP_ID,
            DEMO_AI_TRACE,
          ])
        ).rows[0];
        expect(reserved).toBeDefined();
        const probe = connect();
        try {
          const scope = createShopScope(DEMO_SHOP_ID, { kind: "job", job: "kakao_callback" });
          expect(await claimKakaoCallback(shopRequestDb(scope, probe), reserved?.id ?? "", now)).toBeNull();
        } finally {
          await probe.close();
        }
        expect(vendor.seen).toHaveLength(1);
      } finally {
        paidNow = now;
        release();
      }
      const finished = await ok(await initial);
      expectSchema("OperatorDemoMessageState", finished);
      expect(finished).toMatchObject({
        result: {
          ai: {
            status: "answered",
            reply: expect.stringContaining("문구를"),
            disclosure: expect.stringContaining("AI가 상담합니다"),
            draft: { lettering: "생일 축하" },
            handoff: null,
            costKrw: "0.25",
            calls: 1,
            unpricedCalls: 0,
          },
        },
      });
      expect(JSON.stringify(vendor.seen[0]?.body)).not.toContain("010-1234-5678");
      expect(await ok(await send(key))).toMatchObject({ replayed: true, result: finished.result });

      providerStatus = 400;
      const failedKey = newRequestKey();
      const next = { guest: 0, utterance: "합성 케이크의 포장을 물어요.", realAi: true };
      const failed = await ok(await send(failedKey, next));
      expect(failed).toMatchObject({
        result: {
          ai: {
            status: "handed_over",
            handoff: "ai_failure",
            reply: handoffTextForFriend(true),
            disclosure: null,
            costKrw: null,
            calls: 1,
            unpricedCalls: 1,
          },
        },
      });
      expect(await ok(await send(failedKey, next))).toMatchObject({ replayed: true, result: failed.result });
      expect(vendor.seen).toHaveLength(2);

      const handoff = (
        await isolated.db.query<{ consultation_id: string; trace_id: string | null }>(
          "SELECT consultation_id,trace_id FROM messages WHERE shop_id=$1 AND body_masked=$2 AND delivery='skill_response'",
          [DEMO_SHOP_ID, handoffTextForFriend(true)],
        )
      ).rows[0];
      expect(handoff).toMatchObject({ trace_id: null });
      busyConsultation = handoff?.consultation_id;
      const source = await isolated.db.query<{ id: string }>(
        "SELECT source_message_id AS id FROM handoffs WHERE shop_id=$1 AND consultation_id=$2 AND reason='ai_failure'",
        [DEMO_SHOP_ID, busyConsultation],
      );
      await isolated.db.query(
        "UPDATE messages SET delivery='failed' WHERE shop_id=$1 AND consultation_id=$2 AND body_masked=$3",
        [DEMO_SHOP_ID, busyConsultation, handoffTextForFriend(true)],
      );
      await isolated.db.query(
        "UPDATE customers SET channel_friend=false WHERE shop_id=$1 AND id=(SELECT customer_id FROM consultations WHERE shop_id=$1 AND id=$2)",
        [DEMO_SHOP_ID, busyConsultation],
      );
      const demoScope = createShopScope(DEMO_SHOP_ID, { kind: "job", job: "kakao_callback" });
      const fallback = await shopRequestDb(demoScope, isolated.db).transaction((tx) =>
        readDemoAiResult(tx, source.rows[0]?.id ?? ""),
      );
      expect(fallback.reply).toBe(handoffTextForFriend(false));
      await isolated.db.query(
        "UPDATE customers SET channel_friend=true WHERE shop_id=$1 AND id=(SELECT customer_id FROM consultations WHERE shop_id=$1 AND id=$2)",
        [DEMO_SHOP_ID, busyConsultation],
      );
      await isolated.db.query(
        "UPDATE messages SET delivery='skill_response' WHERE shop_id=$1 AND consultation_id=$2 AND body_masked=$3",
        [DEMO_SHOP_ID, busyConsultation, handoffTextForFriend(true)],
      );
      await isolated.db.query(
        "UPDATE consultations SET turn_trace_id=$3,turn_started_at=$4 WHERE shop_id=$1 AND id=$2",
        [DEMO_SHOP_ID, busyConsultation, crypto.randomUUID(), now],
      );
      providerStatus = undefined;
      expect(
        await ok(await send(newRequestKey(), { ...next, utterance: "다른 상담 차례가 끝나길 기다려요." })),
      ).toMatchObject({
        result: { ai: { status: "answered", disclosure: null, calls: 1 } },
      });
      expect(wait).toHaveBeenCalledExactlyOnceWith(KAKAO_CALLBACK_RETRY_SECONDS * 1000);
      expect(vendor.seen).toHaveLength(3);
      expect(JSON.stringify(vendor.seen[2]?.body)).not.toContain(KAKAO_HANDOFF_TEXT);

      const maskedBefore = await isolated.db.query("SELECT id FROM masked_values WHERE shop_id=$1", [DEMO_SHOP_ID]);
      failMasking = true;
      const maskingKey = newRequestKey();
      const masking = { ...body, guest: 1, utterance: "연락처 010-1111-2222, 다른 연락처 010-9999-8888" };
      const masked = await ok(await send(maskingKey, masking));
      expect(masked).toMatchObject({
        result: {
          ai: { status: "handed_over", handoff: "masking_failed", reply: handoffTextForFriend(true), calls: 0 },
        },
      });
      expect(await ok(await send(maskingKey, masking))).toMatchObject({ replayed: true, result: masked.result });
      expect((await isolated.db.query("SELECT id FROM masked_values WHERE shop_id=$1", [DEMO_SHOP_ID])).rowCount).toBe(
        maskedBefore.rowCount,
      );
      expect(
        (
          await isolated.db.query("SELECT id FROM messages WHERE shop_id=$1 AND body_masked=$2", [
            DEMO_SHOP_ID,
            "[보관하지 못한 메시지]",
          ])
        ).rowCount,
      ).toBe(1);
      expect(vendor.seen).toHaveLength(3);
      failMasking = false;

      invalidOnce = true;
      const pickup = { ...next, guest: 3, utterance: "픽업은 토요일 오후 3시쯤 할게요." };
      const rewritten = await ok(await send(newRequestKey(), pickup));
      expect(rewritten).toMatchObject({ result: { ai: { calls: 2 } } });
      expect(
        (
          await isolated.db.query(
            "SELECT call_kind,fallback_reason,error_kind FROM ai_calls WHERE shop_id=$1 AND trace_id=(SELECT id::text FROM messages WHERE shop_id=$1 AND body_masked=$2 AND direction='inbound') ORDER BY attempt",
            [DEMO_SHOP_ID, pickup.utterance],
          )
        ).rows,
      ).toEqual([
        { call_kind: "first", fallback_reason: "schema_invalid", error_kind: "output_schema" },
        { call_kind: "regenerate", fallback_reason: null, error_kind: null },
      ]);

      providerStatus = 429;
      expect(await ok(await send(newRequestKey(), { ...next, utterance: "재시도 한도를 확인해요." }))).toMatchObject({
        result: { ai: { status: "cost_limit", handoff: "ai_cost_limit", calls: 1, unpricedCalls: 1 } },
      });
      const costKey = newRequestKey();
      const costBody = { ...next, guest: 2, utterance: "한도 확인 메시지" };
      const limited = await ok(await send(costKey, costBody));
      expect(limited).toMatchObject({
        result: {
          ai: { status: "cost_limit", handoff: "ai_cost_limit", reply: handoffTextForFriend(true), calls: 0 },
        },
      });
      expect(await ok(await send(costKey, costBody))).toMatchObject({ replayed: true, result: limited.result });
      expect(vendor.seen).toHaveLength(6);
      expect(outside).not.toHaveBeenCalled();
      const clearKey = newRequestKey();
      for (let attempt = 0; attempt < 2; attempt++) {
        const clearing = await post("clear", {}, clearKey);
        expect(clearing.status).toBe(409);
        expect(await clearing.json()).toMatchObject({ detail: DEMO_AI_RESET_DETAIL });
      }
      const aiBefore = await isolated.db.query<{ id: string; consultation_id: string }>(
        "SELECT id,consultation_id FROM ai_calls WHERE shop_id=$1 ORDER BY id",
        [DEMO_SHOP_ID],
      );
      expect(aiBefore.rowCount).toBe(6);
      expect((await post("new-consultation", { guest: 0 })).status).toBe(200);
      const aiAfter = await isolated.db.query<{ id: string; consultation_id: string }>(
        "SELECT id,consultation_id FROM ai_calls WHERE shop_id=$1 ORDER BY id",
        [DEMO_SHOP_ID],
      );
      expect(aiAfter.rows).toEqual(aiBefore.rows);
      expect(vendor.seen).toHaveLength(6);

      // 스테이징 QA의 allergy-card-title 대본을 API-086의 실제 처리기와 공급사 모의 응답으로 재생한다.
      providerStatus = undefined;
      forcedOutput = { reply: "질문을 확인했어요." };
      await isolated.db.query("UPDATE shops SET daily_ai_cost_limit_krw=10000 WHERE id=$1", [DEMO_SHOP_ID]);
      await ok(await post("new-consultation", { guest: 2 }));
      const demoOrderIds = "SELECT id FROM orders WHERE shop_id=$1 ORDER BY id";
      const beforeOrderIds = (await isolated.db.query(demoOrderIds, [DEMO_SHOP_ID])).rows;
      const draft = {
        pickupDay: "2026-12-03",
        pickupTime: "15:00",
        size: "1호",
        flavor: "생크림",
        lettering: "축하해",
      };
      const fullOrder = await ok(
        await send(newRequestKey(), {
          guest: 2,
          utterance:
            "2026년 12월 3일 오후 3시 픽업, 1호 생크림 달빛 레터링 케이크 주문할게요. 문구는 축하해, 색은 분홍, 뺄 재료는 없어요.",
          realAi: true,
        }),
      );
      expect(fullOrder).toMatchObject({
        result: {
          ai: {
            status: "answered",
            handoff: null,
            calls: 1,
            draft,
            reply: expect.stringContaining("35,000원"),
          },
        },
      });
      expect(fullOrder).toMatchObject({ result: { ai: { reply: expect.stringContaining("이 금액으로 주문할게요") } } });
      expect(
        await ok(await send(newRequestKey(), { guest: 2, utterance: "이 금액으로 주문할게요.", realAi: true })),
      ).toMatchObject({
        result: { ai: { status: "answered", handoff: null, reply: "알레르기 정보", draft, calls: 1 } },
      });
      expect((await isolated.db.query(demoOrderIds, [DEMO_SHOP_ID])).rows).toEqual(beforeOrderIds);
      expect(vendor.seen).toHaveLength(8);
      expect(outside).not.toHaveBeenCalled();
    } finally {
      outside.mockRestore();
    }
  }, 60000);

  it("공통 카드 전용 입력과 한도 건, 실제 모델 입력의 전용 정보 제외를 합성 스트림으로 확인한다", async () => {
    await isolated.db.query("UPDATE shops SET daily_ai_cost_limit_krw=3000 WHERE id=$1", [DEMO_SHOP_ID]);
    let qaNow = new Date(now.getTime() + 3600_000);
    const model = "claude-haiku-5-5";
    let output: object = {};
    const vendor = recordingFetch(async () =>
      sseResponse(
        anthropicStream(model, JSON.stringify(output), {
          input: 100,
          output: 100,
          cacheWrite: 0,
          cacheRead: 0,
        }),
      ),
    );
    const qa = createApp({
      connect: () => connect(),
      services: {
        now: () => qaNow,
        fieldCrypto,
        publicAppOrigin: origin,
        privacyPolicy: {
          transfers: ["anthropic", "supabase", "cloudflare"].map((recipient) => ({
            recipient,
            country: "합성 국가",
            personalData: "합성 대화",
            whenAndHow: "합성 전송",
            purposeAndRetention: "시연",
            howToRefuse: "중단",
          })),
        },
        aiModel: createAiModel(
          "staging",
          {
            model,
            provider: "anthropic",
            effort: null,
            fx: { rate: "1337.90", date: "2026-11-27" },
            apiKey: new Secret(["synthetic", "provider", "key"].join("-")),
          },
          { fetch: vendor.fetch, now: () => qaNow },
        ),
      },
      logSink: () => {},
    });
    const send = (action: string, body: object, key = newRequestKey(), target = qa, paidAi = "true") => {
      qaNow = new Date(qaNow.getTime() + 1000);
      return target.request(
        `${origin}/api/operator/demo/${action}`,
        {
          method: "POST",
          headers: {
            cookie,
            origin,
            "content-type": "application/json",
            "Idempotency-Key": key,
            "cf-connecting-ip": "192.0.2.15",
          },
          body: JSON.stringify(body),
        },
        { ...env, ENABLE_OPERATOR_DEMO_PAID_AI: paidAi },
      );
    };
    const card = async (guest: number, action: string, fields?: object, extra: object = {}) => {
      const res = await ok(
        await send("card-action", { guest, latest: true, action, ...(fields ? { fields } : {}), ...extra }),
      );
      expectSchema("OperatorDemoCardActionState", res);
      return res as unknown as {
        outbound?: { kind: string; cardKey: string | null; body: string; buttons: string[]; channelAdd: boolean }[];
        result: { outcome?: string };
      };
    };
    // 실제 시연 대본의 연도 포함 주문 문장을 같은 공통 서버로 보내고 공급사만 모의한다.
    const assertOrderSummary = async (state: unknown, allergy: string, friend: boolean) => {
      const observation = (
        state as {
          outbound?: { kind: string; body: string; cardKey: string | null; buttons: string[]; channelAdd: boolean }[];
        }
      ).outbound?.find((item) => item.kind === "order_request");
      if (!observation?.cardKey) throw new Error("관찰 주문 카드 없음");
      const row = (
        await isolated.db.query<{
          draft_id: string;
          consultation_id: string;
          expires_at: Date;
          card_key: string;
          price_list_id: string;
          amount: number;
          amount_max: number | null;
          display_kind: OrderCardQuote["displayKind"];
          order_kind: OrderCardQuote["orderKind"];
        }>(
          `SELECT c.draft_id,c.consultation_id,c.expires_at,c.card_key,q.price_list_id,q.amount,q.amount_max,q.display_kind,q.order_kind
         FROM confirm_cards c JOIN quotes q ON q.shop_id=c.shop_id AND q.draft_id=c.draft_id AND q.draft_revision=c.draft_revision
         WHERE c.shop_id=$1 AND c.id=$2 ORDER BY q.quoted_at DESC,q.id DESC LIMIT 1`,
          [DEMO_SHOP_ID, observation.cardKey.slice(5)],
        )
      ).rows[0];
      if (!row) throw new Error("합성 저장 견적 없음");
      const db = shopRequestDb(
        createShopScope(DEMO_SHOP_ID, { kind: "customer", channelId: DEMO_CHANNEL_ID }),
        isolated.db,
      );
      const actual = await readPreparedOrderSummary(db, {
        draftId: row.draft_id,
        consultationId: row.consultation_id,
        quote: {
          priceListId: row.price_list_id,
          amount: row.amount,
          amountMax: row.amount_max,
          displayKind: row.display_kind,
          orderKind: row.order_kind,
        },
      });
      const rendered = actual?.textFor(row.expires_at);
      // 제품 렌더러는 이미 픽업 날짜·시각을 정확하게 표시한다.
      expect(rendered).toContain("픽업 2026-12-03 15:00");
      expect(rendered).toContain("주문자 합성 주문자 · 010-0000-0000");
      expect(observation.body).toContain("픽업 2026-12-03 15:00");
      for (const field of [
        "크기 1호 · 맛 생크림",
        "디자인 달빛 레터링",
        "문구 축하해",
        "색 분홍",
        "주문자 합성 주문자 · [PHONE:***0000]",
        allergy,
        "금액 35,000원 · 기본 디자인",
      ])
        expect(observation.body).toContain(field);
      expect(observation.buttons).toEqual(["규정에 동의하고 주문 요청", "안 할래요"]);
      expect(observation.channelAdd).toBe(!friend);
      expect(JSON.stringify(state)).not.toContain("010-0000-0000");
      expect(JSON.stringify(state)).not.toContain(row.card_key);
      // 일반 글이나 실제 저장 상담과 일치하지 않는 날짜/시각은 예외에 넣지 않는다.
      const unrelated = "픽업 2026-12-04 16:00";
      expect(demoMaskedText("픽업 2026-12-03 15:00")).toBe("픽업 [MASKED]:00");
      const mismatch = await demoPresentation(db, [
        {
          textCard: {
            title: "주문 요청 확인",
            description: rendered?.replace("픽업 2026-12-03 15:00", unrelated) ?? "",
            buttons: [
              {
                label: "안 할래요",
                action: "block",
                blockId: "합성 블록",
                extra: { cardKey: row.card_key, choice: "decline" },
              },
            ],
          },
        },
      ]);
      expect(mismatch.outbound[0]?.body).toContain("픽업 [MASKED]:00");
      expect(mismatch.outbound[0]?.body).not.toContain(unrelated);
      expect(mismatch.outbound[0]?.body).toContain("[PHONE:***0000]");
    };
    const start = async (guest: number, isFriend: boolean, consentRequired = true) => {
      await ok(await send("new-consultation", { guest, isFriend }));
      output = { reply: "질문을 확인했어요." };
      expect(
        await ok(
          await send("message", {
            guest,
            utterance:
              "2026년 12월 3일 오후 3시 픽업, 1호 생크림 달빛 레터링 케이크 주문할게요. 문구는 축하해, 색은 분홍, 뺄 재료는 없어요.",
            realAi: true,
          }),
        ),
      ).toMatchObject({
        result: { ai: { status: "answered", reply: expect.stringContaining("35,000원") } },
      });
      output = { reply: "질문을 확인했어요." };
      return card(guest, "quote_accept", undefined, { allergyConsentRequired: consentRequired });
    };
    const outside = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("실제 네트워크 금지"));
    try {
      expect(
        (await send("card-action", { guest: 1, latest: true, action: "quote_accept" }, newRequestKey(), qa, "false"))
          .status,
      ).toBe(404);
      expect(vendor.seen).toHaveLength(0);
      const consent = await start(1, false);
      expect(consent.outbound).toEqual([
        expect.objectContaining({
          kind: "allergy_info",
          buttons: ["동의하고 알려 주기", "동의 안 함"],
          body: expect.stringContaining("30일"),
        }),
      ]);
      const declined = await card(1, "allergy_decline");
      expect(declined).toMatchObject({
        result: { outcome: "allergy_declined" },
        guestState: {
          draft: { allergyConsent: "declined", allergyConsentVersionPresent: true, allergyAnswerPresent: false },
        },
        outbound: expect.arrayContaining([expect.objectContaining({ kind: "orderer_info" })]),
      });
      const cardKey = declined.outbound?.find((item) => item.kind === "orderer_info")?.cardKey;
      if (!cardKey) throw new Error("시연 카드 참조 없음");
      expect(cardKey).toMatch(/^demo_[0-9a-f-]{36}$/);
      const raw = await isolated.db.query<{ card_key: string }>(
        "SELECT card_key FROM confirm_cards WHERE shop_id=$1 AND id=$2",
        [DEMO_SHOP_ID, cardKey.slice(5)],
      );
      const rawKey = raw.rows[0]?.card_key;
      if (!rawKey) throw new Error("카드 원본 없음");
      expect(JSON.stringify(declined)).not.toContain(rawKey);
      expect((await send("card-action", { guest: 1, cardKey: rawKey, action: "orderer_submit" })).status).toBe(422);
      await ok(await send("new-consultation", { guest: 0 }));
      expect(
        await ok(
          await send("card-action", {
            guest: 0,
            cardKey,
            action: "orderer_submit",
            fields: { customerName: "합성 주문자", customerPhone: "010-0000-0000" },
          }),
        ),
      ).toMatchObject({
        result: { outcome: "card_not_yours" },
        guestState: { draft: null },
      });
      expect(await card(1, "orderer_submit", { customerName: "합성 주문자", customerPhone: "1234" })).toMatchObject({
        result: { outcome: "input_invalid" },
        guestState: { draft: { ordererName: null, ordererPhone: null } },
      });
      const fields = { customerName: "합성 주문자", customerPhone: "010-0000-0000" };
      const key = newRequestKey();
      const ordererBody = { guest: 1, latest: true, action: "orderer_submit", fields };
      const saved = await ok(await send("card-action", ordererBody, key));
      expectSchema("OperatorDemoCardActionState", saved);
      expect(saved).toMatchObject({
        result: { outcome: "orderer_saved" },
        guestState: { draft: { ordererName: fields.customerName, ordererPhone: "[PHONE:***0000]" } },
        outbound: expect.arrayContaining([
          expect.objectContaining({
            kind: "order_request",
            body: expect.stringContaining("35,000원"),
            channelAdd: true,
            buttons: ["규정에 동의하고 주문 요청", "안 할래요"],
          }),
        ]),
      });
      await assertOrderSummary(saved, "알레르기 정보 동의 안 함", false);
      expect(JSON.stringify(saved)).not.toContain(fields.customerPhone);
      expect((await send("card-action", ordererBody, key)).headers.get("Idempotency-Replayed")).toBe("true");
      expect(
        (await send("card-action", { ...ordererBody, fields: { ...fields, customerPhone: "010-0000-0001" } }, key))
          .status,
      ).toBe(422);
      // 일반 예외가 실제 카드·초안 쓰기 뒤 터져도 명령 전체와 요청 키가 롤백되어야 한다.
      const pendingCard = (saved as unknown as { outbound: { kind: string; cardKey: string }[] }).outbound.find(
        (item) => item.kind === "order_request",
      );
      if (!pendingCard) throw new Error("주문 요청 카드 없음");
      const record = () =>
        isolated.db.query(
          `SELECT c.payload,c.used_at,c.outcome,d.customer_name,s.awaiting_payment_limit
         FROM confirm_cards c JOIN order_drafts d ON d.id=c.draft_id AND d.shop_id=c.shop_id
         JOIN shops s ON s.id=c.shop_id WHERE c.shop_id=$1 AND c.id=$2`,
          [DEMO_SHOP_ID, pendingCard.cardKey.slice(5)],
        );
      const before = (await record()).rows;
      let wrote = false;
      const faulty = createApp({
        connect: () => connect(),
        services: {
          now: () => qaNow,
          fieldCrypto,
          confirmCardCommand: async (tx, input) => {
            await tx.run("UPDATE order_drafts SET customer_name=$3 WHERE shop_id=$1 AND id=$2", [
              input.draftId,
              "실패 합성 이름",
            ]);
            await tx.run("UPDATE confirm_cards SET used_at=$3,outcome='done' WHERE shop_id=$1 AND id=$2", [
              input.id,
              qaNow,
            ]);
            wrote = true;
            throw new Error("합성 쓰기 뒤 오류");
          },
        },
        logSink: () => {},
      });
      const confirm = { guest: 1, cardKey: pendingCard.cardKey, action: "order_confirm", limitFixture: true };
      const confirmKey = newRequestKey();
      expect((await send("card-action", confirm, confirmKey, faulty)).status).toBe(500);
      expect(wrote).toBe(true);
      expect((await record()).rows).toEqual(before);
      expect(
        (
          await isolated.db.query(
            "SELECT state FROM request_keys WHERE actor_kind='operator' AND actor_id=$1 AND request_key=$2",
            [operatorId, confirmKey],
          )
        ).rowCount,
      ).toBe(0);
      const retried = await send("card-action", confirm, confirmKey);
      expect(retried.headers.get("Idempotency-Replayed")).toBeNull();
      const limit = await ok(retried);
      expect(limit).toMatchObject({
        result: { outcome: "order_limit_reached" },
        outbound: [expect.objectContaining({ channelAdd: true })],
      });
      expect(await ok(await send("owner-answer", { latestForGuest: 1, accept: false }))).toMatchObject({
        result: { handoff: { reason: "order_limit", limitDecision: "declined" }, delivery: "deferred" },
      });
      await ok(await send("message", { guest: 1, utterance: "합성 후속 문의" }));
      await start(1, true);
      await card(1, "allergy_decline");
      const firstOrderCard = await card(1, "orderer_submit", fields);
      const firstKey = firstOrderCard.outbound?.find((item) => item.kind === "order_request")?.cardKey;
      expect(firstKey).toBeTruthy();
      await card(1, "order_confirm", undefined, { limitFixture: true });
      const acceptedLimit = await ok(await send("owner-answer", { latestForGuest: 1, accept: true }));
      expect(acceptedLimit).toMatchObject({
        result: {
          handoff: { reason: "order_limit", limitDecision: "accepted", limitUsedOrder: null },
          delivery: "sent",
        },
        outbound: expect.arrayContaining([
          expect.objectContaining({ body: "사장님이 주문을 받기로 했어요" }),
          expect.objectContaining({
            kind: "order_request",
            cardKey: expect.any(String),
            body: expect.stringContaining("픽업 2026-12-03 15:00"),
          }),
        ]),
      });
      expect(JSON.stringify(acceptedLimit)).not.toContain(firstKey);
      const accepted = await start(2, true);
      expect(accepted.outbound?.[0]?.kind).toBe("allergy_info");
      expect(await card(2, "allergy_accept", { allergyAnswer: "QA전용알레르기표식" })).toMatchObject({
        result: { outcome: "allergy_saved" },
        guestState: { draft: { allergyConsent: "agreed", allergyAnswerPresent: true } },
      });
      const agreeSummary = await card(2, "orderer_submit", fields);
      expect(agreeSummary.outbound?.find((item) => item.kind === "order_request")?.body).toContain("알레르기 [MASKED]");
      await assertOrderSummary(agreeSummary, "알레르기 [MASKED]", true);
      expect(JSON.stringify(agreeSummary)).not.toContain("QA전용알레르기표식");
      output = { reply: "질문을 확인했어요." };
      const audit = await ok(
        await send("message", { guest: 2, realAi: true, utterance: "가게 앞 주차 되나요?", privacyAudit: true }),
      );
      expect(audit).toMatchObject({
        privacy: { checkedCalls: expect.any(Number), allergyAnswerPresent: true, ordererPresent: true, blocked: false },
      });
      expect(JSON.stringify(vendor.seen)).not.toContain("QA전용알레르기표식");
      expect(JSON.stringify(vendor.seen)).not.toContain(fields.customerPhone);
      expect(JSON.stringify(vendor.seen)).not.toContain(fields.customerName);
      const disabled = await start(3, true, false);
      expect(disabled.outbound?.[0]?.buttons).toEqual(["알레르기 알려 주기"]);
      expect(
        await card(3, "allergy_answer", { allergyAnswer: "없음" }, { allergyConsentRequired: false }),
      ).toMatchObject({
        result: { outcome: "allergy_saved" },
        guestState: {
          draft: { allergyConsent: "not_required", allergyConsentVersionPresent: false, allergyAnswerPresent: true },
        },
      });
      // 비친구 수락 카드는 다음 모의 수신의 기존 스킬 템플릿으로 전달된다.
      await start(1, false);
      const multiline = "합성숨김첫줄\n금액 합성숨김둘째줄\n빼야 할 재료 합성숨김셋째줄";
      await card(1, "allergy_accept", { allergyAnswer: multiline });
      const maskedSummary = await card(1, "orderer_submit", fields);
      expect(maskedSummary.outbound?.find((item) => item.kind === "order_request")?.body).toContain(
        "알레르기 [MASKED]",
      );
      expect(JSON.stringify(maskedSummary)).not.toMatch(/합성숨김/);
      await card(1, "order_confirm", undefined, { limitFixture: true });
      expect(await ok(await send("owner-answer", { latestForGuest: 1, accept: true }))).toMatchObject({
        result: { delivery: "deferred" },
      });
      const delivered = await ok(await send("message", { guest: 1, utterance: "합성 후속 문의" }));
      expect(delivered).toMatchObject({
        outbound: expect.arrayContaining([
          expect.objectContaining({ kind: "order_request", body: expect.stringContaining("알레르기 [MASKED]") }),
        ]),
        result: {
          card: {
            template: {
              outputs: expect.arrayContaining([
                expect.objectContaining({ textCard: expect.objectContaining({ title: "주문 요청 확인" }) }),
              ]),
            },
          },
        },
      });
      const json = JSON.stringify(delivered);
      expect(json).not.toMatch(/합성숨김|"extra"|"blockId"|"webLinkUrl"/);
      const actualKeys = await isolated.db.query<{ card_key: string }>(
        "SELECT card_key FROM confirm_cards WHERE shop_id=$1",
        [DEMO_SHOP_ID],
      );
      for (const { card_key } of actualKeys.rows) expect(json).not.toContain(card_key);
      // 실제 API-087 명령: 비친구 한도 수락의 새 카드가 주문/가예약/결제 안내 대기를 만든다.
      const orderKey = (delivered as unknown as { outbound?: { kind: string; cardKey: string }[] }).outbound?.find(
        (item) => item.kind === "order_request",
      )?.cardKey;
      expect(orderKey).toBeTruthy();
      const submitted = await card(1, "order_confirm", undefined, { limitFixture: true });
      expect(submitted).toMatchObject({
        result: { outcome: "order_requested" },
        outbound: [
          expect.objectContaining({ body: expect.stringContaining("결제가 확인되면 확정돼요"), channelAdd: true }),
          expect.objectContaining({ body: expect.stringContaining("결제 안내 · 주문번호") }),
        ],
      });
      expect(JSON.stringify(submitted)).not.toMatch(/합성숨김|010-0000-0000|000000000000/);
      expect(JSON.stringify(submitted)).toContain("계좌번호 [MASKED]");
      expect(JSON.stringify(submitted)).toContain("12시간");
      expect(JSON.stringify(submitted)).toMatch(/상한 20\d\d-\d\d-\d\d \d\d:\d\d/);
      const stored = await isolated.db.query(
        `SELECT o.order_no,h.status AS hold_status,h.overbooked,n.status AS notice_status,
       d.allergy_answer, p.delivered_at, p.due_at, p.due_cap_at, n.sent_at, h2.limit_used_order_id=o.id AS exception_used
       FROM orders o JOIN order_details d ON d.order_id=o.id JOIN slot_holds h ON h.order_id=o.id
       JOIN notifications n ON n.order_id=o.id AND n.kind='payment_request'
       JOIN payment_requests p ON p.order_id=o.id
       JOIN handoffs h2 ON h2.limit_used_order_id=o.id
       WHERE o.shop_id=$1 AND o.order_no NOT LIKE 'DEMO%'`,
        [DEMO_SHOP_ID],
      );
      expect(stored.rows).toEqual([
        expect.objectContaining({
          hold_status: "held",
          overbooked: false,
          notice_status: "delivered_on_reply",
          delivered_at: expect.any(Date),
          sent_at: expect.any(Date),
          allergy_answer: multiline,
          exception_used: true,
        }),
      ]);
      expect(stored.rows[0]?.delivered_at).toEqual(stored.rows[0]?.sent_at);
      const cap = stored.rows[0]?.due_cap_at;
      if (!(cap instanceof Date)) throw new Error("synthetic payment deadline missing");
      const localCap = toShopLocal(cap, "Asia/Seoul");
      expect(JSON.stringify(submitted)).toContain(`상한 ${localCap.date} ${localCap.time}`);
      expect(
        await ok(await send("card-action", { guest: 1, cardKey: orderKey, action: "order_confirm" })),
      ).toMatchObject({ result: { outcome: "card_used" } });
      expect(await ok(await send("new-consultation", { guest: 1 }))).toMatchObject({
        orders: expect.arrayContaining([
          expect.objectContaining({ orderNo: stored.rows[0]?.order_no, status: "awaiting_payment" }),
        ]),
      });
      // 마감일 수락은 실제 상담에서 해당 날짜 견적을 허용하지만 자리 소비는 주문에서 한 번만 한다.
      await ok(await send("new-consultation", { guest: 3, isFriend: true }));
      await isolated.db.query(
        "INSERT INTO calendar_days(shop_id,day,manually_closed_at) VALUES($1,'2026-12-03',$2) ON CONFLICT(shop_id,day) DO UPDATE SET manually_closed_at=EXCLUDED.manually_closed_at",
        [DEMO_SHOP_ID, qaNow],
      );
      output = { reply: "날짜 확인", draft_patch: { pickup_day: "2026-12-03" } };
      expect(
        await ok(await send("message", { guest: 3, utterance: "12월 3일 픽업 가능할까요?", realAi: true })),
      ).toMatchObject({
        result: { ai: { status: "answered", reply: expect.stringContaining("그날은 마감됐어요") } },
      });
      output = { reply: "확인 요청", handoff: { reason: "closed_day", requested_day: "2026-12-03" } };
      qaNow = new Date(qaNow.getTime() + 3000);
      expect(
        await ok(await send("message", { guest: 3, utterance: "그래도 12월 3일로 부탁해요.", realAi: true })),
      ).toMatchObject({
        result: { ai: { status: "handed_over", handoff: "closed_day" } },
      });
      expect(await ok(await send("owner-answer", { latestForGuest: 3, accept: true }))).toMatchObject({
        result: { handoff: { dayDecision: "accepted", dayUsedOrder: null } },
      });
      qaNow = new Date(qaNow.getTime() + 3000);
      // 모델이 마감일 인계를 반복 제안해도 명시 주문과 같은 날짜의 유효한 수락만 허용한다.
      expect(
        await ok(
          await send("message", {
            guest: 3,
            realAi: true,
            utterance:
              "2026년 12월 3일 오후 3시 픽업, 1호 생크림 달빛 레터링 케이크 주문할게요. 문구는 축하해, 색은 분홍, 뺄 재료는 없어요.",
          }),
        ),
      ).toMatchObject({
        result: { ai: { status: "answered", reply: expect.stringContaining("35,000원") } },
      });
      output = { reply: "확인", card: { kind: "order_request" } };
      expect((await card(3, "quote_accept")).outbound?.some((x) => x.kind === "allergy_info")).toBe(true);
      await card(3, "allergy_decline");
      await card(3, "orderer_submit", fields);
      const dayOrder = await card(3, "order_confirm");
      expect(dayOrder.result.outcome).toBe("order_requested");
      expect(
        (
          await isolated.db.query(
            "SELECT h.day_used_order_id=s.order_id AS consumed,s.overbooked FROM handoffs h JOIN slot_holds s ON s.order_id=h.day_used_order_id WHERE h.shop_id=$1 AND h.requested_day='2026-12-03'",
            [DEMO_SHOP_ID],
          )
        ).rows,
      ).toEqual([{ consumed: true, overbooked: true }]);
      expect(outside).not.toHaveBeenCalled();
    } finally {
      outside.mockRestore();
    }
  }, 60000);
});
