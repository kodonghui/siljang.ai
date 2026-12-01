"""Secret-free workflow and PostgreSQL migration regression tests."""
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[2]
RUNNER = ROOT / "tools/apply-staging-db-update.py"
PROJECT = "pxkqjwoeyttclcvccxcf"
PASSWORD = "fixture%40password"
URL = f"postgresql://postgres.{PROJECT}:{PASSWORD}@aws-0-ap-northeast-2.pooler.supabase.com:5432/postgres"


def load_runner():
    spec = importlib.util.spec_from_file_location("staging_db_update", RUNNER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class WorkflowTests(unittest.TestCase):
    def test_worker_follows_database_with_staging_lock(self):
        workflow = (ROOT / ".github/workflows/app.yml").read_text()
        deploy = workflow.split("  deploy-staging:", 1)[1]
        migration, worker = "스테이징 데이터베이스 이행 적용", "스테이징 Worker 배포"
        self.assertLess(deploy.index(migration), deploy.index(worker))
        self.assertIn("group: siljang-staging-deploy", deploy)
        self.assertIn("cancel-in-progress: false", deploy)
        self.assertIn("name: staging", deploy)
        self.assertIn("github.ref == 'refs/heads/main'", deploy)
        self.assertNotIn("continue-on-error:", deploy)
        self.assertIn("test_staging_db_update.py --integration", (ROOT / ".github/workflows/db.yml").read_text())

    def run_cli(self, url="", event="push", ref="refs/heads/main", *, missing=None, project_ref=PROJECT):
        with tempfile.TemporaryDirectory() as folder:
            mock = Path(folder) / "psql"
            mock.write_text(
                "#!/bin/sh\n"
                "printf 'attempted\\n' > \"${0%/*}/called\"\n"
                "printf '%s\\n' \"$PGPASSWORD\" \"$PGUSER\" \"$PGHOST\" >&2\n"
                "printf '%s\\n' \"$PGPASSWORD\" >&1\n"
                "exit 2\n"
            )
            mock.chmod(0o700)
            called = Path(folder) / "called"
            # The certificate is public configuration. The mock never opens a connection.
            env = {
                **os.environ, "PATH": f"{folder}:{os.environ['PATH']}",
                "GITHUB_ACTIONS": "true", "GITHUB_EVENT_NAME": event, "GITHUB_REF": ref,
                "GITHUB_SHA": subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=ROOT, text=True).strip(),
                "STAGING_DB_ADMIN_URL": url, "STAGING_DB_PROJECT_REF": project_ref,
                "STAGING_DB_SSL_ROOT_CERT": "public fixture",
            }
            if missing:
                del env[missing]
            result = subprocess.run([sys.executable, "-I", str(RUNNER)], env=env, capture_output=True, text=True)
            return result, called.exists()

    def test_missing_secret_fails_without_psql(self):
        result, called = self.run_cli(missing="STAGING_DB_ADMIN_URL")
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("STAGING_DB_ADMIN_URL", result.stderr)
        self.assertFalse(called)

    def test_missing_public_staging_settings_fail_without_psql(self):
        for setting in ("STAGING_DB_PROJECT_REF", "STAGING_DB_SSL_ROOT_CERT"):
            with self.subTest(setting=setting):
                result, called = self.run_cli(URL, missing=setting)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn(setting, result.stderr)
                self.assertFalse(called)
                self.assertNotIn(URL, result.stdout + result.stderr)

    def test_matching_non_staging_reference_and_url_are_rejected(self):
        other_project = "zyxwvutsrqponmlkjihg"
        other_url = URL.replace(PROJECT, other_project)
        result, called = self.run_cli(other_url, project_ref=other_project)
        self.assertFalse(called)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("STAGING_DB_PROJECT_REF", result.stderr)
        self.assertNotIn(other_url, result.stdout + result.stderr)

    def test_apt_keyring_uses_only_the_exported_pin(self):
        workflow = (ROOT / ".github/workflows/app.yml").read_text()
        install = workflow.split("- name: PostgreSQL 17 클라이언트 설치", 1)[1].split("- name:", 1)[0]
        self.assertIn("fingerprint=B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8", install)
        self.assertIn('--export "$fingerprint" > "$key_dir/pgdg.gpg"', install)
        self.assertIn('sudo install -m 644 "$key_dir/pgdg.gpg" /usr/share/keyrings/siljang-pgdg.gpg', install)
        self.assertIn("signed-by=/usr/share/keyrings/siljang-pgdg.gpg", install)

    def test_invalid_target_and_event_fail_before_connecting(self):
        targets = [
            URL.replace(PROJECT, "zyxwvutsrqponmlkjihg"),
            URL.replace("5432", "6543"),
            URL.replace("aws-0-ap-northeast-2.pooler.supabase.com", "db.example.supabase.co"),
            URL.replace("ap-northeast-2", "ap-southeast-1"),
            URL.removesuffix("/postgres") + "/production",
            URL + "?hostaddr=127.0.0.1",
        ]
        for target in targets:
            with self.subTest(target=target):
                result, called = self.run_cli(target)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("스테이징", result.stderr)
                self.assertFalse(called)
        for event, ref in [("pull_request", "refs/heads/main"), ("workflow_dispatch", "refs/heads/other")]:
            with self.subTest(event=event, ref=ref):
                result, called = self.run_cli(URL, event, ref)
                self.assertNotEqual(result.returncode, 0)
                self.assertIn("main", result.stderr)
                self.assertFalse(called)

    def test_connection_failure_does_not_echo_psql_output(self):
        result, called = self.run_cli(URL)
        self.assertTrue(called, result.stderr)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("psql", result.stderr)
        for value in (URL, PASSWORD, "fixture@password", PROJECT, "pooler.supabase.com"):
            self.assertNotIn(value, result.stdout + result.stderr)


class PostgresTests(unittest.TestCase):
    def run_psql(self, *args, database="postgres"):
        return subprocess.check_output(
            ["psql", "-X", "-qAt", "-v", "ON_ERROR_STOP=1", "-d", database, *args],
            env=self.pg, text=True,
        ).strip()

    def test_demo_deployment_requires_existing_grants_only_when_enabled(self):
        runner = load_runner()
        self.pg = {name: os.environ[name] for name in ("PATH", "PGHOST", "PGPORT", "PGUSER")}
        self.assertEqual(self.pg["PGHOST"], "127.0.0.1")
        role = "siljang_runtime"
        if self.run_psql("-c", f"SELECT 1 FROM pg_roles WHERE rolname = '{role}'") != "1":
            self.run_psql("-c", f"CREATE ROLE {role} NOLOGIN")
            self.addCleanup(self.run_psql, "-c", f"DROP ROLE {role}")
        database = "staging_demo_grants_fixture"
        self.run_psql("-c", f"CREATE DATABASE {database} TEMPLATE template0")
        self.addCleanup(self.run_psql, "-c", f"DROP DATABASE {database}")
        files = sorted((ROOT / "db/migrations").glob("*.sql"))
        self.run_psql("--single-transaction", *(item for file in files for item in ("-f", str(file))),
                      database=database)
        pg = {**self.pg, "PGDATABASE": database}
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            config = root / "app/server/wrangler.jsonc"
            config.parent.mkdir(parents=True)

            def configure(app_env, flag):
                config.write_text("// Wrangler config\n" + json.dumps({"env": {"staging": {"vars": {
                    "APP_ENV": app_env, "ENABLE_OPERATOR_DEMO": flag,
                }}}}), encoding="utf-8")

            for app_env, flag in (("staging", None), ("staging", "TRUE"), ("staging", " true "), ("production", "true")):
                with self.subTest(app_env=app_env, flag=flag):
                    configure(app_env, flag)
                    runner.verify_demo_grants(root, pg)
            with self.assertRaisesRegex(ValueError, "demo_runtime_grants_missing"):
                runner.verify_demo_grants(ROOT, pg)
            self.assertEqual(self.run_psql(
                "-c", f"SELECT has_function_privilege('{role}', 'public.operator_demo_lock(uuid)', 'EXECUTE')",
                database=database,
            ), "f")
            self.run_psql("-v", f"runtime_role={role}",
                          "-f", str(ROOT / "tools/staging-operator-demo-grants.sql"), database=database)
            runner.verify_demo_grants(ROOT, pg)
            self.run_psql("-c", f"REVOKE INSERT ON public.operator_demo_deposits FROM {role}", database=database)
            with self.assertRaisesRegex(ValueError, "demo_runtime_grants_missing"):
                runner.verify_demo_grants(ROOT, pg)

    def test_existing_staging_demo_grants_carry_forward_to_new_function(self):
        runner = load_runner()
        self.pg = {name: os.environ[name] for name in ("PATH", "PGHOST", "PGPORT", "PGUSER")}
        self.assertEqual(self.pg["PGHOST"], "127.0.0.1")
        role = "siljang_runtime"
        if self.run_psql("-c", f"SELECT 1 FROM pg_roles WHERE rolname = '{role}'") != "1":
            self.run_psql("-c", f"CREATE ROLE {role} NOLOGIN")
            self.addCleanup(self.run_psql, "-c", f"DROP ROLE {role}")
        database = "staging_demo_upgrade_fixture"
        self.run_psql("-c", f"CREATE DATABASE {database} TEMPLATE template0")
        self.addCleanup(self.run_psql, "-c", f"DROP DATABASE {database}")
        files = sorted((ROOT / "db/migrations").glob("*.sql"))
        new_migration = next(file for file in files if file.name.endswith("_operator_demo_new_consultation.sql"))
        previous = [file for file in files if file.name < new_migration.name]
        self.run_psql("--single-transaction", *(item for file in previous for item in ("-f", str(file))), database=database)
        self.run_psql("-c", "GRANT EXECUTE ON FUNCTION public.operator_demo_lock(uuid), "
                      "public.operator_demo_fixtures(uuid,text,timestamptz,boolean) TO siljang_runtime; "
                      "GRANT SELECT, INSERT ON public.operator_demo_deposits TO siljang_runtime; "
                      "GRANT SELECT (finished_at) ON public.orders TO siljang_runtime", database=database)
        self.run_psql("-f", str(new_migration), database=database)
        runner.verify_demo_grants(ROOT, {**self.pg, "PGDATABASE": database})

    def test_pending_hashes_and_atomic_rollback(self):
        runner = load_runner()
        with tempfile.TemporaryDirectory() as folder:
            copy = Path(folder)
            self.pg = {name: os.environ[name] for name in ("PATH", "PGHOST", "PGPORT", "PGUSER")}
            self.assertEqual(self.pg["PGHOST"], "127.0.0.1")

            migrations = copy / "db/migrations"
            migrations.mkdir(parents=True)
            files = sorted((ROOT / "db/migrations").glob("*.sql"))
            for file in files:
                shutil.copyfile(file, migrations / file.name)
            grants = copy / "tools/staging-login-callback-grants.sql"
            grants.parent.mkdir()
            shutil.copyfile(ROOT / "tools/staging-login-callback-grants.sql", grants)
            original_grants = grants.read_text()
            # A separate repository lets the tests commit a deliberately broken grant file.
            def git(*args):
                return subprocess.check_output(["git", "-C", folder, *args], text=True).strip()

            git("init", "-q")
            def commit():
                git("add", ".")
                git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.com", "commit", "-qm", "fixture")
                return git("rev-parse", "HEAD")

            source = commit()
            database = "staging_migration_fixture"
            self.run_psql("-c", "CREATE ROLE siljang_staging_fixture LOGIN NOINHERIT")
            self.addCleanup(self.run_psql, "-c", "DROP ROLE siljang_staging_fixture")
            api_roles = ("anon", "authenticated", "service_role")
            for role in api_roles:
                self.run_psql("-c", f"CREATE ROLE {role} NOLOGIN")
                self.addCleanup(self.run_psql, "-c", f"DROP ROLE {role}")
            self.run_psql("-c", f"CREATE DATABASE {database} TEMPLATE template0")
            self.addCleanup(self.run_psql, "-c", f"DROP DATABASE {database}")

            self.run_psql("--single-transaction", *(item for file in files[:51] for item in ("-f", str(file))),
                          database=database)
            rows = ", ".join(
                f"('{file.name}', '{source}', '{hashlib.sha256(file.read_bytes()).hexdigest()}')"
                for file in files[:51]
            )
            self.run_psql("-c", f"""
                CREATE SCHEMA siljang_deploy;
                CREATE TABLE siljang_deploy.migrations (
                    filename text PRIMARY KEY, source_commit text NOT NULL, sha256 text NOT NULL,
                    applied_at timestamptz NOT NULL DEFAULT now()
                );
                INSERT INTO siljang_deploy.migrations (filename, source_commit, sha256) VALUES {rows};
                GRANT SELECT ON public.orders TO anon, authenticated, service_role;
            """, database=database)
            self.run_psql("-c", f"ALTER DATABASE {database} SET search_path = pg_catalog")
            self.run_psql("-c", f"ALTER DATABASE {database} SET statement_timeout = '0'")

            pg = {**self.pg, "PGDATABASE": database}
            ledger = "SELECT filename, source_commit, sha256, applied_at FROM siljang_deploy.migrations ORDER BY filename"
            read = lambda query: self.run_psql("-c", query, database=database)
            original_rows = read(ledger)
            privilege = "SELECT has_table_privilege('siljang_staging_fixture', 'public.owner_sessions', 'UPDATE')"
            self.assertEqual(read(privilege), "f")
            public_access = (
                "SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') "
                "AND pg_catalog.has_table_privilege(oid, 'public.orders', 'SELECT')"
            )
            self.assertEqual(read(public_access), "3")

            self.run_psql("-c", f"ALTER DATABASE {database} SET siljang.environment = 'production'")
            with self.assertRaisesRegex(ValueError, "migration_environment_mismatch"):
                runner.apply(copy, source, "siljang_staging_fixture", pg)
            self.assertEqual(read(ledger), original_rows)
            self.assertEqual(read(privilege), "f")
            self.run_psql("-c", f"ALTER DATABASE {database} RESET siljang.environment")

            read("UPDATE siljang_deploy.migrations SET sha256 = repeat('0', 64) WHERE filename LIKE '0001_%'")
            with self.assertRaisesRegex(ValueError, "migration_hash_mismatch"):
                runner.apply(copy, source, "siljang_staging_fixture", pg)
            self.assertEqual(len(read(ledger).splitlines()), 51)
            self.assertEqual(read(privilege), "f")
            digest = hashlib.sha256(files[0].read_bytes()).hexdigest()
            read(f"UPDATE siljang_deploy.migrations SET sha256 = '{digest}' WHERE filename LIKE '0001_%'")

            schema = ("SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) "
                      "FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace "
                      "WHERE n.nspname IN ('public', 'siljang_ledger_private') ORDER BY 1, 2, 3")
            original_schema = read(schema)
            grants.write_text(original_grants + "\nPERFORM siljang_fixture_forced_failure();\n")
            with self.assertRaisesRegex(ValueError, "migration_sql_failed"):
                runner.apply(copy, commit(), "siljang_staging_fixture", pg)
            self.assertEqual(read(ledger), original_rows)
            self.assertEqual(read(schema), original_schema)
            self.assertEqual(read(privilege), "f")

            # Execute inside the generated migration transaction, where SET LOCAL still applies.
            grants.write_text(original_grants + """
IF pg_catalog.current_setting('search_path') <> 'public, pg_temp'
   OR pg_catalog.current_setting('statement_timeout') <> '30s' THEN
  RAISE EXCEPTION 'migration_wrapper_settings_missing';
END IF;
""")
            source = commit()
            pending, count, staging_marker_present = runner.apply(copy, source, "siljang_staging_fixture", pg)
            self.assertFalse(staging_marker_present)
            self.assertEqual(pending, [file.name for file in files[51:]])
            self.assertEqual(count, len(files))
            self.assertTrue(read(ledger).startswith(original_rows + "\n"))
            self.assertEqual(read(privilege), "t")
            self.assertEqual(read(public_access), "0")
            recovery = "siljang_ledger_private.lock_ledger_recovery_orders(uuid,uuid,uuid,timestamptz,text,text,text,jsonb)"
            self.assertEqual(read(f"SELECT has_function_privilege('siljang_staging_fixture', '{recovery}', 'EXECUTE')"), "t")
            self.assertEqual(read(
                "SELECT count(*) FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') "
                f"AND pg_catalog.has_function_privilege(oid, '{recovery}', 'EXECUTE')"
            ), "0")
            self.assertEqual(read("SELECT filename || '|' || sha256 FROM siljang_deploy.migrations ORDER BY filename").splitlines(),
                             [f"{file.name}|{hashlib.sha256(file.read_bytes()).hexdigest()}" for file in files])
            applied_rows = read(ledger)
            self.run_psql("-c", f"ALTER DATABASE {database} SET siljang.environment = 'staging'")
            self.assertEqual(runner.apply(copy, source, "siljang_staging_fixture", pg), ([], len(files), True))
            self.assertEqual(read(ledger), applied_rows)
            print(f"합성 스테이징 예정·적용 {len(pending)}개 ({', '.join(pending)}) / 해시 검증 {count}개 / 재실행 0개")


if __name__ == "__main__":
    if "--integration" in sys.argv:
        sys.argv.remove("--integration")
        unittest.main(verbosity=2)
    else:
        unittest.main(defaultTest="WorkflowTests", verbosity=2)
