-- TASK-103/SPEC-076: 결제 안내가 닫히고 자리까지 풀린 맞춤 주문만 취소한다.
CREATE FUNCTION public.finish_declined_amount(p_shop uuid, p_order uuid, p_payment uuid, p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $finish_declined_amount$
DECLARE
  row_id uuid;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_payment IS NULL OR p_at IS NULL OR NOT isfinite(p_at)
    OR p_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id=p_order
    AND o.kind='custom' AND o.status='awaiting_payment' AND o.personal_data_purged_at IS NULL
    AND o.remake_of_order_id IS NULL AND o.confirmed_payment_id IS NULL AND o.finished_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order ORDER BY p.id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
       AND p.id=p_payment AND p.kind IN ('first','reissue') AND p.needs_amount_confirm
       AND p.status='closed' AND p.close_reason='order_cancelled' AND p.amount_declined_at=p_at
       AND p.closed_at=p_at AND p.amount_confirmed_at IS NULL AND p.arrived_amount IS NULL)
    OR EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
       AND p.status IN ('open','claimed','mismatch','paid'))
    OR EXISTS (SELECT 1 FROM public.payments p WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed'))
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
       AND t.kind IN ('custom_order','payment_overdue') AND t.closed_at IS NULL AND t.opened_at>p_at) THEN
    RETURN false;
  END IF;

  UPDATE public.orders o SET status='cancelled',cancel_kind='customer',cancelled_at=p_at,
    updated_at=p_at,lock_version=lock_version+1 WHERE o.shop_id=p_shop AND o.id=p_order;
  UPDATE public.owner_tasks t SET closed_at=p_at,wait_status=CASE WHEN t.wait_status IS NULL THEN NULL ELSE 'answered' END
    WHERE t.shop_id=p_shop AND t.order_id=p_order
    AND t.kind IN ('custom_order','payment_overdue') AND t.closed_at IS NULL;
  -- A22: 취소와 개인정보 보존 시계의 시작은 다르다. 다른 열린 일이 있으면 아직 끝나지 않았다.
  UPDATE public.orders o SET finished_at=p_at WHERE o.shop_id=p_shop AND o.id=p_order
    AND NOT EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.order_id=p_order AND r.amount>0 AND r.sent_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.order_id=p_order AND i.status<>'closed')
    AND NOT EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.status IN ('requested','awaiting_difference'))
    AND NOT EXISTS (SELECT 1 FROM public.orders m WHERE m.shop_id=p_shop AND m.remake_of_order_id=p_order AND m.finished_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.closed_at IS NULL AND (
      t.order_id=p_order
      OR EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.id=t.payment_request_id AND p.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.id=t.change_request_id AND c.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.id=t.issue_report_id AND i.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.id=t.refund_id AND r.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.handoffs h WHERE h.shop_id=p_shop AND h.id=t.handoff_id AND h.order_id=p_order)));
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,p_order) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT row_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=p_order;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,row_id,'ledger:'||p_order::text||':cancelled','cancelled',p_at,p_at)
      ON CONFLICT(shop_id,event_key) DO NOTHING;
  END IF;
  RETURN true;
END
$finish_declined_amount$;
REVOKE ALL ON FUNCTION public.finish_declined_amount(uuid,uuid,uuid,timestamptz) FROM PUBLIC;
DO $finish_declined_amount_acl$
DECLARE
  denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.finish_declined_amount(uuid,uuid,uuid,timestamptz) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.finish_declined_amount(uuid,uuid,uuid,timestamptz) FROM %I', denied);
    IF pg_catalog.has_function_privilege(denied, 'public.finish_declined_amount(uuid,uuid,uuid,timestamptz)', 'EXECUTE') THEN
      RAISE EXCEPTION '0068: 공개 API 역할에서 앱 함수 권한 상속';
    END IF;
  END LOOP;
END
$finish_declined_amount_acl$;
