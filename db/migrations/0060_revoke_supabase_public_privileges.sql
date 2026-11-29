-- Supabase Data API 역할의 public 앱 객체 접근을 회수한다.
DO $supabase_acl$
DECLARE
  api_role_names constant text[] := ARRAY['anon', 'authenticated', 'service_role'];
  api_roles text;
  creator record;
  object_kind text;
  obj record;
  app_role record;
  remaining_role name;
  extension_name name;
  excluded_extensions name[] := ARRAY[]::name[];
  table_privileges text := 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER';
BEGIN
  SELECT string_agg(pg_catalog.quote_ident(rolname), ', ' ORDER BY rolname) INTO api_roles
  FROM pg_catalog.pg_roles WHERE rolname = ANY(api_role_names);

  -- Supabase 역할이 없는 표준 PostgreSQL에서도 같은 이행 체인을 사용한다.
  IF api_roles IS NULL THEN RETURN; END IF;

  -- 슈퍼유저는 ACL을 우회한다. pg_database_owner의 유일한 암묵적 멤버인 현재 DB 소유자는
  -- 별도 역할로 평가한다.
  SELECT r.rolname INTO remaining_role
  FROM pg_catalog.pg_roles r
  WHERE NOT r.rolsuper AND r.rolname NOT IN ('postgres', current_user, 'pg_database_owner')
    AND pg_catalog.has_schema_privilege(r.oid, 'public', 'CREATE')
  ORDER BY r.rolname LIMIT 1;
  IF FOUND THEN
    RAISE EXCEPTION '0060: 허용 목록 밖 역할의 public CREATE 권한이 남음 (역할 %)', remaining_role
      USING ERRCODE = '42501';
  END IF;

  FOR creator IN
    SELECT oid, rolname FROM pg_catalog.pg_roles WHERE rolname IN ('postgres', current_user)
  LOOP
    FOREACH object_kind IN ARRAY ARRAY['TABLES', 'SEQUENCES', 'ROUTINES'] LOOP
      EXECUTE pg_catalog.format(
        'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE ALL ON %s FROM %s',
        creator.rolname, object_kind, api_roles);
    END LOOP;
    EXECUTE pg_catalog.format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I IN SCHEMA public REVOKE EXECUTE ON ROUTINES FROM PUBLIC', creator.rolname);
    -- PostgreSQL의 전역 기본 PUBLIC EXECUTE는 스키마별 REVOKE로 상쇄할 수 없다.
    EXECUTE pg_catalog.format(
      'ALTER DEFAULT PRIVILEGES FOR ROLE %I REVOKE EXECUTE ON ROUTINES FROM PUBLIC', creator.rolname);

    -- 전역 기본값과 public 한정 ACL은 합산된다. 다른 역할을 통해 상속하는 권한도 확인한다.
    IF EXISTS (
      SELECT FROM (VALUES ('r'::"char", 'r'::"char"), ('S', 's'), ('f', 'f')) k(catalog_kind, acl_kind)
      CROSS JOIN unnest(ARRAY[0::oid, 'public'::regnamespace::oid]) scope(namespace)
      LEFT JOIN pg_catalog.pg_default_acl d
        ON d.defaclrole = creator.oid AND d.defaclnamespace = scope.namespace AND d.defaclobjtype = k.catalog_kind
      CROSS JOIN LATERAL pg_catalog.aclexplode(coalesce(d.defaclacl,
        CASE WHEN scope.namespace = 0 THEN pg_catalog.acldefault(k.acl_kind, creator.oid) END)) acl
      WHERE CASE WHEN acl.grantee = 0 THEN true ELSE EXISTS (
        SELECT FROM pg_catalog.pg_roles r WHERE r.rolname = ANY(api_role_names)
          AND pg_catalog.pg_has_role(r.oid, acl.grantee, 'USAGE')
      ) END
    ) THEN
      RAISE EXCEPTION '0060: public에 적용되는 기본 ACL에 공개 권한이 남음 (객체 생성 역할 %)', creator.rolname
        USING ERRCODE = '42501';
    END IF;
  END LOOP;

  IF pg_catalog.current_setting('server_version_num')::integer >= 170000 THEN
    table_privileges := table_privileges || ',MAINTAIN';
  END IF;

  FOR obj IN
    SELECT c.oid, 'pg_class'::regclass AS classid, c.relowner AS owner,
      CASE WHEN c.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END AS kind,
      pg_catalog.format('public.%I', c.relname) AS signature, false AS publicly_executable
    FROM pg_catalog.pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
    UNION ALL
    SELECT p.oid, 'pg_proc'::regclass, p.proowner, 'ROUTINE',
      pg_catalog.format('public.%I(%s)', p.proname, pg_catalog.oidvectortypes(p.proargtypes)),
      EXISTS (SELECT FROM pg_catalog.aclexplode(coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))) a WHERE a.grantee = 0)
    FROM pg_catalog.pg_proc p WHERE p.pronamespace = 'public'::regnamespace
  LOOP
    -- 관리형 확장의 지원 객체는 플랫폼이 관리한다. 구성 객체만 예외로 두고 앱 객체는 모두 검사한다.
    SELECT e.extname INTO extension_name
    FROM pg_catalog.pg_depend d JOIN pg_catalog.pg_extension e ON e.oid = d.refobjid
    WHERE d.classid = obj.classid AND d.objid = obj.oid AND d.objsubid = 0
      AND d.refclassid = 'pg_extension'::regclass AND d.deptype = 'e';
    IF FOUND THEN
      IF NOT extension_name = ANY(excluded_extensions) THEN
        excluded_extensions := array_append(excluded_extensions, extension_name);
      END IF;
      CONTINUE;
    END IF;

    EXECUTE pg_catalog.format('REVOKE ALL ON %s %s FROM %s', obj.kind, obj.signature, api_roles);
    IF obj.publicly_executable THEN
      EXECUTE pg_catalog.format('REVOKE EXECUTE ON ROUTINE %s FROM PUBLIC', obj.signature);
      -- PUBLIC을 통해서만 실행할 수 있던 앱 역할에는 같은 실행 권한을 유지한다.
      FOR app_role IN
        SELECT oid, rolname FROM pg_catalog.pg_roles
        WHERE rolname IN ('siljang_runtime', 'siljang_purge', 'siljang_deploy')
          AND NOT pg_catalog.has_function_privilege(oid, obj.oid, 'EXECUTE')
      LOOP
        EXECUTE pg_catalog.format('GRANT EXECUTE ON ROUTINE %s TO %I', obj.signature, app_role.rolname);
      END LOOP;
    END IF;

    -- 직접 ACL 외에 열 권한·PUBLIC·역할 상속까지 검사한다.
    SELECT r.rolname INTO remaining_role
    FROM pg_catalog.pg_roles r
    WHERE r.rolname = ANY(api_role_names) AND CASE obj.kind
      WHEN 'ROUTINE' THEN pg_catalog.has_function_privilege(r.oid, obj.oid, 'EXECUTE')
      WHEN 'SEQUENCE' THEN pg_catalog.has_sequence_privilege(r.oid, obj.oid, 'USAGE,SELECT,UPDATE')
      ELSE pg_catalog.has_table_privilege(r.oid, obj.oid, table_privileges)
        OR pg_catalog.has_any_column_privilege(r.oid, obj.oid, 'SELECT,INSERT,UPDATE,REFERENCES')
    END
    LIMIT 1;
    IF FOUND THEN
      RAISE EXCEPTION '0060: public 앱 객체 유효 권한이 남음 (역할 %, 객체 %, 소유자 %)',
        remaining_role, obj.signature, obj.owner::regrole;
    END IF;
  END LOOP;
  IF cardinality(excluded_extensions) > 0 THEN
    RAISE NOTICE '0060: 제외한 public 확장 구성 객체의 확장 목록 %', excluded_extensions;
  END IF;
END $supabase_acl$;
