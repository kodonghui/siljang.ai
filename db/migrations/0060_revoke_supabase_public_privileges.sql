-- Supabase Data API 역할의 public 객체 접근을 회수한다. Auth·Storage 스키마는 대상이 아니다.
DO $supabase_acl$
DECLARE
  api_roles text;
  object_kind text;
  default_owner name;
  routine record;
  app_role record;
  remaining record;
  table_privileges text := 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER';
BEGIN
  SELECT string_agg(pg_catalog.quote_ident(rolname), ', ' ORDER BY rolname) INTO api_roles
  FROM pg_catalog.pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role');

  -- Supabase 역할이 없는 표준 PostgreSQL에서도 같은 이행 체인을 사용한다.
  IF api_roles IS NULL THEN RETURN; END IF;

  SELECT rolname INTO default_owner FROM pg_catalog.pg_roles WHERE rolname = 'postgres';
  default_owner := coalesce(default_owner, current_user);
  FOREACH object_kind IN ARRAY ARRAY['TABLES', 'SEQUENCES', 'ROUTINES'] LOOP
    EXECUTE pg_catalog.format(
      'REVOKE ALL ON ALL %s IN SCHEMA public FROM %s', object_kind, api_roles);
    EXECUTE pg_catalog.format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON %s FROM %s',
      default_owner, object_kind, api_roles);
    -- 전역 기본 권한은 스키마별 REVOKE로 상쇄할 수 없다.
    EXECUTE pg_catalog.format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE ALL ON %s FROM %s',
      default_owner, object_kind, api_roles);
  END LOOP;
  EXECUTE pg_catalog.format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE EXECUTE ON ROUTINES FROM PUBLIC', default_owner);
  EXECUTE pg_catalog.format(
    'ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE EXECUTE ON ROUTINES FROM PUBLIC', default_owner);

  -- 오래된 일반 함수·확장 함수에는 PUBLIC의 기본 EXECUTE가 남을 수 있다.
  -- 이를 회수하되 PUBLIC을 통해서만 실행할 수 있던 앱 역할에는 같은 실행 권한을 유지한다.
  FOR routine IN
    SELECT p.oid, pg_catalog.format('public.%I(%s)', p.proname, pg_catalog.oidvectortypes(p.proargtypes)) AS signature
    FROM pg_catalog.pg_proc p
    CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) acl
    WHERE p.pronamespace = 'public'::regnamespace AND acl.grantee = 0
  LOOP
    EXECUTE pg_catalog.format('REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC', routine.signature);
    FOR app_role IN
      SELECT oid, rolname FROM pg_catalog.pg_roles
      WHERE rolname IN ('siljang_runtime', 'siljang_purge', 'siljang_deploy')
        AND NOT pg_catalog.has_function_privilege(oid, routine.oid, 'EXECUTE')
    LOOP
      EXECUTE pg_catalog.format('GRANT EXECUTE ON ROUTINE %s TO %I', routine.signature, app_role.rolname);
    END LOOP;
  END LOOP;

  IF pg_catalog.current_setting('server_version_num')::integer >= 170000 THEN
    table_privileges := table_privileges || ',MAINTAIN';
  END IF;

  -- 직접 ACL 외에 열 권한·PUBLIC·역할 상속까지 검사한다.
  SELECT r.rolname, obj.object_name, obj.owner INTO remaining
  FROM pg_catalog.pg_roles r CROSS JOIN LATERAL (
    SELECT c.relname::text AS object_name, c.relowner::regrole AS owner
    FROM pg_catalog.pg_class c
    WHERE c.relnamespace = 'public'::regnamespace
      AND CASE
        WHEN c.relkind = 'S' THEN pg_catalog.has_sequence_privilege(r.oid, c.oid, 'USAGE,SELECT,UPDATE')
        WHEN c.relkind IN ('r', 'p', 'v', 'm', 'f') THEN
          pg_catalog.has_table_privilege(r.oid, c.oid, table_privileges)
          OR pg_catalog.has_any_column_privilege(r.oid, c.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
        ELSE false
      END
    UNION ALL
    SELECT p.oid::regprocedure::text, p.proowner::regrole
    FROM pg_catalog.pg_proc p
    WHERE p.pronamespace = 'public'::regnamespace
      AND pg_catalog.has_function_privilege(r.oid, p.oid, 'EXECUTE')
  ) obj
  WHERE r.rolname IN ('anon', 'authenticated', 'service_role')
  LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '0060: public 객체 유효 권한이 남음 (역할 %, 객체 %, 소유자 %)',
      remaining.rolname, remaining.object_name, remaining.owner;
  END IF;
END $supabase_acl$;
