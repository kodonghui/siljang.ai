-- TASK-125 / SPEC-049: 환불 안내 및 손님 계좌 수신. 송금은 하지 않는다.
ALTER TABLE public.refunds ADD COLUMN refund_account_received_at timestamptz;
COMMENT ON COLUMN public.refunds.refund_account_received_at IS '손님이 환불 계좌를 말한 메시지의 수신 시각. 같은 시각 또는 이전 메시지는 계좌를 덮어쓰지 않음(SPEC-049).';

-- 0076의 함수에서 안내 본문 한 줄만 바꾼다. 새 환불은 계좌 없이 만들어진다.
CREATE OR REPLACE FUNCTION public.decide_order_refund(p_shop uuid,p_requested uuid,p_root uuid,p_task uuid,p_payment uuid,p_change uuid,
  p_cause text,p_decision text,p_amount integer,p_calculated integer,p_basis jsonb,p_reason text,
  p_revision integer,p_counted integer,p_at timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $decide_refund$
DECLARE
  o public.orders%ROWTYPE; root public.orders%ROWTYPE; t public.owner_tasks%ROWTYPE;
  p public.payment_requests%ROWTYPE; received bigint; decided bigint; counted integer; confirmed bigint;
  target_id uuid; refund_id uuid; send_task_id uuid; ledger_id uuid; refund_key text;
  k text; n numeric; rule_version integer;
BEGIN
  IF p_at IS NULL OR NOT isfinite(p_at) OR p_revision IS NULL OR p_amount IS NULL OR p_calculated IS NULL
    OR p_amount NOT BETWEEN 0 AND 100000000 OR p_calculated NOT BETWEEN 0 AND p_amount
    OR p_cause IS NULL OR p_cause NOT IN ('customer_cancel','shop_cancel','change_reduced','paid_after_cancel','over_received')
    OR p_decision IS NULL OR p_decision NOT IN ('full','partial','none')
    OR (p_decision='none')<>(p_amount=0) OR (p_cause='change_reduced' AND p_decision='full')
    OR (p_amount<>p_calculated)<>(p_reason IS NOT NULL)
    OR (p_reason IS NOT NULL AND (char_length(p_reason) NOT BETWEEN 1 AND 200 OR btrim(p_reason)=''))
    OR (p_cause='change_reduced')<>(p_change IS NOT NULL)
    OR (p_cause IN ('paid_after_cancel','over_received') AND p_payment IS NULL)
    OR (p_cause='change_reduced' AND p_payment IS NOT NULL)
    OR (p_payment IS NULL)<>(p_counted IS NULL) THEN RETURN NULL; END IF;

  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_requested AND personal_data_purged_at IS NULL
    AND finished_at IS NULL AND lock_version=p_revision FOR UPDATE;
  IF NOT FOUND OR coalesce(o.remake_of_order_id,o.id) IS DISTINCT FROM p_root THEN RETURN NULL; END IF;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=p_root AND remake_of_order_id IS NULL
    AND personal_data_purged_at IS NULL AND finished_at IS NULL FOR UPDATE;
  IF NOT FOUND OR root.customer_id IS DISTINCT FROM o.customer_id THEN RETURN NULL; END IF;
  IF p_cause IN ('customer_cancel','shop_cancel') THEN
    IF o.status<>'cancelled' OR o.cancelled_at>p_at
      OR o.cancel_kind IS DISTINCT FROM (CASE p_cause WHEN 'customer_cancel' THEN 'customer' ELSE 'shop' END) THEN RETURN NULL; END IF;
  ELSIF p_requested<>p_root THEN RETURN NULL;
  END IF;

  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_root ORDER BY id FOR UPDATE;
  SELECT coalesce(sum(arrived_amount),0) INTO received FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_root;
  SELECT coalesce(sum(amount),0) INTO decided FROM public.refunds WHERE shop_id=p_shop AND order_id=p_root;
  IF received>100000000 OR decided+p_amount>received THEN RETURN NULL; END IF;
  IF p_payment IS NOT NULL THEN
    SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_root AND id=p_payment;
    IF NOT FOUND OR p.status NOT IN ('paid','expired','closed') OR p.arrived_amount IS DISTINCT FROM p_counted
      OR p_counted<1 OR p.arrived_at>p_at THEN RETURN NULL; END IF;
    SELECT coalesce(max(counted_arrived_amount),0) INTO counted FROM public.refunds
      WHERE shop_id=p_shop AND order_id=p_root AND payment_request_id=p_payment;
    IF counted>=p_counted THEN RETURN NULL; END IF;
    IF p_cause IN ('paid_after_cancel','over_received') THEN
      SELECT coalesce(sum(amount),0) INTO confirmed FROM public.payments
        WHERE shop_id=p_shop AND order_id=p_root AND payment_request_id=p_payment AND voided_at IS NULL;
      IF p_counted<=greatest(counted,confirmed)
        OR p_calculated<>least(p_counted-greatest(counted,confirmed),received-decided) THEN RETURN NULL; END IF;
    ELSIF counted<>0 THEN RETURN NULL;
    END IF;
  END IF;
  IF p_change IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.change_requests c
    WHERE c.shop_id=p_shop AND c.id=p_change AND c.order_id=p_root AND c.status='applied'
      AND c.amount_delta<0 AND p_calculated=least(-c.amount_delta,received-decided)) THEN RETURN NULL; END IF;
  IF p_decision='full' AND p_amount<>(CASE WHEN p_cause IN ('paid_after_cancel','over_received') THEN p_calculated ELSE received-decided END)
    THEN RETURN NULL; END IF;
  SELECT * INTO t FROM public.owner_tasks WHERE shop_id=p_shop AND id=p_task AND kind='refund_decision'
    AND order_id=p_requested AND closed_at IS NULL AND opened_at<=p_at AND detail->>'cause'=p_cause
    AND change_request_id IS NOT DISTINCT FROM p_change AND payment_request_id IS NOT DISTINCT FROM p_payment
    AND wait_status IN ('waiting','late') FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM public.owner_tasks other WHERE other.shop_id=p_shop AND other.id<>p_task
    AND other.kind='refund_decision' AND other.order_id=p_requested AND other.closed_at IS NULL
    AND other.detail->>'cause'=p_cause AND other.change_request_id IS NOT DISTINCT FROM p_change
    AND ((p_cause IN ('customer_cancel','shop_cancel')) OR other.payment_request_id IS NOT DISTINCT FROM p_payment)) THEN RETURN NULL; END IF;

  -- 허용된 근거 필드만. 수치/시각/조문/재제작 주문 참조 이외의 데이터는 받지 않는다.
  IF p_basis IS NULL OR jsonb_typeof(p_basis)<>'object' OR octet_length(p_basis::text)>8192
    OR NOT (p_basis ?& ARRAY['operatingRulesVersion','clauseTitles','cancelledAt','customMaterialOrderedAt','productionStartedAt',
       'tierRefundPct','preProductionRefundPct','pickupBasisAt','cancellationFeeKrw','receivedAmount','excludedAmount','remakeOrder'])
    OR (SELECT count(*) FROM jsonb_object_keys(p_basis))<>12 THEN RETURN NULL; END IF;
  FOREACH k IN ARRAY ARRAY['operatingRulesVersion','cancellationFeeKrw','receivedAmount','excludedAmount','tierRefundPct','preProductionRefundPct'] LOOP
    IF k IN ('tierRefundPct','preProductionRefundPct') AND p_basis->k='null'::jsonb THEN CONTINUE; END IF;
    IF jsonb_typeof(p_basis->k)<>'number' THEN RETURN NULL; END IF;
    n := (p_basis->>k)::numeric;
    IF n<>trunc(n) OR n<0 OR n>(CASE k WHEN 'operatingRulesVersion' THEN 2147483647 WHEN 'cancellationFeeKrw' THEN 10000000
       WHEN 'tierRefundPct' THEN 100 WHEN 'preProductionRefundPct' THEN 100 ELSE 100000000 END) THEN RETURN NULL; END IF;
  END LOOP;
  SELECT version INTO rule_version FROM public.operating_rules WHERE shop_id=p_shop AND id=root.operating_rules_id;
  IF (p_basis->>'operatingRulesVersion')::numeric IS DISTINCT FROM rule_version
    OR (p_basis->>'receivedAmount')::numeric<>received THEN RETURN NULL; END IF;
  FOREACH k IN ARRAY ARRAY['cancelledAt','customMaterialOrderedAt','productionStartedAt','pickupBasisAt'] LOOP
    IF p_basis->k='null'::jsonb THEN CONTINUE; END IF;
    IF jsonb_typeof(p_basis->k)<>'string' OR (p_basis->>k)!~'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$'
      THEN RETURN NULL; END IF;
  END LOOP;
  IF jsonb_typeof(p_basis->'clauseTitles')<>'array' THEN RETURN NULL; END IF;
  IF jsonb_array_length(p_basis->'clauseTitles')<>(CASE WHEN p_cause IN ('customer_cancel','shop_cancel') THEN 1 ELSE 0 END) THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_basis->'clauseTitles') x(value)
    WHERE jsonb_typeof(x.value)<>'string' OR char_length(x.value#>>'{}') NOT BETWEEN 1 AND 60
      OR ((x.value#>>'{}') NOT IN ('가게 사정 취소','제작 전 취소','제작 뒤 취소')
        AND NOT EXISTS (SELECT 1 FROM public.rule_clauses c WHERE c.shop_id=p_shop AND c.operating_rules_id=root.operating_rules_id
          AND c.clause_key IN ('pre_production_cancel','staged_refund') AND c.title=x.value#>>'{}'))) THEN RETURN NULL; END IF;
  IF p_basis->'remakeOrder' IS DISTINCT FROM (CASE WHEN p_requested=p_root THEN 'null'::jsonb
    ELSE jsonb_build_object('orderId',o.id,'orderNo',o.order_no) END) THEN RETURN NULL; END IF;

  -- 같은 업무/결제 안내의 입금 합에는 UNIQUE 제약도 적용한다.
  target_id := CASE WHEN p_cause IN ('customer_cancel','shop_cancel') THEN p_requested
    WHEN p_cause='change_reduced' THEN p_change ELSE p_payment END;
  refund_key := 'refund:'||target_id::text||':'||p_cause||CASE WHEN p_cause IN ('paid_after_cancel','over_received') THEN ':'||p_counted::text ELSE '' END;
  INSERT INTO public.refunds(shop_id,order_id,cause,change_request_id,payment_request_id,counted_arrived_amount,cancelled_order_id,
    event_key,decision,amount,calculated_amount,calc_basis,override_reason,decided_at)
  VALUES(p_shop,p_root,p_cause,p_change,p_payment,p_counted,CASE WHEN p_cause IN ('customer_cancel','shop_cancel') THEN p_requested ELSE NULL END,
    refund_key,p_decision,p_amount,p_calculated,p_basis,p_reason,p_at)
  ON CONFLICT DO NOTHING RETURNING id INTO refund_id;
  IF refund_id IS NULL THEN RETURN NULL; END IF;
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at WHERE shop_id=p_shop AND id=p_task;
  IF p_amount>0 THEN
    INSERT INTO public.owner_tasks(shop_id,event_key,order_id,refund_id,kind,opened_at)
      VALUES(p_shop,'task:refund_send:'||refund_id::text,p_root,refund_id,'refund_send',p_at) RETURNING id INTO send_task_id;
    INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
      VALUES(p_shop,'notice:'||refund_id::text||':refund',o.customer_id,o.consultation_id,p_root,'refund','refund:v1',
        '환불 금액은 '||p_amount::text||'원이에요. 가게 계좌에서 반환하거나 카드 결제를 취소해 드려요. 계좌로 환불받으시려면 은행, 계좌번호, 예금주를 한 번에 적어 주세요. 카드로 결제하셨다면 계좌는 적지 않으셔도 돼요.','deferred',p_at);
  END IF;
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,p_root) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT ledger_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=p_root;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||refund_id::text||':refund','refund',p_at,p_at);
  END IF;
  UPDATE public.orders SET lock_version=lock_version+1,updated_at=p_at WHERE shop_id=p_shop AND id IN (p_requested,p_root);
  RETURN refund_id;
END
$decide_refund$;

-- 그 가게의 그 손님이 이번 상담에서 실제로 말한 계좌만, 원래 주문의 열린 환불 모두에 남긴다.
-- 손님→상담→메시지→재제작 주문→원래 주문→환불 ID 순서. 보내기·삭제와 직렬화한다.
CREATE FUNCTION public.save_customer_refund_account(p_shop uuid,p_customer uuid,p_consultation uuid,p_message uuid,
  p_order uuid,p_placeholder text,p_bank text,p_enc text,p_last4 text,p_holder text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $save_refund_account$
DECLARE source_at timestamptz; source_body text; eligible integer; changed integer;
BEGIN
  IF p_shop IS NULL OR p_customer IS NULL OR p_consultation IS NULL OR p_message IS NULL OR p_order IS NULL
    OR p_placeholder IS NULL OR p_placeholder!~'^\[계좌번호[0-9]{1,3}\]$'
    OR p_enc IS NULL OR p_enc!~'^v[1-9][0-9]{0,2}:[A-Za-z0-9_-]{39,}$' OR char_length(p_enc)>256
    OR p_last4 IS NULL OR p_last4!~'^[0-9]{4}$'
    OR p_bank IS NULL OR char_length(p_bank) NOT BETWEEN 1 AND 30 OR btrim(p_bank)=''
    OR p_holder IS NULL OR char_length(p_holder) NOT BETWEEN 1 AND 30 OR btrim(p_holder)=''
    OR p_bank~'[[:cntrl:]0-9［］]' OR p_holder~'[[:cntrl:]0-9［］]'
    OR position('[' in p_bank)>0 OR position(']' in p_bank)>0
    OR position('[' in p_holder)>0 OR position(']' in p_holder)>0 THEN RETURN 'invalid'; END IF;
  PERFORM 1 FROM public.customers WHERE shop_id=p_shop AND id=p_customer FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid'; END IF;
  PERFORM 1 FROM public.consultations WHERE shop_id=p_shop AND id=p_consultation AND customer_id=p_customer
    AND turn_trace_id=p_message::text AND status NOT IN ('ended','deleted','dropped') FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid'; END IF;
  SELECT created_at,body_masked INTO source_at,source_body FROM public.messages
    WHERE shop_id=p_shop AND id=p_message AND consultation_id=p_consultation
      AND direction='inbound' AND author='customer' AND kind='text' FOR UPDATE;
  IF NOT FOUND OR source_body IS NULL OR NOT isfinite(source_at) OR position(p_placeholder in source_body)=0
    OR (SELECT count(DISTINCT v[1]) FROM regexp_matches(source_body,'(\[계좌번호[0-9]{1,3}\])','g') v)<>1
    OR NOT EXISTS (SELECT 1 FROM public.masked_values WHERE shop_id=p_shop AND consultation_id=p_consultation
      AND kind='account' AND placeholder=p_placeholder AND original_enc IS NOT NULL AND last4=p_last4)
    THEN RETURN 'invalid'; END IF;

  -- 재제작 취소 환불의 주문부터 잡는다(0076과 동일). 손님 잠금으로 새 결정·보냄과도 차례를 정한다.
  PERFORM 1 FROM public.orders c WHERE c.shop_id=p_shop AND c.customer_id=p_customer AND c.id<>p_order
    AND c.remake_of_order_id=p_order AND EXISTS (
      SELECT 1 FROM public.refunds f WHERE f.shop_id=p_shop AND f.order_id=p_order AND f.cancelled_order_id=c.id
        AND f.amount>0 AND f.sent_at IS NULL AND f.decided_at<=source_at)
    ORDER BY c.id FOR UPDATE;
  PERFORM 1 FROM public.orders WHERE shop_id=p_shop AND id=p_order AND customer_id=p_customer
    AND remake_of_order_id IS NULL AND personal_data_purged_at IS NULL AND finished_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'none'; END IF;
  PERFORM 1 FROM public.refunds f WHERE f.shop_id=p_shop AND f.order_id=p_order AND f.amount>0
    AND f.sent_at IS NULL AND f.method IS DISTINCT FROM 'card_cancel' AND f.decided_at<=source_at
    AND (f.cancelled_order_id IS NULL OR EXISTS (
      SELECT 1 FROM public.orders c WHERE c.shop_id=p_shop AND c.id=f.cancelled_order_id AND c.customer_id=p_customer
        AND c.personal_data_purged_at IS NULL AND c.finished_at IS NULL
        AND (c.id=p_order OR c.remake_of_order_id=p_order)))
    ORDER BY f.id FOR UPDATE;
  GET DIAGNOSTICS eligible = ROW_COUNT;
  IF eligible=0 THEN RETURN 'none'; END IF;
  UPDATE public.refunds f SET refund_bank_name=p_bank,refund_account_enc=p_enc,
    refund_account_last4=p_last4,refund_holder_name=p_holder,refund_account_received_at=source_at
    WHERE f.shop_id=p_shop AND f.order_id=p_order AND f.amount>0
      AND f.sent_at IS NULL AND f.method IS DISTINCT FROM 'card_cancel' AND f.decided_at<=source_at
      AND (f.refund_account_received_at IS NULL OR f.refund_account_received_at<source_at)
      AND (f.cancelled_order_id IS NULL OR EXISTS (
        SELECT 1 FROM public.orders c WHERE c.shop_id=p_shop AND c.id=f.cancelled_order_id AND c.customer_id=p_customer
          AND c.personal_data_purged_at IS NULL AND c.finished_at IS NULL
          AND (c.id=p_order OR c.remake_of_order_id=p_order)));
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN CASE WHEN changed=0 THEN 'unchanged' ELSE 'saved' END;
END
$save_refund_account$;

REVOKE ALL ON FUNCTION public.save_customer_refund_account(uuid,uuid,uuid,uuid,uuid,text,text,text,text,text) FROM PUBLIC;
DO $refund_account_acl$
DECLARE denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.save_customer_refund_account(uuid,uuid,uuid,uuid,uuid,text,text,text,text,text) TO siljang_runtime;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_purge') THEN
    GRANT SELECT (refund_account_received_at), UPDATE (refund_account_received_at) ON public.refunds TO siljang_purge;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.save_customer_refund_account(uuid,uuid,uuid,uuid,uuid,text,text,text,text,text) FROM %I',denied);
    IF pg_catalog.has_function_privilege(denied,'public.save_customer_refund_account(uuid,uuid,uuid,uuid,uuid,text,text,text,text,text)','EXECUTE') THEN
      RAISE EXCEPTION '0080: 제한 함수의 공개 역할 실행 권한 상속';
    END IF;
  END LOOP;
END
$refund_account_acl$;
