-- TASK-117 / TASK-120: 즉시 반영·거절·마감과 감소분 환불.
-- 0원 첫 주문은 여전히 불가. 결제된 주문의 변경 반영 버전만 0원이 될 수 있다.
ALTER TABLE public.orders DROP CONSTRAINT orders_amount_paid_chk;
ALTER TABLE public.orders ADD CONSTRAINT orders_amount_paid_chk CHECK
  (remake_of_order_id IS NOT NULL OR amount>=1 OR (version>1 AND confirmed_at IS NOT NULL));

-- 일반 확정 주문을 직접 0원으로 수정할 수 없고, 연결된 반영 버전만 허용한다.
CREATE FUNCTION public.orders_zero_change_check()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $zero$
BEGIN
  IF NEW.amount=0 AND NEW.remake_of_order_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.order_details d JOIN public.change_requests c ON c.shop_id=d.shop_id AND c.id=d.change_request_id
    WHERE d.shop_id=NEW.shop_id AND d.order_id=NEW.id AND d.version=NEW.version AND d.amount=0
      AND d.source='change_request' AND c.order_id=NEW.id AND c.status='applied' AND c.applied_version=NEW.version
      AND c.amount_delta<=0
  ) THEN
    RAISE EXCEPTION 'orders_amount_paid_chk: 반영된 변경 버전만 0원 가능'
      USING ERRCODE='check_violation', CONSTRAINT='orders_amount_paid_chk';
  END IF;
  RETURN NEW;
END
$zero$;
CREATE TRIGGER orders_zero_change BEFORE INSERT OR UPDATE OF amount,version ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.orders_zero_change_check();

-- 내부 함수. 먼저 변경 ID로 소속 주문을 찾고 0079/0081 순서를 따른다.
CREATE FUNCTION public.lock_owner_change(p_shop uuid,p_change uuid)
RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $lock$
DECLARE o public.orders%ROWTYPE; root public.orders%ROWTYPE; c public.change_requests%ROWTYPE;
  hold_day date; zone text;
BEGIN
  SELECT * INTO c FROM public.change_requests WHERE shop_id=p_shop AND id=p_change;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=c.order_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.customers WHERE shop_id=p_shop AND id=o.customer_id AND purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.consultations WHERE shop_id=p_shop AND id=o.consultation_id AND customer_id=o.customer_id
    AND status<>'deleted' FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=c.order_id AND personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=coalesce(o.remake_of_order_id,o.id)
    AND customer_id=o.customer_id AND remake_of_order_id IS NULL AND personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=root.id ORDER BY id FOR UPDATE;
  SELECT time_zone INTO zone FROM public.shops WHERE id=p_shop;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  FOR hold_day IN SELECT day FROM (
    SELECT h.day FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=o.id AND h.status IN ('held','fixed')
    UNION SELECT o.pickup_day UNION SELECT (c.new_pickup_at AT TIME ZONE zone)::date WHERE c.new_pickup_at IS NOT NULL
  ) days ORDER BY day LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||hold_day::text,41029));
    PERFORM 1 FROM public.calendar_days d WHERE d.shop_id=p_shop AND d.day=hold_day FOR UPDATE;
  END LOOP;
  PERFORM 1 FROM public.slot_holds WHERE shop_id=p_shop AND order_id=o.id AND status IN ('held','fixed') ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.change_requests WHERE shop_id=p_shop AND id=p_change FOR UPDATE;
  PERFORM 1 FROM public.productions WHERE shop_id=p_shop AND order_id=o.id FOR UPDATE;
  PERFORM 1 FROM public.operating_rules WHERE shop_id=p_shop AND id=root.operating_rules_id FOR SHARE;
  PERFORM 1 FROM public.price_lists WHERE shop_id=p_shop AND id=o.price_list_id FOR SHARE;
  PERFORM 1 FROM public.price_options WHERE shop_id=p_shop AND price_list_id=o.price_list_id ORDER BY id FOR SHARE;
  PERFORM 1 FROM public.designs WHERE shop_id=p_shop AND price_list_id=o.price_list_id ORDER BY id FOR SHARE;
  PERFORM 1 FROM public.price_option_rules WHERE shop_id=p_shop AND price_list_id=o.price_list_id ORDER BY id FOR SHARE;
  RETURN o.id;
END
$lock$;

-- 지연 안내의 다른 종류를 조회할 때 변경 내용/버전 열 권한이 없어도 마감만 안전하게 읽는다.
CREATE FUNCTION public.owner_change_wait_deadline(p_shop uuid,p_change uuid)
RETURNS timestamptz LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $deadline$
  SELECT d.pickup_at-make_interval(hours=>r.change_deadline_hours)
  FROM public.change_requests c
  JOIN public.orders o ON o.shop_id=p_shop AND o.id=c.order_id
  JOIN public.orders root ON root.shop_id=p_shop AND root.id=coalesce(o.remake_of_order_id,o.id)
  JOIN public.operating_rules r ON r.shop_id=p_shop AND r.id=root.operating_rules_id
  JOIN public.order_details d ON d.shop_id=p_shop AND d.order_id=o.id AND d.version=c.base_version
  WHERE c.shop_id=p_shop AND c.id=p_change AND o.personal_data_purged_at IS NULL
$deadline$;

-- API와 정기 작업에서 동일한 상태·마감 검사 및 닫힘 쓰기를 수행한다.
CREATE FUNCTION public.close_owner_change_no_answer(p_shop uuid,p_change uuid,p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $close$
DECLARE order_id_locked uuid; o public.orders%ROWTYPE;
BEGIN
  IF p_at IS NULL OR NOT isfinite(p_at) THEN RETURN false; END IF;
  order_id_locked := public.lock_owner_change(p_shop,p_change);
  IF order_id_locked IS NULL THEN RETURN false; END IF;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=order_id_locked;
  UPDATE public.change_requests c SET status='closed_no_answer',closed_at=p_at,lock_version=c.lock_version+1
    WHERE c.shop_id=p_shop AND c.id=p_change AND c.order_id=o.id AND c.status='requested'
      AND c.decided_at IS NULL AND c.created_at<=p_at AND o.status='confirmed' AND o.finished_at IS NULL
      AND public.owner_change_wait_deadline(p_shop,p_change)<=p_at;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.owner_tasks SET closed_at=p_at,wait_status='closed_no_answer'
    WHERE shop_id=p_shop AND change_request_id=p_change AND kind='change_request' AND closed_at IS NULL;
  INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
    VALUES(p_shop,'notice:'||p_change::text||':no_answer_closed',o.customer_id,o.consultation_id,o.id,
      'no_answer_closed','no_answer_closed:change:v1','사장님이 변경 마감까지 답하지 못해 변경 요청이 닫혔어요. 주문은 원래대로예요','deferred',p_at);
  RETURN true;
END
$close$;

CREATE FUNCTION public.decide_owner_change(p_shop uuid,p_change uuid,p_owner uuid,p_revision text,p_at timestamptz,
  p_decision text,p_delta integer,p_reason text,p_confirm text[],p_wait_due timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $decide$
DECLARE o public.orders%ROWTYPE; root public.orders%ROWTYPE; c public.change_requests%ROWTYPE;
  d public.order_details%ROWTYPE; deadline timestamptz; order_id_locked uuid;
  proposal jsonb; pickup timestamptz; zone text; day_new date; today date; cal public.business_calendars%ROWTYPE;
  day_row public.calendar_days%ROWTYPE; old_slot uuid; closed_day boolean; overbooking boolean;
  missing_closed boolean; missing_over boolean; size_id uuid; flavor_id uuid; design_id uuid; design_option_id uuid;
  priced_design uuid; catalog_option uuid; extras uuid[]; chosen uuid[]; count_extras integer; detail_id uuid;
  task_id uuid; ledger_id uuid; notice_body text;
BEGIN
  IF p_at IS NULL OR NOT isfinite(p_at) OR p_revision IS NULL OR p_decision IS NULL
    OR p_decision NOT IN ('accept','reject') OR (p_decision='accept')<>(p_delta IS NOT NULL)
    OR (p_delta IS NOT NULL AND p_delta NOT BETWEEN -10000000 AND 10000000)
    OR (p_reason IS NOT NULL AND (p_decision<>'reject' OR char_length(p_reason)>200))
    OR p_confirm IS NULL OR array_position(p_confirm,NULL) IS NOT NULL OR NOT p_confirm <@ ARRAY['closed_day','overbooking']::text[]
    OR p_wait_due IS NULL OR NOT isfinite(p_wait_due) OR p_wait_due<p_at THEN RETURN 'invalid_state'; END IF;
  SELECT time_zone INTO zone FROM public.shops WHERE id=p_shop AND owner_id=p_owner;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  order_id_locked := public.lock_owner_change(p_shop,p_change);
  IF order_id_locked IS NULL THEN RETURN 'not_found'; END IF;
  SELECT * INTO c FROM public.change_requests WHERE shop_id=p_shop AND id=p_change;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=order_id_locked;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=coalesce(o.remake_of_order_id,o.id);
  IF o.finished_at<=p_at-interval '30 days' OR root.finished_at<=p_at-interval '30 days' THEN RETURN 'not_found'; END IF;
  IF o.status='cancelled' OR c.status='closed_by_cancel' THEN RETURN 'order_cancelled'; END IF;
  IF c.status='closed_no_answer' THEN RETURN 'closed_no_answer'; END IF;
  IF c.status<>'requested' OR c.decided_at IS NOT NULL THEN RETURN 'already_decided'; END IF;
  IF o.status<>'confirmed' OR o.finished_at IS NOT NULL OR root.finished_at IS NOT NULL OR c.created_at>p_at
    OR greatest(o.requested_at,o.updated_at,root.updated_at)>p_at THEN RETURN 'invalid_state'; END IF;
  deadline := public.owner_change_wait_deadline(p_shop,p_change);
  IF deadline IS NULL THEN RETURN 'invalid_state'; END IF;
  IF deadline<=p_at THEN
    IF public.close_owner_change_no_answer(p_shop,p_change,p_at) THEN RETURN 'closed_now'; END IF;
    RETURN 'invalid_state';
  END IF;
  IF c.lock_version::text<>p_revision THEN RETURN 'version_conflict'; END IF;
  IF p_decision='reject' THEN
    UPDATE public.change_requests SET status='rejected',decided_at=p_at,reject_reason=p_reason,closed_at=p_at,lock_version=lock_version+1
      WHERE shop_id=p_shop AND id=p_change;
    notice_body := '사장님이 변경 요청을 받기 어렵다고 답했어요. 주문은 원래대로예요'||
      CASE WHEN btrim(coalesce(p_reason,''))<>'' THEN chr(10)||'사유: '||p_reason ELSE '' END;
  ELSE
    IF c.base_version<>o.version THEN RETURN 'invalid_state'; END IF;
    IF o.remake_of_order_id IS NOT NULL AND p_delta<>0 THEN RETURN 'remake_amount'; END IF;
    IF o.amount+p_delta NOT BETWEEN 0 AND 10000000 THEN RETURN 'amount_range'; END IF;
    -- TASK-118/119에서 이 분기만 차액 결제 전체 트랜잭션으로 교체한다.
    IF p_delta>0 THEN RETURN 'increase_not_ready'; END IF;
    SELECT * INTO d FROM public.order_details WHERE shop_id=p_shop AND order_id=o.id AND version=o.version;
    IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
    proposal := c.changes;
    IF jsonb_typeof(proposal)<>'object' OR proposal='{}'::jsonb
      OR proposal-ARRAY['size','flavor','design','extras','designNotes','lettering','colors','pickupAt','courierPickup']<>'{}'::jsonb
      THEN RETURN 'invalid_state'; END IF;
    pickup := coalesce(c.new_pickup_at,d.pickup_at);
    day_new := (pickup AT TIME ZONE zone)::date;
    today := (p_at AT TIME ZONE zone)::date;
    IF c.new_pickup_at IS NOT NULL AND (NOT isfinite(pickup) OR pickup<=p_at OR day_new NOT BETWEEN today AND today+59)
      THEN RETURN 'pickup_unavailable'; END IF;
    size_id := d.size_option_id; flavor_id := d.flavor_option_id; design_id := d.design_id; design_option_id := d.design_option_id;
    SELECT coalesce(array_agg(option_id),'{}'::uuid[]) INTO extras FROM public.order_detail_extras WHERE shop_id=p_shop AND order_detail_id=d.id;
    IF proposal ? 'size' THEN
      SELECT id INTO size_id FROM public.price_options WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND option_group='size' AND name=proposal->>'size';
      IF NOT FOUND THEN RETURN 'option_unavailable'; END IF;
    END IF;
    IF proposal ? 'flavor' THEN
      SELECT id INTO flavor_id FROM public.price_options WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND option_group='flavor' AND name=proposal->>'flavor';
      IF NOT FOUND THEN RETURN 'option_unavailable'; END IF;
    END IF;
    IF proposal ? 'design' THEN
      SELECT id,price_option_id INTO design_id,catalog_option FROM public.designs WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND name=proposal->>'design';
      SELECT id INTO design_option_id FROM public.price_options WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND option_group='design' AND name=proposal->>'design';
      IF (design_id IS NULL)=(design_option_id IS NULL) THEN RETURN 'option_unavailable'; END IF;
    END IF;
    IF proposal ? 'extras' THEN
      IF jsonb_typeof(proposal->'extras')<>'array' THEN RETURN 'option_unavailable'; END IF;
      SELECT coalesce(array_agg(DISTINCT p.id),'{}'::uuid[]),count(DISTINCT p.id) INTO extras,count_extras
        FROM jsonb_array_elements_text(proposal->'extras') n(name)
        JOIN public.price_options p ON p.shop_id=p_shop AND p.price_list_id=d.price_list_id AND p.option_group='extra' AND p.name=n.name;
      IF count_extras<>jsonb_array_length(proposal->'extras') THEN RETURN 'option_unavailable'; END IF;
    END IF;
    IF proposal ?| ARRAY['size','flavor','design','extras'] THEN
      SELECT price_option_id INTO catalog_option FROM public.designs WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND id=design_id;
      priced_design := coalesce(design_option_id,catalog_option);
      chosen := array_remove(ARRAY[size_id,flavor_id,priced_design]||extras,NULL);
      IF EXISTS(SELECT 1 FROM public.price_option_rules WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND rule_kind='exclude'
          AND option_a_id=ANY(chosen) AND option_b_id=ANY(chosen)) THEN RETURN 'option_unavailable'; END IF;
    END IF;
    IF day_new<>o.pickup_day THEN
      SELECT id INTO old_slot FROM public.slot_holds WHERE shop_id=p_shop AND order_id=o.id AND day=o.pickup_day AND status='fixed';
      IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
      SELECT * INTO cal FROM public.business_calendars WHERE shop_id=p_shop;
      IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
      SELECT * INTO day_row FROM public.calendar_days WHERE shop_id=p_shop AND day=day_new;
      closed_day := coalesce(day_row.closed,false) OR extract(isodow FROM day_new)::smallint=ANY(cal.closed_weekdays);
      overbooking := day_row.manually_closed_at IS NOT NULL
        OR p_at>=((day_new-cal.order_cutoff_days+cal.order_cutoff_time) AT TIME ZONE zone)
        OR (SELECT count(*)>=coalesce(day_row.capacity,cal.daily_capacity) OR coalesce(bool_or(overbooked),false)
            FROM public.slot_holds WHERE shop_id=p_shop AND day=day_new AND status IN ('held','fixed','done'));
      missing_closed := closed_day AND NOT 'closed_day'=ANY(p_confirm);
      missing_over := overbooking AND NOT 'overbooking'=ANY(p_confirm);
      IF missing_closed AND missing_over THEN RETURN 'confirm_both'; END IF;
      IF missing_closed THEN RETURN 'confirm_closed'; END IF;
      IF missing_over THEN RETURN 'confirm_over'; END IF;
      INSERT INTO public.calendar_days(shop_id,day) VALUES(p_shop,day_new) ON CONFLICT DO NOTHING;
      UPDATE public.slot_holds SET status='released',released_at=p_at,release_reason='date_changed' WHERE shop_id=p_shop AND id=old_slot;
      INSERT INTO public.slot_holds(shop_id,day,order_id,hold_key,status,overbooked,fixed_at,created_at)
        VALUES(p_shop,day_new,o.id,'hold:'||o.id::text||':'||p_change::text,'fixed',closed_day OR overbooking,p_at,p_at);
    END IF;
    INSERT INTO public.order_details(shop_id,order_id,version,source,change_request_id,quote_id,price_list_id,pickup_at,courier_pickup,
      size_option_id,flavor_option_id,design_option_id,design_id,design_notes,lettering,colors,allergy_consent,allergy_consent_version,
      allergy_consent_at,allergy_answer,excluded_ingredients,customer_name,customer_phone,amount,created_at)
      VALUES(p_shop,o.id,o.version+1,'change_request',p_change,d.quote_id,d.price_list_id,pickup,
        coalesce((proposal->>'courierPickup')::boolean,d.courier_pickup),size_id,flavor_id,design_option_id,design_id,
        coalesce(proposal->>'designNotes',d.design_notes),coalesce(proposal->>'lettering',d.lettering),coalesce(proposal->>'colors',d.colors),
        d.allergy_consent,d.allergy_consent_version,d.allergy_consent_at,d.allergy_answer,d.excluded_ingredients,d.customer_name,d.customer_phone,o.amount+p_delta,p_at)
      RETURNING id INTO detail_id;
    INSERT INTO public.order_detail_extras(shop_id,order_detail_id,price_list_id,option_id)
      SELECT p_shop,detail_id,d.price_list_id,x FROM unnest(extras) x;
    UPDATE public.change_requests SET status='applied',amount_delta=p_delta,decided_at=p_at,applied_at=p_at,
      applied_version=o.version+1,lock_version=lock_version+1 WHERE shop_id=p_shop AND id=p_change;
    UPDATE public.orders SET version=o.version+1,amount=o.amount+p_delta,pickup_at=pickup,pickup_day=day_new,
      updated_at=p_at,lock_version=lock_version+1 WHERE shop_id=p_shop AND id=o.id;
    UPDATE public.productions SET changed_after_start=true WHERE shop_id=p_shop AND order_id=o.id
      AND (custom_material_ordered_at IS NOT NULL OR production_started_at IS NOT NULL);
    IF p_delta<0 THEN
      INSERT INTO public.owner_tasks(shop_id,event_key,order_id,change_request_id,kind,wait_status,wait_due_at,opened_at,detail)
        VALUES(p_shop,'task:refund_decision:change_reduced:'||p_change::text,o.id,p_change,'refund_decision','waiting',p_wait_due,p_at,
          jsonb_build_object('cause','change_reduced')) RETURNING id INTO task_id;
      INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
        VALUES(p_shop,'alert:new_task:'||task_id::text,task_id,'new_task',p_at,p_at);
    END IF;
    IF EXISTS(SELECT 1 FROM public.ledger_links WHERE shop_id=p_shop AND status<>'unlinked') THEN
      INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,root.id) ON CONFLICT(order_id) DO NOTHING;
      SELECT id INTO STRICT ledger_id FROM public.ledger_rows WHERE shop_id=p_shop AND order_id=root.id;
      INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
        VALUES(p_shop,ledger_id,'ledger:'||p_change::text||CASE WHEN o.remake_of_order_id IS NULL THEN ':changed' ELSE ':remake:changed' END,
          CASE WHEN o.remake_of_order_id IS NULL THEN 'changed' ELSE 'remake' END,p_at,p_at);
    END IF;
    notice_body := '변경 요청이 반영됐어요. 주문번호 '||o.order_no||', 주문 금액 '||(o.amount+p_delta)::text||'원'||
      CASE WHEN c.new_pickup_at IS NOT NULL THEN chr(10)||'새 픽업 일시: '||to_char(pickup AT TIME ZONE zone,'YYYY-MM-DD HH24:MI') ELSE '' END||
      CASE WHEN p_delta<0 THEN chr(10)||'차액 환불을 사장님이 확인해요' ELSE '' END;
  END IF;
  UPDATE public.owner_tasks SET closed_at=p_at,wait_status='answered' WHERE shop_id=p_shop AND change_request_id=p_change
    AND kind='change_request' AND closed_at IS NULL;
  INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
    VALUES(p_shop,'notice:'||p_change::text||':change_result',o.customer_id,o.consultation_id,o.id,'change_result',
      'change_result:'||CASE WHEN p_decision='accept' THEN 'applied' ELSE 'rejected' END||':v1',notice_body,'deferred',p_at);
  RETURN 'done';
END
$decide$;

-- 다른 미결정 감소분은 현재 환불의 가용 금액에서 제외한다.
CREATE FUNCTION public.pending_change_refund_amount(p_shop uuid,p_order uuid,p_except uuid)
RETURNS bigint LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $pending$
  SELECT coalesce(sum(-c.amount_delta),0) FROM public.change_requests c
  WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.status='applied' AND c.amount_delta<0
    AND c.id IS DISTINCT FROM p_except
    AND NOT EXISTS(SELECT 1 FROM public.refunds f WHERE f.shop_id=p_shop AND f.change_request_id=c.id)
$pending$;

CREATE OR REPLACE FUNCTION public.decide_order_refund(p_shop uuid,p_requested uuid,p_root uuid,p_task uuid,p_payment uuid,p_change uuid,
  p_cause text,p_decision text,p_amount integer,p_calculated integer,p_basis jsonb,p_reason text,
  p_revision integer,p_counted integer,p_at timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $decide_refund$
DECLARE
  o public.orders%ROWTYPE; root public.orders%ROWTYPE; t public.owner_tasks%ROWTYPE;
  p public.payment_requests%ROWTYPE; received bigint; decided bigint; available bigint; counted integer; confirmed bigint;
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
  available := greatest(0,received-decided-public.pending_change_refund_amount(p_shop,p_root,p_change));
  IF received>100000000 OR decided>received OR p_amount>available THEN RETURN NULL; END IF;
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
        OR p_calculated<>least(p_counted-greatest(counted,confirmed),available) THEN RETURN NULL; END IF;
    ELSIF counted<>0 THEN RETURN NULL;
    END IF;
  END IF;
  IF p_change IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.change_requests c
    WHERE c.shop_id=p_shop AND c.id=p_change AND c.order_id=p_root AND c.status='applied'
      AND c.amount_delta<0 AND p_calculated=least(-c.amount_delta,available)) THEN RETURN NULL; END IF;
  IF p_decision='full' AND p_amount<>(CASE WHEN p_cause IN ('paid_after_cancel','over_received') THEN p_calculated ELSE available END)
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

DO $acl$
DECLARE fn text; denied name;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.orders_zero_change_check()',
    'public.lock_owner_change(uuid,uuid)',
    'public.owner_change_wait_deadline(uuid,uuid)',
    'public.close_owner_change_no_answer(uuid,uuid,timestamptz)',
    'public.decide_owner_change(uuid,uuid,uuid,text,timestamptz,text,integer,text,text[],timestamptz)',
    'public.pending_change_refund_amount(uuid,uuid,uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',fn);
    FOR denied IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge','siljang_runtime') LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',fn,denied);
      IF has_function_privilege(denied,fn,'EXECUTE') THEN RAISE EXCEPTION '0082: 제한 함수의 공개 역할 실행 권한 상속'; END IF;
    END LOOP;
  END LOOP;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.owner_change_wait_deadline(uuid,uuid),
      public.close_owner_change_no_answer(uuid,uuid,timestamptz),
      public.decide_owner_change(uuid,uuid,uuid,text,timestamptz,text,integer,text,text[],timestamptz),
      public.pending_change_refund_amount(uuid,uuid,uuid) TO siljang_runtime;
  END IF;
END
$acl$;
