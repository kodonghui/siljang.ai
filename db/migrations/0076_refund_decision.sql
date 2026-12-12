-- TASK-123: 입금 대조 때마다 주문 revision을 올린다(미입금은 그대로). 0075의 UPDATE 조건 한 줄만 변경.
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
      WHERE shop_id=p_shop AND id=p_order;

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

-- 0072: 이전 결제 안내의 환불 결정과 새 안내의 불일치 입금이 겹칠 수 있어 주문 revision도 증가.
CREATE OR REPLACE FUNCTION public.mark_payment_mismatch(p_shop uuid, p_order uuid, p_request uuid,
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
  UPDATE public.orders SET lock_version=lock_version+1,updated_at=p_at WHERE shop_id=p_shop AND id=p_order;
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at WHERE shop_id=p_shop AND kind='payment_claim'
    AND payment_request_id=p_request AND (order_id=p_order OR order_id IS NULL) AND wait_status IN ('waiting','late')
    AND closed_at IS NULL AND opened_at<=p_at;
  RETURN true;
END
$mark_mismatch$;

-- 기존 환불·재제작 트리거는 제한 함수 안에서도 동일한 규칙과 테이블을 사용한다.
CREATE OR REPLACE FUNCTION public.refunds_unconfirmed_check() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $unconfirmed$
DECLARE
  arrived integer;
  confirmed bigint;
  latest integer;
  prior integer;
BEGIN
  IF NEW.payment_request_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT r.arrived_amount INTO arrived FROM public.payment_requests r WHERE r.id = NEW.payment_request_id AND r.shop_id = NEW.shop_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF arrived IS NULL THEN
    RAISE EXCEPTION 'refunds_unconfirmed: 그 결제 안내에 들어온 금액이 없음' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.counted_arrived_amount IS NULL THEN
    NEW.counted_arrived_amount := arrived;
  END IF;
  IF NEW.counted_arrived_amount > arrived THEN
    RAISE EXCEPTION 'refunds_unconfirmed: 셈한 들어온 금액(%원)이 그 결제 안내의 들어온 금액(%원)을 넘음', NEW.counted_arrived_amount, arrived
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' OR NEW.payment_request_id IS DISTINCT FROM OLD.payment_request_id
     OR NEW.counted_arrived_amount IS DISTINCT FROM OLD.counted_arrived_amount THEN
    SELECT max(f.counted_arrived_amount) INTO latest FROM public.refunds f WHERE f.payment_request_id = NEW.payment_request_id AND f.id <> NEW.id;
    IF NEW.counted_arrived_amount < latest THEN
      RAISE EXCEPTION 'refunds_unconfirmed: 앞 환불이 그 결제 안내의 들어온 금액을 %원까지 셈함(새 환불은 그보다 적게 셈하지 못함)', latest
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.cause NOT IN ('paid_after_cancel', 'over_received') THEN
    RETURN NEW;
  END IF;
  SELECT max(f.counted_arrived_amount) INTO prior FROM public.refunds f
   WHERE f.payment_request_id = NEW.payment_request_id AND f.id <> NEW.id AND f.counted_arrived_amount < NEW.counted_arrived_amount;
  SELECT coalesce(sum(p.amount), 0) INTO confirmed FROM public.payments p WHERE p.payment_request_id = NEW.payment_request_id AND p.voided_at IS NULL;
  IF NEW.calculated_amount > NEW.counted_arrived_amount - greatest(confirmed, coalesce(prior, 0)) THEN
    RAISE EXCEPTION 'refunds_unconfirmed: 환불 계산값(%원)이 그 결제 안내에서 결제로 확인하지 않았고 앞 환불이 셈하지 않은 몫(%원)을 넘음',
      NEW.calculated_amount, NEW.counted_arrived_amount - greatest(confirmed, coalesce(prior, 0)) USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$unconfirmed$;

CREATE OR REPLACE FUNCTION public.refunds_cancelled_check() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $cancelled$
BEGIN
  IF NEW.cancelled_order_id IS NOT NULL AND NEW.cancelled_order_id <> NEW.order_id AND EXISTS (
       SELECT 1 FROM public.orders o WHERE o.id = NEW.cancelled_order_id AND o.shop_id = NEW.shop_id
          AND o.remake_of_order_id IS DISTINCT FROM NEW.order_id) THEN
    RAISE EXCEPTION 'refunds_cancelled: 취소 환불의 취소한 주문(%)은 환불을 남기는 주문(%)이나 그 재제작 주문이어야 함', NEW.cancelled_order_id, NEW.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$cancelled$;

CREATE OR REPLACE FUNCTION public.remake_money_check() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $remake_money$
BEGIN
  IF EXISTS (SELECT 1 FROM public.orders o WHERE o.id = NEW.order_id AND o.shop_id = NEW.shop_id AND o.remake_of_order_id IS NOT NULL) THEN
    RAISE EXCEPTION '%: 재제작 주문(%)에는 결제 안내·환불·장부 행을 두지 않고 원래 주문에 남김', TG_NAME, NEW.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$remake_money$;

-- 계산은 API-049와 공통인 서버 helper에서 수행한다. 제한 함수는 금액과 근거의 경계,
-- 소유 관계, 업무 및 입금 합계를 다시 확인하고 생성한 행의 ID만 반환한다.
CREATE FUNCTION public.decide_order_refund(p_shop uuid,p_requested uuid,p_root uuid,p_task uuid,p_payment uuid,p_change uuid,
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
        '환불 금액은 '||p_amount::text||'원이에요. 가게 계좌에서 반환하거나 카드 결제를 취소해 드려요.','deferred',p_at);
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

-- xmin은 제한된 컬럼 SELECT만으로 읽을 수 없어 계좌 없는 투영으로 제공한다.
CREATE FUNCTION public.read_order_refund(p_shop uuid,p_refund uuid)
RETURNS TABLE(shop_id uuid,id uuid,order_id uuid,cause text,decision text,amount integer,calculated_amount integer,
  calc_basis jsonb,override_reason text,method text,decided_at timestamptz,sent_at timestamptz,revision text)
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $read_refund$
  SELECT r.shop_id,r.id,r.order_id,r.cause,r.decision,r.amount,r.calculated_amount,r.calc_basis,r.override_reason,
    r.method,r.decided_at,r.sent_at,r.xmin::text
  FROM public.refunds r JOIN public.orders o ON o.shop_id=p_shop AND o.id=r.order_id
  LEFT JOIN public.orders c ON c.shop_id=p_shop AND c.id=r.cancelled_order_id
  WHERE r.shop_id=p_shop AND r.id=p_refund AND o.personal_data_purged_at IS NULL AND c.personal_data_purged_at IS NULL
$read_refund$;

CREATE FUNCTION public.read_order_refund_account(p_shop uuid,p_refund uuid)
RETURNS TABLE(shop_id uuid,bank_name text,account_enc text,holder_name text)
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $read_refund_account$
  SELECT r.shop_id,r.refund_bank_name,r.refund_account_enc,r.refund_holder_name
  FROM public.refunds r JOIN public.orders o ON o.shop_id=p_shop AND o.id=r.order_id
  LEFT JOIN public.orders c ON c.shop_id=p_shop AND c.id=r.cancelled_order_id
  WHERE r.shop_id=p_shop AND r.id=p_refund AND o.personal_data_purged_at IS NULL AND c.personal_data_purged_at IS NULL
$read_refund_account$;

CREATE FUNCTION public.mark_order_refund_sent(p_shop uuid,p_refund uuid,p_revision text,p_method text,
  p_bank text,p_enc text,p_last4 text,p_holder text,p_at timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $mark_refund_sent$
DECLARE
  f public.refunds%ROWTYPE; o public.orders%ROWTYPE; root public.orders%ROWTYPE; ledger_id uuid; rv text;
  send_task_id uuid;
BEGIN
  IF p_at IS NULL OR NOT isfinite(p_at) OR p_method IS NULL OR p_method NOT IN ('bank_transfer','card_cancel')
    OR p_revision IS NULL OR p_revision!~'^[A-Za-z0-9._-]{1,64}$'
    OR (p_enc IS NULL)<>(p_last4 IS NULL) OR (p_enc IS NULL)<>(p_bank IS NULL) OR (p_enc IS NULL)<>(p_holder IS NULL)
    OR (p_enc IS NOT NULL AND (p_method<>'bank_transfer' OR p_enc!~'^v[1-9][0-9]{0,2}:[A-Za-z0-9_-]{39,}$'
      OR char_length(p_enc)>256 OR p_last4!~'^[0-9]{4}$' OR char_length(p_bank) NOT BETWEEN 1 AND 30
      OR char_length(p_holder) NOT BETWEEN 1 AND 30 OR btrim(p_bank)='' OR btrim(p_holder)='')) THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO f FROM public.refunds WHERE shop_id=p_shop AND id=p_refund;
  IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=coalesce(f.cancelled_order_id,f.order_id)
    AND personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=f.order_id AND personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO f FROM public.refunds WHERE shop_id=p_shop AND id=p_refund FOR UPDATE;
  SELECT xmin::text INTO rv FROM public.refunds WHERE shop_id=p_shop AND id=p_refund;
  IF f.sent_at IS NOT NULL THEN RETURN 'unchanged'; END IF;
  IF f.amount=0 OR f.decided_at>p_at OR rv IS DISTINCT FROM p_revision OR o.finished_at IS NOT NULL OR root.finished_at IS NOT NULL THEN RETURN 'invalid_state'; END IF;
  IF p_method='bank_transfer' AND p_enc IS NULL AND f.refund_account_enc IS NULL THEN RETURN 'account_required'; END IF;
  PERFORM 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.refund_id=p_refund AND t.kind='refund_send'
    AND t.order_id=f.order_id AND t.closed_at IS NULL AND t.opened_at<=p_at ORDER BY t.id FOR UPDATE;
  IF (SELECT count(*) FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.refund_id=p_refund AND t.kind='refund_send'
    AND t.order_id=f.order_id AND t.closed_at IS NULL AND t.opened_at<=p_at)<>1 THEN RETURN 'invalid_state'; END IF;
  UPDATE public.refunds SET method=p_method,sent_at=p_at,
    refund_bank_name=coalesce(p_bank,refund_bank_name),refund_account_enc=coalesce(p_enc,refund_account_enc),
    refund_account_last4=coalesce(p_last4,refund_account_last4),refund_holder_name=coalesce(p_holder,refund_holder_name)
    WHERE shop_id=p_shop AND id=p_refund;
  UPDATE public.owner_tasks SET closed_at=p_at WHERE shop_id=p_shop AND order_id=f.order_id AND refund_id=p_refund
    AND kind='refund_send' AND closed_at IS NULL RETURNING id INTO send_task_id;
  INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
    VALUES(p_shop,'notice:'||p_refund::text||':refund_sent',o.customer_id,o.consultation_id,f.order_id,'refund_sent','refund_sent:v1',
      '환불 '||f.amount::text||'원을 '||CASE p_method WHEN 'bank_transfer' THEN '보냈어요.' ELSE '카드 결제 취소로 돌려드렸어요.' END,
      'deferred',p_at);
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,f.order_id) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT ledger_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=f.order_id;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||p_refund::text||':refund_sent','refund_sent',p_at,p_at);
  END IF;
  RETURN 'done';
END
$mark_refund_sent$;

REVOKE ALL ON FUNCTION public.decide_order_refund(uuid,uuid,uuid,uuid,uuid,uuid,text,text,integer,integer,jsonb,text,integer,integer,timestamptz),
  public.mark_order_refund_sent(uuid,uuid,text,text,text,text,text,text,timestamptz),
  public.read_order_refund(uuid,uuid), public.read_order_refund_account(uuid,uuid) FROM PUBLIC;
DO $refund_acl$
DECLARE denied name; fn text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT SELECT (cancelled_order_id) ON public.refunds TO siljang_runtime;
  END IF;
  FOREACH fn IN ARRAY ARRAY[
    'public.decide_order_refund(uuid,uuid,uuid,uuid,uuid,uuid,text,text,integer,integer,jsonb,text,integer,integer,timestamptz)',
    'public.mark_order_refund_sent(uuid,uuid,text,text,text,text,text,text,timestamptz)',
    'public.read_order_refund(uuid,uuid)', 'public.read_order_refund_account(uuid,uuid)'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION '||fn||' TO siljang_runtime';
    END IF;
    FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %I',fn,denied);
      IF pg_catalog.has_function_privilege(denied,fn,'EXECUTE') THEN
        RAISE EXCEPTION '0076: 제한 함수의 공개 역할 실행 권한 상속';
      END IF;
    END LOOP;
  END LOOP;
END
$refund_acl$;

-- 전역 실행기의 기한 조회는 열린 미알림 환불 보내기만 스캔한다.
CREATE INDEX owner_tasks_refund_send_due_idx ON public.owner_tasks (opened_at) WHERE closed_at IS NULL AND kind = 'refund_send' AND realerted_at IS NULL;
