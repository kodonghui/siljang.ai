-- TASK-116 / SPEC-041: 확정 주문의 변경 제안만 남긴다. 주문/금액/자리는 쓰지 않는다.
CREATE FUNCTION public.lock_customer_change_source(p_shop uuid,p_order uuid,p_customer uuid,p_consultation uuid,
  p_new_pickup timestamptz)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $change_source$
DECLARE o public.orders%ROWTYPE; root public.orders%ROWTYPE; hold_day date; new_day date; zone text;
BEGIN
  PERFORM 1 FROM public.customers WHERE shop_id=p_shop AND id=p_customer FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.consultations WHERE shop_id=p_shop AND id=p_consultation AND customer_id=p_customer
    AND status NOT IN ('ended','deleted','dropped') FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order AND customer_id=p_customer
    AND consultation_id=p_consultation AND status='confirmed' AND finished_at IS NULL AND personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=coalesce(o.remake_of_order_id,o.id)
    AND customer_id=p_customer AND remake_of_order_id IS NULL AND finished_at IS NULL AND personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=root.id ORDER BY id FOR UPDATE;
  SELECT time_zone INTO zone FROM public.shops WHERE id=p_shop;
  IF p_new_pickup IS NOT NULL THEN
    IF NOT isfinite(p_new_pickup) THEN RETURN NULL; END IF;
    new_day := (p_new_pickup AT TIME ZONE zone)::date;
  END IF;
  -- 0079와 동일한 달력 설정→모든 관련 날짜 오름차순→자리→변경→제작 잠금.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  FOR hold_day IN
    SELECT day FROM (
      SELECT h.day FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed')
      UNION SELECT o.pickup_day UNION SELECT new_day WHERE new_day IS NOT NULL
    ) days ORDER BY day
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||hold_day::text,41029));
    PERFORM 1 FROM public.calendar_days d WHERE d.shop_id=p_shop AND d.day=hold_day FOR UPDATE;
  END LOOP;
  PERFORM 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed') ORDER BY h.id FOR UPDATE;
  PERFORM 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.status IN ('requested','awaiting_difference') ORDER BY c.id FOR UPDATE;
  PERFORM 1 FROM public.productions pr WHERE pr.shop_id=p_shop AND pr.order_id=p_order FOR UPDATE;
  PERFORM 1 FROM public.operating_rules WHERE shop_id=p_shop AND id=root.operating_rules_id FOR SHARE;
  PERFORM 1 FROM public.price_lists WHERE shop_id=p_shop AND id=o.price_list_id FOR SHARE;
  RETURN o.lock_version;
END
$change_source$;

-- 잠긴 원본에서 TS가 계산한 변경 마감/가격표/날짜/표시 binding과 기존 카드가 일치해야 한다.
-- 변경 마감의 별도 계산은 만들지 않는다. 호출자의 같은 거래 안에서 받은 p_at을 사용한다.
CREATE FUNCTION public.request_customer_change(p_shop uuid,p_card uuid,p_customer uuid,p_consultation uuid,
  p_revision integer,p_binding text,p_at timestamptz,p_wait_due timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $request_change$
DECLARE c public.confirm_cards%ROWTYPE; proposed jsonb; binding jsonb; new_pickup timestamptz;
  needs_day boolean; request_id uuid; task_id uuid; revision integer;
BEGIN
  IF p_binding IS NULL OR octet_length(p_binding)>32768 OR p_revision IS NULL
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes'
    OR p_wait_due IS NULL OR NOT isfinite(p_wait_due) OR p_wait_due<p_at THEN RETURN 'invalid_state'; END IF;
  PERFORM 1 FROM public.customers WHERE shop_id=p_shop AND id=p_customer FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
  PERFORM 1 FROM public.consultations WHERE shop_id=p_shop AND id=p_consultation AND customer_id=p_customer
    AND status NOT IN ('ended','deleted','dropped') FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO c FROM public.confirm_cards WHERE shop_id=p_shop AND id=p_card AND customer_id=p_customer
    AND consultation_id=p_consultation AND kind='change_request' AND created_at<=p_at AND expires_at>p_at;
  IF NOT FOUND OR c.order_id IS NULL OR c.used_at IS NOT NULL THEN RETURN 'invalid_state'; END IF;
  proposed := c.payload->'proposedChanges';
  IF c.payload->>'changeBinding' IS DISTINCT FROM p_binding OR jsonb_typeof(proposed) IS DISTINCT FROM 'object'
    OR proposed='{}'::jsonb THEN RETURN 'invalid_state'; END IF;
  binding := p_binding::jsonb;
  IF binding->'proposal' IS DISTINCT FROM proposed OR jsonb_typeof(binding->'needsOwnerDay') IS DISTINCT FROM 'boolean'
    OR proposed - ARRAY['size','flavor','design','extras','designNotes','lettering','colors','pickupAt','courierPickup'] <> '{}'::jsonb
    THEN RETURN 'invalid_state'; END IF;
  needs_day := (binding->>'needsOwnerDay')::boolean;
  new_pickup := (proposed->>'pickupAt')::timestamptz;
  IF needs_day AND new_pickup IS NULL THEN RETURN 'invalid_state'; END IF;
  revision := public.lock_customer_change_source(p_shop,c.order_id,p_customer,p_consultation,new_pickup);
  IF revision IS DISTINCT FROM p_revision THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO c FROM public.confirm_cards WHERE shop_id=p_shop AND id=p_card AND customer_id=p_customer
    AND consultation_id=p_consultation AND kind='change_request' AND used_at IS NULL AND created_at<=p_at AND expires_at>p_at FOR UPDATE;
  IF NOT FOUND OR c.payload->>'changeBinding' IS DISTINCT FROM p_binding
    OR c.payload->'proposedChanges' IS DISTINCT FROM proposed OR NOT EXISTS (
      SELECT 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id=c.order_id AND o.customer_id=p_customer
        AND o.consultation_id=p_consultation AND o.version=c.order_version AND o.lock_version=p_revision
        AND o.status='confirmed' AND o.confirmed_at<=p_at AND greatest(o.requested_at,o.updated_at)<=p_at
        AND o.finished_at IS NULL AND o.personal_data_purged_at IS NULL)
    THEN RETURN 'invalid_state'; END IF;

  -- 동일 카드의 최초 결과와 다른 카드의 열린 요청을 구분한다. 부분 유일 색인은 최후 방어선이다.
  IF EXISTS (SELECT 1 FROM public.change_requests r WHERE r.shop_id=p_shop AND r.order_id=c.order_id AND r.card_id=p_card)
    THEN RETURN 'done'; END IF;
  IF EXISTS (SELECT 1 FROM public.change_requests r WHERE r.shop_id=p_shop AND r.order_id=c.order_id AND r.status IN ('requested','awaiting_difference'))
    THEN RETURN 'open_request'; END IF;
  INSERT INTO public.change_requests(shop_id,order_id,card_id,base_version,changes,new_pickup_at,needs_owner_day,created_at)
    VALUES(p_shop,c.order_id,p_card,c.order_version,proposed,new_pickup,needs_day,p_at)
    ON CONFLICT DO NOTHING RETURNING id INTO request_id;
  IF request_id IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.change_requests r WHERE r.shop_id=p_shop AND r.order_id=c.order_id AND r.card_id=p_card)
      THEN RETURN 'done'; END IF;
    IF EXISTS (SELECT 1 FROM public.change_requests r WHERE r.shop_id=p_shop AND r.order_id=c.order_id AND r.status IN ('requested','awaiting_difference'))
      THEN RETURN 'open_request'; END IF;
    RETURN 'invalid_state';
  END IF;
  INSERT INTO public.owner_tasks(shop_id,event_key,order_id,change_request_id,kind,wait_status,wait_due_at,opened_at)
    VALUES(p_shop,'task:change_request:'||request_id::text,c.order_id,request_id,'change_request','waiting',p_wait_due,p_at)
    RETURNING id INTO task_id;
  INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
    VALUES(p_shop,'alert:new_task:'||task_id::text,task_id,'new_task',p_at,p_at);
  RETURN 'done';
END
$request_change$;

DO $change_acl$
DECLARE fn text; denied name;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.lock_customer_change_source(uuid,uuid,uuid,uuid,timestamptz)',
    'public.request_customer_change(uuid,uuid,uuid,uuid,integer,text,timestamptz,timestamptz)'
  ] LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',fn);
    FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge','siljang_runtime') LOOP
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %I',fn,denied);
      IF pg_catalog.has_function_privilege(denied,fn,'EXECUTE') THEN
        RAISE EXCEPTION '0081: 제한 함수의 공개 역할 실행 권한 상속';
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.lock_customer_change_source(uuid,uuid,uuid,uuid,timestamptz),
      public.request_customer_change(uuid,uuid,uuid,uuid,integer,text,timestamptz,timestamptz) TO siljang_runtime;
  END IF;
END
$change_acl$;
