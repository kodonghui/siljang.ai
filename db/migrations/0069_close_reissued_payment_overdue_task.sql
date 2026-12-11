-- TASK-099/SPEC-038: 다시 낸 결제 안내와 새 자리가 저장된 경우에만 이전 안내의 할 일을 닫는다.
CREATE FUNCTION public.close_reissued_payment_overdue_task(p_shop uuid, p_order uuid, p_old uuid, p_new uuid, p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $close_reissued_payment_overdue$
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_old IS NULL OR p_new IS NULL OR p_old=p_new
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id=p_order
    AND o.status='awaiting_payment' AND o.updated_at=p_at AND o.pickup_at>p_at
    AND o.personal_data_purged_at IS NULL AND o.confirmed_payment_id IS NULL AND o.remake_of_order_id IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
    AND p.id IN(p_old,p_new) ORDER BY p.id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM public.payment_requests old JOIN public.payment_requests new
       ON new.shop_id=old.shop_id AND new.order_id=old.order_id
       WHERE old.shop_id=p_shop AND old.order_id=p_order AND old.id=p_old AND old.kind<>'difference'
       AND old.status='expired' AND old.expired_at<=p_at AND new.id=p_new AND new.kind='reissue'
       AND new.status='open' AND new.event_key='pay:'||p_old::text||':reissue'
       AND new.amount=old.amount AND new.requested_amount IS NOT DISTINCT FROM old.requested_amount
       AND new.needs_amount_confirm=(old.needs_amount_confirm AND old.amount_confirmed_at IS NULL)
       AND new.issued_at=p_at AND new.due_at=new.due_cap_at AND new.due_at>p_at AND new.delivered_at IS NULL)
    OR NOT EXISTS (SELECT 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order
       AND h.payment_request_id=p_new AND h.status='held') THEN
    RETURN false;
  END IF;
  UPDATE public.owner_tasks t SET closed_at=p_at
    WHERE t.shop_id=p_shop AND t.order_id=p_order AND t.payment_request_id=p_old
      AND t.kind='payment_overdue' AND t.event_key='task:payment_overdue:'||p_old::text
      AND t.closed_at IS NULL AND t.opened_at<=p_at;
  RETURN FOUND;
END
$close_reissued_payment_overdue$;
REVOKE ALL ON FUNCTION public.close_reissued_payment_overdue_task(uuid,uuid,uuid,uuid,timestamptz) FROM PUBLIC;
DO $close_reissued_payment_overdue_acl$
DECLARE
  denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.close_reissued_payment_overdue_task(uuid,uuid,uuid,uuid,timestamptz) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.close_reissued_payment_overdue_task(uuid,uuid,uuid,uuid,timestamptz) FROM %I', denied);
    IF pg_catalog.has_function_privilege(denied, 'public.close_reissued_payment_overdue_task(uuid,uuid,uuid,uuid,timestamptz)', 'EXECUTE') THEN
      RAISE EXCEPTION '0069: 공개 API 역할에서 앱 함수 권한 상속';
    END IF;
  END LOOP;
END
$close_reissued_payment_overdue_acl$;
