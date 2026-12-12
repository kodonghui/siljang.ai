-- TASK-136·137 / A27: 주문과 제작 상태, 종료 시각, 후속 업무를 한 트랜잭션에서 기록한다.
CREATE FUNCTION public.record_order_disposition(p_shop uuid,p_order uuid,p_owner uuid,p_revision text,
  p_action text,p_kind text,p_confirmed boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $disposition$
DECLARE
  ord public.orders%ROWTYPE;
  root public.orders%ROWTYPE;
  prod record;
  change_row record;
  payment_id uuid;
  ledger_id uuid;
  event_kind text;
  zone text;
  changed_at timestamptz;
  review_time time;
BEGIN
  IF p_revision IS NULL OR p_revision !~ '^[A-Za-z0-9._-]{1,64}$'
    OR p_action IS NULL OR p_action NOT IN ('handover','no_pickup','discard')
    OR p_confirmed IS NULL
    OR (p_action='handover' AND (p_kind IS NULL OR p_kind NOT IN ('pickup','courier')))
    OR (p_action<>'handover' AND (p_kind IS NOT NULL OR p_confirmed))
    THEN RETURN 'validation_failed'; END IF;

  SELECT o.* INTO ord FROM public.orders o JOIN public.shops s ON s.id=p_shop AND s.owner_id=p_owner
    WHERE o.shop_id=p_shop AND o.id=p_order AND o.personal_data_purged_at IS NULL;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  -- 변경·취소 카드 및 만료 함수가 사용하는 손님과 상담 잠금을 먼저 잡는다.
  PERFORM 1 FROM public.customers WHERE shop_id=p_shop AND id=ord.customer_id AND purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  PERFORM 1 FROM public.consultations WHERE shop_id=p_shop AND id=ord.consultation_id
    AND customer_id=ord.customer_id AND status<>'deleted' FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=coalesce(ord.remake_of_order_id,ord.id)
    AND customer_id=ord.customer_id AND remake_of_order_id IS NULL AND personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF root.id=p_order THEN
    ord := root;
  ELSE
    -- 기존 환불 명령은 재제작 주문을 먼저 잠글 수 있다. 그 잠금에 걸리면 다시 읽도록 응답한다.
    SELECT * INTO ord FROM public.orders WHERE shop_id=p_shop AND id=p_order
      AND remake_of_order_id=root.id AND customer_id=root.customer_id AND personal_data_purged_at IS NULL
      FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'not_found'; END IF;
  END IF;
  SELECT p.*,public.production_revision(p.xmin,ord.version) AS revision INTO prod
    FROM public.productions p WHERE p.shop_id=p_shop AND p.order_id=p_order FOR UPDATE;
  changed_at := clock_timestamp();
  IF ord.finished_at<=changed_at-interval '30 days' OR root.finished_at<=changed_at-interval '30 days' THEN
    RETURN 'not_found';
  END IF;
  IF ord.status NOT IN ('confirmed','no_pickup','received') THEN RETURN 'invalid_state'; END IF;
  IF prod.id IS NULL THEN RETURN 'internal'; END IF;

  IF p_action='handover' THEN
    IF prod.discarded_at IS NOT NULL THEN RETURN 'invalid_state'; END IF;
    IF ord.status='received' THEN
      IF prod.handover_kind=p_kind THEN RETURN 'unchanged'; END IF;
      RETURN 'already_decided';
    END IF;
  ELSIF p_action='no_pickup' THEN
    IF ord.status='received' OR ord.pickup_at IS NULL OR changed_at<=ord.pickup_at THEN RETURN 'invalid_state'; END IF;
    IF ord.status='no_pickup' THEN RETURN 'unchanged'; END IF;
  ELSE
    IF ord.status<>'no_pickup' THEN RETURN 'invalid_state'; END IF;
    IF prod.discarded_at IS NOT NULL THEN RETURN 'unchanged'; END IF;
  END IF;
  -- 유효한 변경이나 입금 대조는 사장님이 먼저 끝낸다. 이미 지난 요청은 기존 업무 함수로만 닫는다.
  IF p_action<>'discard' AND EXISTS (
    SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND (
      (c.status='requested' AND (
        (public.owner_change_wait_deadline(p_shop,c.id)<=changed_at) IS NOT TRUE OR c.created_at>changed_at
      )) OR (c.status='awaiting_difference' AND NOT EXISTS (
        SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
          AND p.change_request_id=c.id AND p.kind='difference' AND p.status='open' AND p.arrived_amount IS NULL
          AND p.due_at<=changed_at
      ))
    )
  ) THEN RETURN 'invalid_state'; END IF;
  IF p_revision<>(CASE WHEN position('.' IN p_revision)>0 THEN prod.revision ELSE ord.lock_version::text END) THEN
    RETURN 'version_conflict';
  END IF;
  SELECT time_zone INTO zone FROM public.shops WHERE id=p_shop AND owner_id=p_owner;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF p_action='discard' THEN
    UPDATE public.productions SET discarded_at=changed_at WHERE shop_id=p_shop AND id=prod.id;
    UPDATE public.orders SET lock_version=lock_version+1,updated_at=changed_at WHERE shop_id=p_shop AND id=p_order;
    RETURN 'done';
  END IF;
  IF p_action='handover' AND (changed_at AT TIME ZONE zone)::date<(ord.pickup_at AT TIME ZONE zone)::date
    AND NOT p_confirmed THEN RETURN 'confirmation_required'; END IF;
  FOR change_row IN SELECT id,status FROM public.change_requests
    WHERE shop_id=p_shop AND order_id=p_order AND status IN ('requested','awaiting_difference') ORDER BY id
  LOOP
    IF change_row.status='requested' THEN
      IF NOT public.close_owner_change_no_answer(p_shop,change_row.id,changed_at) THEN
        RAISE SQLSTATE 'P0085';
      END IF;
    ELSE
      SELECT id INTO STRICT payment_id FROM public.payment_requests
        WHERE shop_id=p_shop AND order_id=p_order AND change_request_id=change_row.id AND kind='difference'
          AND status='open' AND arrived_amount IS NULL AND due_at<=changed_at;
      IF NOT public.expire_difference_payment(p_shop,payment_id,changed_at) THEN
        RAISE SQLSTATE 'P0085';
      END IF;
    END IF;
  END LOOP;

  UPDATE public.productions SET
    handed_over_at=CASE WHEN p_action='handover' THEN changed_at END,
    handover_kind=CASE WHEN p_action='handover' THEN p_kind END,
    no_pickup_at=CASE WHEN p_action='no_pickup' THEN changed_at ELSE no_pickup_at END
    WHERE shop_id=p_shop AND id=prod.id;
  UPDATE public.orders SET status=CASE WHEN p_action='handover' THEN 'received' ELSE 'no_pickup' END,
    finished_at=NULL,lock_version=lock_version+1,updated_at=changed_at WHERE shop_id=p_shop AND id=p_order;
  UPDATE public.orders SET finished_at=public.settled_order_at(p_shop,p_order) WHERE shop_id=p_shop AND id=p_order;
  IF root.id<>p_order THEN
    -- 미수령으로 이미 종료했던 원래 주문도 늦은 인도/업무의 종료 시각을 반영한다.
    UPDATE public.orders SET finished_at=NULL WHERE shop_id=p_shop AND id=root.id AND finished_at IS NOT NULL;
    UPDATE public.orders SET finished_at=public.settled_order_at(p_shop,root.id) WHERE shop_id=p_shop AND id=root.id;
  END IF;

  IF EXISTS(SELECT 1 FROM public.ledger_links WHERE shop_id=p_shop AND status<>'unlinked') THEN
    event_kind := CASE WHEN p_action='handover' THEN 'handed_over' ELSE 'no_pickup' END;
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,root.id) ON CONFLICT(order_id) DO NOTHING;
    SELECT id INTO STRICT ledger_id FROM public.ledger_rows WHERE shop_id=p_shop AND order_id=root.id;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||p_order::text||CASE WHEN root.id<>p_order THEN ':remake:' ELSE ':' END||event_kind,
        CASE WHEN root.id<>p_order THEN 'remake' ELSE event_kind END,changed_at,changed_at)
      ON CONFLICT(shop_id,event_key) DO NOTHING;
  END IF;
  IF p_action='handover' AND root.id=p_order AND NOT EXISTS (
    SELECT 1 FROM public.issue_reports WHERE shop_id=p_shop AND order_id=p_order
  ) THEN
    SELECT review_request_time INTO review_time FROM public.business_calendars WHERE shop_id=p_shop FOR SHARE;
    INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,
      status,scheduled_for,created_at)
      VALUES(p_shop,'notice:'||p_order::text||':review_request',ord.customer_id,ord.consultation_id,p_order,
        'review_request','review_request:v1','케이크 후기를 남겨 주세요','deferred',
        (((changed_at AT TIME ZONE zone)::date+1)+coalesce(review_time,'11:00'::time)) AT TIME ZONE zone,changed_at)
      ON CONFLICT(shop_id,event_key) DO NOTHING;
  END IF;
  RETURN 'done';
EXCEPTION WHEN lock_not_available THEN
  RETURN 'version_conflict';
WHEN SQLSTATE 'P0085' THEN
  RETURN 'invalid_state';
END
$disposition$;

REVOKE ALL ON FUNCTION public.record_order_disposition(uuid,uuid,uuid,text,text,text,boolean) FROM PUBLIC;
DO $disposition_acl$
DECLARE denied name;
DECLARE command_signature constant text := 'public.record_order_disposition(uuid,uuid,uuid,text,text,text,boolean)';
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO siljang_runtime',command_signature);
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',command_signature,denied);
    IF pg_catalog.has_function_privilege(denied,command_signature,'EXECUTE') THEN
      RAISE EXCEPTION '0085: 인도 함수의 공개 역할 실행 권한 상속';
    END IF;
  END LOOP;
END
$disposition_acl$;

-- 인도에 주문 revision을 쓰는 화면도 실제 제작 표시가 바뀌면 다시 읽는다.
CREATE OR REPLACE FUNCTION public.change_production_mark(p_shop uuid,p_order uuid,p_owner uuid,p_revision text,p_mark text,p_undo boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $production_mark$
DECLARE
  ord public.orders%ROWTYPE;
  prod record;
  marked_at timestamptz;
  changed_at timestamptz;
  new_mark_at timestamptz;
BEGIN
  IF p_revision IS NULL OR p_revision !~ '^[A-Za-z0-9._-]{1,64}$'
    OR p_mark IS NULL OR p_mark NOT IN ('custom_material_ordered','production_started','completed')
    OR p_undo IS NULL THEN RETURN 'validation_failed'; END IF;
  -- 다른 명령과 같은 순서(주문 → 제작)로 잠근 뒤 현재 상태와 revision을 확인한다.
  SELECT o.* INTO ord FROM public.orders o JOIN public.shops s ON s.id=p_shop AND s.owner_id=p_owner
    WHERE o.shop_id=p_shop AND o.id=p_order AND o.personal_data_purged_at IS NULL FOR UPDATE OF o;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  SELECT p.*,public.production_revision(p.xmin,ord.version) AS revision INTO prod
    FROM public.productions p WHERE p.shop_id=p_shop AND p.order_id=p_order FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  changed_at := clock_timestamp();
  IF ord.finished_at<=changed_at-interval '30 days' THEN RETURN 'not_found'; END IF;
  IF ord.status<>'confirmed' OR ord.finished_at IS NOT NULL OR prod.handed_over_at IS NOT NULL
    OR prod.no_pickup_at IS NOT NULL OR prod.discarded_at IS NOT NULL THEN RETURN 'invalid_state'; END IF;

  marked_at := CASE p_mark
    WHEN 'custom_material_ordered' THEN prod.custom_material_ordered_at
    WHEN 'production_started' THEN prod.production_started_at
    WHEN 'completed' THEN prod.completed_at
  END;
  IF (marked_at IS NULL)=p_undo THEN RETURN 'unchanged'; END IF;
  IF prod.revision<>p_revision THEN RETURN 'version_conflict'; END IF;
  IF p_undo THEN
    IF changed_at<marked_at OR changed_at>=marked_at+interval '5 minutes' THEN RETURN 'undo_window_passed'; END IF;
    IF p_mark='completed' AND EXISTS (
      SELECT 1 FROM public.completion_photos cp WHERE cp.shop_id=p_shop AND cp.production_id=prod.id
    ) THEN RETURN 'invalid_state'; END IF;
    INSERT INTO public.production_undos(shop_id,order_id,production_id,mark,marked_at,undone_at)
      VALUES(p_shop,p_order,prod.id,p_mark,marked_at,changed_at);
  ELSE
    new_mark_at := changed_at;
  END IF;
  UPDATE public.productions p SET
    custom_material_ordered_at=CASE WHEN p_mark='custom_material_ordered' THEN new_mark_at ELSE p.custom_material_ordered_at END,
    production_started_at=CASE WHEN p_mark='production_started' THEN new_mark_at ELSE p.production_started_at END,
    completed_at=CASE WHEN p_mark='completed' THEN new_mark_at ELSE p.completed_at END
    WHERE p.shop_id=p_shop AND p.id=prod.id;
  -- 주문을 먼저 잠근 이 명령 안에서만 상세의 주문 revision도 올린다.
  UPDATE public.orders SET lock_version=lock_version+1 WHERE shop_id=p_shop AND id=p_order;
  RETURN 'done';
END
$production_mark$;
