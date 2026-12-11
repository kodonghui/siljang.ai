-- TASK-139·140: 수집·접수에 필요한 권한만 함수로 연다.
CREATE FUNCTION public.collect_customer_issue(p_shop uuid, p_customer uuid, p_consultation uuid,
  p_order uuid, p_message uuid, p_description text, p_health boolean, p_at timestamptz)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $collect_issue$
DECLARE
  collecting public.issue_details%ROWTYPE;
  order_status text;
BEGIN
  PERFORM c.id FROM public.consultations c JOIN public.messages m ON m.shop_id=c.shop_id
    AND m.consultation_id=c.id AND m.id=p_message AND m.direction='inbound' AND m.author='customer'
  WHERE c.shop_id=p_shop AND c.id=p_consultation AND c.customer_id=p_customer
    AND c.status NOT IN ('ended','deleted','dropped') FOR UPDATE OF c;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_order IS NOT NULL THEN
    SELECT o.status INTO order_status FROM public.orders o LEFT JOIN public.productions p ON p.shop_id=o.shop_id AND p.order_id=o.id
    WHERE o.shop_id=p_shop AND o.id=p_order AND o.customer_id=p_customer AND o.personal_data_purged_at IS NULL
      AND (o.status<>'received' OR isfinite(p.handed_over_at)) FOR UPDATE OF o;
    IF NOT FOUND THEN RETURN false; END IF;
  ELSIF p_description IS NOT NULL THEN
    RETURN false;
  END IF;

  SELECT * INTO collecting FROM public.issue_details i WHERE i.shop_id=p_shop AND i.consultation_id=p_consultation
    AND i.status='collecting' FOR UPDATE;
  IF order_status <> 'received' THEN
    UPDATE public.issue_details SET status='abandoned',updated_at=p_at
      WHERE id=collecting.id AND order_id IS NULL;
    RETURN false;
  END IF;
  IF FOUND AND ((collecting.order_id IS NOT NULL AND collecting.order_id IS DISTINCT FROM p_order)
    OR collecting.content_purged_at IS NOT NULL) THEN
    UPDATE public.issue_details SET status='abandoned',updated_at=p_at WHERE id=collecting.id;
    collecting.id := NULL;
  END IF;
  IF collecting.id IS NULL THEN
    INSERT INTO public.issue_details (shop_id,consultation_id,order_id,description,health_concern,created_at,updated_at)
      VALUES (p_shop,p_consultation,p_order,p_description,p_health,p_at,p_at);
  ELSE
    UPDATE public.issue_details SET order_id=p_order,description=coalesce(p_description,description),
      health_concern=health_concern OR p_health,updated_at=p_at WHERE id=collecting.id;
  END IF;
  RETURN true;
END
$collect_issue$;
REVOKE ALL ON FUNCTION public.collect_customer_issue(uuid,uuid,uuid,uuid,uuid,text,boolean,timestamptz) FROM PUBLIC;

CREATE FUNCTION public.read_collecting_issue(p_shop uuid, p_customer uuid, p_consultation uuid)
RETURNS TABLE(details_id uuid, order_id uuid, photo_count integer, health_concern boolean)
LANGUAGE sql STRICT STABLE SECURITY DEFINER SET search_path = pg_catalog AS $read_collecting$
  SELECT i.id,i.order_id,
    (SELECT count(*)::integer FROM public.issue_photos ip WHERE ip.shop_id=p_shop AND ip.issue_details_id=i.id),i.health_concern
  FROM public.issue_details i
  JOIN public.consultations c ON c.shop_id=p_shop AND c.id=i.consultation_id AND c.customer_id=p_customer
    AND c.status NOT IN ('ended','deleted','dropped')
  LEFT JOIN public.orders o ON o.shop_id=p_shop AND o.id=i.order_id AND o.customer_id=p_customer AND o.status='received'
    AND o.personal_data_purged_at IS NULL
  WHERE i.shop_id=p_shop AND i.consultation_id=p_consultation AND i.status='collecting' AND i.content_purged_at IS NULL
    AND (i.order_id IS NULL OR o.id IS NOT NULL)
$read_collecting$;
REVOKE ALL ON FUNCTION public.read_collecting_issue(uuid,uuid,uuid) FROM PUBLIC;

CREATE FUNCTION public.submit_customer_issue(p_shop uuid, p_customer uuid, p_consultation uuid,
  p_order uuid, p_details uuid, p_card uuid, p_at timestamptz)
RETURNS TABLE(report_id uuid, late boolean)
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog AS $report_issue$
DECLARE
  received_at timestamptz;
  allowed_hours smallint;
  first_report uuid;
  is_late boolean;
  created_report uuid;
BEGIN
  SELECT p.handed_over_at INTO received_at FROM public.orders o
  JOIN public.productions p ON p.shop_id=o.shop_id AND p.order_id=o.id
  WHERE o.shop_id=p_shop AND o.id=p_order AND o.customer_id=p_customer AND o.status='received'
    AND o.personal_data_purged_at IS NULL AND isfinite(p.handed_over_at) FOR UPDATE OF o;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM c.id FROM public.confirm_cards c WHERE c.shop_id=p_shop AND c.id=p_card AND c.customer_id=p_customer
    AND c.consultation_id=p_consultation AND c.order_id=p_order AND c.kind='issue_report'
    AND c.used_at IS NULL AND c.expires_at>p_at
    AND c.payload->'issueReportBinding'->>'detailsId'=p_details::text FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE public.issue_details i SET status='reported',updated_at=p_at
    WHERE i.shop_id=p_shop AND i.id=p_details AND i.consultation_id=p_consultation AND i.order_id=p_order
    AND i.status='collecting' AND i.content_purged_at IS NULL AND length(btrim(i.description))>0;
  IF NOT FOUND THEN RETURN; END IF;

  SELECT r.issue_report_hours INTO allowed_hours FROM public.operating_rules r
    WHERE r.shop_id=p_shop ORDER BY r.version DESC LIMIT 1;
  is_late := p_at>received_at+coalesce(allowed_hours,24)*interval '1 hour';
  SELECT coalesce(r.follows_report_id,r.id) INTO first_report FROM public.issue_reports r
    WHERE r.shop_id=p_shop AND r.order_id=p_order ORDER BY r.reported_at,r.id LIMIT 1;
  INSERT INTO public.issue_reports (shop_id,order_id,issue_details_id,card_id,follows_report_id,late,reported_at)
    VALUES (p_shop,p_order,p_details,p_card,first_report,is_late,p_at) RETURNING id INTO created_report;
  -- 열린 신고가 있는 동안 주문은 개인정보 정리의 종료 시각 기준을 충족하지 않는다.
  UPDATE public.orders SET finished_at=NULL WHERE shop_id=p_shop AND id=p_order AND finished_at IS NOT NULL;
  RETURN QUERY SELECT created_report,is_late;
END
$report_issue$;
REVOKE ALL ON FUNCTION public.submit_customer_issue(uuid,uuid,uuid,uuid,uuid,uuid,timestamptz) FROM PUBLIC;

CREATE FUNCTION public.attach_customer_issue_photo(p_shop uuid, p_customer uuid, p_consultation uuid,
  p_details uuid, p_message uuid, p_index integer, p_key text, p_content_type text, p_byte_size integer)
RETURNS boolean
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog AS $issue_photo$
DECLARE
  received_at timestamptz;
  next_position integer;
BEGIN
  SELECT m.created_at INTO received_at FROM public.messages m JOIN public.consultations c ON c.shop_id=m.shop_id
    AND c.id=m.consultation_id AND c.customer_id=p_customer AND c.status NOT IN ('ended','deleted','dropped')
  WHERE m.shop_id=p_shop AND m.id=p_message AND m.consultation_id=p_consultation AND m.direction='inbound'
    AND m.trace_id='kakao-issue-photo:'||p_message::text AND m.kakao_callback_enc IS NOT NULL FOR UPDATE OF c;
  IF NOT FOUND OR p_index NOT BETWEEN 1 AND 5 OR p_key<>'shops/'||p_shop::text||'/issue/'||p_message::text||'/'||p_index::text THEN RETURN false; END IF;
  PERFORM o.id FROM public.orders o JOIN public.issue_details i ON i.shop_id=o.shop_id AND i.order_id=o.id
  WHERE o.shop_id=p_shop AND o.customer_id=p_customer AND o.status='received' AND o.personal_data_purged_at IS NULL
    AND i.id=p_details AND i.consultation_id=p_consultation AND i.status='collecting'
    AND i.content_purged_at IS NULL FOR UPDATE OF o,i;
  IF NOT FOUND THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM public.issue_photos ip WHERE ip.shop_id=p_shop AND ip.message_id=p_message AND ip.storage_key=p_key) THEN
    RETURN true;
  END IF;
  SELECT min(slot) INTO next_position FROM generate_series(1,5) slot WHERE NOT EXISTS (
    SELECT 1 FROM public.issue_photos ip WHERE ip.shop_id=p_shop AND ip.issue_details_id=p_details AND ip.position=slot);
  IF next_position IS NULL THEN RETURN false; END IF;
  INSERT INTO public.issue_photos (shop_id,issue_details_id,message_id,position,storage_key,content_type,byte_size,created_at)
    VALUES(p_shop,p_details,p_message,next_position,p_key,p_content_type,p_byte_size,received_at);
  UPDATE public.issue_details SET updated_at=greatest(updated_at,received_at) WHERE id=p_details;
  RETURN true;
END
$issue_photo$;
REVOKE ALL ON FUNCTION public.attach_customer_issue_photo(uuid,uuid,uuid,uuid,uuid,integer,text,text,integer) FROM PUBLIC;
