-- TASK-098/099 · SPEC-033/038/039/071: 기한 뒤 확인 요청의 연장 이관과 취소 대조.
-- TASK-098/SPEC-037: 결제 없어 취소된 주문에만 할 일 종료와 장부 대기 행을 허용한다.
CREATE OR REPLACE FUNCTION public.cancel_unpaid_overdue_order(p_shop uuid, p_order uuid, p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $cancel_unpaid_overdue$
DECLARE
  row_id uuid;
  old public.payment_requests%ROWTYPE;
  unresolved boolean;
  arrival_task uuid;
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
  SELECT p.* INTO old FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
    AND p.kind<>'difference' ORDER BY p.issued_at DESC,p.id DESC LIMIT 1;
  IF NOT FOUND THEN RETURN false; END IF;
  IF old.expired_at IS NULL OR old.expired_at>p_at OR old.arrived_amount IS NOT NULL
    OR (old.claimed_at IS NOT NULL AND old.claimed_at>p_at)
    OR NOT (old.status='expired' OR (old.status='claimed' AND old.claimed_at>=old.due_at
        AND old.claim_rejected_at IS NULL))
    OR EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
       AND p.id<>old.id AND p.status IN ('open','claimed','mismatch','paid'))
    OR EXISTS (SELECT 1 FROM public.payments p WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed'))
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.closed_at IS NULL AND t.opened_at>p_at AND
       ((t.kind='payment_overdue' AND t.order_id=p_order) OR (t.kind='payment_claim' AND t.payment_request_id=old.id
         AND (t.order_id IS NULL OR t.order_id=p_order)))) THEN
    RETURN false;
  END IF;
  unresolved := old.claimed_at IS NOT NULL AND old.claim_rejected_at IS NULL;
  -- 이미 자리 보호가 끝난 확인 요청만 처리하고, 대조할 입금이 있으면 보존 시계를 시작하지 않는다.
  IF unresolved AND old.claimed_at<old.due_at AND old.expired_at<old.due_cap_at THEN
    RETURN false;
  END IF;
  -- 기존 키가 다른 업무에 붙어 있는 경우에는 쓰기 전에 거절한다.
  IF unresolved AND EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop
       AND t.event_key='task:arrival_check:'||old.id::text
       AND (t.order_id IS DISTINCT FROM p_order OR t.payment_request_id IS DISTINCT FROM old.id
         OR t.kind<>'arrival_check' OR t.closed_at IS NOT NULL OR t.opened_at>p_at)) THEN
    RETURN false;
  END IF;

  IF unresolved THEN
    UPDATE public.payment_requests p SET status='closed',closed_at=p_at,close_reason='order_cancelled',version=version+1
      WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.id=old.id;
    UPDATE public.owner_tasks t SET closed_at=p_at,
      wait_status=CASE WHEN t.wait_status IS NULL THEN NULL ELSE 'answered' END
      WHERE t.shop_id=p_shop AND (t.order_id IS NULL OR t.order_id=p_order) AND t.payment_request_id=old.id
        AND t.kind='payment_claim' AND t.closed_at IS NULL;
    INSERT INTO public.owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,opened_at)
      VALUES(p_shop,'task:arrival_check:'||old.id::text,p_order,old.id,'arrival_check',p_at)
      ON CONFLICT(shop_id,event_key) DO NOTHING;
    SELECT t.id INTO STRICT arrival_task FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
      AND t.payment_request_id=old.id AND t.kind='arrival_check' AND t.event_key='task:arrival_check:'||old.id::text;
    INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
      VALUES(p_shop,'alert:new_task:'||arrival_task::text,arrival_task,'new_task',p_at,p_at)
      ON CONFLICT(shop_id,event_key) DO NOTHING;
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
      RAISE EXCEPTION '0070: 공개 API 역할에서 앱 함수 권한 상속';
    END IF;
  END LOOP;
END
$cancel_unpaid_overdue_acl$;

-- TASK-099/SPEC-038: 다시 낸 결제 안내와 새 자리가 저장된 경우에만 이전 안내의 할 일을 닫는다.
CREATE OR REPLACE FUNCTION public.close_reissued_payment_overdue_task(p_shop uuid, p_order uuid, p_old uuid, p_new uuid, p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $close_reissued_payment_overdue$
DECLARE
  inherited boolean;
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
  SELECT old.status='closed' INTO inherited FROM public.payment_requests old
    JOIN public.payment_requests new ON new.shop_id=old.shop_id AND new.order_id=old.order_id
    WHERE old.shop_id=p_shop AND old.order_id=p_order AND old.id=p_old AND old.kind<>'difference'
    AND old.expired_at<=p_at AND old.arrived_amount IS NULL
    AND (old.claimed_at IS NULL OR old.claimed_at<=p_at)
    AND new.id=p_new AND new.kind='reissue' AND new.event_key='pay:'||p_old::text||':reissue'
    AND new.amount=old.amount AND new.requested_amount IS NOT DISTINCT FROM old.requested_amount
    AND new.needs_amount_confirm=(old.needs_amount_confirm AND old.amount_confirmed_at IS NULL)
    AND new.issued_at=p_at AND new.due_at=new.due_cap_at AND new.due_at>p_at AND new.delivered_at IS NULL
    AND new.arrived_amount IS NULL AND new.claim_rejected_at IS NULL
    AND ((old.status='expired' AND (old.claimed_at IS NULL OR old.claim_rejected_at IS NOT NULL)
          AND new.status='open' AND new.claimed_at IS NULL AND new.depositor_name IS NULL)
       OR (old.status='closed' AND old.closed_at=p_at AND old.close_reason='superseded'
          AND old.claimed_at IS NOT NULL AND old.claim_rejected_at IS NULL AND old.depositor_name IS NOT NULL
          AND (old.claimed_at>=old.due_at OR old.expired_at>=old.due_cap_at)
          AND new.status='claimed' AND new.claimed_at=p_at AND new.claim_card_id IS NULL
          AND new.depositor_name=old.depositor_name AND NOT new.needs_amount_confirm))
    AND old.id=(SELECT p.id FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
       AND p.kind<>'difference' AND p.id<>p_new ORDER BY p.issued_at DESC,p.id DESC LIMIT 1);
  IF NOT FOUND
    OR NOT EXISTS (SELECT 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order
       AND h.payment_request_id=p_new AND h.status='held')
    OR EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
       AND p.id<>p_new AND p.status IN ('open','claimed','mismatch','paid'))
    OR EXISTS (SELECT 1 FROM public.payments p WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND (t.order_id IS NULL OR t.order_id=p_order)
       AND t.payment_request_id=p_old AND t.kind='payment_claim' AND t.closed_at IS NULL AND t.opened_at>p_at) THEN
    RETURN false;
  END IF;
  IF inherited AND EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop
       AND t.payment_request_id=p_old AND t.kind='arrival_check' AND t.closed_at IS NULL) THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
    AND t.payment_request_id=p_old AND t.kind='payment_overdue'
    AND t.event_key='task:payment_overdue:'||p_old::text AND t.closed_at IS NULL AND t.opened_at<=p_at FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.owner_tasks t SET closed_at=p_at
    WHERE t.shop_id=p_shop AND t.order_id=p_order AND t.payment_request_id=p_old
      AND t.kind='payment_overdue' AND t.event_key='task:payment_overdue:'||p_old::text
      AND t.closed_at IS NULL AND t.opened_at<=p_at;
  IF inherited THEN
    UPDATE public.owner_tasks t SET closed_at=p_at,
      wait_status=CASE WHEN t.wait_status IS NULL THEN NULL ELSE 'answered' END
      WHERE t.shop_id=p_shop AND (t.order_id IS NULL OR t.order_id=p_order) AND t.payment_request_id=p_old
        AND t.kind='payment_claim' AND t.closed_at IS NULL;
  END IF;
  RETURN true;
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
      RAISE EXCEPTION '0070: 공개 API 역할에서 앱 함수 권한 상속';
    END IF;
  END LOOP;
END
$close_reissued_payment_overdue_acl$;
