-- 합성 손님의 기존 기록은 보존하고 같은 손님의 새 상담을 엽니다.
CREATE FUNCTION public.operator_demo_new_consultation(p_operator uuid, p_shop uuid, p_guest integer)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $demo_new$
DECLARE
  demo_shop constant uuid := 'de000000-0000-4000-8000-000000000001';
  demo_channel constant uuid := 'de000000-0000-4000-8000-000000000003';
  v_customer uuid;
  v_consultation uuid;
  v_now timestamptz := statement_timestamp();
BEGIN
  IF p_shop IS DISTINCT FROM demo_shop OR p_guest IS NULL OR p_guest NOT BETWEEN 0 AND 3 THEN
    RAISE insufficient_privilege;
  END IF;
  IF NOT public.operator_demo_lock(p_operator) THEN RAISE insufficient_privilege; END IF;
  SELECT id INTO v_customer FROM public.customers
   WHERE shop_id = demo_shop AND kakao_channel_id = demo_channel
     AND kakao_user_key = 'siljang-demo-guest-' || p_guest::text FOR UPDATE;
  IF v_customer IS NULL THEN RAISE insufficient_privilege; END IF;
  IF EXISTS (SELECT 1 FROM public.messages WHERE shop_id = demo_shop AND trace_id = 'operator-demo-ai'
             AND direction = 'inbound' AND kakao_callback_enc IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.consultations WHERE shop_id = demo_shop AND customer_id = v_customer
                AND status NOT IN ('ended','deleted') AND turn_trace_id IS NOT NULL) THEN
    RAISE EXCEPTION 'demo_busy' USING ERRCODE = '55000';
  END IF;
  -- 닫을 인계의 미전달 시스템 안내만 폐기 상태로 두고 본문·주문 알림은 보존합니다.
  UPDATE public.messages m SET delivery = 'failed'
   FROM public.consultations c
   WHERE m.shop_id=demo_shop AND c.shop_id=demo_shop AND m.consultation_id=c.id
     AND c.customer_id=v_customer AND c.status NOT IN ('ended','deleted')
     AND m.direction='outbound' AND m.author='system' AND m.kind='text'
     AND m.delivery='deferred' AND m.sent_at IS NULL AND m.body_masked='사장님 확인 뒤 답드릴게요.'
     AND EXISTS (SELECT 1 FROM public.handoffs h WHERE h.shop_id=demo_shop
                 AND h.consultation_id=c.id AND h.status='open');
  UPDATE public.owner_tasks SET wait_status = 'closed_no_answer', closed_at = v_now
   WHERE shop_id = demo_shop AND kind = 'handoff' AND closed_at IS NULL AND handoff_id IN (
     SELECT h.id FROM public.handoffs h JOIN public.consultations c
       ON c.shop_id=h.shop_id AND c.id=h.consultation_id
     WHERE h.shop_id=demo_shop AND c.customer_id=v_customer AND c.status NOT IN ('ended','deleted') AND h.status='open');
  UPDATE public.handoffs h SET status = 'closed_no_answer', closed_at = v_now
   FROM public.consultations c WHERE h.shop_id=demo_shop AND c.shop_id=demo_shop AND h.consultation_id=c.id
     AND c.customer_id=v_customer AND c.status NOT IN ('ended','deleted') AND h.status='open';
  UPDATE public.consultations SET status='ended', ended_at=v_now, dropped_at=NULL
   WHERE shop_id=demo_shop AND customer_id=v_customer AND status NOT IN ('ended','deleted');
  INSERT INTO public.consultations(shop_id,customer_id,opened_at)
    VALUES(demo_shop,v_customer,v_now) RETURNING id INTO v_consultation;
  RETURN v_consultation;
END
$demo_new$;
REVOKE ALL ON FUNCTION public.operator_demo_new_consultation(uuid,uuid,integer) FROM PUBLIC;
DO $demo_acl$
DECLARE r text;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.operator_demo_new_consultation(uuid,uuid,integer) FROM %I', r);
  END LOOP;
  -- 시연 기능을 이미 켜 둔 스테이징 역할에만 이행 시 새 함수를 연결합니다.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime'
             AND pg_catalog.has_function_privilege(oid, 'public.operator_demo_lock(uuid)', 'EXECUTE')) THEN
    GRANT EXECUTE ON FUNCTION public.operator_demo_new_consultation(uuid,uuid,integer) TO siljang_runtime;
  END IF;
END
$demo_acl$;
