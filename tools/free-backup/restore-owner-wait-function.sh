#!/usr/bin/env bash
# 격리된 복구 데이터베이스에서 0064의 앱 함수가 빠진 경우에만 복구한다.
set -euo pipefail
if [[ ${SILJANG_OWNER_WAIT_RESTORE:-} != 1 || ! ${PGDATABASE:-} =~ ^[A-Za-z0-9_][A-Za-z0-9_-]*$ || -z ${PGHOST:-} || ! ${PGPORT:-} =~ ^[0-9]+$ || ${PGUSER:-} != postgres ]]; then
  echo '격리된 복구 대상 PGHOST·PGPORT·PGDATABASE, PGUSER=postgres와 SILJANG_OWNER_WAIT_RESTORE=1이 필요합니다.' >&2
  exit 2
fi
for variable in PGSERVICE PGSERVICEFILE PGHOSTADDR PGOPTIONS; do
  if [[ -n ${!variable:-} ]]; then
    echo "복구 대상 선택을 바꾸는 환경 변수가 설정돼 있습니다: $variable" >&2
    exit 2
  fi
done
root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
{
  cat <<'SQL'
DO $restore_guard$
BEGIN
  IF current_user <> 'postgres'
    OR pg_catalog.to_regclass('public.owner_tasks') IS NULL
    OR pg_catalog.to_regprocedure('public.close_owner_wait_tasks(uuid,text,uuid,timestamptz)') IS NOT NULL
    OR EXISTS (
      SELECT FROM pg_catalog.pg_stat_activity WHERE datname=current_database() AND pid<>pg_backend_pid()
    )
    OR EXISTS (
      SELECT FROM pg_catalog.pg_database d
      CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(d.datacl,pg_catalog.acldefault('d',d.datdba))) acl
      WHERE d.datname=current_database() AND acl.grantee=0 AND acl.privilege_type='CONNECT'
    )
  THEN RAISE EXCEPTION '격리된 복구 데이터베이스와 누락된 함수가 필요합니다';
  END IF;
END
$restore_guard$;
SQL
  cat "$root/db/migrations/0064_owner_wait_close.sql"
} | psql -X -q -v ON_ERROR_STOP=1 --single-transaction
