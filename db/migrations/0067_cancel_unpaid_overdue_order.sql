-- 기존 장부 행의 재제작 제약은 제한 함수의 고정 search_path에서도 같은 공개 테이블을 읽는다.
CREATE OR REPLACE FUNCTION public.remake_money_check() RETURNS trigger
LANGUAGE plpgsql AS $remake_money$
BEGIN
  IF EXISTS (SELECT 1 FROM public.orders o WHERE o.id = NEW.order_id AND o.shop_id = NEW.shop_id AND o.remake_of_order_id IS NOT NULL) THEN
    RAISE EXCEPTION '%: 재제작 주문(%)에는 결제 안내·환불·장부 행을 두지 않고 원래 주문에 남김', TG_NAME, NEW.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$remake_money$;

-- TASK-098/SPEC-037: 결제 없어 취소된 주문에만 할 일 종료와 장부 대기 행을 허용한다.
CREATE FUNCTION public.cancel_unpaid_overdue_order(p_shop uuid, p_order uuid, p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $cancel_unpaid_overdue$
DECLARE
  row_id uuid;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_at IS NULL OR NOT isfinite(p_at)
    OR p_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id=p_order
    AND o.status='payment_overdue' AND o.personal_data_purged_at IS NULL
    AND o.remake_of_order_id IS NULL AND o.confirmed_payment_id IS NULL AND o.finished_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  -- 주문 다음에 결제 안내를 잠근다. 정해진 결제나 살아 있는 자리에는 손대지 않는다.
  PERFORM 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order ORDER BY p.id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
       AND p.kind<>'difference' AND p.status='expired' AND p.expired_at<=p_at)
    OR EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
       AND p.status IN ('open','claimed','mismatch','paid'))
    OR EXISTS (SELECT 1 FROM public.payments p WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed'))
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
       AND t.kind='payment_overdue' AND t.closed_at IS NULL AND t.opened_at>p_at) THEN
    RETURN false;
  END IF;

  UPDATE public.orders o SET status='cancelled',cancel_kind='no_payment',cancelled_at=p_at,
    updated_at=p_at,lock_version=lock_version+1 WHERE o.shop_id=p_shop AND o.id=p_order;
  UPDATE public.owner_tasks t SET closed_at=p_at WHERE t.shop_id=p_shop AND t.order_id=p_order
    AND t.kind='payment_overdue' AND t.closed_at IS NULL;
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
  -- SPEC-064/R3: 연결이 있는 가게에만 작성 대기를 남기고 실제 장부 쓰기 허용 설정은 바꾸지 않는다.
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,p_order) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT row_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=p_order;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,row_id,'ledger:'||p_order::text||':cancelled','cancelled',p_at,p_at)
      ON CONFLICT(shop_id,event_key) DO NOTHING;
  END IF;
  RETURN true;
END
$cancel_unpaid_overdue$;
REVOKE ALL ON FUNCTION public.cancel_unpaid_overdue_order(uuid,uuid,timestamptz) FROM PUBLIC;
DO $cancel_unpaid_overdue_acl$
DECLARE
  denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.cancel_unpaid_overdue_order(uuid,uuid,timestamptz) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.cancel_unpaid_overdue_order(uuid,uuid,timestamptz) FROM %I', denied);
    IF pg_catalog.has_function_privilege(denied, 'public.cancel_unpaid_overdue_order(uuid,uuid,timestamptz)', 'EXECUTE') THEN
      RAISE EXCEPTION '0067: 공개 API 역할에서 앱 함수 권한 상속';
    END IF;
  END LOOP;
END
$cancel_unpaid_overdue_acl$;
