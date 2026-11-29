\set ON_ERROR_STOP on
BEGIN;

CREATE ROLE anon;
CREATE ROLE authenticated;
CREATE ROLE service_role BYPASSRLS;
CREATE ROLE siljang_runtime NOINHERIT;
CREATE ROLE siljang_purge NOINHERIT;
CREATE ROLE siljang_deploy;
CREATE ROLE acl_unexpected_creator;
CREATE ROLE acl_inherited_grantee;
GRANT acl_inherited_grantee TO authenticated;

\set runtime_role siljang_runtime
\set purge_role siljang_purge
\ir ../staging-login-callback-grants.sql
\ir ../staging-purge-grants.sql

-- staging-operator-demo-grants.sql의 권한을 같은 롤백 트랜잭션에서 재현한다.
GRANT EXECUTE ON FUNCTION public.operator_demo_lock(uuid),
  public.operator_demo_fixtures(uuid,text,timestamptz,boolean) TO siljang_runtime;
GRANT SELECT, INSERT ON public.operator_demo_deposits TO siljang_runtime;
GRANT SELECT (finished_at) ON public.orders TO siljang_runtime;

-- Supabase의 public 기본 권한과 0049보다 먼저 만들어진 일반 함수의 PUBLIC 실행 권한을 재현한다.
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT ALL ON TABLES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT ALL ON SEQUENCES TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public
  GRANT EXECUTE ON FUNCTIONS TO anon, authenticated, service_role;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT EXECUTE ON FUNCTIONS TO PUBLIC;

GRANT ALL ON ALL TABLES IN SCHEMA public TO anon, authenticated, service_role;
GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO anon, authenticated, service_role;
GRANT EXECUTE ON ALL ROUTINES IN SCHEMA public TO anon, authenticated, service_role;

CREATE TABLE public.acl_probe (id bigint GENERATED ALWAYS AS IDENTITY, secret text);
-- 같은 확장에 속해도 데이터 객체는 회수 대상이다.
CREATE TABLE public.acl_extension_table (id integer);
CREATE VIEW public.acl_extension_view AS SELECT id FROM public.acl_extension_table;
CREATE SEQUENCE public.acl_extension_sequence;
ALTER EXTENSION btree_gist ADD TABLE public.acl_extension_table;
ALTER EXTENSION btree_gist ADD VIEW public.acl_extension_view;
ALTER EXTENSION btree_gist ADD SEQUENCE public.acl_extension_sequence;
CREATE FUNCTION public.acl_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1';
CREATE PROCEDURE public.acl_probe_proc() LANGUAGE sql AS 'SELECT 1';
CREATE FUNCTION public.acl_probe_definer() RETURNS integer LANGUAGE sql SECURITY DEFINER
  SET search_path = pg_catalog AS 'SELECT 1';
REVOKE EXECUTE ON FUNCTION public.acl_probe_definer() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.acl_probe_definer() TO siljang_runtime;
CREATE SCHEMA acl_other;
CREATE EXTENSION pg_stat_statements SCHEMA acl_other;
CREATE FUNCTION acl_other.acl_probe() RETURNS integer LANGUAGE sql AS 'SELECT 1';
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA acl_other GRANT SELECT ON TABLES TO anon;
REVOKE SELECT ON public.acl_probe FROM authenticated;
GRANT SELECT (id) ON public.acl_probe TO authenticated;
GRANT SELECT (id) ON public.acl_probe TO siljang_runtime;
GRANT USAGE ON SEQUENCE public.acl_probe_id_seq TO siljang_purge;
GRANT UPDATE ON public.acl_probe TO siljang_deploy;

-- 역할별 객체·열·권한 조합을 비교한다. 서버 버전의 테이블 권한 목록을 사용한다.
CREATE TEMP VIEW acl_probe_extensions AS
SELECT d.objid FROM pg_depend d JOIN pg_extension e ON e.oid = d.refobjid
WHERE d.deptype = 'e' AND d.refclassid = 'pg_extension'::regclass
  AND d.classid = 'pg_proc'::regclass AND e.extname = 'btree_gist';

CREATE TEMP TABLE acl_probe_extension_before AS
SELECT f.oid, has_function_privilege('anon', f.oid, 'EXECUTE') AS executable
FROM pg_proc f JOIN acl_probe_extensions e ON e.objid = f.oid
WHERE f.pronamespace = 'public'::regnamespace;

CREATE TEMP VIEW acl_probe_effective AS
WITH roles AS (
  SELECT oid, rolname FROM pg_roles
  WHERE rolname IN ('anon', 'authenticated', 'service_role', 'siljang_runtime', 'siljang_purge', 'siljang_deploy')
), relations AS (
  SELECT oid, relname, relkind, relowner FROM pg_class
  WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
)
SELECT r.rolname, c.relname::text AS object_name, ''::text AS column_name, a.privilege_type
FROM roles r CROSS JOIN relations c
CROSS JOIN LATERAL aclexplode(acldefault(CASE WHEN c.relkind = 'S' THEN 's'::"char" ELSE 'r'::"char" END, c.relowner)) a
WHERE CASE WHEN c.relkind = 'S' THEN has_sequence_privilege(r.oid, c.oid, a.privilege_type)
  ELSE has_table_privilege(r.oid, c.oid, a.privilege_type) END
UNION ALL
SELECT r.rolname, c.relname::text, a.attname::text, p.privilege_type
FROM roles r CROSS JOIN relations c JOIN pg_attribute a ON a.attrelid = c.oid
CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('REFERENCES')) p(privilege_type)
WHERE c.relkind <> 'S' AND a.attnum > 0 AND NOT a.attisdropped
  AND has_column_privilege(r.oid, c.oid, a.attnum, p.privilege_type)
UNION ALL
SELECT r.rolname, f.oid::regprocedure::text, '', 'EXECUTE'
FROM roles r CROSS JOIN pg_proc f
WHERE f.pronamespace = 'public'::regnamespace AND has_function_privilege(r.oid, f.oid, 'EXECUTE')
  AND NOT EXISTS (SELECT FROM acl_probe_extensions e WHERE e.objid = f.oid);

DO $test$
BEGIN
  IF (SELECT count(DISTINCT rolname) FROM acl_probe_effective
      WHERE rolname IN ('anon', 'authenticated', 'service_role')) <> 3 THEN
    RAISE EXCEPTION '이행 전 시험 설정에서 공개 역할별 유효 권한이 누락됨';
  END IF;
END $test$;

CREATE TEMP TABLE acl_probe_app_before AS
SELECT * FROM acl_probe_effective WHERE rolname LIKE 'siljang_%';
CREATE FUNCTION pg_temp.assert_acl_probe() RETURNS void LANGUAGE plpgsql AS $test$
BEGIN
  IF EXISTS (SELECT FROM acl_probe_effective WHERE rolname IN ('anon', 'authenticated', 'service_role')) THEN
    RAISE EXCEPTION 'Supabase 역할의 public 객체 유효 권한이 남음';
  END IF;
  IF EXISTS (
    (SELECT * FROM acl_probe_effective WHERE rolname LIKE 'siljang_%' EXCEPT SELECT * FROM acl_probe_app_before)
    UNION ALL
    (SELECT * FROM acl_probe_app_before EXCEPT SELECT * FROM acl_probe_effective WHERE rolname LIKE 'siljang_%')
  ) THEN
    RAISE EXCEPTION '앱 역할 유효 권한이 바뀜';
  END IF;
  IF NOT EXISTS (SELECT FROM acl_probe_extension_before WHERE executable) OR EXISTS (
    SELECT FROM acl_probe_extension_before
    WHERE executable IS DISTINCT FROM has_function_privilege('anon', oid, 'EXECUTE')
  ) THEN
    RAISE EXCEPTION '확장 구성 루틴의 기존 권한이 바뀜';
  END IF;
  IF EXISTS (
    SELECT FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role')
      AND has_function_privilege(oid, 'siljang_ledger_private.lock_ledger_recovery_orders(uuid,uuid,uuid,timestamptz,text,text,text,jsonb)', 'EXECUTE')
  ) THEN
    RAISE EXCEPTION '공개 역할의 장부 복구 함수 실행 권한이 남음';
  END IF;
  IF NOT has_function_privilege('anon', 'acl_other.acl_probe()', 'EXECUTE') THEN
    RAISE EXCEPTION '기존 비공개 스키마 함수 권한이 바뀜';
  END IF;
END $test$;

-- CREATE 권한은 직접 부여와 역할 상속까지 검사한다.
SAVEPOINT unexpected_creator;
GRANT CREATE ON SCHEMA public TO acl_inherited_grantee;
GRANT acl_inherited_grantee TO acl_unexpected_creator;
\set ON_ERROR_STOP off
\ir ../../db/migrations/0060_revoke_supabase_public_privileges.sql
\set migration_sqlstate :SQLSTATE
\set migration_message :LAST_ERROR_MESSAGE
\set ON_ERROR_STOP on
ROLLBACK TO unexpected_creator;
SELECT :'migration_sqlstate' = '42501'
  AND :'migration_message' = '0060: 허용 목록 밖 역할의 public CREATE 권한이 남음 (역할 acl_inherited_grantee)' AS expected_rejection \gset
\if :expected_rejection
\else
DO $$ BEGIN RAISE EXCEPTION '허용 목록 밖 역할의 public CREATE를 허용함'; END $$;
\endif

-- 다른 스키마를 대상으로 한 전역 ACL을 묵시적으로 바꾸거나 상속 권한을 놓치지 않는다.
SAVEPOINT inherited_default;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres GRANT SELECT ON TABLES TO acl_inherited_grantee;
\set ON_ERROR_STOP off
\ir ../../db/migrations/0060_revoke_supabase_public_privileges.sql
\set migration_sqlstate :SQLSTATE
\set migration_message :LAST_ERROR_MESSAGE
\set ON_ERROR_STOP on
ROLLBACK TO inherited_default;
SELECT :'migration_sqlstate' = '42501'
  AND :'migration_message' = '0060: public에 적용되는 기본 ACL에 공개 권한이 남음 (객체 생성 역할 postgres)' AS expected_rejection \gset
\if :expected_rejection
\else
DO $$ BEGIN RAISE EXCEPTION '상속되는 전역 기본 권한을 놓침'; END $$;
\endif

-- public에 등록된 미승인 확장은 그 뷰의 권한을 남겨 둔 채 통과할 수 없다.
SAVEPOINT unsupported_extension;
ALTER EXTENSION pg_stat_statements SET SCHEMA public;
GRANT SELECT ON public.pg_stat_statements TO anon;
\set ON_ERROR_STOP off
\ir ../../db/migrations/0060_revoke_supabase_public_privileges.sql
\set migration_sqlstate :SQLSTATE
\set migration_message :LAST_ERROR_MESSAGE
\set ON_ERROR_STOP on
ROLLBACK TO unsupported_extension;
SELECT :'migration_sqlstate' = '42501'
  AND :'migration_message' = '0060: 허용 목록 밖 확장이 public에 있음 (확장 pg_stat_statements)' AS expected_rejection \gset
\if :expected_rejection
\else
DO $$ BEGIN RAISE EXCEPTION '허용 목록 밖 public 확장을 허용함'; END $$;
\endif

SAVEPOINT pre_interim;
\ir ../../db/migrations/0060_revoke_supabase_public_privileges.sql
SELECT pg_temp.assert_acl_probe();
ROLLBACK TO pre_interim;

-- 스테이징에 먼저 적용한 anon·authenticated 테이블·시퀀스 권한 회수를 재현한다.
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon, authenticated;
REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;
ALTER DEFAULT PRIVILEGES FOR ROLE postgres IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon, authenticated;
\ir ../../db/migrations/0060_revoke_supabase_public_privileges.sql
SELECT pg_temp.assert_acl_probe();

CREATE TABLE acl_other.acl_future (id integer);
CREATE FUNCTION acl_other.acl_future() RETURNS integer LANGUAGE sql AS 'SELECT 1';
DO $test$
BEGIN
  IF NOT has_table_privilege('anon', 'acl_other.acl_future', 'SELECT')
    OR has_function_privilege('anon', 'acl_other.acl_future()', 'EXECUTE') THEN
    RAISE EXCEPTION '다른 스키마의 기본 ACL이 기대와 다름';
  END IF;
END $test$;

CREATE TABLE public.acl_future (id bigint GENERATED ALWAYS AS IDENTITY);
CREATE FUNCTION public.acl_future() RETURNS integer LANGUAGE sql AS 'SELECT 1';
SELECT pg_temp.assert_acl_probe();

\ir ../../db/migrations/0060_revoke_supabase_public_privileges.sql
SELECT pg_temp.assert_acl_probe();
ROLLBACK;
\echo '0060 적용·재적용 통과 · Supabase 역할의 public 앱 객체 유효 권한 0 · 앱 역할 유효 권한 변화 0'
