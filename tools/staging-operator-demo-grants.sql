-- 스테이징 한정. 0059 적용 뒤 지정 스테이징 앱 역할에만 적용한다.
BEGIN;
SELECT 1 / (:'runtime_role' = 'siljang_runtime')::integer AS demo_runtime_is_allowed;

-- 기존 주문 트리거가 public의 이름을 쓰므로 앱 역할과 PUBLIC에 CREATE가 없는지 확인한다.
SELECT 1 / (NOT has_schema_privilege('siljang_runtime', 'public', 'CREATE') AND NOT EXISTS (
  SELECT 1 FROM pg_namespace n, aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
  WHERE n.nspname = 'public' AND a.grantee = 0 AND a.privilege_type = 'CREATE'
))::integer AS demo_schema_is_protected;
GRANT EXECUTE ON FUNCTION public.operator_demo_lock(uuid),
  public.operator_demo_fixtures(uuid,text,timestamptz,boolean),
  public.operator_demo_new_consultation(uuid,uuid,integer) TO siljang_runtime;
GRANT SELECT, INSERT ON public.operator_demo_deposits TO siljang_runtime;
-- 주문 생성 시 커밋에서 재제작 상태 제약을 검사한다. 상태 시각 한 열만 추가한다.
GRANT SELECT (finished_at) ON public.orders TO siljang_runtime;

DO $demo_isolated$
DECLARE
  api_role text;
BEGIN
  FOR api_role IN SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname IN ('anon', 'authenticated', 'service_role')
  LOOP
    IF has_table_privilege(api_role,'public.operator_demo_deposits','SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
      OR has_any_column_privilege(api_role,'public.operator_demo_deposits','SELECT,INSERT,UPDATE,REFERENCES')
      OR has_function_privilege(api_role,'public.operator_demo_lock(uuid)','EXECUTE')
      OR has_function_privilege(api_role,'public.operator_demo_fixtures(uuid,text,timestamptz,boolean)','EXECUTE')
      OR has_function_privilege(api_role,'public.operator_demo_new_consultation(uuid,uuid,integer)','EXECUTE')
    THEN
      RAISE insufficient_privilege USING MESSAGE = '시연 자료를 읽거나 바꾸는 기본 API 역할 권한이 남아 있습니다';
    END IF;
  END LOOP;
END
$demo_isolated$;
COMMIT;
