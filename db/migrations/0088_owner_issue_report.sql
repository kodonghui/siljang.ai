-- API-064: 가게 사장님에게만 신고와 화면에 필요한 항목을 반환한다.
CREATE FUNCTION public.read_owner_issue_report(p_shop uuid, p_owner uuid, p_report uuid)
RETURNS TABLE(report jsonb, photo_keys text[], customer_id uuid, reporter_id uuid, time_zone text)
LANGUAGE sql STRICT STABLE SECURITY DEFINER SET search_path=pg_catalog AS $owner_report$
  SELECT jsonb_build_object(
    'issueReportId',r.id,'order',jsonb_build_object('orderId',o.id,'orderNo',o.order_no),
    'orderVersion',o.version,'paidAmount',coalesce((
      SELECT sum(py.amount) FROM public.payments py
      WHERE py.shop_id=p_shop AND py.order_id=coalesce(o.remake_of_order_id,o.id) AND py.voided_at IS NULL
    ),0),'late',r.late,'status',r.status,'description',i.description,'healthConcern',i.health_concern,
    'followUps',coalesce((
      SELECT jsonb_agg(jsonb_build_object('issueReportId',later.id,'reportedAt',later.reported_at) ORDER BY later.reported_at,later.id)
      FROM (SELECT l.id,l.reported_at FROM public.issue_reports l
        WHERE l.shop_id=p_shop AND l.order_id=o.id AND l.follows_report_id=r.id ORDER BY l.reported_at,l.id LIMIT 20) later
    ),'[]'::jsonb),
    'problemKind',r.problem_kind,'compensation',r.compensation,'noCompensationReason',r.no_compensation_reason,
    'otherCompensationNote',r.other_compensation_note,'otherCompensationAmount',r.other_compensation_amount,
    'decidedAt',r.decided_at,'closedAt',r.closed_at,
    'remakeOrder',CASE WHEN remake.id IS NOT NULL THEN jsonb_build_object('orderId',remake.id,'orderNo',remake.order_no) END,
    'refund',CASE WHEN f.id IS NOT NULL THEN jsonb_build_object(
      'refundId',f.id,'cause',f.cause,'decision',f.decision,'amount',f.amount,'decidedAt',f.decided_at,'sentAt',f.sent_at
    ) END,
    'reportedBy',r.reported_by,
    'handoff',CASE WHEN h.id IS NOT NULL THEN jsonb_build_object('handoffId',h.id,'createdAt',h.created_at) END,
    'reportedAt',r.reported_at,'revision',r.xmin::text),
    ARRAY(SELECT ip.storage_key FROM public.issue_photos ip
      WHERE ip.shop_id=p_shop AND ip.issue_details_id=i.id AND i.content_purged_at IS NULL ORDER BY ip.position),
    o.customer_id,c.customer_id,s.time_zone
  FROM public.issue_reports r
  JOIN public.shops s ON s.id=p_shop AND s.owner_id=p_owner
  JOIN public.orders o ON o.shop_id=p_shop AND o.id=r.order_id AND o.personal_data_purged_at IS NULL
  JOIN public.issue_details i ON i.shop_id=p_shop AND i.id=r.issue_details_id
  JOIN public.consultations c ON c.shop_id=p_shop AND c.id=i.consultation_id
  LEFT JOIN public.orders remake ON remake.shop_id=p_shop AND remake.id=r.remake_order_id
  LEFT JOIN public.handoffs h ON h.shop_id=p_shop AND h.id=r.handoff_id
  LEFT JOIN LATERAL (
    SELECT rf.id,rf.cause,rf.decision,rf.amount,rf.decided_at,rf.sent_at FROM public.refunds rf
    WHERE rf.shop_id=p_shop AND rf.issue_report_id=r.id ORDER BY rf.decided_at DESC,rf.id LIMIT 1
  ) f ON true
  WHERE r.shop_id=p_shop AND r.id=p_report
$owner_report$;
REVOKE ALL ON FUNCTION public.read_owner_issue_report(uuid,uuid,uuid) FROM PUBLIC;

-- API-083: 상담과 에스컬레이션 건의 리비전을 검증한 요청만 호출한다.
CREATE FUNCTION public.report_issue_from_handoff(p_shop uuid, p_owner uuid, p_handoff uuid, p_description text, p_at timestamptz)
RETURNS TABLE(report_id uuid, late boolean)
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path=pg_catalog AS $from_handoff$
DECLARE
  ord uuid;
  consultation uuid;
  received_at timestamptz;
  handoff_at timestamptz;
  allowed_hours smallint;
  first_report uuid;
  details uuid;
  is_late boolean;
  created_report uuid;
BEGIN
  SELECT h.order_id,h.consultation_id,p.handed_over_at,h.created_at INTO ord,consultation,received_at,handoff_at
  FROM public.handoffs h
  JOIN public.shops s ON s.id=p_shop AND s.owner_id=p_owner
  JOIN public.consultations c ON c.shop_id=p_shop AND c.id=h.consultation_id AND c.status<>'deleted'
  JOIN public.orders o ON o.shop_id=p_shop AND o.id=h.order_id AND o.customer_id<>c.customer_id
  JOIN public.productions p ON p.shop_id=p_shop AND p.order_id=o.id
  WHERE h.shop_id=p_shop AND h.id=p_handoff AND h.status='open' AND h.reason='other_user'
    AND o.status='received' AND o.personal_data_purged_at IS NULL AND isfinite(p.handed_over_at) FOR UPDATE OF h,o;
  IF NOT FOUND OR char_length(p_description) NOT BETWEEN 1 AND 1000 OR length(btrim(p_description))=0 THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM public.issue_reports r WHERE r.shop_id=p_shop AND r.handoff_id=p_handoff) THEN RETURN; END IF;

  SELECT r.issue_report_hours INTO allowed_hours FROM public.operating_rules r
    WHERE r.shop_id=p_shop ORDER BY r.version DESC LIMIT 1;
  is_late := handoff_at>received_at+coalesce(allowed_hours,24)*interval '1 hour';
  SELECT coalesce(r.follows_report_id,r.id) INTO first_report FROM public.issue_reports r
    WHERE r.shop_id=p_shop AND r.order_id=ord AND r.status<>'closed' ORDER BY r.reported_at,r.id LIMIT 1;
  INSERT INTO public.issue_details (shop_id,consultation_id,order_id,description,status,created_at,updated_at)
    VALUES (p_shop,consultation,ord,p_description,'reported',p_at,p_at) RETURNING id INTO details;
  INSERT INTO public.issue_reports (shop_id,order_id,issue_details_id,follows_report_id,late,reported_at,reported_by,handoff_id)
    VALUES (p_shop,ord,details,first_report,is_late,p_at,'owner_from_handoff',p_handoff) RETURNING id INTO created_report;
  UPDATE public.orders SET finished_at=NULL WHERE shop_id=p_shop AND id=ord AND finished_at IS NOT NULL;
  RETURN QUERY SELECT created_report,is_late;
END
$from_handoff$;
REVOKE ALL ON FUNCTION public.report_issue_from_handoff(uuid,uuid,uuid,text,timestamptz) FROM PUBLIC;

DO $owner_issue_acl$
DECLARE
  routine text;
  denied name;
BEGIN
  FOREACH routine IN ARRAY ARRAY[
    'public.read_owner_issue_report(uuid,uuid,uuid)',
    'public.report_issue_from_handoff(uuid,uuid,uuid,text,timestamptz)'
  ] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO siljang_runtime',routine);
    END IF;
    FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',routine,denied);
      IF pg_catalog.has_function_privilege(denied,routine,'EXECUTE') THEN
        RAISE EXCEPTION '0088: 신고 함수의 공개 역할 실행 권한 상속';
      END IF;
    END LOOP;
  END LOOP;
END
$owner_issue_acl$;
