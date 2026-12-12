-- TASK-141 / API-065. 연결 신고의 일괄 종료는 원래 결정을 가리키는 참조로 보존한다.
ALTER TABLE public.issue_reports ADD COLUMN resolved_with_report_id uuid,
  ADD CONSTRAINT issue_reports_resolved_with_fk FOREIGN KEY (shop_id,resolved_with_report_id)
    REFERENCES public.issue_reports(shop_id,id) ON DELETE RESTRICT,
  ADD CONSTRAINT issue_reports_resolved_with_chk CHECK (resolved_with_report_id IS NULL OR (
    status='closed' AND resolved_with_report_id IS NOT DISTINCT FROM follows_report_id
    AND resolved_with_report_id<>id));
COMMENT ON COLUMN public.issue_reports.resolved_with_report_id IS '첫 신고와 함께 처리. 환불, 재제작과 안내는 참조한 신고에만 기록합니다.';

-- 늦은 재제작 신고의 접수는 재제작 주문과 원래 주문을 함께 다시 연다(A22).
CREATE FUNCTION public.reopen_issue_money_order() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $reopen$
DECLARE original uuid;
BEGIN
  SELECT o.remake_of_order_id INTO original FROM public.orders o
    WHERE o.shop_id=NEW.shop_id AND o.id=NEW.order_id;
  IF original IS NOT NULL THEN
    PERFORM 1 FROM public.orders WHERE shop_id=NEW.shop_id AND id=original AND personal_data_purged_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Archived remake origin'; END IF;
    UPDATE public.orders SET finished_at=NULL WHERE shop_id=NEW.shop_id AND id=original AND finished_at IS NOT NULL;
  END IF;
  RETURN NEW;
END
$reopen$;
CREATE TRIGGER issue_reports_reopen_money_order BEFORE INSERT ON public.issue_reports
  FOR EACH ROW WHEN (NEW.status='reported') EXECUTE FUNCTION public.reopen_issue_money_order();

-- 감사 대상은 주문자와 이번 결정으로 닫은 신고들의 신고자다. 재생에서도 같은 범위를 기록한다.
CREATE FUNCTION public.issue_compensation_subjects(p_shop uuid,p_owner uuid,p_report uuid)
RETURNS TABLE(customer_id uuid)
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $subjects$
  SELECT o.customer_id FROM public.issue_reports r
    JOIN public.shops s ON s.id=r.shop_id AND s.owner_id=p_owner
    JOIN public.orders o ON o.shop_id=r.shop_id AND o.id=r.order_id AND o.personal_data_purged_at IS NULL
    WHERE r.shop_id=p_shop AND r.id=p_report
  UNION
  SELECT c.customer_id FROM public.issue_reports r
    JOIN public.shops s ON s.id=r.shop_id AND s.owner_id=p_owner
    JOIN public.orders o ON o.shop_id=r.shop_id AND o.id=r.order_id AND o.personal_data_purged_at IS NULL
    JOIN public.issue_details i ON i.shop_id=r.shop_id AND i.id=r.issue_details_id
    JOIN public.consultations c ON c.shop_id=i.shop_id AND c.id=i.consultation_id
    WHERE r.shop_id=p_shop AND (r.id=p_report OR r.resolved_with_report_id=p_report)
$subjects$;

CREATE FUNCTION public.record_issue_compensation_refund(p_shop uuid,p_report uuid,p_order uuid,p_root uuid,
  p_amount integer,p_full boolean,p_at timestamptz)
RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $refund$
DECLARE
  original public.orders%ROWTYPE;
  source public.orders%ROWTYPE;
  received bigint;
  decided bigint;
  remaining bigint;
  amount_to_write integer;
  rule_version integer;
  saved uuid;
  ledger_id uuid;
BEGIN
  -- 호출자는 일반 환불(API-050)과 같은 원래 주문 행 잠금을 보유한다.
  SELECT * INTO STRICT original FROM public.orders WHERE shop_id=p_shop AND id=p_root;
  SELECT * INTO STRICT source FROM public.orders WHERE shop_id=p_shop AND id=p_order;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_root ORDER BY id FOR UPDATE;
  SELECT coalesce(sum(arrived_amount),0) INTO received FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_root;
  SELECT coalesce(sum(amount),0) INTO decided FROM public.refunds WHERE shop_id=p_shop AND order_id=p_root;
  remaining := received-decided;
  IF remaining<=0 OR received>100000000 OR (NOT p_full AND p_amount>remaining) THEN RETURN NULL; END IF;
  amount_to_write := CASE WHEN p_full THEN remaining ELSE p_amount END;
  SELECT version INTO STRICT rule_version FROM public.operating_rules WHERE shop_id=p_shop AND id=original.operating_rules_id;
  INSERT INTO public.refunds(shop_id,order_id,issue_report_id,cause,event_key,decision,amount,calculated_amount,calc_basis,decided_at)
  VALUES(p_shop,p_root,p_report,'compensation','refund:'||p_report::text||':compensation',
    CASE WHEN p_full THEN 'full' ELSE 'partial' END,amount_to_write,amount_to_write,
    jsonb_build_object('operatingRulesVersion',rule_version,'clauseTitles','[]'::jsonb,'cancelledAt',NULL,
      'customMaterialOrderedAt',NULL,'productionStartedAt',NULL,'tierRefundPct',NULL,'preProductionRefundPct',NULL,
      'pickupBasisAt',NULL,'cancellationFeeKrw',0,'receivedAmount',received,'excludedAmount',decided,
      'remakeOrder',CASE WHEN p_order<>p_root THEN jsonb_build_object('orderId',source.id,'orderNo',source.order_no) END),p_at)
  RETURNING id INTO saved;
  INSERT INTO public.owner_tasks(shop_id,event_key,order_id,refund_id,kind,opened_at)
    VALUES(p_shop,'task:refund_send:'||saved::text,p_root,saved,'refund_send',p_at);
  INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
  VALUES(p_shop,'notice:'||saved::text||':refund',original.customer_id,original.consultation_id,p_root,'refund','refund:v1',
    '환불 금액은 '||amount_to_write::text||'원이에요. 가게 계좌에서 반환하거나 카드 결제를 취소해 드려요. 계좌로 환불받으시려면 은행, 계좌번호, 예금주를 한 번에 적어 주세요. 카드로 결제하셨다면 계좌는 적지 않으셔도 돼요.',
    'deferred',p_at);
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,p_root) ON CONFLICT(order_id) DO NOTHING;
    SELECT id INTO STRICT ledger_id FROM public.ledger_rows WHERE shop_id=p_shop AND order_id=p_root;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||saved::text||':refund','refund',p_at,p_at);
  END IF;
  RETURN saved;
END
$refund$;

-- 결정에 필요한 행은 손님, 상담, 신고 주문, 원래 주문, 신고 순으로 잠근다.
CREATE FUNCTION public.lock_issue_compensation(p_shop uuid,p_owner uuid,p_report uuid,p_revision text)
RETURNS TABLE(outcome text,reported_order_id uuid,original_order_id uuid,reporter text,reported_at timestamptz)
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $lock$
DECLARE
  ord public.orders%ROWTYPE;
  report record;
  original uuid;
BEGIN
  SELECT o.* INTO ord FROM public.issue_reports r
    JOIN public.shops s ON s.id=r.shop_id AND s.owner_id=p_owner
    JOIN public.orders o ON o.shop_id=r.shop_id AND o.id=r.order_id AND o.personal_data_purged_at IS NULL
    WHERE r.shop_id=p_shop AND r.id=p_report;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found',NULL::uuid,NULL::uuid,NULL::text,NULL::timestamptz; RETURN; END IF;

  PERFORM 1 FROM public.customers WHERE shop_id=p_shop AND id=ord.customer_id AND purged_at IS NULL FOR KEY SHARE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found',NULL::uuid,NULL::uuid,NULL::text,NULL::timestamptz; RETURN; END IF;
  PERFORM 1 FROM public.consultations WHERE shop_id=p_shop AND id=ord.consultation_id AND status<>'deleted' FOR KEY SHARE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found',NULL::uuid,NULL::uuid,NULL::text,NULL::timestamptz; RETURN; END IF;
  SELECT o.* INTO ord FROM public.orders o WHERE o.shop_id=p_shop AND o.id=ord.id AND o.personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found',NULL::uuid,NULL::uuid,NULL::text,NULL::timestamptz; RETURN; END IF;
  original := coalesce(ord.remake_of_order_id,ord.id);
  IF original<>ord.id THEN
    PERFORM 1 FROM public.orders WHERE shop_id=p_shop AND id=original AND customer_id=ord.customer_id
      AND remake_of_order_id IS NULL AND personal_data_purged_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN QUERY SELECT 'not_found',NULL::uuid,NULL::uuid,NULL::text,NULL::timestamptz; RETURN; END IF;
  END IF;
  SELECT r.*,r.xmin::text AS revision INTO STRICT report FROM public.issue_reports r
    WHERE r.shop_id=p_shop AND r.id=p_report AND r.order_id=ord.id FOR UPDATE;

  IF report.status<>'reported' OR EXISTS (SELECT 1 FROM public.issue_reports first
    WHERE first.shop_id=p_shop AND first.order_id=ord.id AND first.id=report.follows_report_id AND first.status<>'closed') THEN
    RETURN QUERY SELECT 'already_decided',NULL::uuid,NULL::uuid,NULL::text,NULL::timestamptz; RETURN;
  END IF;
  IF p_revision IS DISTINCT FROM report.revision THEN RETURN QUERY SELECT 'version_conflict',NULL::uuid,NULL::uuid,NULL::text,NULL::timestamptz; RETURN; END IF;
  IF ord.status<>'received' THEN
    RETURN QUERY SELECT 'invalid_state',NULL::uuid,NULL::uuid,NULL::text,NULL::timestamptz; RETURN;
  END IF;
  RETURN QUERY SELECT 'done',ord.id,original,report.reported_by,report.reported_at;
END
$lock$;

-- 호출자는 lock_issue_compensation의 잠금을 보유한다. 결정과 후속 신고 종료의 공통 처리다.
CREATE FUNCTION public.complete_issue_compensation(p_shop uuid,p_report uuid,p_order uuid,p_root uuid,
  p_kind text,p_compensation text,p_reason text,p_note text,p_other_amount integer,p_remake uuid,p_reporter text,p_at timestamptz)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $complete$
DECLARE
  closed_reports uuid[];
  notice_body text;
BEGIN
  UPDATE public.issue_reports SET status='closed',problem_kind=p_kind,compensation=p_compensation,decided_at=p_at,
    closed_at=p_at,remake_order_id=p_remake,no_compensation_reason=p_reason,other_compensation_note=p_note,other_compensation_amount=p_other_amount
    WHERE shop_id=p_shop AND id=p_report;
  WITH closed AS (
    UPDATE public.issue_reports SET status='closed',problem_kind=coalesce(problem_kind,'other'),
      compensation=coalesce(compensation,'none'),decided_at=coalesce(decided_at,p_at),
      closed_at=p_at,resolved_with_report_id=p_report
      WHERE shop_id=p_shop AND order_id=p_order AND follows_report_id=p_report AND status<>'closed'
      RETURNING id
  ) SELECT coalesce(array_agg(id),'{}'::uuid[]) INTO closed_reports FROM closed;
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at,
    detail=CASE WHEN issue_report_id=p_report THEN detail
      ELSE coalesce(detail,'{}'::jsonb)||jsonb_build_object('resolution','첫 신고와 함께 처리') END
    WHERE shop_id=p_shop AND kind='issue_report' AND closed_at IS NULL
      AND (issue_report_id=p_report OR issue_report_id=ANY(closed_reports));
  IF p_reporter='orderer' OR cardinality(closed_reports)>0 THEN
    notice_body := CASE p_compensation
      WHEN 'other_compensation' THEN '사장님이 직접 연락해 보상을 처리해 드려요'
      WHEN 'remake' THEN '문제 신고 결과 재제작이 정해졌어요.'
      WHEN 'partial_refund' THEN '문제 신고 결과 일부 환불이 정해졌어요.'
      WHEN 'full_refund' THEN '문제 신고 결과 전액 환불이 정해졌어요.'
      ELSE '문제 신고 처리가 끝났어요.'
    END;
    INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
    SELECT p_shop,'notice:'||p_report::text||':compensation',o.customer_id,i.consultation_id,p_order,
      'compensation','compensation:v1',notice_body,'deferred',p_at
      FROM public.issue_reports r
      JOIN public.issue_details i ON i.shop_id=r.shop_id AND i.id=r.issue_details_id
      JOIN public.orders o ON o.shop_id=r.shop_id AND o.id=r.order_id
      JOIN public.consultations c ON c.shop_id=i.shop_id AND c.id=i.consultation_id AND c.customer_id=o.customer_id
      WHERE r.shop_id=p_shop AND (r.id=p_report OR r.id=ANY(closed_reports)) AND r.reported_by='orderer'
      ORDER BY (r.id=p_report) DESC,r.reported_at,r.id
      LIMIT 1;
  END IF;

  UPDATE public.orders SET finished_at=NULL,lock_version=lock_version+1,updated_at=p_at
    WHERE shop_id=p_shop AND id IN (p_order,p_root);
  UPDATE public.orders SET finished_at=public.settled_order_at(p_shop,p_order) WHERE shop_id=p_shop AND id=p_order;
  IF p_root<>p_order THEN
    UPDATE public.orders SET finished_at=public.settled_order_at(p_shop,p_root) WHERE shop_id=p_shop AND id=p_root;
  END IF;
END
$complete$;

CREATE FUNCTION public.decide_owner_issue_compensation(p_shop uuid,p_owner uuid,p_report uuid,p_revision text,
  p_kind text,p_compensation text,p_amount integer,p_reason text,p_note text,p_other_amount integer,p_confirmed boolean,p_at timestamptz)
RETURNS TABLE(outcome text, refund_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $decide$
DECLARE
  target record;
  saved uuid;
BEGIN
  SELECT * INTO STRICT target FROM public.lock_issue_compensation(p_shop,p_owner,p_report,p_revision);
  IF target.outcome<>'done' THEN RETURN QUERY SELECT target.outcome,NULL::uuid; RETURN; END IF;
  IF p_at IS NULL OR NOT isfinite(p_at) OR p_at<target.reported_at
    OR p_compensation IS NULL OR p_compensation NOT IN ('partial_refund','full_refund','other_compensation','none')
    OR p_kind IS NULL OR p_kind NOT IN ('spoiled','foreign_matter','other')
    OR (p_compensation='partial_refund')<>(p_amount IS NOT NULL)
    OR (p_amount IS NOT NULL AND p_amount NOT BETWEEN 1 AND 100000000)
    OR (p_compensation='other_compensation')<>(p_note IS NOT NULL)
    OR (p_note IS NOT NULL AND (char_length(p_note) NOT BETWEEN 1 AND 200 OR btrim(p_note)=''))
    OR (p_other_amount IS NOT NULL AND (p_compensation<>'other_compensation' OR p_other_amount NOT BETWEEN 0 AND 100000000))
    OR (p_reason IS NOT NULL AND (p_compensation<>'none' OR p_kind='other'
      OR char_length(p_reason) NOT BETWEEN 1 AND 200 OR btrim(p_reason)='')) THEN
    RETURN QUERY SELECT 'invalid_state',NULL::uuid; RETURN;
  END IF;

  IF p_compensation='none' AND p_kind<>'other' THEN
    IF p_confirmed IS DISTINCT FROM true THEN RETURN QUERY SELECT 'confirmation_required',NULL::uuid; RETURN; END IF;
    IF p_reason IS NULL THEN RETURN QUERY SELECT 'reason_required',NULL::uuid; RETURN; END IF;
  END IF;
  IF p_compensation IN ('partial_refund','full_refund') THEN
    saved := public.record_issue_compensation_refund(p_shop,p_report,target.reported_order_id,target.original_order_id,p_amount,
      p_compensation='full_refund',p_at);
    IF saved IS NULL THEN RETURN QUERY SELECT 'exceeds_received',NULL::uuid; RETURN; END IF;
  END IF;
  PERFORM public.complete_issue_compensation(p_shop,p_report,target.reported_order_id,target.original_order_id,
    p_kind,p_compensation,p_reason,p_note,p_other_amount,NULL,target.reporter,p_at);
  RETURN QUERY SELECT 'done',saved;
END
$decide$;

-- API-064: 가게 사장님에게만 신고와 화면에 필요한 항목을 반환한다.
CREATE OR REPLACE FUNCTION public.read_owner_issue_report(p_shop uuid, p_owner uuid, p_report uuid)
RETURNS TABLE(report jsonb, photo_keys text[], customer_id uuid, reporter_id uuid, time_zone text)
LANGUAGE sql STRICT STABLE SECURITY DEFINER SET search_path=pg_catalog AS $owner_report$
  SELECT jsonb_build_object(
    'issueReportId',r.id,'order',jsonb_build_object('orderId',o.id,'orderNo',o.order_no),
    'orderVersion',o.version,'paidAmount',coalesce((
      SELECT sum(py.arrived_amount) FROM public.payment_requests py
      WHERE py.shop_id=p_shop AND py.order_id=coalesce(o.remake_of_order_id,o.id)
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
DO $issue_compensation_acl$
DECLARE
  routine text;
  denied name;
BEGIN
  FOREACH routine IN ARRAY ARRAY[
    'public.reopen_issue_money_order()',
    'public.record_issue_compensation_refund(uuid,uuid,uuid,uuid,integer,boolean,timestamptz)',
    'public.lock_issue_compensation(uuid,uuid,uuid,text)',
    'public.complete_issue_compensation(uuid,uuid,uuid,uuid,text,text,text,text,integer,uuid,text,timestamptz)',
    'public.issue_compensation_subjects(uuid,uuid,uuid)',
    'public.decide_owner_issue_compensation(uuid,uuid,uuid,text,text,text,integer,text,text,integer,boolean,timestamptz)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',routine);
    FOR denied IN SELECT rolname FROM pg_catalog.pg_roles
      WHERE rolname IN ('anon','authenticated','service_role','siljang_purge','siljang_runtime')
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',routine,denied);
      IF pg_catalog.has_function_privilege(denied,routine,'EXECUTE') THEN
        RAISE EXCEPTION '0089: 제한 함수의 실행 권한 상속';
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.issue_compensation_subjects(uuid,uuid,uuid),
      public.decide_owner_issue_compensation(uuid,uuid,uuid,text,text,text,integer,text,text,integer,boolean,timestamptz)
      TO siljang_runtime;
  END IF;
END
$issue_compensation_acl$;
