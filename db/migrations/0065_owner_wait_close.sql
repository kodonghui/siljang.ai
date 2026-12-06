-- TASK-075/SPEC-024/A28: 업무 대상과 기한을 확인해 에스컬레이션·맞춤 주문과 대기 중인 할 일을 닫는다.
CREATE FUNCTION public.close_owner_wait_tasks(
  target_shop uuid, target_kind text, target_id uuid, transition_at timestamptz
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $owner_wait$
DECLARE
  final_status text := 'closed_no_answer';
  valid_transition boolean;
  closed_time timestamptz := transition_at;
  answered_time timestamptz;
BEGIN
  IF target_shop IS NULL OR target_id IS NULL OR transition_at IS NULL OR NOT isfinite(transition_at)
    OR transition_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN false;
  END IF;
  CASE target_kind
    WHEN 'handoff' THEN
      UPDATE public.handoffs h SET status='closed_no_answer',closed_at=transition_at
       WHERE h.shop_id=target_shop AND h.id=target_id AND h.status='open'
         AND h.created_at+interval '168 hours'<=transition_at;
      SELECT CASE
          WHEN h.status='answered' AND h.answered_at<=transition_at THEN 'answered'
          WHEN h.status='closed_no_answer' AND h.closed_at=transition_at
            AND h.created_at+interval '168 hours'<=transition_at THEN 'closed_no_answer'
        END, h.answered_at INTO final_status, answered_time
        FROM public.handoffs h WHERE h.shop_id=target_shop AND h.id=target_id;
      valid_transition := final_status IS NOT NULL;
      IF final_status = 'answered' THEN closed_time := answered_time; END IF;
    WHEN 'custom_order' THEN
      UPDATE public.orders o
         SET status='cancelled',cancel_kind='no_answer',cancelled_at=transition_at,
             finished_at=transition_at,lock_version=o.lock_version+1
       WHERE o.shop_id=target_shop AND o.id=target_id AND o.kind='custom' AND o.status='requested'
         AND o.accepted_at IS NULL AND o.remake_of_order_id IS NULL
         AND EXISTS (
           SELECT FROM public.shops s
           JOIN public.business_calendars b ON b.shop_id=s.id
           CROSS JOIN LATERAL (
             SELECT (o.pickup_day-b.order_cutoff_days+b.order_cutoff_time) AT TIME ZONE s.time_zone AS cutoff_at
           ) deadline
           WHERE s.id=o.shop_id
             AND CASE WHEN o.requested_at>=deadline.cutoff_at THEN o.pickup_at ELSE deadline.cutoff_at END<=transition_at
         );
      valid_transition := FOUND;
    WHEN 'change_request' THEN
      SELECT EXISTS (
        SELECT FROM public.change_requests cr
        JOIN public.orders o ON o.shop_id=cr.shop_id AND o.id=cr.order_id
        JOIN public.operating_rules r ON r.shop_id=o.shop_id AND r.id=o.operating_rules_id
        WHERE cr.shop_id=target_shop AND cr.id=target_id AND cr.status='closed_no_answer'
          AND cr.closed_at=transition_at AND cr.decided_at IS NULL AND o.status='confirmed'
          AND o.pickup_at-make_interval(hours=>r.change_deadline_hours)<=transition_at
      ) INTO valid_transition;
    WHEN 'payment_claim' THEN
      SELECT EXISTS (
        SELECT FROM public.payment_requests p
        JOIN public.orders o ON o.shop_id=p.shop_id AND o.id=p.order_id
        WHERE p.shop_id=target_shop AND p.id=target_id AND p.kind<>'difference'
          AND p.status='expired' AND p.expired_at=transition_at AND p.claimed_at IS NOT NULL
          AND p.due_cap_at<=transition_at AND o.status='payment_overdue'
      ) INTO valid_transition;
    ELSE
      RETURN false;
  END CASE;
  IF NOT valid_transition THEN RETURN false; END IF;

  UPDATE public.owner_tasks t SET wait_status=final_status,closed_at=closed_time
   WHERE t.shop_id=target_shop AND t.kind=target_kind AND t.wait_status IN ('waiting','late')
     AND t.closed_at IS NULL AND t.opened_at<=closed_time
     AND CASE t.kind WHEN 'handoff' THEN t.handoff_id WHEN 'custom_order' THEN t.order_id
       WHEN 'change_request' THEN t.change_request_id WHEN 'payment_claim' THEN t.payment_request_id END=target_id;
  RETURN true;
END
$owner_wait$;
REVOKE ALL ON FUNCTION public.close_owner_wait_tasks(uuid,text,uuid,timestamptz) FROM PUBLIC;
DO $owner_wait_acl$
DECLARE
  denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.close_owner_wait_tasks(uuid,text,uuid,timestamptz) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.close_owner_wait_tasks(uuid,text,uuid,timestamptz) FROM %I', denied);
    IF pg_catalog.has_function_privilege(denied, 'public.close_owner_wait_tasks(uuid,text,uuid,timestamptz)', 'EXECUTE') THEN
      RAISE EXCEPTION '0065: 공개 API 역할에서 앱 함수 권한 상속';
    END IF;
  END LOOP;
END
$owner_wait_acl$;
