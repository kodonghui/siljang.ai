-- TASK-122 / SPEC-046: 0078의 취소 단일 구현. 인증된 두 경로만 실행한다.
CREATE FUNCTION public.cancel_order_payment(p_shop uuid,p_order uuid,p_status text)
RETURNS public.payment_requests LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp
AS $cancel_payment$
DECLARE p public.payment_requests%ROWTYPE;
BEGIN
  -- 만료된 첫/다시 낸 현 안내 또는 여전히 열린 변경의 만료 안내만 취소로 닫는다.
  SELECT * INTO p FROM public.payment_requests x WHERE x.shop_id=p_shop AND x.order_id=p_order AND (
    x.status IN ('open','claimed','mismatch') OR (x.status='expired' AND (
      (x.kind IN ('first','reissue') AND p_status='payment_overdue' AND NOT EXISTS (
        SELECT 1 FROM public.payment_requests newer WHERE newer.shop_id=p_shop AND newer.order_id=p_order
          AND newer.kind IN ('first','reissue') AND (newer.issued_at,newer.id)>(x.issued_at,x.id)))
      OR (x.kind='difference' AND EXISTS (
        SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.id=x.change_request_id
          AND c.status='awaiting_difference')))))
    ORDER BY (x.status IN ('open','claimed','mismatch')) DESC,x.issued_at DESC,x.id DESC LIMIT 1;
  RETURN p;
END
$cancel_payment$;

CREATE FUNCTION public.cancel_order_has_claim(p_shop uuid,p_order uuid,p public.payment_requests)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp
AS $cancel_claim$
BEGIN
  RETURN p.id IS NOT NULL AND (p.status='claimed' OR (p.status='expired' AND p.claimed_at IS NOT NULL
    AND p.claim_rejected_at IS NULL AND NOT EXISTS (SELECT 1 FROM public.payments v
      WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.payment_request_id=p.id AND v.voided_at>=p.claimed_at)));
END
$cancel_claim$;

-- 0078의 달력→자리→변경→제작 잠금 순서는 미리보기와 실제 취소에 공통이다.
CREATE FUNCTION public.lock_cancel_order_dependencies(p_shop uuid,p_order uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp
AS $cancel_dependencies$
DECLARE hold_day date;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  FOR hold_day IN SELECT DISTINCT h.day FROM public.slot_holds h
    WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed') ORDER BY h.day LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||hold_day::text,41029));
    PERFORM 1 FROM public.calendar_days d WHERE d.shop_id=p_shop AND d.day=hold_day FOR UPDATE;
  END LOOP;
  PERFORM 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed') ORDER BY h.id FOR UPDATE;
  PERFORM 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.status IN ('requested','awaiting_difference') ORDER BY c.id FOR UPDATE;
  PERFORM 1 FROM public.productions pr WHERE pr.shop_id=p_shop AND pr.order_id=p_order FOR UPDATE;
END
$cancel_dependencies$;

CREATE FUNCTION public.cancel_order_core(p_shop uuid,p_order uuid,p_revision integer,p_at timestamptz,
  p_kind text,p_reason text,p_wait_due timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp
AS $cancel_core$
DECLARE
  o public.orders%ROWTYPE;
  root public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
  has_claim boolean;
  received bigint;
  decided bigint;
  task_id uuid;
  ledger_id uuid;
  compensation text;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_revision IS NULL OR p_at IS NULL OR NOT isfinite(p_at)
    OR p_at>statement_timestamp()+interval '2 minutes' OR p_kind IS NULL OR p_kind NOT IN ('shop','customer')
    OR (p_kind='shop' AND (p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 200 OR btrim(p_reason)=''))
    OR (p_kind='customer' AND p_reason IS NOT NULL)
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
  p := public.cancel_order_payment(p_shop,p_order,o.status);
  has_claim := public.cancel_order_has_claim(p_shop,p_order,p);
  -- 이미 이 취소의 결정/업무가 있거나, 맞추는 중인 안내에 별도 업무가 있는 모순된 기록은 변경하지 않는다.
  IF EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
       AND t.kind='refund_decision' AND t.detail->>'cause'=p_kind||'_cancel')
    OR EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.order_id=root.id AND r.cancelled_order_id=p_order)
    OR (p.status='mismatch' AND EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
      AND t.payment_request_id=p.id AND t.kind='refund_decision' AND t.closed_at IS NULL))
    OR (p.id IS NOT NULL AND greatest(p.issued_at,p.claimed_at,p.mismatch_at,p.arrived_at,p.expired_at)>p_at)
    THEN RETURN 'invalid_state'; END IF;
  SELECT coalesce(sum(arrived_amount),0) INTO received FROM public.payment_requests WHERE shop_id=p_shop AND order_id=root.id;
  SELECT coalesce(sum(amount),0) INTO decided FROM public.refunds WHERE shop_id=p_shop AND order_id=root.id;
  IF decided>received THEN RETURN 'invalid_state'; END IF;
  PERFORM public.lock_cancel_order_dependencies(p_shop,p_order);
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

  UPDATE public.orders SET status='cancelled',cancel_kind=p_kind,cancelled_at=p_at,cancel_reason=p_reason,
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
      VALUES(p_shop,'task:refund_decision:'||p_kind||'_cancel:'||p_order::text,p_order,
        CASE WHEN p.status='mismatch' THEN p.id ELSE NULL END,'refund_decision','waiting',p_wait_due,p_at,
        jsonb_build_object('cause',p_kind||'_cancel')) RETURNING id INTO task_id;
    INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
      VALUES(p_shop,'alert:new_task:'||task_id::text,task_id,'new_task',p_at,p_at);
  END IF;
  -- 0075와 같이 이미 전달된/선점된 안내는 전송 규칙에 맡기고, 아직 나가지 않은 옛 안내만 폐기한다.
  UPDATE public.notifications n SET status='dropped',next_attempt_at=NULL,reply_claim_id=NULL,reply_claim_until=NULL
    WHERE n.shop_id=p_shop AND n.order_id=p_order AND n.sent_at IS NULL
      AND n.status IN ('pending','retrying','deferred') AND (n.reply_claim_until IS NULL OR n.reply_claim_until<=p_at)
      AND n.kind IN ('order_confirmed','payment_request','payment_mismatch','payment_corrected','day_before','completion_photo',
        'change_result','change_not_applied');
  IF p_kind='shop' THEN
    SELECT effect_text INTO compensation FROM public.rule_clauses WHERE shop_id=p_shop
      AND operating_rules_id=root.operating_rules_id AND clause_key='shop_cancel_compensation';
  END IF;
  INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
    VALUES(p_shop,'notice:'||p_order::text||':cancelled',o.customer_id,o.consultation_id,p_order,'cancelled','cancelled:'||p_kind||':v1',
      CASE WHEN p_kind='shop' THEN '가게 사정으로 주문이 취소됐어요. 주문번호 '||o.order_no||coalesce(chr(10)||compensation,'')
        ELSE '주문을 취소했어요. 주문번호 '||o.order_no END,'deferred',p_at);
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,root.id) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT ledger_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=root.id;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||p_order::text||':cancelled','cancelled',p_at,p_at);
  END IF;
  RETURN 'done';
END
$cancel_core$;
-- 기존 API-048 시그니처와 권한, 검증·부수효과를 유지한다.
CREATE OR REPLACE FUNCTION public.cancel_order_by_shop(p_shop uuid,p_order uuid,p_revision integer,p_at timestamptz,
  p_reason text,p_wait_due timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $shop_cancel$
BEGIN
  RETURN public.cancel_order_core(p_shop,p_order,p_revision,p_at,'shop',p_reason,p_wait_due);
END
$shop_cancel$;

-- 손님·상담은 카드 경로가 먼저 잠근다. 실제 계산을 하기 전에 0078과 동일한 순서로
-- 주문→원래 주문→결제 안내→날짜/자리/변경→제작을 잡는다. 규정은 스냅샷의 행도 잠근다.
CREATE FUNCTION public.lock_customer_cancel_source(p_shop uuid,p_order uuid,p_customer uuid,p_consultation uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $cancel_source$
DECLARE o public.orders%ROWTYPE; root public.orders%ROWTYPE; p public.payment_requests%ROWTYPE;
BEGIN
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order
    AND customer_id=p_customer AND consultation_id=p_consultation AND personal_data_purged_at IS NULL
    AND finished_at IS NULL AND status IN ('requested','awaiting_payment','payment_overdue','confirmed') FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=coalesce(o.remake_of_order_id,o.id)
    AND customer_id=p_customer AND remake_of_order_id IS NULL AND personal_data_purged_at IS NULL AND finished_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=root.id ORDER BY id FOR UPDATE;
  PERFORM public.lock_cancel_order_dependencies(p_shop,p_order);
  PERFORM 1 FROM public.operating_rules WHERE shop_id=p_shop AND id=root.operating_rules_id FOR SHARE;
  p := public.cancel_order_payment(p_shop,p_order,o.status);
  RETURN jsonb_build_object('revision',o.lock_version,'payment',CASE WHEN p.id IS NULL THEN NULL ELSE
    jsonb_build_object('id',p.id,'status',p.status,'version',p.version,'amount',p.amount,
      'dueAt',p.due_at,'dueCapAt',p.due_cap_at,'arrivedAmount',p.arrived_amount,
      'claim',public.cancel_order_has_claim(p_shop,p_order,p)) END);
END
$cancel_source$;

-- 외부 입력은 card key/choice뿐이다. 카드·주문 소유와 만료를 SQL에서도 대조한다.
-- 호출자는 위 잠금에 걸린 서버 자료로 계산을 다시 하고 저장한 binding이 같은 경우에만 호출한다.
CREATE FUNCTION public.cancel_order_by_customer(p_shop uuid,p_card uuid,p_customer uuid,p_consultation uuid,
  p_revision integer,p_binding text,p_at timestamptz,p_wait_due timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $customer_cancel$
DECLARE c public.confirm_cards%ROWTYPE; source jsonb;
BEGIN
  IF p_binding IS NULL OR octet_length(p_binding)>8192 OR p_at IS NULL OR NOT isfinite(p_at) THEN RETURN 'invalid_state'; END IF;
  PERFORM 1 FROM public.customers WHERE shop_id=p_shop AND id=p_customer FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
  PERFORM 1 FROM public.consultations WHERE shop_id=p_shop AND id=p_consultation AND customer_id=p_customer
    AND status NOT IN ('ended','deleted','dropped') FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO c FROM public.confirm_cards WHERE shop_id=p_shop AND id=p_card AND customer_id=p_customer
    AND consultation_id=p_consultation AND kind='cancel' AND used_at IS NULL AND created_at<=p_at AND expires_at>p_at;
  IF NOT FOUND OR c.order_id IS NULL THEN RETURN 'invalid_state'; END IF;
  source := public.lock_customer_cancel_source(p_shop,c.order_id,p_customer,p_consultation);
  IF source IS NULL OR (source->>'revision')::integer IS DISTINCT FROM p_revision THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO c FROM public.confirm_cards WHERE shop_id=p_shop AND id=p_card AND customer_id=p_customer
    AND consultation_id=p_consultation AND kind='cancel' AND used_at IS NULL AND created_at<=p_at AND expires_at>p_at FOR UPDATE;
  IF NOT FOUND OR c.payload->>'cancelBinding' IS DISTINCT FROM p_binding OR NOT EXISTS (
    SELECT 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id=c.order_id AND o.customer_id=p_customer
      AND o.consultation_id=p_consultation AND o.version=c.order_version)
    THEN RETURN 'invalid_state'; END IF;
  RETURN public.cancel_order_core(p_shop,c.order_id,p_revision,p_at,'customer',NULL,p_wait_due);
END
$customer_cancel$;

-- 공통부는 wrapper의 함수 소유자로만 실행된다. 좁은 두 손님 함수만 서버 역할에 허용한다.
DO $cancel_acl$
DECLARE fn text; denied name;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.cancel_order_payment(uuid,uuid,text)',
    'public.cancel_order_has_claim(uuid,uuid,public.payment_requests)',
    'public.lock_cancel_order_dependencies(uuid,uuid)',
    'public.cancel_order_core(uuid,uuid,integer,timestamptz,text,text,timestamptz)',
    'public.lock_customer_cancel_source(uuid,uuid,uuid,uuid)',
    'public.cancel_order_by_customer(uuid,uuid,uuid,uuid,integer,text,timestamptz,timestamptz)'
  ] LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',fn);
    FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge','siljang_runtime') LOOP
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %I',fn,denied);
      IF pg_catalog.has_function_privilege(denied,fn,'EXECUTE') THEN
        RAISE EXCEPTION '0079: 제한 함수의 공개 역할 실행 권한 상속';
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.lock_customer_cancel_source(uuid,uuid,uuid,uuid),
      public.cancel_order_by_customer(uuid,uuid,uuid,uuid,integer,text,timestamptz,timestamptz) TO siljang_runtime;
  END IF;
END
$cancel_acl$;
