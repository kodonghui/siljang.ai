-- TASK-118/119/120: 수락·차액 발급·반영은 동일한 주문/버전 판정과 저장 경로를 사용한다.
-- 기존 주문의 가격표 버전은 바뀌지 않는다. 차액 확인 때 현재 가격/휴무/정원은 다시 판정하지 않는다.
CREATE FUNCTION public.accept_or_apply_owner_change_locked(p_shop uuid,p_change uuid,p_at timestamptz,
  p_delta integer,p_confirm text[],p_wait_due timestamptz,p_payment uuid)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $apply$
DECLARE o public.orders%ROWTYPE; root public.orders%ROWTYPE; c public.change_requests%ROWTYPE;
  d public.order_details%ROWTYPE; deadline timestamptz; account public.payment_accounts%ROWTYPE; payment_id uuid; new_slot uuid;
  proposal jsonb; pickup timestamptz; zone text; day_new date; today date; cal public.business_calendars%ROWTYPE;
  day_row public.calendar_days%ROWTYPE; old_slot uuid; closed_day boolean; overbooking boolean;
  missing_closed boolean; missing_over boolean; size_id uuid; flavor_id uuid; design_id uuid; design_option_id uuid;
  priced_design uuid; catalog_option uuid; extras uuid[]; chosen uuid[]; count_extras integer; detail_id uuid;
  task_id uuid; ledger_id uuid; notice_body text;
BEGIN
  SELECT * INTO c FROM public.change_requests WHERE shop_id=p_shop AND id=p_change;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=c.order_id;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=coalesce(o.remake_of_order_id,o.id);
  SELECT time_zone INTO zone FROM public.shops WHERE id=p_shop;
  IF o.id IS NULL OR root.id IS NULL OR o.status<>'confirmed' OR o.finished_at IS NOT NULL
    OR root.finished_at IS NOT NULL OR o.personal_data_purged_at IS NOT NULL
    OR c.base_version<>o.version THEN RETURN 'invalid_state'; END IF;
  IF p_payment IS NULL THEN
    IF c.status<>'requested' OR c.decided_at IS NOT NULL OR EXISTS (
      SELECT 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=root.id
        AND status IN ('open','claimed','mismatch')) THEN RETURN 'invalid_state'; END IF;
  ELSIF c.status<>'awaiting_difference' OR c.amount_delta IS DISTINCT FROM p_delta OR p_delta<=0
    OR NOT EXISTS(SELECT 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=o.id
      AND id=p_payment AND kind='difference' AND change_request_id=p_change AND amount=p_delta
      AND status IN ('open','claimed','mismatch')) THEN RETURN 'invalid_state'; END IF;
  IF o.remake_of_order_id IS NOT NULL AND p_delta<>0 THEN RETURN 'remake_amount'; END IF;
  IF o.amount+p_delta NOT BETWEEN 0 AND 10000000 THEN RETURN 'amount_range'; END IF;
  SELECT * INTO d FROM public.order_details WHERE shop_id=p_shop AND order_id=o.id AND version=o.version;
  IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
  proposal := c.changes;
  IF jsonb_typeof(proposal)<>'object' OR proposal='{}'::jsonb
    OR proposal-ARRAY['size','flavor','design','extras','designNotes','lettering','colors','pickupAt','courierPickup']<>'{}'::jsonb
    THEN RETURN 'invalid_state'; END IF;
  pickup := coalesce(c.new_pickup_at,d.pickup_at);
  day_new := (pickup AT TIME ZONE zone)::date;
  today := (p_at AT TIME ZONE zone)::date;
  IF p_payment IS NOT NULL AND (NOT isfinite(pickup) OR pickup<=p_at) THEN RETURN 'invalid_state'; END IF;
  IF p_payment IS NULL AND c.new_pickup_at IS NOT NULL AND (NOT isfinite(pickup) OR pickup<=p_at OR day_new NOT BETWEEN today AND today+59)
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
  IF p_payment IS NULL AND proposal ?| ARRAY['size','flavor','design','extras'] THEN
    SELECT price_option_id INTO catalog_option FROM public.designs WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND id=design_id;
    priced_design := coalesce(design_option_id,catalog_option);
    chosen := array_remove(ARRAY[size_id,flavor_id,priced_design]||extras,NULL);
    IF EXISTS(SELECT 1 FROM public.price_option_rules WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND rule_kind='exclude'
        AND option_a_id=ANY(chosen) AND option_b_id=ANY(chosen)) THEN RETURN 'option_unavailable'; END IF;
  END IF;
  IF day_new<>o.pickup_day THEN
    SELECT id INTO old_slot FROM public.slot_holds WHERE shop_id=p_shop AND order_id=o.id AND day=o.pickup_day AND status='fixed';
    IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
    IF p_payment IS NOT NULL THEN
      SELECT id INTO new_slot FROM public.slot_holds WHERE shop_id=p_shop AND order_id=o.id AND day=day_new
        AND payment_request_id=p_payment AND hold_key='hold:'||o.id::text||':'||p_change::text AND status='held';
      IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
    ELSE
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
    END IF;
  END IF;
  IF p_payment IS NOT NULL AND (
    NOT EXISTS(SELECT 1 FROM public.slot_holds WHERE shop_id=p_shop AND order_id=o.id AND day=o.pickup_day AND status='fixed')
    OR (SELECT count(*) FROM public.slot_holds WHERE shop_id=p_shop AND order_id=o.id AND status IN ('held','fixed'))
      <>CASE WHEN day_new=o.pickup_day THEN 1 ELSE 2 END
  ) THEN RETURN 'invalid_state'; END IF;
  -- 금액 증가 수락: 현재 계좌를 고정하고 변경·결제·자리·안내만 남긴다.
  IF p_delta>0 AND p_payment IS NULL THEN
    IF NOT EXISTS(SELECT 1 FROM public.slot_holds WHERE shop_id=p_shop AND order_id=o.id AND day=o.pickup_day AND status='fixed')
      OR (SELECT count(*) FROM public.slot_holds WHERE shop_id=p_shop AND order_id=o.id AND status IN ('held','fixed'))<>1
      THEN RETURN 'invalid_state'; END IF;
    deadline := public.owner_change_wait_deadline(p_shop,p_change);
    IF deadline IS NULL OR deadline<=p_at THEN RETURN 'invalid_state'; END IF;
    PERFORM 1 FROM public.shops WHERE id=p_shop FOR SHARE;
    SELECT * INTO account FROM public.payment_accounts WHERE shop_id=p_shop AND retired_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RETURN 'not_found'; END IF;
    INSERT INTO public.payment_requests(shop_id,order_id,kind,change_request_id,event_key,amount,needs_amount_confirm,
      payment_account_id,card_payment_url,issued_at,due_at,due_cap_at)
    VALUES(p_shop,o.id,'difference',p_change,'pay:'||p_change::text||':difference',p_delta,true,
      account.id,account.card_payment_url,p_at,deadline,deadline) RETURNING id INTO payment_id;
    UPDATE public.change_requests SET status='awaiting_difference',amount_delta=p_delta,decided_at=p_at,lock_version=lock_version+1
      WHERE shop_id=p_shop AND id=p_change;
    IF day_new<>o.pickup_day THEN
      INSERT INTO public.calendar_days(shop_id,day) VALUES(p_shop,day_new) ON CONFLICT DO NOTHING;
      INSERT INTO public.slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status,overbooked,created_at)
        VALUES(p_shop,day_new,o.id,payment_id,'hold:'||o.id::text||':'||p_change::text,'held',closed_day OR overbooking,p_at);
    END IF;
    UPDATE public.owner_tasks SET closed_at=p_at,wait_status='answered' WHERE shop_id=p_shop AND change_request_id=p_change
      AND kind='change_request' AND closed_at IS NULL;
    INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
      VALUES(p_shop,'notice:'||payment_id::text||':payment_request',o.customer_id,o.consultation_id,o.id,'payment_request',
        'payment_request:v1','결제 안내를 확인해 주세요','deferred',p_at);
    RETURN 'done';
  END IF;
  -- 반영: 사장님이 확보한 새 날짜 자리만 확정한다. 옛 자리를 먼저 풀어 UNIQUE를 지킨다.
  IF day_new<>o.pickup_day THEN
    INSERT INTO public.calendar_days(shop_id,day) VALUES(p_shop,day_new) ON CONFLICT DO NOTHING;
    UPDATE public.slot_holds SET status='released',released_at=p_at,release_reason='date_changed' WHERE shop_id=p_shop AND id=old_slot;
    IF p_payment IS NOT NULL THEN
      UPDATE public.slot_holds SET status='fixed',fixed_at=p_at WHERE shop_id=p_shop AND id=new_slot;
    ELSE
      INSERT INTO public.slot_holds(shop_id,day,order_id,hold_key,status,overbooked,fixed_at,created_at)
        VALUES(p_shop,day_new,o.id,'hold:'||o.id::text||':'||p_change::text,'fixed',closed_day OR overbooking,p_at,p_at);
    END IF;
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
  UPDATE public.change_requests SET status='applied',amount_delta=p_delta,decided_at=coalesce(c.decided_at,p_at),applied_at=p_at,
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
  UPDATE public.owner_tasks SET closed_at=p_at,wait_status='answered' WHERE shop_id=p_shop AND change_request_id=p_change
    AND kind='change_request' AND closed_at IS NULL;
  INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
    VALUES(p_shop,'notice:'||p_change::text||':change_result',o.customer_id,o.consultation_id,o.id,'change_result',
      'change_result:applied:v1',notice_body,'deferred',p_at);
  RETURN 'done';
END
$apply$;

CREATE OR REPLACE FUNCTION public.decide_owner_change(p_shop uuid,p_change uuid,p_owner uuid,p_revision text,p_at timestamptz,
  p_decision text,p_delta integer,p_reason text,p_confirm text[],p_wait_due timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $decide$
DECLARE o public.orders%ROWTYPE; root public.orders%ROWTYPE; c public.change_requests%ROWTYPE;
  deadline timestamptz; order_id_locked uuid; zone text; notice_body text;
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
    RETURN public.accept_or_apply_owner_change_locked(p_shop,p_change,p_at,p_delta,p_confirm,p_wait_due,NULL);
  END IF;
  UPDATE public.owner_tasks SET closed_at=p_at,wait_status='answered' WHERE shop_id=p_shop AND change_request_id=p_change
    AND kind='change_request' AND closed_at IS NULL;
  INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
    VALUES(p_shop,'notice:'||p_change::text||':change_result',o.customer_id,o.consultation_id,o.id,'change_result',
      'change_result:'||CASE WHEN p_decision='accept' THEN 'applied' ELSE 'rejected' END||':v1',notice_body,'deferred',p_at);
  RETURN 'done';
END
$decide$;


-- 조회는 잠금 없이 시작하되, 0082와 같은 손님/상담/주문/결제/날짜 순으로 다시 검증한다.
CREATE FUNCTION public.lock_difference_change(p_shop uuid,p_request uuid)
RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $lock$
DECLARE change_id uuid; order_id_locked uuid;
BEGIN
  SELECT change_request_id INTO change_id FROM public.payment_requests
    WHERE shop_id=p_shop AND id=p_request AND kind='difference';
  IF change_id IS NULL THEN RETURN NULL; END IF;
  order_id_locked := public.lock_owner_change(p_shop,change_id);
  IF order_id_locked IS NULL OR NOT EXISTS(
    SELECT 1 FROM public.payment_requests p JOIN public.change_requests c
      ON c.shop_id=p_shop AND c.id=p.change_request_id AND c.order_id=p.order_id
    WHERE p.shop_id=p_shop AND p.id=p_request AND p.order_id=order_id_locked AND p.kind='difference'
      AND c.id=change_id AND c.status='awaiting_difference' AND c.amount_delta=p.amount AND c.decided_at IS NOT NULL
  ) THEN RETURN NULL; END IF;
  RETURN change_id;
END
$lock$;

-- 닫힘·대조가 끝난 해당 안내와 할 일의 미발송 글만 폐기한다.
CREATE FUNCTION public.drop_difference_notices(p_shop uuid,p_request uuid,p_order uuid)
RETURNS void LANGUAGE sql SET search_path=pg_catalog,pg_temp AS $drop$
  UPDATE public.notifications n SET status='dropped',next_attempt_at=NULL,reply_claim_id=NULL,reply_claim_until=NULL
  WHERE n.shop_id=p_shop AND n.order_id=p_order AND n.sent_at IS NULL AND n.status IN ('pending','retrying','deferred')
    AND (n.event_key='notice:'||p_request::text||':payment_request'
      OR (n.event_key='notice:'||p_request::text||':payment_mismatch' AND EXISTS (
        SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.id=p_request AND p.status<>'mismatch'))
      OR (n.kind='delay_notice' AND EXISTS (
        SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.payment_request_id=p_request
          AND t.kind IN ('payment_claim','payment_mismatch') AND t.closed_at IS NOT NULL
          AND n.event_key='notice:'||t.id::text||':delay_notice')))
$drop$;

-- 세 끝(기한, 손님 거절, 맞추는 중 닫기)은 같은 저장 경로로 들어간다.
-- 이미 받은 금액은 없애지 않고 호출자가 해당 환불 할 일을 같은 트랜잭션에서 남긴다.
CREATE FUNCTION public.close_difference_locked(p_shop uuid,p_request uuid,p_change uuid,p_at timestamptz,p_mode text)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $close$
DECLARE p public.payment_requests%ROWTYPE; c public.change_requests%ROWTYPE; o public.orders%ROWTYPE;
BEGIN
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND id=p_request AND kind='difference' AND change_request_id=p_change;
  SELECT * INTO c FROM public.change_requests WHERE shop_id=p_shop AND id=p_change AND order_id=p.order_id AND status='awaiting_difference';
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p.order_id AND personal_data_purged_at IS NULL;
  IF p.id IS NULL OR c.id IS NULL OR o.id IS NULL OR o.status='cancelled'
    OR p_at IS NULL OR NOT isfinite(p_at) OR greatest(p.issued_at,p.claimed_at,p.mismatch_at,p.arrived_at,c.decided_at)>p_at
    OR NOT (CASE p_mode
      WHEN 'expiry' THEN (p.status='open' AND p.due_at<=p_at) OR (p.status='claimed' AND p.due_cap_at<=p_at)
      WHEN 'decline' THEN p.status='open' AND p.needs_amount_confirm AND p.amount_confirmed_at IS NULL
        AND p.amount_declined_at IS NULL AND p.arrived_amount IS NULL AND p.due_cap_at>p_at
      WHEN 'close_change' THEN p.status='mismatch'
      ELSE false END) THEN RETURN false; END IF;
  UPDATE public.payment_requests SET status=CASE WHEN p_mode='expiry' THEN 'expired' ELSE 'closed' END,
    expired_at=CASE WHEN p_mode='expiry' THEN p_at ELSE expired_at END,
    closed_at=CASE WHEN p_mode='expiry' THEN NULL ELSE p_at END,
    close_reason=CASE WHEN p_mode='expiry' THEN NULL ELSE 'change_closed' END,
    amount_declined_at=CASE WHEN p_mode='decline' THEN p_at ELSE amount_declined_at END,
    version=version+1 WHERE shop_id=p_shop AND id=p_request;
  UPDATE public.slot_holds SET status='released',released_at=p_at,release_reason='change_closed'
    WHERE shop_id=p_shop AND order_id=o.id AND payment_request_id=p_request
      AND hold_key='hold:'||o.id::text||':'||p_change::text AND status='held';
  UPDATE public.change_requests SET status='closed_no_difference',closed_at=p_at,lock_version=lock_version+1
    WHERE shop_id=p_shop AND id=p_change;
  UPDATE public.owner_tasks SET closed_at=p_at,
    wait_status=CASE WHEN p_mode='expiry' AND kind='payment_claim' THEN 'closed_no_answer' ELSE 'answered' END
    WHERE shop_id=p_shop AND payment_request_id=p_request AND (order_id=o.id OR order_id IS NULL)
      AND kind IN ('payment_claim','payment_mismatch') AND closed_at IS NULL;
  PERFORM public.drop_difference_notices(p_shop,p_request,o.id);
  INSERT INTO public.owner_alerts(shop_id,event_key,kind,next_attempt_at,created_at)
    VALUES(p_shop,'alert:change_not_applied:'||p_change::text,'change_not_applied',p_at,p_at);
  -- 손님이 직접 거절한 때는 카드 응답 자체가 한 번의 안내이다.
  IF p_mode<>'decline' THEN
    INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
      VALUES(p_shop,'notice:'||p_change::text||':change_not_applied',o.customer_id,o.consultation_id,o.id,'change_not_applied',
        'change_not_applied:v1','변경 요청이 반영되지 않았어요. 주문은 원래대로예요','deferred',p_at);
  END IF;
  RETURN true;
END
$close$;

-- 정기 작업은 후보를 잠그지 않고 고르고, 여기서 잠금 아래 상태·기한을 다시 본다.
CREATE FUNCTION public.expire_difference_payment(p_shop uuid,p_request uuid,p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $expiry$
DECLARE change_id uuid;
BEGIN
  IF p_at IS NULL OR NOT isfinite(p_at) THEN RETURN false; END IF;
  change_id := public.lock_difference_change(p_shop,p_request);
  IF change_id IS NULL THEN RETURN false; END IF;
  RETURN public.close_difference_locked(p_shop,p_request,change_id,p_at,'expiry');
END
$expiry$;

-- API-071에서 검증된 카드만 손님 거절로 닫을 수 있다. 카드 결과는 같은 트랜잭션에서 남긴다.
CREATE FUNCTION public.decline_difference_payment(p_shop uuid,p_request uuid,p_card uuid,p_customer uuid,p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $decline$
DECLARE change_id uuid;
BEGIN
  IF p_at IS NULL OR NOT isfinite(p_at) THEN RETURN false; END IF;
  change_id := public.lock_difference_change(p_shop,p_request);
  IF change_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.payment_requests p JOIN public.orders o ON o.shop_id=p_shop AND o.id=p.order_id
    JOIN public.confirm_cards k ON k.shop_id=p_shop AND k.id=p.amount_card_id AND k.order_id=o.id
      AND k.customer_id=o.customer_id AND k.consultation_id=o.consultation_id
    WHERE p.shop_id=p_shop AND p.id=p_request AND k.id=p_card AND o.customer_id=p_customer
      AND k.kind='amount_confirm' AND k.used_at IS NULL AND k.order_version=o.version
      AND k.created_at<=p_at AND k.expires_at>p_at AND o.status='confirmed'
  ) THEN RETURN false; END IF;
  RETURN public.close_difference_locked(p_shop,p_request,change_id,p_at,'decline');
END
$decline$;

-- API-059: 상태/금액/버전과 날짜 확보를 같은 잠금에서 검사한다.
-- 값에 맞는 결제만 새 버전과 같은 트랜잭션으로 저장한다. 원래 주문의 확정 결제 ID는 유지한다.
CREATE FUNCTION public.reconcile_difference_payment(p_shop uuid,p_order uuid,p_request uuid,p_revision integer,
  p_at timestamptz,p_mode text,p_amount integer,p_resolution text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $reconcile$
DECLARE p public.payment_requests%ROWTYPE; c public.change_requests%ROWTYPE; o public.orders%ROWTYPE;
  change_id uuid; payment_id uuid; due_hours integer; applied text;
BEGIN
  IF p_at IS NULL OR NOT isfinite(p_at) OR p_revision IS NULL OR p_mode IS NULL
    OR p_mode NOT IN ('received','not_received','mismatch','resolved','close_change')
    OR (p_mode='mismatch')<>(p_amount IS NOT NULL) OR (p_mode='resolved')<>(p_resolution IS NOT NULL)
    OR (p_resolution IS NOT NULL AND p_resolution NOT IN ('shortfall_paid','excess_returned'))
    THEN RETURN jsonb_build_object('outcome','invalid_state'); END IF;
  change_id := public.lock_difference_change(p_shop,p_request);
  IF change_id IS NULL THEN RETURN jsonb_build_object('outcome','invalid_state'); END IF;
  SELECT * INTO STRICT c FROM public.change_requests WHERE shop_id=p_shop AND id=change_id;
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND id=p_request AND order_id=p_order;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order;
  IF p.id IS NULL OR o.id IS NULL OR o.status='cancelled' OR p.expired_at IS NOT NULL
    OR greatest(p.issued_at,p.claimed_at,p.claim_rejected_at,p.mismatch_at,p.arrived_at,c.decided_at)>p_at
    OR p.amount_declined_at IS NOT NULL THEN RETURN jsonb_build_object('outcome','invalid_state'); END IF;
  IF p.version<>p_revision THEN RETURN jsonb_build_object('outcome','version_conflict'); END IF;
  IF p_mode='close_change' THEN
    IF NOT public.close_difference_locked(p_shop,p_request,change_id,p_at,'close_change') THEN
      RETURN jsonb_build_object('outcome','invalid_state'); END IF;
  ELSIF p_mode='not_received' THEN
    IF p.status<>'claimed' THEN RETURN jsonb_build_object('outcome','invalid_state'); END IF;
    UPDATE public.payment_requests SET status='open',claim_rejected_at=p_at,version=version+1
      WHERE shop_id=p_shop AND id=p_request;
    UPDATE public.owner_tasks SET closed_at=p_at,wait_status='answered',detail=coalesce(detail,'{}'::jsonb)||jsonb_build_object('result','not_received')
      WHERE shop_id=p_shop AND payment_request_id=p_request AND kind='payment_claim'
        AND (order_id=p_order OR order_id IS NULL) AND closed_at IS NULL;
    IF p.due_at<=p_at AND NOT public.close_difference_locked(p_shop,p_request,change_id,p_at,'expiry') THEN
      RAISE EXCEPTION 'difference expiry rejected after claim rejection';
    END IF;
    -- 기한 전 미입금은 결제 안내를 다시 표시할 수 있게 둔다.
  ELSIF p_mode='mismatch' THEN
    IF p.status NOT IN ('open','claimed') OR p.arrived_amount IS NOT NULL OR p_amount<=0
      OR p_amount>p.amount*10 OR p_amount=p.amount THEN RETURN jsonb_build_object('outcome','invalid_state'); END IF;
    UPDATE public.payment_requests SET status='mismatch',mismatch_amount=p_amount,mismatch_at=p_at,
      arrived_amount=p_amount,arrived_at=p_at,version=version+1 WHERE shop_id=p_shop AND id=p_request;
    UPDATE public.owner_tasks SET closed_at=p_at,wait_status='answered' WHERE shop_id=p_shop AND payment_request_id=p_request
      AND kind='payment_claim' AND (order_id=p_order OR order_id IS NULL) AND closed_at IS NULL;
    PERFORM public.drop_difference_notices(p_shop,p_request,p_order);
  ELSE
    IF NOT (CASE p_mode WHEN 'received' THEN p.status IN ('open','claimed') AND p.arrived_amount IS NULL
      WHEN 'resolved' THEN p.status='mismatch' AND p.arrived_amount=p.mismatch_amount
        AND ((p_resolution='shortfall_paid' AND p.arrived_amount<p.amount)
          OR (p_resolution='excess_returned' AND p.arrived_amount>p.amount))
      ELSE false END) THEN RETURN jsonb_build_object('outcome','invalid_state'); END IF;
    SELECT payment_due_hours INTO due_hours FROM public.operating_rules WHERE shop_id=p_shop AND id=o.operating_rules_id;
    IF due_hours IS NULL THEN RETURN jsonb_build_object('outcome','invalid_state'); END IF;
    -- 여기까지는 쓰기 없음. 이미 확보한 자리/기존 가격표/본 버전을 사용하며 지나간 픽업은 반영하지 않는다.
    applied := public.accept_or_apply_owner_change_locked(p_shop,change_id,p_at,p.amount,ARRAY[]::text[],p_at,p_request);
    IF applied<>'done' THEN RETURN jsonb_build_object('outcome','invalid_state'); END IF;
    UPDATE public.payment_requests SET status='paid',paid_at=p_at,arrived_amount=greatest(p.amount,p.arrived_amount),
      arrived_at=p_at,version=version+1,
      amount_confirmed_at=coalesce(p.amount_confirmed_at,p_at),delivered_at=coalesce(p.delivered_at,p_at),
      due_at=CASE WHEN p.amount_confirmed_at IS NULL THEN least(p.due_cap_at,p_at+make_interval(hours=>due_hours)) ELSE p.due_at END
      WHERE shop_id=p_shop AND id=p_request;
    INSERT INTO public.payments(shop_id,order_id,payment_request_id,amount,resolution,confirmed_at)
      VALUES(p_shop,p_order,p_request,p.amount,coalesce(p_resolution,'exact'),p_at) RETURNING id INTO payment_id;
    UPDATE public.owner_tasks SET closed_at=p_at,wait_status='answered' WHERE shop_id=p_shop AND payment_request_id=p_request
      AND kind IN ('payment_claim','payment_mismatch') AND (order_id=p_order OR order_id IS NULL) AND closed_at IS NULL;
    PERFORM public.drop_difference_notices(p_shop,p_request,p_order);
  END IF;
  RETURN jsonb_build_object('outcome','done','paymentId',payment_id);
END
$reconcile$;

DO $acl$
DECLARE fn text; denied name;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.accept_or_apply_owner_change_locked(uuid,uuid,timestamptz,integer,text[],timestamptz,uuid)',
    'public.lock_difference_change(uuid,uuid)',
    'public.drop_difference_notices(uuid,uuid,uuid)',
    'public.close_difference_locked(uuid,uuid,uuid,timestamptz,text)',
    'public.expire_difference_payment(uuid,uuid,timestamptz)',
    'public.decline_difference_payment(uuid,uuid,uuid,uuid,timestamptz)',
    'public.reconcile_difference_payment(uuid,uuid,uuid,integer,timestamptz,text,integer,text)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',fn);
    FOR denied IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge','siljang_runtime') LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',fn,denied);
      IF has_function_privilege(denied,fn,'EXECUTE') THEN RAISE EXCEPTION '0083: 제한 함수의 공개 역할 실행 권한 상속'; END IF;
    END LOOP;
  END LOOP;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.expire_difference_payment(uuid,uuid,timestamptz),
      public.decline_difference_payment(uuid,uuid,uuid,uuid,timestamptz),
      public.reconcile_difference_payment(uuid,uuid,uuid,integer,timestamptz,text,integer,text) TO siljang_runtime;
  END IF;
END
$acl$;
