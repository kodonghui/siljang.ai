import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { describeDb } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";

describeDb("0071 입금 대조 제한 함수 권한", () => {
  it("기존 공개 역할의 기본 권한을 회수하고 siljang_runtime에만 실행을 허용한다", async () => {
    const isolated = await isolatedTestDb({ lastMigration: 70 });
    try {
      await isolated.db
        .transaction(async (tx) => {
          await tx.query(`DO $$ DECLARE role_name text; BEGIN
          FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role','siljang_runtime'] LOOP
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN EXECUTE format('CREATE ROLE %I',role_name); END IF;
          END LOOP;
        END $$;
        ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC,anon,authenticated,service_role;`);
          await tx.query(
            readFileSync(new URL("../../../db/migrations/0071_payment_reconciliation.sql", import.meta.url), "utf8"),
          );
          for (const name of ["confirm_first_payment", "reject_payment_claim"] as const) {
            const fn = `public.${name}(uuid,uuid,uuid,integer,timestamptz)`;
            expect(
              (await tx.query("SELECT has_function_privilege('siljang_runtime',$1,'EXECUTE') AS allowed", [fn])).rows,
            ).toEqual([{ allowed: true }]);
            expect(
              (
                await tx.query(
                  `SELECT count(*)::int AS n FROM pg_proc p,LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
            WHERE p.oid=$1::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE'`,
                  [fn],
                )
              ).rows,
            ).toEqual([{ n: 0 }]);
            for (const role of ["anon", "authenticated", "service_role"]) {
              expect(
                (await tx.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [role, fn])).rows,
              ).toEqual([{ allowed: false }]);
              await tx.query("SAVEPOINT deny071");
              try {
                await tx.query(`SET LOCAL ROLE "${role}"`);
                await expect(tx.query(`SELECT public.${name}(NULL,NULL,NULL,NULL,NULL)`)).rejects.toMatchObject({
                  code: "42501",
                });
              } finally {
                await tx.query("ROLLBACK TO SAVEPOINT deny071");
                await tx.query("RELEASE SAVEPOINT deny071");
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
