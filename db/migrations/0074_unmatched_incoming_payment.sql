-- TASK-102 / SPEC-071 / A22·A29·A33: 결제로 확인하지 않는 입금과 해당 대조 할 일만 처리한다.
CREATE FUNCTION public.record_unmatched_payment(p_shop uuid, p_order uuid, p_request uuid,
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
        AND ((p.claimed_at IS NOT NULL AND p.claimed_at<=p.closed_at AND p.claim_rejected_at IS NULL)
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

REVOKE ALL ON FUNCTION public.record_unmatched_payment(uuid,uuid,uuid,integer,timestamptz,integer,timestamptz) FROM PUBLIC;
DO $unmatched_payment_acl$
DECLARE denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.record_unmatched_payment(uuid,uuid,uuid,integer,timestamptz,integer,timestamptz) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.record_unmatched_payment(uuid,uuid,uuid,integer,timestamptz,integer,timestamptz) FROM %I',denied);
    IF pg_catalog.has_function_privilege(denied,'public.record_unmatched_payment(uuid,uuid,uuid,integer,timestamptz,integer,timestamptz)','EXECUTE') THEN
      RAISE EXCEPTION '0074: 제한 함수의 공개 역할 실행 권한 상속';
    END IF;
  END LOOP;
END
$unmatched_payment_acl$;
