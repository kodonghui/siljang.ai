#!/usr/bin/env python3
"""Apply the committed staging SQL without logging connection parameters or raw psql output."""
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
from urllib.parse import unquote, urlsplit

ROOT = Path(__file__).resolve().parents[1]
STAGING_PROJECT_REF = "pxkqjwoeyttclcvccxcf"
CHECK_ERRORS = {
    "migration_environment_mismatch",
    "migration_executor_must_be_postgres",
    "migration_ledger_missing",
    "migration_ledger_unknown_file",
    "migration_ledger_not_prefix",
    "migration_baseline_missing",
    "migration_hash_mismatch",
    "runtime_role_not_limited",
    "access_log_privilege_drift",
    "access_log_column_drift",
    "migration_schema_incomplete",
    "migration_verification_failed",
}


def staging_connection(url, project_ref):
    if project_ref != STAGING_PROJECT_REF:
        raise ValueError("staging 환경의 STAGING_DB_PROJECT_REF가 등록된 siljang-dev 프로젝트 참조와 일치해야 합니다.")
    try:
        uri = urlsplit(url)
        password = unquote(uri.password or "", errors="strict")
        if (
            not re.search(r"[\x00-\x20\x7f]", url)
            and uri.scheme in {"postgres", "postgresql"}
            and uri.username == f"postgres.{STAGING_PROJECT_REF}"
            and password and "\x00" not in password
            and re.fullmatch(r"aws-[0-9]+-ap-northeast-2\.pooler\.supabase\.com", uri.hostname or "")
            and uri.port == 5432
            and uri.path == "/postgres"
            and uri.query in {"", "sslmode=require", "sslmode=verify-full"}
            and not uri.fragment
        ):
            return {
                "PGHOST": uri.hostname, "PGPORT": "5432", "PGDATABASE": "postgres",
                "PGUSER": uri.username, "PGPASSWORD": password,
                "PGSSLMODE": "verify-full", "PGCONNECT_TIMEOUT": "10",
            }
    except ValueError:
        pass
    raise ValueError("STAGING_DB_ADMIN_URL은 서울 siljang-dev 스테이징 프로젝트의 Session pooler 연결이어야 합니다.")


def psql_transaction(sql, pg):
    result = subprocess.run(
        ["psql", "-X", "-w", "-qAt", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=terse",
         "--single-transaction", "-f", "-"],
        input=sql, capture_output=True, encoding="utf-8", errors="replace",
        env={"PATH": os.environ["PATH"], "LC_ALL": "C", **pg}, check=False,
    )
    if result.returncode:
        # Server errors may contain statement text, credentials or row data.
        match = re.search(r"^psql:[^\n]+: ERROR:  ([a-z_]+)\s*$", result.stderr, re.MULTILINE)
        reason = match[1] if match and match[1] in CHECK_ERRORS else "migration_sql_failed"
        raise ValueError(f"psql 실패 ({result.returncode}): {reason}")

    return result.stdout


def verify_demo_grants(root, pg):
    config_text = (root / "app/server/wrangler.jsonc").read_text(encoding="utf-8")
    # Preserve JSON strings while stripping JSONC comments and trailing commas.
    strings = r'"(?:[^"\\]|\\.)*"'
    without_comments = re.sub(rf'({strings})|//[^\r\n]*|/\*[\s\S]*?\*/', lambda match: match[1] or "", config_text)
    json_text = re.sub(rf'({strings})|,(?=\s*[}}\]])', lambda match: match[1] or "", without_comments)
    try:
        variables = json.loads(json_text).get("env", {}).get("staging", {}).get("vars", {})
        enabled = variables.get("APP_ENV") == "staging" and variables.get("ENABLE_OPERATOR_DEMO") == "true"
    except (ValueError, AttributeError):
        raise ValueError("demo_staging_config_invalid") from None
    if not enabled:
        return

    ready = psql_transaction("""
        SET TRANSACTION READ ONLY;
        SET LOCAL statement_timeout = '10s';
        SELECT pg_catalog.has_function_privilege(r.oid, 'public.operator_demo_lock(uuid)', 'EXECUTE')
           AND pg_catalog.has_function_privilege(r.oid, 'public.operator_demo_fixtures(uuid,text,timestamptz,boolean)', 'EXECUTE')
           AND pg_catalog.has_function_privilege(r.oid, 'public.operator_demo_new_consultation(uuid,uuid,integer)', 'EXECUTE')
           AND pg_catalog.has_table_privilege(r.oid, 'public.operator_demo_deposits', 'SELECT')
           AND pg_catalog.has_table_privilege(r.oid, 'public.operator_demo_deposits', 'INSERT')
           AND pg_catalog.has_column_privilege(r.oid, 'public.orders', 'finished_at', 'SELECT')
        FROM pg_catalog.pg_roles AS r
        WHERE r.rolname = 'siljang_runtime';
    """, pg)
    if ready.strip() != "t":
        raise ValueError("demo_runtime_grants_missing: tools/staging-operator-demo-grants.sql 적용을 확인해 주세요.")


def apply(root, source, role, pg):
    spec = importlib.util.spec_from_file_location("staging_sql", ROOT / "tools/build-staging-db-update.py")
    generator = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(generator)
    try:
        sql = generator.build(root, source, role, None, psql_transaction=True)
    except (ValueError, OSError):
        raise ValueError("staging_update_source_invalid") from None
    stdout = psql_transaction(sql, pg)

    pending = []
    count = None
    staging_marker_present = False
    for line in stdout.splitlines():
        if match := re.fullmatch(r"pending\|([0-9]{4}_[a-z0-9_-]+\.sql)", line):
            pending.append(match[1])
        if match := re.fullmatch(r"verified\|([0-9]+)", line):
            count = int(match[1])
        if line == "environment|staging":
            staging_marker_present = True
    if count is None:
        raise ValueError("migration_verification_result_missing")
    return pending, count, staging_marker_present


def main():
    url = os.environ.pop("STAGING_DB_ADMIN_URL", "")
    if (
        os.environ.get("GITHUB_ACTIONS") != "true"
        or os.environ.get("GITHUB_REF") != "refs/heads/main"
        or os.environ.get("GITHUB_EVENT_NAME") not in {"push", "workflow_dispatch"}
    ):
        print("스테이징 이행은 GitHub Actions의 main 배포에서만 실행합니다.", file=sys.stderr)
        return 1
    if not url.strip():
        print("staging 환경의 STAGING_DB_ADMIN_URL 비밀 값이 없습니다.", file=sys.stderr)
        return 1
    try:
        pg = staging_connection(url, os.environ.get("STAGING_DB_PROJECT_REF", ""))
        cert = os.environ.get("STAGING_DB_SSL_ROOT_CERT", "")
        if not cert.strip():
            raise ValueError("staging 환경의 STAGING_DB_SSL_ROOT_CERT에 Supabase 공개 CA 인증서가 필요합니다.")
        with tempfile.TemporaryDirectory(prefix="siljang-staging-") as directory:
            ca = Path(directory) / "root.crt"
            ca.write_text(cert, encoding="utf-8")
            pg["PGSSLROOTCERT"] = str(ca)
            pending, count, staging_marker_present = apply(ROOT, os.environ.get("GITHUB_SHA", ""), "siljang_runtime", pg)
            verify_demo_grants(ROOT, pg)
    except ValueError as error:
        print(f"스테이징 이행 실패: {error}", file=sys.stderr)
        return 1
    except OSError:
        print("스테이징 이행 실패: psql 실행 또는 임시 인증서 준비 오류", file=sys.stderr)
        return 1
    if not staging_marker_present:
        print("::warning::데이터베이스에 siljang.environment 표지가 없어 고정된 siljang-dev 프로젝트 참조와 이행 원장으로 확인했습니다.")
    for filename in pending:
        print(f"적용: {filename}")
    print(f"스테이징 이행 {len(pending)}개 적용, 전체 {count}개 SHA-256 확인")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
