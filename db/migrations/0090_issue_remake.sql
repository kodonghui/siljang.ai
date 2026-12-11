-- 재제작 제한 함수가 호출하는 기존 트리거는 스키마를 명시한다.
CREATE OR REPLACE FUNCTION public.orders_remake_root_check() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $remake_root$
BEGIN
  IF NEW.remake_of_order_id IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.orders o WHERE o.id = NEW.remake_of_order_id AND o.shop_id = NEW.shop_id AND o.remake_of_order_id IS NOT NULL) THEN
    RAISE EXCEPTION 'orders_remake_root: 재제작 주문(%)을 가리키는 재제작은 돈을 낸 원래 주문에 이어야 함', NEW.remake_of_order_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$remake_root$;

CREATE OR REPLACE FUNCTION public.orders_remake_finish_check() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $remake_finish$
BEGIN
  IF EXISTS (SELECT 1 FROM public.orders o JOIN public.orders r ON r.remake_of_order_id = o.id
              WHERE o.id IN (NEW.id, NEW.remake_of_order_id) AND o.finished_at IS NOT NULL AND r.finished_at IS NULL) THEN
    RAISE EXCEPTION 'orders_remake_finish: 끝나지 않은 재제작 주문이 있는 원래 주문(%)은 끝나지 않음', coalesce(NEW.remake_of_order_id, NEW.id)
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$remake_finish$;

-- TASK-142 / SPEC-060. 보상 결정과 같은 잠금 안에서 재제작 주문과 확정 자리를 만든다.
CREATE FUNCTION public.decide_owner_issue_remake(p_shop uuid,p_owner uuid,p_report uuid,p_revision text,p_kind text,
  p_pickup timestamptz,p_confirm text[],p_order_no text,p_at timestamptz)
RETURNS TABLE(outcome text,remake_id uuid,pickup_day text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $remake$
DECLARE
  target record;
  source public.orders%ROWTYPE;
  original public.orders%ROWTYPE;
  detail public.order_details%ROWTYPE;
  cal public.business_calendars%ROWTYPE;
  day_row public.calendar_days%ROWTYPE;
  zone text;
  day_for_pickup date;
  closed_day boolean;
  overbooking boolean;
  confirm_closed boolean;
  confirm_overbooking boolean;
  new_order uuid;
  new_detail uuid;
  ledger_id uuid;
BEGIN
  SELECT * INTO STRICT target FROM public.lock_issue_compensation(p_shop,p_owner,p_report,p_revision);
  IF target.outcome<>'done' THEN RETURN QUERY SELECT target.outcome,NULL::uuid,NULL::text; RETURN; END IF;
  IF p_at IS NULL OR NOT isfinite(p_at) OR p_at<target.reported_at
    OR p_kind IS NULL OR p_kind NOT IN ('spoiled','foreign_matter','other')
    OR p_order_no IS NULL OR p_order_no!~'^[A-Z0-9]{8}$' OR p_confirm IS NULL
    OR array_position(p_confirm,NULL) IS NOT NULL OR NOT p_confirm <@ ARRAY['closed_day','overbooking']::text[] THEN
    RETURN QUERY SELECT 'invalid_state',NULL::uuid,NULL::text; RETURN;
  END IF;
  IF p_pickup IS NULL OR NOT isfinite(p_pickup) OR p_pickup<=p_at OR p_pickup>p_at+interval '1440 hours' THEN
    RETURN QUERY SELECT 'outside_window',NULL::uuid,NULL::text; RETURN;
  END IF;

  SELECT time_zone INTO STRICT zone FROM public.shops WHERE id=p_shop AND owner_id=p_owner;
  day_for_pickup := (p_pickup AT TIME ZONE zone)::date;
  -- 변경/취소 및 자리 잡기와 같은 가게 공유 잠금과 날짜 전용 잠금이다.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||day_for_pickup::text,41029));
  SELECT * INTO cal FROM public.business_calendars WHERE shop_id=p_shop;
  IF NOT FOUND THEN RETURN QUERY SELECT 'invalid_state',NULL::uuid,NULL::text; RETURN; END IF;
  SELECT * INTO day_row FROM public.calendar_days WHERE shop_id=p_shop AND day=day_for_pickup FOR UPDATE;
  closed_day := coalesce(day_row.closed,false) OR extract(isodow FROM day_for_pickup)::smallint=ANY(cal.closed_weekdays);
  overbooking := day_row.manually_closed_at IS NOT NULL
    OR p_at>=((day_for_pickup-cal.order_cutoff_days+cal.order_cutoff_time) AT TIME ZONE zone)
    OR (SELECT count(*)>=coalesce(day_row.capacity,cal.daily_capacity) OR coalesce(bool_or(overbooked),false)
        FROM public.slot_holds WHERE shop_id=p_shop AND day=day_for_pickup AND status IN ('held','fixed','done'));
  confirm_closed := closed_day AND NOT 'closed_day'=ANY(p_confirm);
  confirm_overbooking := overbooking AND NOT 'overbooking'=ANY(p_confirm);
  IF confirm_closed OR confirm_overbooking THEN
    RETURN QUERY SELECT CASE WHEN confirm_closed AND confirm_overbooking THEN 'confirm_both'
      WHEN confirm_closed THEN 'confirm_closed' ELSE 'confirm_overbooking' END,NULL::uuid,day_for_pickup::text;
    RETURN;
  END IF;

  SELECT * INTO STRICT source FROM public.orders WHERE shop_id=p_shop AND id=target.reported_order_id;
  SELECT * INTO STRICT original FROM public.orders WHERE shop_id=p_shop AND id=target.original_order_id;
  SELECT * INTO STRICT detail FROM public.order_details WHERE shop_id=p_shop AND order_id=source.id AND version=source.version;
  IF detail.price_list_id<>original.price_list_id THEN
    RETURN QUERY SELECT 'invalid_state',NULL::uuid,NULL::text; RETURN;
  END IF;
  INSERT INTO public.orders(shop_id,order_no,customer_id,consultation_id,kind,status,price_list_id,operating_rules_id,
    pickup_at,pickup_day,amount,remake_of_order_id,requested_at,confirmed_at,updated_at)
  VALUES(p_shop,p_order_no,source.customer_id,source.consultation_id,source.kind,'confirmed',original.price_list_id,
    original.operating_rules_id,p_pickup,day_for_pickup,0,original.id,p_at,p_at,p_at)
  ON CONFLICT(shop_id,order_no) DO NOTHING RETURNING id INTO new_order;
  IF new_order IS NULL THEN RETURN QUERY SELECT 'order_number_conflict',NULL::uuid,NULL::text; RETURN; END IF;

  INSERT INTO public.order_details(shop_id,order_id,version,source,price_list_id,pickup_at,courier_pickup,
    size_option_id,flavor_option_id,design_option_id,design_id,design_notes,lettering,colors,allergy_consent,allergy_consent_version,
    allergy_consent_at,allergy_answer,excluded_ingredients,customer_name,customer_phone,amount,created_at)
  VALUES(p_shop,new_order,1,'remake',original.price_list_id,p_pickup,detail.courier_pickup,
    detail.size_option_id,detail.flavor_option_id,detail.design_option_id,detail.design_id,detail.design_notes,
    detail.lettering,detail.colors,detail.allergy_consent,detail.allergy_consent_version,detail.allergy_consent_at,
    detail.allergy_answer,detail.excluded_ingredients,detail.customer_name,detail.customer_phone,0,p_at)
  RETURNING id INTO new_detail;
  INSERT INTO public.order_detail_extras(shop_id,order_detail_id,price_list_id,option_id)
  SELECT p_shop,new_detail,e.price_list_id,e.option_id FROM public.order_detail_extras e
    WHERE e.shop_id=p_shop AND e.order_detail_id=detail.id;
  INSERT INTO public.calendar_days(shop_id,day) VALUES(p_shop,day_for_pickup) ON CONFLICT DO NOTHING;
  INSERT INTO public.slot_holds(shop_id,day,order_id,hold_key,status,overbooked,fixed_at,created_at)
  VALUES(p_shop,day_for_pickup,new_order,'hold:'||new_order::text||':remake','fixed',closed_day OR overbooking,p_at,p_at);
  INSERT INTO public.productions(shop_id,order_id,needs_custom_material,created_at)
  SELECT p_shop,new_order,p.needs_custom_material,p_at FROM public.productions p
    WHERE p.shop_id=p_shop AND p.order_id=source.id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing source production'; END IF;

  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,original.id) ON CONFLICT(order_id) DO NOTHING;
    SELECT id INTO STRICT ledger_id FROM public.ledger_rows WHERE shop_id=p_shop AND order_id=original.id;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
    VALUES(p_shop,ledger_id,'ledger:'||new_order::text||':remake:created','remake',p_at,p_at);
  END IF;
  PERFORM public.complete_issue_compensation(p_shop,p_report,source.id,original.id,p_kind,'remake',
    NULL,NULL,NULL,new_order,target.reporter,p_at);
  IF target.reporter='orderer' THEN
    UPDATE public.notifications SET body='문제 신고 결과 재제작이 정해졌어요. 새 픽업 일시: '
      ||to_char(p_pickup AT TIME ZONE zone,'YYYY-MM-DD HH24:MI')
      WHERE shop_id=p_shop AND event_key='notice:'||p_report::text||':compensation';
  END IF;
  RETURN QUERY SELECT 'done',new_order,NULL::text;
END
$remake$;
REVOKE ALL ON FUNCTION public.decide_owner_issue_remake(uuid,uuid,uuid,text,text,timestamptz,text[],text,timestamptz) FROM PUBLIC;

DO $issue_remake_acl$
DECLARE
  signature constant text := 'public.decide_owner_issue_remake(uuid,uuid,uuid,text,text,timestamptz,text[],text,timestamptz)';
  denied name;
BEGIN
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',signature,denied);
    IF pg_catalog.has_function_privilege(denied,signature,'EXECUTE') THEN
      RAISE EXCEPTION '0090: 재제작 함수의 실행 권한 상속';
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.decide_owner_issue_remake(uuid,uuid,uuid,text,text,timestamptz,text[],text,timestamptz)
      TO siljang_runtime;
  END IF;
END
$issue_remake_acl$;
