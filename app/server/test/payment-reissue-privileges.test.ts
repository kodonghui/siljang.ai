import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { describeDb } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";

describeDb("0069 결제 기한 연장 할 일 종료 권한", () => {
  it("공개 API 역할의 기존 기본 실행 권한을 회수하고 실제 호출을 거부한다", async () => {
    const isolated = await isolatedTestDb({ lastMigration: 68 });
    try {
      await isolated.db
        .transaction(async (tx) => {
          await tx.query(`DO $$ DECLARE role_name text; BEGIN
          FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN EXECUTE format('CREATE ROLE %I',role_name); END IF;
          END LOOP;
        END $$;
        ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC,anon,authenticated,service_role;`);
          await tx.query(
            readFileSync(
              new URL("../../../db/migrations/0069_close_reissued_payment_overdue_task.sql", import.meta.url),
              "utf8",
            ),
          );
          for (const role of ["anon", "authenticated", "service_role"]) {
            const { rows } = await tx.query<{ allowed: boolean }>(
              "SELECT has_function_privilege($1,'public.close_reissued_payment_overdue_task(uuid,uuid,uuid,uuid,timestamptz)','EXECUTE') AS allowed",
              [role],
            );
            expect(rows[0]?.allowed).toBe(false);
            await tx.query("SAVEPOINT deny_reissue_close");
            try {
              await tx.query(`SET LOCAL ROLE "${role}"`);
              await expect(
                tx.query("SELECT public.close_reissued_payment_overdue_task(NULL,NULL,NULL,NULL,NULL)"),
              ).rejects.toMatchObject({ code: "42501" });
            } finally {
              await tx.query("ROLLBACK TO SAVEPOINT deny_reissue_close");
              await tx.query("RELEASE SAVEPOINT deny_reissue_close");
            }
          }
          // 다른 시험과 같은 DB 서버를 쓰므로 역할/default privilege 변경을 보존하지 않는다.
          throw new Error("rollback roles");
        })
        .catch((error) => {
          if (error instanceof Error && error.message === "rollback roles") return;
          throw error;
        });
    } finally {
      await isolated.close();
    }
  }, 30000);
});

describeDb("0070 교체 제한 함수 권한", () => {
  it("실행 권한을 앱 역할에만 두고 공개 API 역할과 PUBLIC은 거부한다", async () => {
    const isolated = await isolatedTestDb({ lastMigration: 69 });
    try {
      await isolated.db
        .transaction(async (tx) => {
          await tx.query(`DO $$ DECLARE role_name text; BEGIN
          FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role','siljang_runtime'] LOOP
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN EXECUTE format('CREATE ROLE %I',role_name); END IF;
          END LOOP;
        END $$;`);
          await tx.query(
            readFileSync(
              new URL("../../../db/migrations/0070_late_payment_claim_decision.sql", import.meta.url),
              "utf8",
            ),
          );
          for (const [name, signature, args] of [
            ["cancel_unpaid_overdue_order", "uuid,uuid,timestamptz", "NULL,NULL,NULL"],
            ["close_reissued_payment_overdue_task", "uuid,uuid,uuid,uuid,timestamptz", "NULL,NULL,NULL,NULL,NULL"],
          ] as const) {
            const fn = `public.${name}(${signature})`;
            expect(
              (await tx.query("SELECT has_function_privilege('siljang_runtime',$1,'EXECUTE') AS allowed", [fn])).rows,
            ).toEqual([{ allowed: true }]);
            expect(
              (
                await tx.query(
                  `SELECT count(*)::int AS n FROM pg_proc p, LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
            WHERE p.oid=$1::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE'`,
                  [fn],
                )
              ).rows,
            ).toEqual([{ n: 0 }]);
            for (const r of ["anon", "authenticated", "service_role"]) {
              expect(
                (await tx.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [r, fn])).rows,
              ).toEqual([{ allowed: false }]);
              await tx.query("SAVEPOINT deny070");
              try {
                await tx.query(`SET LOCAL ROLE "${r}"`);
                await expect(tx.query(`SELECT public.${name}(${args})`)).rejects.toMatchObject({ code: "42501" });
              } finally {
                await tx.query("ROLLBACK TO SAVEPOINT deny070");
                await tx.query("RELEASE SAVEPOINT deny070");
              }
            }
          }
          throw new Error("rollback roles");
        })
        .catch((error) => {
          if (error instanceof Error && error.message === "rollback roles") return;
          throw error;
        });
    } finally {
      await isolated.close();
    }
  }, 30000);
});
