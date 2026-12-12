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

describeDb("0072 금액 불일치·대조 완료 제한 함수 권한", () => {
  it("0071의 5인자 실행 권한을 보존하고 새 두 함수만 앱 역할에 허용한다", async () => {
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
          for (const file of ["0071_payment_reconciliation.sql", "0072_payment_mismatch.sql"])
            await tx.query(readFileSync(new URL(`../../../db/migrations/${file}`, import.meta.url), "utf8"));
          for (const [name, suffix, args, runtime] of [
            ["confirm_first_payment", "", "NULL,NULL,NULL,NULL,NULL", true],
            ["confirm_first_payment", ",text", "NULL,NULL,NULL,NULL,NULL,NULL::text", true],
            ["mark_payment_mismatch", ",integer", "NULL,NULL,NULL,NULL,NULL,NULL::int", true],
            ["lock_first_payment_for_reconciliation", ",text", "NULL,NULL,NULL,NULL,NULL,NULL::text", false],
          ] as const) {
            const fn = `public.${name}(uuid,uuid,uuid,integer,timestamptz${suffix})`;
            expect(
              (await tx.query("SELECT has_function_privilege('siljang_runtime',$1,'EXECUTE') AS allowed", [fn])).rows,
            ).toEqual([{ allowed: runtime }]);
            expect(
              (
                await tx.query(
                  `SELECT count(*)::int AS n FROM pg_proc p,LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
            WHERE p.oid=$1::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE'`,
                  [fn],
                )
              ).rows,
            ).toEqual([{ n: 0 }]);
            for (const role of ["anon", "authenticated", "service_role", ...(runtime ? [] : ["siljang_runtime"])]) {
              await tx.query("SAVEPOINT deny072");
              try {
                await tx.query(`SET LOCAL ROLE "${role}"`);
                await expect(tx.query(`SELECT public.${name}(${args})`)).rejects.toMatchObject({ code: "42501" });
              } finally {
                await tx.query("ROLLBACK TO SAVEPOINT deny072");
                await tx.query("RELEASE SAVEPOINT deny072");
              }
            }
          }
          await tx.query("SET LOCAL ROLE siljang_runtime");
          expect((await tx.query("SELECT public.confirm_first_payment(NULL,NULL,NULL,NULL,NULL) AS id")).rows).toEqual([
            { id: null },
          ]);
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

describeDb("0074 들어온 입금 제한 함수 권한", () => {
  it("기본 실행 권한과 삭제 역할을 제외하고 앱 역할에만 실행을 허용", async () => {
    const isolated = await isolatedTestDb({ lastMigration: 73 });
    try {
      await isolated.db
        .transaction(async (tx) => {
          await tx.query(`DO $$ DECLARE role_name text; BEGIN
          FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role','siljang_runtime','siljang_purge'] LOOP
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN EXECUTE format('CREATE ROLE %I',role_name); END IF;
          END LOOP;
        END $$;
        ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC,anon,authenticated,service_role,siljang_purge;`);
          await tx.query(
            readFileSync(
              new URL("../../../db/migrations/0074_unmatched_incoming_payment.sql", import.meta.url),
              "utf8",
            ),
          );
          const fn = "public.record_unmatched_payment(uuid,uuid,uuid,integer,timestamptz,integer,timestamptz)";
          expect(
            (await tx.query("SELECT prosecdef,proconfig FROM pg_proc WHERE oid=$1::regprocedure", [fn])).rows,
          ).toEqual([{ prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"] }]);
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
          for (const role of ["anon", "authenticated", "service_role", "siljang_purge"]) {
            expect(
              (await tx.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [role, fn])).rows,
            ).toEqual([{ allowed: false }]);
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

describeDb("0075 결제 확인 취소 제한 함수 권한", () => {
  it("기본 실행 권한과 삭제 역할을 제외하고 앱 역할에만 실행을 허용", async () => {
    const isolated = await isolatedTestDb({ lastMigration: 74 });
    try {
      await isolated.db
        .transaction(async (tx) => {
          await tx.query(`DO $$ DECLARE role_name text; BEGIN
          FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role','siljang_runtime','siljang_purge'] LOOP
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN EXECUTE format('CREATE ROLE %I',role_name); END IF;
          END LOOP;
        END $$;
        ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC,anon,authenticated,service_role,siljang_purge;`);
          await tx.query(
            readFileSync(new URL("../../../db/migrations/0075_void_payment_confirmation.sql", import.meta.url), "utf8"),
          );
          const fn = "public.void_first_payment(uuid,uuid,uuid,integer,timestamptz,text)";
          expect(
            (await tx.query("SELECT prosecdef,proconfig FROM pg_proc WHERE oid=$1::regprocedure", [fn])).rows,
          ).toEqual([{ prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"] }]);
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
          for (const role of ["anon", "authenticated", "service_role", "siljang_purge"]) {
            expect(
              (await tx.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [role, fn])).rows,
            ).toEqual([{ allowed: false }]);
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

describeDb("0076 환불 결정/보냄 제한 함수 권한", () => {
  it("공개 역할의 기본 실행 권한을 회수하고 앱 역할만 허용한다", async () => {
    const isolated = await isolatedTestDb({ lastMigration: 75 });
    try {
      await isolated.db
        .transaction(async (tx) => {
          await tx.query(`DO $$ DECLARE role_name text; BEGIN
          FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role','siljang_runtime','siljang_purge'] LOOP
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN EXECUTE format('CREATE ROLE %I',role_name); END IF;
          END LOOP;
        END $$;
        ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC,anon,authenticated,service_role,siljang_purge;`);
          await tx.query(
            readFileSync(new URL("../../../db/migrations/0076_refund_decision.sql", import.meta.url), "utf8"),
          );
          for (const fn of [
            "public.decide_order_refund(uuid,uuid,uuid,uuid,uuid,uuid,text,text,integer,integer,jsonb,text,integer,integer,timestamptz)",
            "public.mark_order_refund_sent(uuid,uuid,text,text,text,text,text,text,timestamptz)",
            "public.read_order_refund(uuid,uuid)",
            "public.read_order_refund_account(uuid,uuid)",
          ]) {
            expect(
              (await tx.query("SELECT has_function_privilege('siljang_runtime',$1,'EXECUTE') AS allowed", [fn])).rows,
            ).toEqual([{ allowed: true }]);
            for (const role of ["anon", "authenticated", "service_role", "siljang_purge"]) {
              expect(
                (await tx.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [role, fn])).rows,
              ).toEqual([{ allowed: false }]);
            }
            expect(
              (
                await tx.query(
                  `SELECT count(*)::int AS n FROM pg_proc p,LATERAL aclexplode(coalesce(p.proacl,acldefault('f',p.proowner))) a
            WHERE p.oid=$1::regprocedure AND a.grantee=0 AND a.privilege_type='EXECUTE'`,
                  [fn],
                )
              ).rows,
            ).toEqual([{ n: 0 }]);
          }
          expect(
            (
              await tx.query(
                "SELECT has_column_privilege('siljang_runtime','refunds','refund_account_enc','SELECT') AS allowed",
              )
            ).rows,
          ).toEqual([{ allowed: false }]);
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

describeDb("0077 확인 취소 뒤 재요청 제한 함수 권한", () => {
  it("기본 실행 권한과 삭제 역할을 제외하고 앱 역할에만 실행을 허용", async () => {
    const isolated = await isolatedTestDb({ lastMigration: 76 });
    try {
      await isolated.db
        .transaction(async (tx) => {
          await tx.query(`DO $$ DECLARE role_name text; BEGIN
          FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role','siljang_runtime','siljang_purge'] LOOP
            IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname=role_name) THEN EXECUTE format('CREATE ROLE %I',role_name); END IF;
          END LOOP;
        END $$;
        ALTER DEFAULT PRIVILEGES GRANT EXECUTE ON FUNCTIONS TO PUBLIC,anon,authenticated,service_role,siljang_purge;`);
          await tx.query(
            readFileSync(new URL("../../../db/migrations/0077_reclaim_after_void.sql", import.meta.url), "utf8"),
          );
          const fn = "public.reclaim_payment_claim(uuid,uuid,uuid,integer,uuid,uuid,timestamptz,text,boolean)";
          expect(
            (await tx.query("SELECT prosecdef,proconfig FROM pg_proc WHERE oid=$1::regprocedure", [fn])).rows,
          ).toEqual([{ prosecdef: true, proconfig: ["search_path=pg_catalog, pg_temp"] }]);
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
          for (const role of ["anon", "authenticated", "service_role", "siljang_purge"]) {
            expect(
              (await tx.query("SELECT has_function_privilege($1,$2,'EXECUTE') AS allowed", [role, fn])).rows,
            ).toEqual([{ allowed: false }]);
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
