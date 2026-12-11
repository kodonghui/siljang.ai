-- TASK-124 / SPEC-048: 주문과 관련 업무를 원자적으로 취소하고, 환불 결정까지만 예약한다.
CREATE FUNCTION public.cancel_order_by_shop(p_shop uuid,p_order uuid,p_revision integer,p_at timestamptz,
  p_reason text,p_wait_due timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $shop_cancel$
DECLARE
  o public.orders%ROWTYPE;
  root public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
  hold_day date;
  has_claim boolean;
  received bigint;
  decided bigint;
  task_id uuid;
  ledger_id uuid;
  compensation text;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_revision IS NULL OR p_at IS NULL OR NOT isfinite(p_at)
    OR p_at>statement_timestamp()+interval '2 minutes' OR p_reason IS NULL
    OR char_length(p_reason) NOT BETWEEN 1 AND 200 OR btrim(p_reason)=''
    OR p_wait_due IS NULL OR NOT isfinite(p_wait_due) OR p_wait_due<p_at THEN RETURN 'invalid_state'; END IF;
  -- 손님/상담은 API에서 먼저 잠근다. 주문(재제작→원래 주문)→결제 안내→달력 날짜 오름차순.
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order AND personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND OR o.status NOT IN ('requested','awaiting_payment','payment_overdue','confirmed')
    OR o.finished_at IS NOT NULL OR o.lock_version<>p_revision OR greatest(o.requested_at,o.updated_at)>p_at
    THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=coalesce(o.remake_of_order_id,o.id)
    AND remake_of_order_id IS NULL AND personal_data_purged_at IS NULL AND finished_at IS NULL FOR UPDATE;
  IF NOT FOUND OR root.customer_id IS DISTINCT FROM o.customer_id OR root.updated_at>p_at THEN RETURN 'invalid_state'; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=root.id ORDER BY id FOR UPDATE;
  -- 만료된 첫/다시 낸 현 안내 또는 여전히 열린 변경의 만료 안내만 취소로 닫는다.
  SELECT * INTO p FROM public.payment_requests x WHERE x.shop_id=p_shop AND x.order_id=p_order AND (
    x.status IN ('open','claimed','mismatch') OR (x.status='expired' AND (
      (x.kind IN ('first','reissue') AND o.status='payment_overdue' AND NOT EXISTS (
        SELECT 1 FROM public.payment_requests newer WHERE newer.shop_id=p_shop AND newer.order_id=p_order
          AND newer.kind IN ('first','reissue') AND (newer.issued_at,newer.id)>(x.issued_at,x.id)))
      OR (x.kind='difference' AND EXISTS (
        SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.id=x.change_request_id
          AND c.status='awaiting_difference')))))
    ORDER BY (x.status IN ('open','claimed','mismatch')) DESC,x.issued_at DESC,x.id DESC LIMIT 1;
  has_claim := p.id IS NOT NULL AND (p.status='claimed' OR (p.status='expired' AND p.claimed_at IS NOT NULL
    AND p.claim_rejected_at IS NULL AND NOT EXISTS (SELECT 1 FROM public.payments v
      WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.payment_request_id=p.id AND v.voided_at>=p.claimed_at)));
  -- 이미 이 취소의 결정/업무가 있거나, 맞추는 중인 안내에 별도 업무가 있는 모순된 기록은 변경하지 않는다.
  IF EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
       AND t.kind='refund_decision' AND t.detail->>'cause'='shop_cancel')
    OR EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.order_id=root.id AND r.cancelled_order_id=p_order)
    OR (p.status='mismatch' AND EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
      AND t.payment_request_id=p.id AND t.kind='refund_decision' AND t.closed_at IS NULL))
    OR (p.id IS NOT NULL AND greatest(p.issued_at,p.claimed_at,p.mismatch_at,p.arrived_at,p.expired_at)>p_at)
    THEN RETURN 'invalid_state'; END IF;
  SELECT coalesce(sum(arrived_amount),0) INTO received FROM public.payment_requests WHERE shop_id=p_shop AND order_id=root.id;
  SELECT coalesce(sum(amount),0) INTO decided FROM public.refunds WHERE shop_id=p_shop AND order_id=root.id;
  IF decided>received THEN RETURN 'invalid_state'; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  FOR hold_day IN SELECT DISTINCT h.day FROM public.slot_holds h
    WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed') ORDER BY h.day LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||hold_day::text,41029));
    PERFORM 1 FROM public.calendar_days d WHERE d.shop_id=p_shop AND d.day=hold_day FOR UPDATE;
  END LOOP;
  PERFORM 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed') ORDER BY h.id FOR UPDATE;
  PERFORM 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.status IN ('requested','awaiting_difference') ORDER BY c.id FOR UPDATE;
  PERFORM 1 FROM public.productions pr WHERE pr.shop_id=p_shop AND pr.order_id=p_order FOR UPDATE;
  -- 열린 대기 업무를 종료하되, 기존 환불/별도 입금 대조/신고는 유지한다.
  PERFORM 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.closed_at IS NULL
    AND t.kind IN ('custom_order','change_request','payment_claim','payment_mismatch','payment_overdue')
    AND (t.order_id=p_order
      OR EXISTS (SELECT 1 FROM public.payment_requests a WHERE a.shop_id=p_shop AND a.order_id=p_order AND a.id=t.payment_request_id)
      OR EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.id=t.change_request_id))
    ORDER BY t.id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.closed_at IS NULL
    AND t.kind IN ('custom_order','change_request','payment_claim','payment_mismatch','payment_overdue')
    AND (t.order_id=p_order
      OR EXISTS (SELECT 1 FROM public.payment_requests a WHERE a.shop_id=p_shop AND a.order_id=p_order AND a.id=t.payment_request_id)
      OR EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.id=t.change_request_id))
    AND t.opened_at>p_at) THEN RETURN 'invalid_state'; END IF;

  UPDATE public.orders SET status='cancelled',cancel_kind='shop',cancelled_at=p_at,cancel_reason=p_reason,
    updated_at=p_at,lock_version=lock_version+1 WHERE shop_id=p_shop AND id=p_order;
  IF root.id<>p_order THEN
    UPDATE public.orders SET lock_version=lock_version+1,updated_at=p_at WHERE shop_id=p_shop AND id=root.id;
  END IF;
  UPDATE public.slot_holds SET status='released',released_at=p_at,release_reason='order_cancelled'
    WHERE shop_id=p_shop AND order_id=p_order AND status IN ('held','fixed');
  IF p.id IS NOT NULL THEN
    UPDATE public.payment_requests SET status='closed',closed_at=p_at,close_reason='order_cancelled',version=version+1
      WHERE shop_id=p_shop AND order_id=p_order AND id=p.id;
  END IF;
  UPDATE public.change_requests SET status='closed_by_cancel',closed_at=p_at,lock_version=lock_version+1
    WHERE shop_id=p_shop AND order_id=p_order AND status IN ('requested','awaiting_difference');
  UPDATE public.owner_tasks t SET closed_at=p_at,wait_status=CASE WHEN t.wait_status IS NULL THEN NULL ELSE 'answered' END
    WHERE t.shop_id=p_shop AND t.closed_at IS NULL
      AND t.kind IN ('custom_order','change_request','payment_claim','payment_mismatch','payment_overdue')
      AND (t.order_id=p_order
        OR EXISTS (SELECT 1 FROM public.payment_requests a WHERE a.shop_id=p_shop AND a.order_id=p_order AND a.id=t.payment_request_id)
        OR EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.id=t.change_request_id));
  IF has_claim AND NOT EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
      AND t.payment_request_id=p.id AND t.kind='arrival_check' AND t.closed_at IS NULL) THEN
    INSERT INTO public.owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,opened_at)
      VALUES(p_shop,'task:arrival_check:'||p.id::text,p_order,p.id,'arrival_check',p_at) RETURNING id INTO task_id;
    INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
      VALUES(p_shop,'alert:new_task:'||task_id::text,task_id,'new_task',p_at,p_at);
  END IF;
  -- 계산값이 0이어도 미결정 수신 금액이 있으면 정할 일은 남긴다. 바탕 계산은 API-049와 공유한다.
  IF received>decided THEN
    INSERT INTO public.owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,wait_status,wait_due_at,opened_at,detail)
      VALUES(p_shop,'task:refund_decision:shop_cancel:'||p_order::text,p_order,
        CASE WHEN p.status='mismatch' THEN p.id ELSE NULL END,'refund_decision','waiting',p_wait_due,p_at,
        jsonb_build_object('cause','shop_cancel')) RETURNING id INTO task_id;
    INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
      VALUES(p_shop,'alert:new_task:'||task_id::text,task_id,'new_task',p_at,p_at);
  END IF;
  -- 0075와 같이 이미 전달된/선점된 안내는 전송 규칙에 맡기고, 아직 나가지 않은 옛 안내만 폐기한다.
  UPDATE public.notifications n SET status='dropped',next_attempt_at=NULL,reply_claim_id=NULL,reply_claim_until=NULL
    WHERE n.shop_id=p_shop AND n.order_id=p_order AND n.sent_at IS NULL
      AND n.status IN ('pending','retrying','deferred') AND (n.reply_claim_until IS NULL OR n.reply_claim_until<=p_at)
      AND n.kind IN ('order_confirmed','payment_request','payment_mismatch','payment_corrected','day_before','completion_photo',
        'change_result','change_not_applied');
  SELECT effect_text INTO compensation FROM public.rule_clauses WHERE shop_id=p_shop
    AND operating_rules_id=root.operating_rules_id AND clause_key='shop_cancel_compensation';
  INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
    VALUES(p_shop,'notice:'||p_order::text||':cancelled',o.customer_id,o.consultation_id,p_order,'cancelled','cancelled:shop:v1',
      '가게 사정으로 주문이 취소됐어요. 주문번호 '||o.order_no||coalesce(chr(10)||compensation,''),'deferred',p_at);
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,root.id) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT ledger_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=root.id;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||p_order::text||':cancelled','cancelled',p_at,p_at);
  END IF;
  RETURN 'done';
END
$shop_cancel$;
REVOKE ALL ON FUNCTION public.cancel_order_by_shop(uuid,uuid,integer,timestamptz,text,timestamptz) FROM PUBLIC;
DO $shop_cancel_acl$
DECLARE denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.cancel_order_by_shop(uuid,uuid,integer,timestamptz,text,timestamptz) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.cancel_order_by_shop(uuid,uuid,integer,timestamptz,text,timestamptz) FROM %I',denied);
    IF pg_catalog.has_function_privilege(denied,'public.cancel_order_by_shop(uuid,uuid,integer,timestamptz,text,timestamptz)','EXECUTE') THEN
      RAISE EXCEPTION '0078: 제한 함수의 공개 역할 실행 권한 상속';
    END IF;
  END LOOP;
END
$shop_cancel_acl$;

-- 살아 있는 주문의 가게 사정 사유는 필수다. 삭제 전환에서만 해당 개인정보를 제거한다.
ALTER TABLE public.orders DROP CONSTRAINT orders_shop_cancel_reason_chk;
ALTER TABLE public.orders ADD CONSTRAINT orders_shop_cancel_reason_chk CHECK (
  (cancel_kind IS NOT DISTINCT FROM 'shop') = (cancel_reason IS NOT NULL)
  OR (cancel_kind='shop' AND personal_data_purged_at IS NOT NULL AND cancel_reason IS NULL));
CREATE FUNCTION public.purge_shop_cancel_reason() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp
AS $purge_shop_cancel_reason$
BEGIN
  NEW.cancel_reason := NULL;
  RETURN NEW;
END
$purge_shop_cancel_reason$;
CREATE TRIGGER orders_purge_shop_cancel_reason BEFORE UPDATE OF personal_data_purged_at ON public.orders
  FOR EACH ROW WHEN (OLD.personal_data_purged_at IS NULL AND NEW.personal_data_purged_at IS NOT NULL)
  EXECUTE FUNCTION public.purge_shop_cancel_reason();
REVOKE ALL ON FUNCTION public.purge_shop_cancel_reason() FROM PUBLIC;
DO $purge_reason_acl$
DECLARE denied name;
BEGIN
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname IN ('anon','authenticated','service_role','siljang_runtime','siljang_purge') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.purge_shop_cancel_reason() FROM %I',denied);
    IF pg_catalog.has_function_privilege(denied,'public.purge_shop_cancel_reason()','EXECUTE') THEN
      RAISE EXCEPTION '0078: 삭제 트리거 함수의 직접 실행 권한 상속';
    END IF;
  END LOOP;
END
$purge_reason_acl$;
