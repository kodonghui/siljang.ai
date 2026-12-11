-- TASK-096 / SPEC-035: 같은 자리·입금 판정은 입금됨과 금액 불일치에서 공유한다.
-- 내부 함수에는 앱 실행 권한을 주지 않는다. 호출한 제한 함수의 트랜잭션 잠금은 유지된다.
CREATE FUNCTION public.lock_first_payment_for_reconciliation(p_shop uuid, p_order uuid, p_request uuid,
  p_revision integer, p_at timestamptz, p_mode text)
RETURNS public.payment_requests LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $lock_first$
DECLARE
  o public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
  hold_id uuid;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_request IS NULL OR p_revision IS NULL
    OR p_mode IS NULL OR p_mode NOT IN ('exact','mismatch','shortfall_paid','excess_returned')
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN NULL;
  END IF;
  -- 공통 잠금 순서: 주문 → 모든 결제 안내(ID순) → 캘린더 설정/날짜.
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order
    AND status='awaiting_payment' AND personal_data_purged_at IS NULL AND finished_at IS NULL
    AND confirmed_payment_id IS NULL AND remake_of_order_id IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order ORDER BY id FOR UPDATE;
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order AND id=p_request
    AND version=p_revision AND kind IN ('first','reissue')
    AND expired_at IS NULL AND amount_declined_at IS NULL
    AND ((p_mode IN ('exact','mismatch') AND status IN ('open','claimed') AND arrived_amount IS NULL)
      OR (status='mismatch' AND mismatch_at<=p_at AND arrived_at<=p_at AND arrived_amount=mismatch_amount
        AND ((p_mode='shortfall_paid' AND arrived_amount<amount) OR (p_mode='excess_returned' AND arrived_amount>amount))))
    AND issued_at<=p_at AND (claimed_at IS NULL OR claimed_at<=p_at) AND (claim_rejected_at IS NULL OR claim_rejected_at<=p_at);
  IF NOT FOUND OR p.amount<>o.amount
    OR NOT EXISTS (SELECT 1 FROM public.order_details d WHERE d.shop_id=p_shop AND d.order_id=p_order AND d.version=o.version AND d.amount=p.amount)
    OR EXISTS (SELECT 1 FROM public.payment_requests a WHERE a.shop_id=p_shop AND a.order_id=p_order AND a.id<>p_request AND a.status IN ('open','claimed','mismatch','paid'))
    OR EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.productions v WHERE v.shop_id=p_shop AND v.order_id=p_order)
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.payment_request_id=p_request
       AND t.kind IN ('payment_claim','payment_mismatch') AND t.closed_at IS NULL AND (t.opened_at>p_at OR (t.order_id IS NOT NULL AND t.order_id<>p_order))) THEN
    RETURN NULL;
  END IF;
  -- calendar.ts의 날짜 잠금과 같고, 거절할 때 새 날짜 행을 만들지 않는다.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||o.pickup_day::text,41029));
  PERFORM 1 FROM public.calendar_days d WHERE d.shop_id=p_shop AND d.day=o.pickup_day FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT h.id INTO hold_id FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order
    AND h.payment_request_id=p_request AND h.day=o.pickup_day AND h.status='held'
    AND h.hold_key='hold:'||p_order::text||':'||p_request::text FOR UPDATE;
  IF NOT FOUND OR (SELECT count(*) FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order
      AND h.status IN ('held','fixed'))<>1 THEN
    RETURN NULL;
  END IF;

  RETURN p;
END
$lock_first$;

CREATE FUNCTION public.mark_payment_mismatch(p_shop uuid, p_order uuid, p_request uuid,
  p_revision integer, p_at timestamptz, p_amount integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $mark_mismatch$
DECLARE
  p public.payment_requests%ROWTYPE;
BEGIN
  IF p_amount IS NULL OR p_amount<=0 OR p_amount>100000000 THEN RETURN false; END IF;
  p := public.lock_first_payment_for_reconciliation(p_shop,p_order,p_request,p_revision,p_at,'mismatch');
  IF p.id IS NULL OR p_amount=p.amount OR p_amount>p.amount*10 THEN RETURN false; END IF;
  UPDATE public.payment_requests SET status='mismatch',mismatch_amount=p_amount,mismatch_at=p_at,
    arrived_amount=p_amount,arrived_at=p_at,version=version+1 WHERE shop_id=p_shop AND order_id=p_order AND id=p_request;
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at WHERE shop_id=p_shop AND kind='payment_claim'
    AND payment_request_id=p_request AND (order_id=p_order OR order_id IS NULL) AND wait_status IN ('waiting','late')
    AND closed_at IS NULL AND opened_at<=p_at;
  RETURN true;
END
$mark_mismatch$;

-- 기존 앱의 5인자 호출은 아래 6인자 함수의 exact 경로에만 위임한다.
CREATE FUNCTION public.confirm_first_payment(p_shop uuid, p_order uuid, p_request uuid, p_revision integer,
  p_at timestamptz, p_resolution text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $confirm_first$
DECLARE
  o public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
  hold_id uuid;
  payment_id uuid;
  ledger_id uuid;
  due_hours integer;
BEGIN
  IF p_resolution IS NULL OR p_resolution NOT IN ('exact','shortfall_paid','excess_returned') THEN
    RETURN NULL;
  END IF;
  p := public.lock_first_payment_for_reconciliation(p_shop,p_order,p_request,p_revision,p_at,p_resolution);
  IF p.id IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO STRICT o FROM public.orders WHERE shop_id=p_shop AND id=p_order;
  SELECT h.id INTO STRICT hold_id FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order
    AND h.payment_request_id=p_request AND h.day=o.pickup_day AND h.status='held';
  SELECT r.payment_due_hours INTO due_hours FROM public.operating_rules r
    WHERE r.shop_id=p_shop AND r.id=o.operating_rules_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  UPDATE public.payment_requests SET status='paid',paid_at=p_at,arrived_amount=greatest(p.amount,p.arrived_amount),arrived_at=p_at,version=version+1,
    amount_confirmed_at=CASE WHEN p.needs_amount_confirm AND p.amount_confirmed_at IS NULL THEN p_at ELSE p.amount_confirmed_at END,
    delivered_at=CASE WHEN p.needs_amount_confirm AND p.amount_confirmed_at IS NULL THEN p_at ELSE p.delivered_at END,
    due_at=CASE WHEN p.needs_amount_confirm AND p.amount_confirmed_at IS NULL THEN least(p.due_cap_at,p_at+make_interval(hours=>due_hours)) ELSE p.due_at END
    WHERE shop_id=p_shop AND order_id=p_order AND id=p_request;
  INSERT INTO public.payments(shop_id,order_id,payment_request_id,amount,resolution,confirmed_at)
    VALUES(p_shop,p_order,p_request,p.amount,p_resolution,p_at) RETURNING id INTO payment_id;
  UPDATE public.orders SET status='confirmed',confirmed_payment_id=payment_id,confirmed_at=p_at,updated_at=p_at,lock_version=lock_version+1
    WHERE shop_id=p_shop AND id=p_order;
  UPDATE public.slot_holds SET status='fixed',fixed_at=p_at WHERE shop_id=p_shop AND id=hold_id AND status='held';
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at WHERE shop_id=p_shop AND kind IN ('payment_claim','payment_mismatch')
    AND payment_request_id=p_request AND (order_id=p_order OR order_id IS NULL) AND wait_status IN ('waiting','late')
    AND closed_at IS NULL AND opened_at<=p_at;
  INSERT INTO public.productions(shop_id,order_id,created_at) VALUES(p_shop,p_order,p_at);
  -- A33: 확정을 만든 결제 ID가 장부 이벤트 키의 대상이다.
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,p_order) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT ledger_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=p_order;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||payment_id::text||':confirmed','confirmed',p_at,p_at);
  END IF;
  RETURN payment_id;
END
$confirm_first$;

CREATE OR REPLACE FUNCTION public.confirm_first_payment(p_shop uuid, p_order uuid, p_request uuid, p_revision integer, p_at timestamptz)
RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $confirm_exact$
  SELECT public.confirm_first_payment(p_shop,p_order,p_request,p_revision,p_at,'exact');
$confirm_exact$;

REVOKE ALL ON FUNCTION public.lock_first_payment_for_reconciliation(uuid,uuid,uuid,integer,timestamptz,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.mark_payment_mismatch(uuid,uuid,uuid,integer,timestamptz,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.confirm_first_payment(uuid,uuid,uuid,integer,timestamptz,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.confirm_first_payment(uuid,uuid,uuid,integer,timestamptz) FROM PUBLIC;
DO $payment_mismatch_acl$
DECLARE
  denied name;
  fn text;
  internal_fn text := 'public.lock_first_payment_for_reconciliation(uuid,uuid,uuid,integer,timestamptz,text)';
BEGIN
  FOREACH fn IN ARRAY ARRAY[internal_fn,
      'public.mark_payment_mismatch(uuid,uuid,uuid,integer,timestamptz,integer)',
      'public.confirm_first_payment(uuid,uuid,uuid,integer,timestamptz,text)',
      'public.confirm_first_payment(uuid,uuid,uuid,integer,timestamptz)'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
      IF fn=internal_fn THEN
        EXECUTE 'REVOKE ALL ON FUNCTION '||fn||' FROM siljang_runtime';
      ELSE
        EXECUTE 'GRANT EXECUTE ON FUNCTION '||fn||' TO siljang_runtime';
      END IF;
    END IF;
    FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %I', fn, denied);
      IF pg_catalog.has_function_privilege(denied,fn,'EXECUTE') THEN
        RAISE EXCEPTION '0072: 공개 API 역할에서 앱 함수 권한 상속';
      END IF;
    END LOOP;
  END LOOP;
END
$payment_mismatch_acl$;
