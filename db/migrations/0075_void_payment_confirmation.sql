-- TASK-101 / SPEC-070 / A17·A33: 제작 전 첫/다시 낸 결제 확인만 취소한다.
CREATE FUNCTION public.void_first_payment(p_shop uuid,p_order uuid,p_request uuid,p_revision integer,
  p_at timestamptz,p_reason text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $void_first$
DECLARE
  o public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
  v public.payments%ROWTYPE;
  hold_id uuid;
  production_id uuid;
  ledger_id uuid;
  undo_amount_confirm boolean;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_request IS NULL OR p_revision IS NULL
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes'
    OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 200 THEN RETURN NULL; END IF;
  -- 주문 -> 모든 결제 안내(ID 순) -> 날짜 -> 제작 행. 실패하는 검사는 쓰기보다 먼저 끝낸다.
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order AND status='confirmed'
    AND personal_data_purged_at IS NULL AND finished_at IS NULL AND remake_of_order_id IS NULL
    AND confirmed_payment_id IS NOT NULL AND confirmed_at<=p_at AND updated_at<=p_at FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order ORDER BY id FOR UPDATE;
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order AND id=p_request
    AND version=p_revision AND kind IN ('first','reissue') AND status='paid' AND paid_at<=p_at
    AND arrived_amount=amount AND arrived_at<=p_at AND expired_at IS NULL AND amount_declined_at IS NULL;
  IF NOT FOUND OR p.amount<>o.amount THEN RETURN NULL; END IF;
  SELECT * INTO v FROM public.payments WHERE shop_id=p_shop AND order_id=p_order AND payment_request_id=p_request
    AND id=o.confirmed_payment_id AND voided_at IS NULL AND amount=p.amount AND confirmed_at=p.paid_at
    AND confirmed_at=o.confirmed_at AND confirmed_at<=p_at FOR UPDATE;
  IF NOT FOUND OR v.resolution='excess_returned'
    OR EXISTS (SELECT 1 FROM public.payments x WHERE x.shop_id=p_shop AND x.order_id=p_order AND x.id<>v.id AND x.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.payment_requests x WHERE x.shop_id=p_shop AND x.order_id=p_order AND x.id<>p_request AND x.status IN ('open','claimed','mismatch','paid'))
    OR EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.status IN ('requested','awaiting_difference','applied'))
    OR EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.order_id=p_order)
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.kind='refund_decision' AND t.closed_at IS NULL
      AND (t.order_id=p_order OR EXISTS (SELECT 1 FROM public.payment_requests x WHERE x.shop_id=p_shop AND x.order_id=p_order AND x.id=t.payment_request_id)))
    THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||o.pickup_day::text,41029));
  PERFORM 1 FROM public.calendar_days d WHERE d.shop_id=p_shop AND d.day=o.pickup_day FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT h.id INTO hold_id FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order
    AND h.payment_request_id=p_request AND h.day=o.pickup_day AND h.status='fixed'
    AND h.fixed_at<=p_at AND h.hold_key='hold:'||p_order::text||':'||p_request::text FOR UPDATE;
  IF NOT FOUND OR (SELECT count(*) FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed'))<>1 THEN RETURN NULL; END IF;
  SELECT pr.id INTO production_id FROM public.productions pr WHERE pr.shop_id=p_shop AND pr.order_id=p_order
    AND pr.created_at<=p_at AND pr.custom_material_ordered_at IS NULL AND pr.production_started_at IS NULL
    AND pr.completed_at IS NULL AND pr.handed_over_at IS NULL AND pr.no_pickup_at IS NULL AND pr.discarded_at IS NULL
    AND NOT pr.changed_after_start FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- 실제 손님 새 금액 확인은 유지한다. 잘못 확인한 결제가 대신 남긴 확인과 시계만 원복한다.
  undo_amount_confirm := p.needs_amount_confirm AND p.amount_confirmed_at=v.confirmed_at
    AND NOT EXISTS (SELECT 1 FROM public.confirm_cards k WHERE k.shop_id=p_shop AND k.id=p.amount_card_id
      AND k.order_id=p_order AND k.kind='amount_confirm' AND k.used_at=p.amount_confirmed_at
      AND k.outcome='done' AND k.payload->'result'->>'outcome'='amount_confirmed');
  IF undo_amount_confirm AND p.claimed_at IS NOT NULL THEN RETURN NULL; END IF;

  UPDATE public.payments SET voided_at=p_at,void_reason=p_reason WHERE shop_id=p_shop AND id=v.id;
  UPDATE public.payment_requests SET status='open',paid_at=NULL,arrived_amount=NULL,arrived_at=NULL,
    mismatch_amount=NULL,mismatch_at=NULL,version=version+1,
    amount_confirmed_at=CASE WHEN undo_amount_confirm THEN NULL ELSE p.amount_confirmed_at END,
    delivered_at=CASE WHEN undo_amount_confirm THEN NULL ELSE p.delivered_at END,
    due_at=CASE WHEN undo_amount_confirm THEN p.due_cap_at ELSE p.due_at END
    WHERE shop_id=p_shop AND id=p_request AND order_id=p_order;
  UPDATE public.orders SET status='awaiting_payment',confirmed_payment_id=NULL,confirmed_at=NULL,updated_at=p_at,lock_version=lock_version+1
    WHERE shop_id=p_shop AND id=p_order;
  UPDATE public.slot_holds SET status='held',fixed_at=NULL WHERE shop_id=p_shop AND id=hold_id;
  DELETE FROM public.productions WHERE shop_id=p_shop AND id=production_id;
  -- 전송이 끝났거나 콜백이 선점한 안내는 전송 규칙에 맡긴다. 그 외 옛 확정 안내는 폐기한다.
  UPDATE public.notifications n SET status='dropped',next_attempt_at=NULL,reply_claim_id=NULL,reply_claim_until=NULL
    WHERE n.shop_id=p_shop AND n.order_id=p_order AND n.kind='order_confirmed' AND n.sent_at IS NULL
      AND n.status IN ('pending','retrying','deferred') AND (n.reply_claim_until IS NULL OR n.reply_claim_until<=p_at)
      AND (n.event_key='notice:'||v.id::text||':order_confirmed' OR
        (n.event_key='notice:'||p_order::text||':order_confirmed' AND NOT EXISTS (
          SELECT 1 FROM public.payments prior WHERE prior.shop_id=p_shop AND prior.order_id=p_order AND prior.id<>v.id AND prior.voided_at IS NOT NULL)));
  -- 결제 확인으로 폐기됐던 미전달 결제 안내는 다음 대화에서 다시 확인할 수 있게 한다.
  IF p.delivered_at IS NULL OR undo_amount_confirm THEN
    UPDATE public.notifications n SET status='deferred',next_attempt_at=NULL
      WHERE n.shop_id=p_shop AND n.order_id=p_order AND n.kind='payment_request' AND n.status='dropped'
        AND n.sent_at IS NULL AND n.event_key='notice:'||p_request::text||':payment_request';
  END IF;
  -- SPEC-064: 각 이벤트는 보존하고 장부 실행기는 그 주문의 최신 값으로 적는다.
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,p_order) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT ledger_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=p_order;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||v.id::text||':payment_voided','payment_voided',p_at,p_at);
  END IF;
  RETURN v.id;
END
$void_first$;

REVOKE ALL ON FUNCTION public.void_first_payment(uuid,uuid,uuid,integer,timestamptz,text) FROM PUBLIC;
DO $void_payment_acl$
DECLARE denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.void_first_payment(uuid,uuid,uuid,integer,timestamptz,text) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.void_first_payment(uuid,uuid,uuid,integer,timestamptz,text) FROM %I',denied);
    IF pg_catalog.has_function_privilege(denied,'public.void_first_payment(uuid,uuid,uuid,integer,timestamptz,text)','EXECUTE') THEN
      RAISE EXCEPTION '0075: 제한 함수의 공개 역할 실행 권한 상속';
    END IF;
  END LOOP;
END
$void_payment_acl$;

-- 확인 취소 이전에 이미 답한 요청은 연장/취소에서 다시 대조하지 않는다.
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
  unresolved := old.claimed_at IS NOT NULL AND old.claim_rejected_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order
      AND v.payment_request_id=old.id AND v.voided_at>=old.claimed_at);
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

-- 확인 취소 이전에 이미 답한 요청은 연장/취소에서 다시 대조하지 않는다.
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
    AND ((old.status='expired' AND (old.claimed_at IS NULL OR old.claim_rejected_at IS NOT NULL OR EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.payment_request_id=old.id AND v.voided_at>=old.claimed_at))
          AND new.status='open' AND new.claimed_at IS NULL AND new.depositor_name IS NULL)
       OR (old.status='closed' AND old.closed_at=p_at AND old.close_reason='superseded'
          AND old.claimed_at IS NOT NULL AND old.claim_rejected_at IS NULL AND old.depositor_name IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.payment_request_id=old.id AND v.voided_at>=old.claimed_at)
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

-- SPEC-071: 확인 취소로 이미 처리된 요청은 취소 시점의 미대조 요청이 아니다.
CREATE OR REPLACE FUNCTION public.record_unmatched_payment(p_shop uuid, p_order uuid, p_request uuid,
  p_revision integer, p_at timestamptz, p_amount integer, p_wait_due timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $record_unmatched$
DECLARE
  o public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
  t public.owner_tasks%ROWTYPE;
  sum_arrived integer;
  counted integer;
  refund_cause text;
  task_id uuid;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_request IS NULL OR p_revision IS NULL
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes'
    OR (p_amount IS NOT NULL AND (p_amount<1 OR p_amount>100000000 OR p_wait_due IS NULL
      OR NOT isfinite(p_wait_due) OR p_wait_due<p_at))
    OR (p_amount IS NULL AND p_wait_due IS NOT NULL) THEN
    RETURN false;
  END IF;
  -- 주문 -> 결제 안내 ID 순 -> 해당 할 일. 결제·취소·연장·정기 삭제와 같은 주문 잠금.
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order
    AND personal_data_purged_at IS NULL
    AND (finished_at IS NULL OR finished_at>p_at-interval '30 days')
    AND (cancelled_at IS NULL OR cancelled_at<=p_at)
    AND remake_of_order_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order ORDER BY id FOR UPDATE;
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order AND id=p_request
    AND version=p_revision AND issued_at<=p_at
    AND (arrived_at IS NULL OR arrived_at<=p_at)
    AND (closed_at IS NULL OR closed_at<=p_at)
    AND (paid_at IS NULL OR paid_at<=p_at)
    AND (expired_at IS NULL OR expired_at<=p_at);
  IF NOT FOUND OR NOT (p.status IN ('closed','paid') OR
      (p.status='expired' AND (o.status='cancelled' OR (p.kind='difference' AND EXISTS (
        SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order
          AND c.id=p.change_request_id AND c.status='closed_no_difference' AND c.closed_at<=p_at))))) THEN
    RETURN false;
  END IF;
  -- 서로 다른 주문을 가리키거나 아직 생기지 않은 업무에는 손대지 않는다.
  PERFORM 1 FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.closed_at IS NULL
    AND ((a.payment_request_id=p_request AND a.kind IN ('arrival_check','refund_decision'))
      OR (a.order_id=p_order AND a.kind='refund_decision' AND a.payment_request_id IS NULL))
    ORDER BY a.id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.payment_request_id=p_request
    AND a.kind IN ('arrival_check','refund_decision') AND a.closed_at IS NULL
    AND (a.order_id IS DISTINCT FROM p_order OR a.opened_at>p_at)) THEN RETURN false; END IF;

  IF p_amount IS NULL THEN
    -- 미입금은 금액이 없는 대조 할 일을 닫는 결정이다. 기존 받은 금액이나 결제 확인을 바꾸지 않는다.
    IF p.status='paid' OR p.arrived_amount IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
        AND a.payment_request_id=p_request AND a.kind='arrival_check' AND a.closed_at IS NULL) THEN
      RETURN false;
    END IF;
    UPDATE public.payment_requests SET version=version+1 WHERE shop_id=p_shop AND order_id=p_order AND id=p_request;
  ELSE
    IF coalesce(p.arrived_amount,0)::bigint+p_amount>least(100000000::bigint,p.amount::bigint*10) THEN
      RETURN false;
    END IF;
    sum_arrived := coalesce(p.arrived_amount,0)+p_amount;
    -- 384의 접미사 없는 키도 포함하여 이미 열린 업무(사유·대기 시각·알림)를 재사용한다.
    IF (SELECT count(*) FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
      AND a.payment_request_id=p_request AND a.kind='refund_decision' AND a.closed_at IS NULL)>1 THEN
      RETURN false;
    END IF;
    SELECT * INTO t FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
      AND a.payment_request_id=p_request AND a.kind='refund_decision' AND a.closed_at IS NULL;
    task_id := t.id;
    IF task_id IS NULL THEN
      SELECT coalesce(max(r.counted_arrived_amount),0) INTO counted FROM public.refunds r
        WHERE r.shop_id=p_shop AND r.order_id=p_order AND r.payment_request_id=p_request;
      IF counted>0 OR p.status='paid' THEN
        refund_cause := 'over_received';
      ELSIF o.status='cancelled' AND o.cancel_kind IN ('customer','shop')
        AND p.close_reason='order_cancelled'
        AND ((p.claimed_at IS NOT NULL AND p.claimed_at<=p.closed_at AND p.claim_rejected_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.payment_request_id=p.id AND v.voided_at>=p.claimed_at))
          OR p.mismatch_at<=p.closed_at) THEN
        IF EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.cancelled_order_id=p_order) THEN
          refund_cause := 'over_received';
        ELSE
          refund_cause := CASE o.cancel_kind WHEN 'customer' THEN 'customer_cancel' ELSE 'shop_cancel' END;
        END IF;
      ELSIF o.status='cancelled' THEN
        refund_cause := 'paid_after_cancel';
      ELSE
        refund_cause := 'over_received';
      END IF;
      -- 취소 API가 결제 안내 없이 주문에만 남긴 취소 환불 업무도 같은 취소의 한 건이다.
      -- 이 입금이 취소의 계산에 드는 경우에만 결제 안내를 연결한다. 확인된 결제의 추가 입금이나
      -- 취소 전에 닫힌 별도 안내는 취소 환불 업무에 합치지 않는다(A29). 사유/이벤트 키/대기/알림은 유지한다.
      IF refund_cause IN ('customer_cancel','shop_cancel') THEN
        IF (SELECT count(*) FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
            AND a.payment_request_id IS NULL AND a.kind='refund_decision' AND a.closed_at IS NULL
            AND a.detail->>'cause'=refund_cause)>1 OR EXISTS (SELECT 1 FROM public.owner_tasks a
              WHERE a.shop_id=p_shop AND a.order_id=p_order AND a.payment_request_id IS NULL
                AND a.kind='refund_decision' AND a.closed_at IS NULL AND a.detail->>'cause'=refund_cause
                AND a.opened_at>p_at) THEN RETURN false; END IF;
        SELECT a.id INTO task_id FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
          AND a.payment_request_id IS NULL AND a.kind='refund_decision' AND a.closed_at IS NULL
          AND a.detail->>'cause'=refund_cause AND a.opened_at<=p_at;
        IF task_id IS NOT NULL THEN
          UPDATE public.owner_tasks SET payment_request_id=p_request WHERE shop_id=p_shop AND id=task_id;
        END IF;
      END IF;
    END IF;

    UPDATE public.payment_requests SET arrived_amount=sum_arrived,arrived_at=p_at,version=version+1
      WHERE shop_id=p_shop AND order_id=p_order AND id=p_request;
    -- A22: "끝난 뒤 늦은 신고나 들어온 입금 대조로 그 주문의 일이 다시 열리면 finished_at을 비우고
    -- ... 다시 끝날 때까지 지우지 않습니다." 결제 안내가 있는 원래 주문만 대상이며 재제작에는 안내가 없다.
    -- 기존 보존 시각이 있었을 때만 주문 revision을 바꾼다. 다른 주문 저장을 불필요하게 막지 않는다.
    UPDATE public.orders SET finished_at=NULL, lock_version=lock_version+1, updated_at=p_at
      WHERE shop_id=p_shop AND id=p_order AND finished_at IS NOT NULL;

    IF task_id IS NULL THEN
      INSERT INTO public.owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,wait_status,wait_due_at,opened_at,detail)
        VALUES(p_shop,'task:refund_decision:'||p_request::text||':'||sum_arrived::text,p_order,p_request,
          'refund_decision','waiting',p_wait_due,p_at,jsonb_build_object('cause',refund_cause)) RETURNING id INTO task_id;
      INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
        VALUES(p_shop,'alert:new_task:'||task_id::text,task_id,'new_task',p_at,p_at);
    END IF;
  END IF;
  -- 현재 안내의 대조만 닫고, 끝난 시각이 비어 있으면 0073 정기 복구가 실제 업무 종료 시각으로 채운다.
  UPDATE public.owner_tasks SET closed_at=p_at, detail=coalesce(detail,'{}'::jsonb)||
    jsonb_build_object('result',CASE WHEN p_amount IS NULL THEN 'not_received' ELSE 'arrived' END)
    WHERE shop_id=p_shop AND order_id=p_order AND payment_request_id=p_request
      AND kind='arrival_check' AND closed_at IS NULL;
  RETURN true;
END
$record_unmatched$;
