-- TASK-092/SPEC-031: 답한 맞춤 주문의 할 일만 실제 답 시각으로 닫는다.
CREATE FUNCTION public.close_answered_custom_order_tasks(p_shop uuid, p_order uuid, p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $close_answered_custom_order$
DECLARE
  closed_time timestamptz;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_at IS NULL OR NOT isfinite(p_at)
    OR p_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN false;
  END IF;
  SELECT CASE WHEN o.status='awaiting_payment' THEN o.accepted_at WHEN o.status='rejected' THEN o.rejected_at END
    INTO closed_time FROM public.orders o
    WHERE o.shop_id=p_shop AND o.id=p_order AND o.kind='custom' AND o.personal_data_purged_at IS NULL
      AND o.remake_of_order_id IS NULL
    FOR UPDATE;
  IF closed_time IS NULL OR closed_time IS DISTINCT FROM p_at THEN
    RETURN false;
  END IF;
  UPDATE public.owner_tasks t SET wait_status='answered',closed_at=p_at
    WHERE t.shop_id=p_shop AND t.order_id=p_order AND t.kind='custom_order'
      AND t.wait_status IN ('waiting','late') AND t.closed_at IS NULL AND t.opened_at<=p_at;
  RETURN true;
END
$close_answered_custom_order$;
REVOKE ALL ON FUNCTION public.close_answered_custom_order_tasks(uuid,uuid,timestamptz) FROM PUBLIC;
DO $custom_order_answer_acl$
DECLARE
  denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.close_answered_custom_order_tasks(uuid,uuid,timestamptz) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.close_answered_custom_order_tasks(uuid,uuid,timestamptz) FROM %I', denied);
    IF pg_catalog.has_function_privilege(denied, 'public.close_answered_custom_order_tasks(uuid,uuid,timestamptz)', 'EXECUTE') THEN
      RAISE EXCEPTION '0066: 공개 API 역할에서 앱 함수 권한 상속';
    END IF;
  END LOOP;
END
$custom_order_answer_acl$;
