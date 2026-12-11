-- 항목 539 / SPEC-033: 취소한 확인 뒤의 새 요청만 이전 거절 표시를 비울 수 있다.
CREATE FUNCTION public.reclaim_payment_claim(p_shop uuid,p_order uuid,p_request uuid,p_revision integer,
  p_void uuid,p_card uuid,p_at timestamptz,p_depositor text,p_expired_here boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $reclaim$
DECLARE
  o public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
  latest_void uuid;
  void_at timestamptz;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_request IS NULL OR p_revision IS NULL
    OR p_void IS NULL OR p_card IS NULL OR p_at IS NULL OR NOT isfinite(p_at)
    OR p_at>statement_timestamp()+interval '2 minutes' OR p_expired_here IS NULL
    OR p_depositor IS NULL OR char_length(p_depositor) NOT BETWEEN 1 AND 30 OR btrim(p_depositor)='' THEN RETURN false; END IF;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order
    AND status IN ('awaiting_payment','payment_overdue') AND personal_data_purged_at IS NULL
    AND finished_at IS NULL AND remake_of_order_id IS NULL AND confirmed_payment_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order AND id=p_request
    AND kind IN ('first','reissue') AND status IN ('open','expired') AND version=p_revision
    AND claimed_at IS NOT NULL AND arrived_amount IS NULL AND paid_at IS NULL
    AND delivered_at<=p_at AND issued_at<=p_at AND due_cap_at>p_at
    AND (NOT needs_amount_confirm OR amount_confirmed_at IS NOT NULL) AND amount_declined_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF (p.status='open' AND (o.status<>'awaiting_payment' OR p.expired_at IS NOT NULL OR p.due_at<=p_at))
    OR (p.status='expired' AND (o.status<>'payment_overdue' OR p.expired_at IS NULL OR p.expired_at>p_at OR p.due_at>p_at))
    OR (p_expired_here AND (p.status<>'expired' OR p.expired_at<>p_at)) THEN RETURN false; END IF;
  SELECT v.id,v.voided_at INTO latest_void,void_at FROM public.payments v
    LEFT JOIN public.notifications n ON n.shop_id=p_shop AND n.order_id=v.order_id AND n.kind='payment_corrected'
      AND n.event_key='notice:'||v.id::text||':payment_corrected'
    WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.payment_request_id=p_request AND v.voided_at IS NOT NULL
    ORDER BY v.voided_at DESC,substring(n.template_key from '^payment_corrected:v1:([0-9]{1,10})$')::bigint DESC NULLS LAST,v.confirmed_at DESC,v.id DESC LIMIT 1;
  IF NOT FOUND OR latest_void<>p_void OR void_at<=p.claimed_at OR p_at<=void_at
    OR (p.claim_rejected_at IS NOT NULL AND p.claim_rejected_at>void_at)
    OR EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.payment_request_id=p_request AND t.kind='payment_claim' AND t.closed_at IS NULL)
    OR NOT EXISTS (SELECT 1 FROM public.confirm_cards c WHERE c.shop_id=p_shop AND c.id=p_card
      AND c.order_id=p_order AND c.customer_id=o.customer_id AND c.consultation_id=o.consultation_id
      AND c.kind='payment_claim' AND c.order_version=o.version AND c.used_at IS NULL AND c.created_at<=p_at AND c.expires_at>p_at
      AND c.payload->'paymentClaimBinding'->>'paymentRequestId'=p_request::text
      AND c.payload->'paymentClaimBinding'->'amount'=to_jsonb(p.amount)
      AND c.payload->'paymentClaimBinding'->>'dueAt'=to_char(p.due_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      AND c.payload->'paymentClaimBinding'->'awaitingDelivery'='false'::jsonb
      AND c.payload->'paymentClaimBinding'->'version'=to_jsonb(CASE WHEN p_expired_here THEN p_revision-1 ELSE p_revision END))
    THEN RETURN false; END IF;
  UPDATE public.payment_requests SET status='claimed',claimed_at=p_at,claim_card_id=p_card,depositor_name=p_depositor,
    claim_rejected_at=NULL,version=version+1 WHERE shop_id=p_shop AND order_id=p_order AND id=p_request;
  RETURN true;
END
$reclaim$;

REVOKE ALL ON FUNCTION public.reclaim_payment_claim(uuid,uuid,uuid,integer,uuid,uuid,timestamptz,text,boolean) FROM PUBLIC;
DO $reclaim_acl$
DECLARE denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.reclaim_payment_claim(uuid,uuid,uuid,integer,uuid,uuid,timestamptz,text,boolean) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.reclaim_payment_claim(uuid,uuid,uuid,integer,uuid,uuid,timestamptz,text,boolean) FROM %I',denied);
    IF pg_catalog.has_function_privilege(denied,'public.reclaim_payment_claim(uuid,uuid,uuid,integer,uuid,uuid,timestamptz,text,boolean)','EXECUTE') THEN
      RAISE EXCEPTION '0077: 제한 함수의 공개 역할 실행 권한 상속';
    END IF;
  END LOOP;
END
$reclaim_acl$;

-- 새 요청 때 이전 거절 표시를 비워도 닫힌 업무의 결과를 보존한다.
CREATE OR REPLACE FUNCTION public.reject_payment_claim(p_shop uuid, p_order uuid, p_request uuid, p_revision integer, p_at timestamptz)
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
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at,detail=coalesce(detail,'{}'::jsonb)||jsonb_build_object('result','not_received') WHERE shop_id=p_shop AND kind='payment_claim'
    AND payment_request_id=p_request AND (order_id=p_order OR order_id IS NULL) AND wait_status IN ('waiting','late')
    AND closed_at IS NULL AND opened_at<=p_at;
  RETURN true;
END
$reject_claim$;

COMMENT ON COLUMN public.payment_requests.claimed_at IS '손님이 입금했다고 알려 마지막 결제 확인을 요청한 시각(REQ-224). 확인 취소 뒤 새 요청이면 교체함(DEC-34). 기한 전이면 결제 기한 상한까지 자리를 지킴(R14, REQ-223)';

COMMENT ON COLUMN public.payment_requests.claim_rejected_at IS '사장님이 현재 요청에 ''미입금''을 고른 시각. 나중의 결제 확인 취소 뒤 새 요청에서 비우고 닫힌 업무에 이전 거절 결과를 보존함(SPEC-033, DEC-34)';
