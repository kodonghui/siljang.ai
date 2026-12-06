-- 이미 답한 인계 건의 할 일만 그 답 시각에 닫는다. 다른 종류의 할 일에는 닫기 권한을 열지 않는다.
CREATE FUNCTION public.close_answered_handoff_tasks(p_shop uuid, p_handoff uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER STRICT SET search_path = pg_catalog, pg_temp
AS $close_answered_handoff$
  UPDATE public.owner_tasks AS t SET wait_status='answered',closed_at=h.answered_at
    FROM public.handoffs AS h
    WHERE h.shop_id=p_shop AND h.id=p_handoff AND h.status='answered' AND isfinite(h.answered_at)
      AND t.shop_id=p_shop AND t.handoff_id=h.id AND t.kind='handoff'
      AND t.wait_status IN ('waiting','late') AND t.closed_at IS NULL AND t.opened_at<=h.answered_at;
$close_answered_handoff$;
REVOKE ALL ON FUNCTION public.close_answered_handoff_tasks(uuid,uuid) FROM PUBLIC;
DO $handoff_answer_acl$
DECLARE r text;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.close_answered_handoff_tasks(uuid,uuid) FROM %I', r);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.close_answered_handoff_tasks(uuid,uuid) TO siljang_runtime;
    GRANT UPDATE (status,answer_text,answered_at,day_decision,day_accept_expires_at,limit_decision,limit_accept_expires_at)
      ON public.handoffs TO siljang_runtime;
  END IF;
END
$handoff_answer_acl$;
