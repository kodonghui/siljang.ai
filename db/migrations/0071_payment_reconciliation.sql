-- 제한 함수 안에서도 기존 자리 쌍 트리거가 같은 테이블을 읽도록 이름을 고정한다(0011 규칙 유지).
CREATE OR REPLACE FUNCTION public.slot_holds_pair_check() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $pair$
DECLARE
  held_request uuid;
BEGIN
  IF NEW.status = 'held' THEN
    IF NOT EXISTS (SELECT 1 FROM public.slot_holds s WHERE s.order_id = NEW.order_id AND s.id <> NEW.id AND s.status = 'fixed') THEN
      RETURN NEW;
    END IF;
    held_request := NEW.payment_request_id;
  ELSIF NEW.status = 'fixed' THEN
    SELECT s.payment_request_id INTO held_request FROM public.slot_holds s WHERE s.order_id = NEW.order_id AND s.id <> NEW.id AND s.status = 'held';
    IF NOT FOUND THEN
      RETURN NEW;
    END IF;
  ELSE
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.payment_requests r WHERE r.id = held_request AND r.kind = 'difference') THEN
    RAISE EXCEPTION 'slot_holds_pair: 주문(%)의 잡힌 자리와 확정된 자리가 함께 있는 것은 차액을 기다리는 날짜 변경뿐', NEW.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$pair$;
-- TASK-095·097 / SPEC-034·036: 일반 결제의 확인과 미입금에만 쓰는 제한 함수.
CREATE FUNCTION public.confirm_first_payment(p_shop uuid, p_order uuid, p_request uuid, p_revision integer, p_at timestamptz)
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
  IF p_shop IS NULL OR p_order IS NULL OR p_request IS NULL OR p_revision IS NULL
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
    AND version=p_revision AND kind IN ('first','reissue') AND status IN ('open','claimed')
    AND arrived_amount IS NULL AND expired_at IS NULL AND amount_declined_at IS NULL
    AND issued_at<=p_at AND (claimed_at IS NULL OR claimed_at<=p_at) AND (claim_rejected_at IS NULL OR claim_rejected_at<=p_at);
  IF NOT FOUND OR p.amount<>o.amount
    OR NOT EXISTS (SELECT 1 FROM public.order_details d WHERE d.shop_id=p_shop AND d.order_id=p_order AND d.version=o.version AND d.amount=p.amount)
    OR EXISTS (SELECT 1 FROM public.payment_requests a WHERE a.shop_id=p_shop AND a.order_id=p_order AND a.id<>p_request AND a.status IN ('open','claimed','mismatch','paid'))
    OR EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.productions v WHERE v.shop_id=p_shop AND v.order_id=p_order)
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.payment_request_id=p_request
       AND t.kind='payment_claim' AND t.closed_at IS NULL AND (t.opened_at>p_at OR (t.order_id IS NOT NULL AND t.order_id<>p_order))) THEN
    RETURN NULL;
  END IF;
  SELECT r.payment_due_hours INTO due_hours FROM public.operating_rules r
    WHERE r.shop_id=p_shop AND r.id=o.operating_rules_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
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

  UPDATE public.payment_requests SET status='paid',paid_at=p_at,arrived_amount=p.amount,arrived_at=p_at,version=version+1,
    amount_confirmed_at=CASE WHEN p.needs_amount_confirm AND p.amount_confirmed_at IS NULL THEN p_at ELSE p.amount_confirmed_at END,
    delivered_at=CASE WHEN p.needs_amount_confirm AND p.amount_confirmed_at IS NULL THEN p_at ELSE p.delivered_at END,
    due_at=CASE WHEN p.needs_amount_confirm AND p.amount_confirmed_at IS NULL THEN least(p.due_cap_at,p_at+make_interval(hours=>due_hours)) ELSE p.due_at END
    WHERE shop_id=p_shop AND id=p_request;
  INSERT INTO public.payments(shop_id,order_id,payment_request_id,amount,resolution,confirmed_at)
    VALUES(p_shop,p_order,p_request,p.amount,'exact',p_at) RETURNING id INTO payment_id;
  UPDATE public.orders SET status='confirmed',confirmed_payment_id=payment_id,confirmed_at=p_at,updated_at=p_at,lock_version=lock_version+1
    WHERE shop_id=p_shop AND id=p_order;
  UPDATE public.slot_holds SET status='fixed',fixed_at=p_at WHERE shop_id=p_shop AND id=hold_id AND status='held';
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at WHERE shop_id=p_shop AND kind='payment_claim'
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

CREATE FUNCTION public.reject_payment_claim(p_shop uuid, p_order uuid, p_request uuid, p_revision integer, p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $reject_claim$
DECLARE
  o public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_request IS NULL OR p_revision IS NULL
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN false;
  END IF;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order
    AND status IN ('awaiting_payment','payment_overdue') AND personal_data_purged_at IS NULL AND finished_at IS NULL
    AND confirmed_payment_id IS NULL AND remake_of_order_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order ORDER BY id FOR UPDATE;
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order AND id=p_request
    AND version=p_revision AND kind IN ('first','reissue') AND status='claimed' AND claimed_at<=p_at
    AND claim_rejected_at IS NULL AND arrived_amount IS NULL;
  IF NOT FOUND
    OR EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.payment_request_id=p_request
       AND t.kind='payment_claim' AND t.closed_at IS NULL AND (t.opened_at>p_at OR (t.order_id IS NOT NULL AND t.order_id<>p_order))) THEN
    RETURN false;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||o.pickup_day::text,41029));
  PERFORM 1 FROM public.calendar_days d WHERE d.shop_id=p_shop AND d.day=o.pickup_day FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF o.status='payment_overdue' THEN
    IF p.expired_at IS NULL OR p.expired_at>p_at OR p.claimed_at<p.due_at OR p.due_at>p_at
      OR EXISTS (SELECT 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed')) THEN
      RETURN false;
    END IF;
  ELSIF p.expired_at IS NOT NULL OR NOT EXISTS (SELECT 1 FROM public.slot_holds h
      WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.payment_request_id=p_request
      AND h.day=o.pickup_day AND h.status='held' AND h.hold_key='hold:'||p_order::text||':'||p_request::text) THEN
    RETURN false;
  END IF;
  UPDATE public.payment_requests SET status=CASE WHEN o.status='payment_overdue' THEN 'expired' ELSE 'open' END,
    claim_rejected_at=p_at,version=version+1 WHERE shop_id=p_shop AND id=p_request;
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at WHERE shop_id=p_shop AND kind='payment_claim'
    AND payment_request_id=p_request AND (order_id=p_order OR order_id IS NULL) AND wait_status IN ('waiting','late')
    AND closed_at IS NULL AND opened_at<=p_at;
  RETURN true;
END
$reject_claim$;

REVOKE ALL ON FUNCTION public.confirm_first_payment(uuid,uuid,uuid,integer,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reject_payment_claim(uuid,uuid,uuid,integer,timestamptz) FROM PUBLIC;
DO $payment_reconciliation_acl$
DECLARE
  denied name;
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY['public.confirm_first_payment(uuid,uuid,uuid,integer,timestamptz)',
      'public.reject_payment_claim(uuid,uuid,uuid,integer,timestamptz)'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION '||fn||' TO siljang_runtime';
    END IF;
    FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %I', fn, denied);
      IF pg_catalog.has_function_privilege(denied,fn,'EXECUTE') THEN
        RAISE EXCEPTION '0071: 공개 API 역할에서 앱 함수 권한 상속';
      END IF;
    END LOOP;
  END LOOP;
END
$payment_reconciliation_acl$;
