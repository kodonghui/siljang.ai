-- A22 / TASK-158: 정기 삭제 직전에 누락된 주문 보존 시각만 복구한다.
-- 기존 주문 종료 명령을 교체하지 않고, 실제 종료 시각을 원본 업무에서 다시 판정한다.
CREATE FUNCTION public.settled_order_at(p_shop uuid, p_order uuid)
RETURNS timestamptz LANGUAGE sql STABLE STRICT SET search_path = pg_catalog, pg_temp
AS $settled_order_at$
  WITH target AS (
    SELECT o.id, o.status,
      CASE o.status
        WHEN 'rejected' THEN o.rejected_at
        WHEN 'cancelled' THEN o.cancelled_at
        WHEN 'received' THEN pr.handed_over_at
        WHEN 'no_pickup' THEN pr.no_pickup_at
      END AS terminal_at
    FROM public.orders o
    LEFT JOIN public.productions pr ON pr.shop_id=p_shop AND pr.order_id=o.id
    WHERE o.shop_id=p_shop AND o.id=p_order AND o.finished_at IS NULL
      AND o.personal_data_purged_at IS NULL
      AND o.status IN ('rejected','cancelled','received','no_pickup')
  ), related_handoffs AS (
    SELECT h.id,h.status,h.answered_at,h.closed_at FROM public.handoffs h
    WHERE h.shop_id=p_shop AND (
      p_order IN (h.order_id,h.day_used_order_id,h.limit_used_order_id)
      OR EXISTS (SELECT 1 FROM public.handoff_questions q
        WHERE q.shop_id=p_shop AND q.handoff_id=h.id AND q.order_id=p_order))
  ), related_refunds AS (
    SELECT r.id,r.amount,r.decided_at,r.sent_at FROM public.refunds r
    WHERE r.shop_id=p_shop AND (r.order_id=p_order OR r.cancelled_order_id=p_order
      OR EXISTS (SELECT 1 FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.id=r.issue_report_id AND i.order_id=p_order))
  ), related_tasks AS (
    SELECT t.closed_at FROM public.owner_tasks t
    WHERE t.shop_id=p_shop AND (
      t.order_id=p_order
      OR EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.id=t.payment_request_id AND p.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.id=t.change_request_id AND c.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.id=t.issue_report_id AND i.order_id=p_order)
      OR EXISTS (SELECT 1 FROM related_refunds r WHERE r.id=t.refund_id)
      OR EXISTS (SELECT 1 FROM related_handoffs h WHERE h.id=t.handoff_id))
  )
  SELECT greatest(o.terminal_at,
    (SELECT max(greatest(p.closed_at,p.expired_at,p.paid_at,p.arrived_at,p.claim_rejected_at))
      FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order),
    (SELECT max(greatest(p.confirmed_at,p.voided_at))
      FROM public.payments p WHERE p.shop_id=p_shop AND p.order_id=p_order),
    (SELECT max(greatest(r.decided_at,r.sent_at)) FROM related_refunds r),
    (SELECT max(i.closed_at) FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.order_id=p_order),
    (SELECT max(greatest(c.applied_at,c.closed_at,c.decided_at))
      FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order),
    (SELECT max(t.closed_at) FROM related_tasks t),
    (SELECT max(greatest(h.answered_at,h.closed_at)) FROM related_handoffs h),
    (SELECT max(m.finished_at) FROM public.orders m WHERE m.shop_id=p_shop AND m.remake_of_order_id=p_order))
  FROM target o
  WHERE o.terminal_at IS NOT NULL AND isfinite(o.terminal_at)
    AND NOT EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.status IN ('open','claimed','mismatch'))
    AND NOT EXISTS (SELECT 1 FROM related_refunds r WHERE r.amount>0 AND r.sent_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.order_id=p_order AND i.status<>'closed')
    AND NOT EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order
      AND (c.status IN ('requested','awaiting_difference')
        OR (c.status LIKE 'closed_%' AND c.closed_at IS NULL)))
    AND NOT EXISTS (SELECT 1 FROM public.orders m WHERE m.shop_id=p_shop AND m.remake_of_order_id=p_order AND m.finished_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM related_tasks t WHERE t.closed_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM related_handoffs h WHERE h.status='open')
    -- 확인된 결제는 받은 주문에서 정상 종료 상태다. 취소/거절은 환불 결정(0원 포함)까지 필요하다.
    AND (o.status IN ('received','no_pickup') OR (
      NOT EXISTS (
        SELECT 1 FROM public.payments p
        WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.voided_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.refunds r
            WHERE r.shop_id=p_shop AND r.order_id=p_order AND r.cancelled_order_id=p_order
              AND r.decided_at>=p.confirmed_at))
      AND NOT EXISTS (
        SELECT 1 FROM public.payment_requests p
        WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.arrived_amount>
          coalesce((SELECT sum(a.amount) FROM public.payments a
            WHERE a.shop_id=p_shop AND a.order_id=p_order AND a.payment_request_id=p.id AND a.voided_at IS NULL),0)
          AND NOT EXISTS (SELECT 1 FROM public.refunds r
            WHERE r.shop_id=p_shop AND r.order_id=p_order AND r.payment_request_id=p.id
              AND r.counted_arrived_amount>=p.arrived_amount AND r.decided_at>=p.arrived_at))
    ));
$settled_order_at$;

-- 선점 후 다른 SQL 문에서 다시 판정한다. 업무 행은 잠그지 않고 바쁜 주문은 다음 실행에 넘긴다.
-- caller가 준 시각은 대상의 상한일 뿐, finished_at의 값으로 쓰지 않는다.
CREATE FUNCTION public.finish_settled_order(p_shop uuid, p_order uuid, p_now timestamptz)
RETURNS boolean LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $finish_settled_order$
DECLARE v_at timestamptz;
BEGIN
  IF NOT isfinite(p_now) THEN RETURN false; END IF;
  PERFORM 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id=p_order
    AND o.finished_at IS NULL AND o.personal_data_purged_at IS NULL
    AND o.status IN ('rejected','cancelled','received','no_pickup')
    FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;
  v_at := public.settled_order_at(p_shop,p_order);
  IF v_at IS NULL OR NOT isfinite(v_at) OR v_at>least(p_now,statement_timestamp()) THEN
    RETURN false;
  END IF;
  UPDATE public.orders o SET finished_at=v_at
    WHERE o.shop_id=p_shop AND o.id=p_order AND o.finished_at IS NULL AND o.personal_data_purged_at IS NULL;
  RETURN FOUND;
END
$finish_settled_order$;

-- 아직 열린 업무는 배치를 차지하지 않으며, ID와 판정 시각 외의 내용은 반환하지 않는다.
CREATE FUNCTION public.find_settled_orders(p_now timestamptz, p_limit integer, p_seen uuid[])
RETURNS TABLE(shop_id uuid,id uuid,due_at timestamptz)
LANGUAGE plpgsql STABLE STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $find_settled_orders$
BEGIN
  IF NOT isfinite(p_now) OR p_limit<1 OR p_limit>1000 OR cardinality(p_seen)>100000 THEN RETURN; END IF;
  RETURN QUERY
    WITH candidates AS MATERIALIZED (
      SELECT o.shop_id,o.id,public.settled_order_at(o.shop_id,o.id) AS due_at
      FROM public.orders o
      WHERE o.finished_at IS NULL AND o.personal_data_purged_at IS NULL
        AND o.status IN ('rejected','cancelled','received','no_pickup')
        AND NOT (o.id=ANY(p_seen))
    )
    SELECT c.shop_id,c.id,c.due_at FROM candidates c
    WHERE isfinite(c.due_at) AND c.due_at<=least(p_now,statement_timestamp())
    ORDER BY c.due_at,c.id LIMIT p_limit;
END
$find_settled_orders$;

REVOKE ALL ON FUNCTION public.settled_order_at(uuid,uuid),
  public.finish_settled_order(uuid,uuid,timestamptz),
  public.find_settled_orders(timestamptz,integer,uuid[]) FROM PUBLIC;
DO $finished_order_acl$
DECLARE denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_purge') THEN
    GRANT EXECUTE ON FUNCTION public.finish_settled_order(uuid,uuid,timestamptz),
      public.find_settled_orders(timestamptz,integer,uuid[]) TO siljang_purge;
    -- 커밋 때 기존 지연 제약(orders_remake_finish)이 실행 역할로 두 주문의 관계 ID를 읽는다.
    GRANT SELECT (remake_of_order_id) ON public.orders TO siljang_purge;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_runtime','siljang_purge') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.settled_order_at(uuid,uuid) FROM %I',denied);
    IF denied<>'siljang_purge' THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.finish_settled_order(uuid,uuid,timestamptz), public.find_settled_orders(timestamptz,integer,uuid[]) FROM %I',denied);
    END IF;
    IF pg_catalog.has_function_privilege(denied,'public.settled_order_at(uuid,uuid)','EXECUTE')
      OR (denied<>'siljang_purge' AND (
        pg_catalog.has_function_privilege(denied,'public.finish_settled_order(uuid,uuid,timestamptz)','EXECUTE')
        OR pg_catalog.has_function_privilege(denied,'public.find_settled_orders(timestamptz,integer,uuid[])','EXECUTE'))) THEN
      RAISE EXCEPTION '0073: 보존 시각 복구 함수의 제한 권한 상속';
    END IF;
  END LOOP;
END
$finished_order_acl$;
