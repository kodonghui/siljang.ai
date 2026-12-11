-- 보상 환불 한도와 사장님 신고 응답은 같은 원래 주문의 금액을 읽는다.
CREATE FUNCTION public.issue_report_refund_balance(p_shop uuid,p_order uuid)
RETURNS TABLE(received_amount bigint,refunded_amount bigint,refundable_amount bigint)
LANGUAGE sql STRICT STABLE SET search_path=pg_catalog AS $issue_balance$
  SELECT received,refunded,greatest(received-refunded,0)
  FROM (
    SELECT coalesce((SELECT sum(pr.arrived_amount) FROM public.payment_requests pr
      WHERE pr.shop_id=p_shop AND pr.order_id=p_order),0) AS received,
      coalesce((SELECT sum(rf.amount) FROM public.refunds rf
        WHERE rf.shop_id=p_shop AND rf.order_id=p_order),0) AS refunded
  ) totals
$issue_balance$;
REVOKE ALL ON FUNCTION public.issue_report_refund_balance(uuid,uuid) FROM PUBLIC;

DO $issue_balance_acl$
DECLARE
  signature constant text := 'public.issue_report_refund_balance(uuid,uuid)';
  denied name;
BEGIN
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname IN ('anon','authenticated','service_role','siljang_purge','siljang_runtime')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',signature,denied);
    IF pg_catalog.has_function_privilege(denied,signature,'EXECUTE') THEN
      RAISE EXCEPTION '0091: 신고 환불 한도 함수의 실행 권한 상속';
    END IF;
  END LOOP;
END
$issue_balance_acl$;

CREATE OR REPLACE FUNCTION public.record_issue_compensation_refund(p_shop uuid,p_report uuid,p_order uuid,p_root uuid,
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
  SELECT received_amount,refunded_amount,refundable_amount INTO STRICT received,decided,remaining
    FROM public.issue_report_refund_balance(p_shop,p_root);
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

CREATE OR REPLACE FUNCTION public.read_owner_issue_report(p_shop uuid, p_owner uuid, p_report uuid)
RETURNS TABLE(report jsonb, photo_keys text[], customer_id uuid, reporter_id uuid, time_zone text)
LANGUAGE sql STRICT STABLE SECURITY DEFINER SET search_path=pg_catalog AS $owner_report$
  SELECT jsonb_build_object(
    'issueReportId',r.id,'order',jsonb_build_object('orderId',o.id,'orderNo',o.order_no),
    'originalOrder',CASE WHEN original.id IS NOT NULL THEN jsonb_build_object('orderId',original.id,'orderNo',original.order_no) END,
    'orderVersion',o.version,'paidAmount',balance.received_amount,'refundableAmount',balance.refundable_amount,
    'late',r.late,'status',r.status,'description',i.description,'healthConcern',i.health_concern,
    'firstReport',CASE WHEN first_report.id IS NOT NULL THEN
      jsonb_build_object('issueReportId',first_report.id,'status',first_report.status) END,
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
  LEFT JOIN public.orders original ON original.shop_id=p_shop AND original.id=o.remake_of_order_id
  LEFT JOIN public.issue_reports first_report
    ON first_report.shop_id=p_shop AND first_report.order_id=o.id AND first_report.id=r.follows_report_id
  CROSS JOIN LATERAL public.issue_report_refund_balance(p_shop,coalesce(o.remake_of_order_id,o.id)) balance
  LEFT JOIN public.orders remake ON remake.shop_id=p_shop AND remake.id=r.remake_order_id
  LEFT JOIN public.handoffs h ON h.shop_id=p_shop AND h.id=r.handoff_id
  LEFT JOIN LATERAL (
    SELECT rf.id,rf.cause,rf.decision,rf.amount,rf.decided_at,rf.sent_at FROM public.refunds rf
    WHERE rf.shop_id=p_shop AND rf.issue_report_id=r.id ORDER BY rf.decided_at DESC,rf.id LIMIT 1
  ) f ON true
  WHERE r.shop_id=p_shop AND r.id=p_report
$owner_report$;
