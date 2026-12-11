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
