-- 스테이징 한정. 0057 적용 뒤 별도로, 기존 스테이징 앱 역할에만 적용한다.
-- 기존 주문 트리거가 public의 이름을 쓰므로 앱 역할과 PUBLIC에 CREATE가 없는지 확인한다.
BEGIN;
SELECT 1 / (NOT has_schema_privilege(:'runtime_role', 'public', 'CREATE') AND NOT EXISTS (
  SELECT 1 FROM pg_namespace n, aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
  WHERE n.nspname = 'public' AND a.grantee = 0 AND a.privilege_type = 'CREATE'
))::integer AS demo_schema_is_protected;
GRANT EXECUTE ON FUNCTION public.operator_demo_lock(uuid),
  public.operator_demo_fixtures(uuid,text,timestamptz,boolean) TO :"runtime_role";
GRANT SELECT, INSERT ON public.operator_demo_deposits TO :"runtime_role";
-- 주문 생성 시 커밋에서 재제작 상태 제약을 검사한다. 상태 시각 한 열만 추가한다.
GRANT SELECT (finished_at) ON public.orders TO :"runtime_role";
COMMIT;
