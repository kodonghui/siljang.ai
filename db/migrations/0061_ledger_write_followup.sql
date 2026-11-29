-- 복구 후보는 현재 실행의 스냅숏과 마지막으로 검증된 쓰기 양쪽의 HMAC에 일치해야 한다.
-- 주문 잠금은 복구 요청 완료까지 유지하고 삭제 대상이나 삭제된 주문은 제외한다.
CREATE FUNCTION siljang_ledger_private.lock_ledger_recovery_orders(
  p_shop uuid,p_link uuid,p_write uuid,p_lease timestamptz,
  p_key_version text,p_checkpoint_key_version text,p_target text,p_rows jsonb
)
RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='3s' AS $fn$
  SELECT o.id FROM public.orders o
  JOIN public.ledger_rows r ON r.shop_id=o.shop_id AND r.order_id=o.id
  JOIN pg_catalog.jsonb_to_recordset(CASE WHEN pg_catalog.jsonb_typeof(p_rows)='array'
    THEN CASE WHEN pg_catalog.jsonb_array_length(p_rows)<=5000 THEN p_rows ELSE '[]'::jsonb END
    ELSE '[]'::jsonb END) candidate("orderId" uuid,"eventId" text,digest text) ON candidate."orderId"=o.id
  JOIN public.ledger_writes w ON w.shop_id=o.shop_id AND w.id=p_write
  JOIN public.ledger_links l ON l.shop_id=o.shop_id AND l.id=p_link
  JOIN public.shops s ON s.id=o.shop_id
  WHERE o.shop_id=p_shop AND o.personal_data_purged_at IS NULL
    AND (o.finished_at IS NULL OR o.finished_at>pg_catalog.statement_timestamp()-interval '30 days')
    AND s.ledger_write_enabled AND p_lease>pg_catalog.statement_timestamp()
    AND l.status IN ('linked','auth_lost') AND l.write_lease_id=p_write AND l.write_lease_until=p_lease
    AND w.status IN ('pending','retrying','alerted') AND w.next_attempt_at=p_lease AND w.write_in_flight
    AND candidate."eventId" ~ '^[0-9a-f]{32}$' AND candidate.digest ~ '^[A-Za-z0-9_-]{43}$'
    AND r.confirmed_target_key IS NULL AND r.sheet_key_version=p_key_version
    AND r.sheet_hashes->p_target->>candidate."eventId"=candidate.digest
    AND w.checkpoint_hashes->>'keyVersion'=p_checkpoint_key_version
    AND EXISTS (
      SELECT 1 FROM pg_catalog.jsonb_to_recordset(w.checkpoint_hashes->'rows') saved("orderId" uuid,digest text)
      WHERE saved."orderId"=o.id AND saved.digest=candidate.digest
    )
  ORDER BY o.id FOR SHARE OF o
$fn$;
REVOKE ALL ON FUNCTION siljang_ledger_private.lock_ledger_recovery_orders(uuid,uuid,uuid,timestamptz,text,text,text,jsonb) FROM PUBLIC;
DO $block$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=role_name) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION siljang_ledger_private.lock_ledger_recovery_orders(uuid,uuid,uuid,timestamptz,text,text,text,jsonb) FROM %I',role_name);
    END IF;
  END LOOP;
END
$block$;

-- 연결 해제로 보류된 같은 주문의 이벤트도 확인한 서명으로 재개한다.
CREATE OR REPLACE FUNCTION siljang_ledger_private.confirm_ledger_order(p_shop uuid,p_owner uuid,p_task uuid,p_link uuid,p_target text,p_event text,p_hash text,p_key_version text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='3s' AS $fn$
DECLARE v_order uuid; v_row uuid;
BEGIN
  PERFORM 1 FROM public.shops s WHERE s.id=p_shop AND s.ledger_write_enabled FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF coalesce(p_target,'') !~ '^[A-Za-z0-9_-]{43}$' OR coalesce(p_key_version,'') !~ '^[A-Za-z0-9_-]{43}$'
    OR NOT ((p_event IS NULL AND p_hash IS NULL) OR (coalesce(p_event,'') ~ '^[0-9a-f]{32}$' AND coalesce(p_hash,'') ~ '^[A-Za-z0-9_-]{43}$')) THEN RETURN false; END IF;
  SELECT o.id INTO v_order FROM public.owner_tasks t JOIN public.orders o ON o.shop_id=t.shop_id AND o.id=t.order_id
    JOIN public.shops s ON s.id=t.shop_id AND s.owner_id=p_owner
    WHERE t.shop_id=p_shop AND t.id=p_task AND t.closed_at IS NULL AND o.personal_data_purged_at IS NULL
      AND t.event_key IN ('task:ledger_conflict:'||o.id::text,'task:ledger_duplicate:'||o.id::text) FOR SHARE OF o;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.id=p_link AND l.status='linked'
    AND (l.write_lease_until IS NULL OR l.write_lease_until<=pg_catalog.statement_timestamp()) FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.id=p_task AND t.order_id=v_order AND t.closed_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT id INTO v_row FROM public.ledger_rows WHERE shop_id=p_shop AND order_id=v_order FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.ledger_rows SET sheet_hash=p_hash,sheet_key_version=p_key_version,confirmed_target_key=p_target,
    sheet_hashes=CASE WHEN p_hash IS NULL THEN '{}'::jsonb ELSE pg_catalog.jsonb_build_object(p_target,pg_catalog.jsonb_build_object(p_event,p_hash)) END
    WHERE shop_id=p_shop AND id=v_row;
  UPDATE public.ledger_writes SET status='pending',next_attempt_at=CASE WHEN write_uncertain OR write_in_flight THEN pg_catalog.statement_timestamp()+interval '5 minutes' ELSE pg_catalog.statement_timestamp() END,
    resume_needs_audit=resume_needs_audit OR write_uncertain OR write_in_flight,write_uncertain=false,write_in_flight=false,checkpoint_hashes=NULL
    WHERE shop_id=p_shop AND ledger_row_id=v_row AND (status='unlinked' OR (status IN ('retrying','alerted') AND last_error_kind IN ('conflict','duplicate')));
  IF NOT EXISTS (SELECT 1 FROM public.ledger_writes WHERE shop_id=p_shop AND ledger_row_id=v_row AND status IN ('pending','retrying','alerted')) THEN
    UPDATE public.ledger_writes SET status='pending',written_at=NULL,next_attempt_at=pg_catalog.statement_timestamp(),audit_due_at=NULL,audit_deadline=NULL,write_uncertain=false,audit_repair_link_id=p_link
      WHERE shop_id=p_shop AND id=(SELECT w.id FROM public.ledger_writes w WHERE w.shop_id=p_shop AND w.ledger_row_id=v_row AND w.status='written' ORDER BY w.created_at DESC,w.id DESC LIMIT 1);
  END IF;
  UPDATE public.owner_tasks SET closed_at=pg_catalog.statement_timestamp() WHERE shop_id=p_shop AND order_id=v_order AND closed_at IS NULL
    AND event_key IN ('task:ledger_conflict:'||v_order::text,'task:ledger_duplicate:'||v_order::text);
  RETURN true;
END
$fn$;

CREATE OR REPLACE FUNCTION siljang_ledger_private.finish_ledger_write(p_shop uuid,p_write uuid,p_lease timestamptz,p_result text,p_now timestamptz,p_columns jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='3s' AS $fn$
DECLARE v_link uuid; v_row uuid; v_order uuid; v_attempts int; v_failed timestamptz; v_alerted timestamptz; v_task uuid; v_delay interval; v_audit boolean; v_deadline timestamptz; v_checks integer; v_affected uuid; v_purged timestamptz; v_affected_ids uuid[];
BEGIN
  IF p_result='overflow' THEN
    PERFORM 1 FROM public.shops s WHERE s.id=p_shop AND s.ledger_write_enabled FOR UPDATE;
  ELSE
    PERFORM 1 FROM public.shops s WHERE s.id=p_shop AND s.ledger_write_enabled FOR SHARE;
  END IF;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_result NOT IN ('written','retry','auth_lost','uncertain','duplicate','conflict','overflow','audit_ok','audit_duplicate','audit_missing','audit_retry') OR p_now IS NULL OR NOT pg_catalog.isfinite(p_now) THEN RETURN false; END IF;
  IF p_result='written' AND p_columns IS NOT NULL AND p_columns ? 'sheetHash' AND (p_columns->>'sheetHash') !~ '^[A-Za-z0-9_-]{43}$' THEN RETURN false; END IF;
  IF p_result='written' AND p_columns ? 'keyVersion' AND (p_columns->>'keyVersion') !~ '^[A-Za-z0-9_-]{43}$' THEN RETURN false; END IF;
  IF p_result='written' AND p_columns ? 'targetKey' AND (p_columns->>'targetKey') !~ '^[A-Za-z0-9_-]{43}$' THEN RETURN false; END IF;
  -- 예약 시각이 아니라 결과를 기록한 실제 시각부터 실패 간격을 센다.
  p_now:=pg_catalog.statement_timestamp();
  -- 개인정보 삭제와 같은 순서로 대상과 영향 주문을 잠근 뒤 연결·쓰기 행을 잠근다.
  SELECT w.ledger_row_id,r.order_id INTO v_row,v_order FROM public.ledger_writes w
    JOIN public.ledger_rows r ON r.shop_id=w.shop_id AND r.id=w.ledger_row_id
    WHERE w.shop_id=p_shop AND w.id=p_write;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_result='conflict' AND pg_catalog.jsonb_typeof(p_columns->'affectedOrderIds')='array' THEN
    v_affected_ids:=ARRAY(
      SELECT DISTINCT value::uuid FROM pg_catalog.jsonb_array_elements_text(p_columns->'affectedOrderIds')
      WHERE value ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    );
  END IF;
  v_affected_ids:=ARRAY(
    SELECT o.id FROM public.orders o WHERE o.shop_id=p_shop
      AND (o.id=v_order OR (o.id=ANY(v_affected_ids) AND o.personal_data_purged_at IS NULL))
    ORDER BY o.id FOR SHARE
  );
  SELECT o.personal_data_purged_at INTO v_purged FROM public.orders o WHERE o.shop_id=p_shop AND o.id=v_order;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT l.id,l.failure_alerted_at INTO v_link,v_alerted FROM public.ledger_links l
    WHERE l.shop_id=p_shop AND l.write_lease_id=p_write AND l.write_lease_until=p_lease AND l.status IN ('linked','auth_lost') FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT w.attempts,w.first_failed_at,(w.status='written'),w.audit_deadline,w.audit_checks INTO v_attempts,v_failed,v_audit,v_deadline,v_checks FROM public.ledger_writes w
    WHERE w.shop_id=p_shop AND w.id=p_write AND w.ledger_row_id=v_row AND ((w.next_attempt_at=p_lease AND w.status IN ('pending','retrying','alerted')) OR (w.audit_due_at=p_lease AND w.status='written')) FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF v_purged IS NOT NULL THEN
    IF v_audit THEN
      UPDATE public.ledger_writes SET audit_due_at=NULL,audit_deadline=NULL,write_uncertain=false,checkpoint_hashes=NULL WHERE shop_id=p_shop AND id=p_write;
    ELSE
      UPDATE public.ledger_writes SET status='unlinked',next_attempt_at=NULL,write_uncertain=false,write_in_flight=false,checkpoint_hashes=NULL,resume_needs_audit=false WHERE shop_id=p_shop AND id=p_write;
    END IF;
    UPDATE public.ledger_links SET write_lease_id=NULL,write_lease_until=NULL WHERE shop_id=p_shop AND id=v_link;
    RETURN true;
  END IF;
  IF p_result='overflow' THEN
    IF v_audit THEN
      UPDATE public.ledger_writes SET audit_due_at=p_now WHERE shop_id=p_shop AND id=p_write;
    ELSE
      UPDATE public.ledger_writes SET write_in_flight=false,next_attempt_at=p_now WHERE shop_id=p_shop AND id=p_write;
    END IF;
    INSERT INTO public.owner_tasks(shop_id,kind,event_key,opened_at) VALUES(p_shop,'ledger_relink','task:ledger_columns:'||v_link::text,p_now)
      ON CONFLICT(shop_id,event_key) DO UPDATE SET closed_at=NULL RETURNING id INTO v_task;
    INSERT INTO public.owner_alerts(shop_id,kind,event_key,owner_task_id,next_attempt_at,created_at)
      VALUES(p_shop,'ledger_failing','alert:ledger_columns:'||v_link::text,v_task,p_now,p_now) ON CONFLICT(shop_id,event_key) DO NOTHING;
    UPDATE public.ledger_links SET write_lease_id=NULL,write_lease_until=NULL WHERE shop_id=p_shop AND id=v_link;
    UPDATE public.shops SET ledger_write_enabled=false WHERE id=p_shop;
    RETURN true;
  END IF;
  IF NOT v_audit THEN UPDATE public.ledger_writes SET write_in_flight=false, checkpoint_hashes=CASE WHEN p_result IN ('written','conflict') OR (p_result='retry' AND NOT write_uncertain) THEN NULL ELSE checkpoint_hashes END WHERE shop_id=p_shop AND id=p_write; END IF;
  IF v_audit AND p_result IN ('audit_ok','audit_duplicate','audit_missing','audit_retry') THEN
    IF p_result='audit_missing' THEN
      UPDATE public.ledger_writes SET status='pending',written_at=NULL,next_attempt_at=p_now,write_uncertain=false,audit_due_at=NULL,audit_deadline=NULL,audit_repair_link_id=v_link WHERE shop_id=p_shop AND id=p_write;
    ELSE
      UPDATE public.ledger_writes SET audit_checks=least(v_checks+1,48),
        audit_due_at=CASE WHEN v_checks+1>=48 OR p_now>=v_deadline THEN NULL ELSE least(p_now+interval '30 minutes',v_deadline) END,
        audit_deadline=CASE WHEN v_checks+1>=48 OR p_now>=v_deadline THEN NULL ELSE v_deadline END,
        write_uncertain=CASE WHEN v_checks+1>=48 OR p_now>=v_deadline THEN false ELSE true END WHERE shop_id=p_shop AND id=p_write;
      IF p_result='audit_ok' AND EXISTS (SELECT 1 FROM public.owner_tasks WHERE shop_id=p_shop AND event_key='task:ledger_duplicate:'||v_order::text AND closed_at IS NULL) THEN
        UPDATE public.ledger_writes SET status='pending',written_at=NULL,next_attempt_at=p_now,write_uncertain=false,audit_due_at=NULL,audit_deadline=NULL,audit_repair_link_id=v_link WHERE shop_id=p_shop AND id=p_write;
      END IF;
      IF p_result='audit_duplicate' THEN
        INSERT INTO public.owner_tasks(shop_id,kind,event_key,order_id,opened_at) VALUES(p_shop,'ledger_relink','task:ledger_duplicate:'||v_order::text,v_order,p_now) ON CONFLICT(shop_id,event_key) DO UPDATE SET closed_at=NULL RETURNING id INTO v_task;
        IF v_task IS NOT NULL THEN INSERT INTO public.owner_alerts(shop_id,kind,event_key,owner_task_id,next_attempt_at,created_at) VALUES(p_shop,'ledger_failing','alert:ledger_duplicate:'||v_order::text,v_task,p_now,p_now) ON CONFLICT(shop_id,event_key) DO NOTHING; END IF;
      END IF;
      IF p_result<>'audit_ok' AND (v_checks+1>=48 OR p_now>=v_deadline) AND EXISTS (SELECT 1 FROM public.owner_tasks WHERE shop_id=p_shop AND event_key='task:ledger_duplicate:'||v_order::text AND closed_at IS NULL) THEN
        UPDATE public.ledger_writes SET status='retrying',written_at=NULL,next_attempt_at=p_now+interval '5 minutes',last_error_kind='duplicate',audit_repair_link_id=v_link WHERE shop_id=p_shop AND id=p_write;
      END IF;
    END IF;
  ELSIF v_audit OR p_result IN ('audit_ok','audit_duplicate','audit_missing','audit_retry') THEN RETURN false;
  ELSIF p_result='written' THEN
    UPDATE public.ledger_writes SET status='written',written_at=p_now,next_attempt_at=NULL,last_error_kind=NULL,audit_repair_link_id=NULL,
      audit_due_at=CASE WHEN write_uncertain OR resume_needs_audit THEN p_now+interval '30 minutes' END,
      audit_deadline=CASE WHEN write_uncertain OR resume_needs_audit THEN p_now+interval '24 hours' END,audit_checks=0,write_uncertain=write_uncertain OR resume_needs_audit,resume_needs_audit=false WHERE shop_id=p_shop AND id=p_write;
    UPDATE public.ledger_rows SET confirmed_target_key=NULL,first_written_at=coalesce(first_written_at,p_now),last_written_at=p_now,sheet_hash=coalesce(p_columns->>'sheetHash',sheet_hash), sheet_key_version=coalesce(p_columns->>'keyVersion',sheet_key_version), sheet_hashes=CASE WHEN p_columns ? 'sheetHash' AND p_columns ? 'targetKey' THEN pg_catalog.jsonb_build_object(p_columns->>'targetKey',pg_catalog.jsonb_build_object(pg_catalog.replace(p_write::text,'-',''),p_columns->>'sheetHash')) ELSE sheet_hashes END WHERE shop_id=p_shop AND id=v_row;
    UPDATE public.owner_tasks SET closed_at=p_now WHERE shop_id=p_shop AND event_key='task:ledger_duplicate:'||v_order::text AND closed_at IS NULL;
    UPDATE public.owner_tasks SET closed_at=p_now WHERE shop_id=p_shop AND event_key='task:ledger_conflict:'||v_order::text AND closed_at IS NULL;
    UPDATE public.owner_tasks SET closed_at=p_now WHERE shop_id=p_shop AND event_key='task:ledger_columns:'||v_link::text AND closed_at IS NULL;
    UPDATE public.ledger_links SET status='linked',our_columns=coalesce(p_columns-ARRAY['sheetHash','targetKey','keyVersion'],our_columns) WHERE shop_id=p_shop AND id=v_link;
    IF NOT EXISTS (SELECT 1 FROM public.ledger_writes WHERE shop_id=p_shop AND status<>'written') THEN
      UPDATE public.owner_tasks SET closed_at=p_now WHERE shop_id=p_shop AND event_key='task:ledger_relink:'||v_link::text AND closed_at IS NULL;
      UPDATE public.ledger_links SET failure_alerted_at=NULL WHERE shop_id=p_shop AND id=v_link;
    END IF;
  ELSIF p_result='conflict' THEN
    UPDATE public.ledger_writes SET status='unlinked',next_attempt_at=NULL,last_error_kind='conflict' WHERE shop_id=p_shop AND id=p_write;
    INSERT INTO public.owner_tasks(shop_id,kind,event_key,order_id,opened_at) VALUES(p_shop,'ledger_relink','task:ledger_conflict:'||v_order::text,v_order,p_now)
      ON CONFLICT(shop_id,event_key) DO UPDATE SET closed_at=NULL RETURNING id INTO v_task;
    INSERT INTO public.owner_alerts(shop_id,kind,event_key,owner_task_id,next_attempt_at,created_at)
      VALUES(p_shop,'ledger_failing','alert:ledger_conflict:'||v_order::text,v_task,p_now,p_now) ON CONFLICT(shop_id,event_key) DO NOTHING;
    FOR v_affected IN SELECT id FROM pg_catalog.unnest(v_affected_ids) AS ids(id) WHERE id<>v_order LOOP
      UPDATE public.ledger_writes w SET status='unlinked',next_attempt_at=NULL,last_error_kind='conflict'
        FROM public.ledger_rows r WHERE r.shop_id=p_shop AND r.order_id=v_affected AND w.shop_id=r.shop_id AND w.ledger_row_id=r.id AND w.status IN ('pending','retrying','alerted');
      INSERT INTO public.owner_tasks(shop_id,kind,event_key,order_id,opened_at) VALUES(p_shop,'ledger_relink','task:ledger_conflict:'||v_affected::text,v_affected,p_now)
        ON CONFLICT(shop_id,event_key) DO UPDATE SET closed_at=NULL RETURNING id INTO v_task;
      INSERT INTO public.owner_alerts(shop_id,kind,event_key,owner_task_id,next_attempt_at,created_at)
        VALUES(p_shop,'ledger_failing','alert:ledger_conflict:'||v_affected::text,v_task,p_now,p_now) ON CONFLICT(shop_id,event_key) DO NOTHING;
    END LOOP;
  ELSIF p_result='duplicate' THEN
    UPDATE public.ledger_writes SET status='unlinked',next_attempt_at=NULL,resume_needs_audit=resume_needs_audit OR write_uncertain,write_uncertain=false,write_in_flight=false,checkpoint_hashes=NULL,last_error_kind='duplicate' WHERE shop_id=p_shop AND id=p_write;
    INSERT INTO public.owner_tasks(shop_id,kind,event_key,order_id,opened_at) VALUES(p_shop,'ledger_relink','task:ledger_duplicate:'||v_order::text,v_order,p_now)
      ON CONFLICT(shop_id,event_key) DO UPDATE SET closed_at=NULL RETURNING id INTO v_task;
    IF v_task IS NOT NULL THEN
      INSERT INTO public.owner_alerts(shop_id,kind,event_key,owner_task_id,next_attempt_at,created_at)
        VALUES(p_shop,'ledger_failing','alert:ledger_duplicate:'||v_order::text,v_task,p_now,p_now) ON CONFLICT(shop_id,event_key) DO NOTHING;
    END IF;
  ELSE
    v_failed:=coalesce(v_failed,p_now);
    v_delay:=CASE v_attempts WHEN 1 THEN interval '1 minute' WHEN 2 THEN interval '5 minutes' WHEN 3 THEN interval '30 minutes' WHEN 4 THEN interval '2 hours' WHEN 5 THEN interval '6 hours' ELSE interval '1 day' END;
    UPDATE public.ledger_writes SET status=CASE WHEN p_result='auth_lost' OR v_alerted IS NOT NULL OR p_now>=v_failed+interval '24 hours' THEN 'alerted' ELSE 'retrying' END,
      first_failed_at=v_failed,write_uncertain=write_uncertain OR p_result='uncertain',last_error_kind=CASE WHEN p_result='auth_lost' THEN 'auth_lost' ELSE 'unavailable' END,
      next_attempt_at=CASE WHEN p_result='uncertain' THEN pg_catalog.statement_timestamp()+interval '5 minutes' WHEN p_result='auth_lost' OR v_alerted IS NOT NULL OR p_now>=v_failed+interval '24 hours'
        THEN p_now+interval '1 day' ELSE least(p_now+v_delay,v_failed+interval '24 hours') END WHERE shop_id=p_shop AND id=p_write;
    IF (p_result='auth_lost' OR p_now>=v_failed+interval '24 hours') AND v_alerted IS NULL THEN
      INSERT INTO public.owner_tasks(shop_id,kind,event_key,opened_at) VALUES(p_shop,'ledger_relink','task:ledger_relink:'||v_link::text,p_now)
        ON CONFLICT(shop_id,event_key) DO UPDATE SET closed_at=NULL,opened_at=excluded.opened_at RETURNING id INTO v_task;
      INSERT INTO public.owner_alerts(shop_id,kind,event_key,owner_task_id,next_attempt_at,created_at)
        VALUES(p_shop,'ledger_failing','alert:ledger_failing:'||p_write::text,v_task,p_now,p_now) ON CONFLICT(shop_id,event_key) DO NOTHING;
      UPDATE public.ledger_links SET failure_alerted_at=p_now WHERE shop_id=p_shop AND id=v_link;
    END IF;
    IF p_result='auth_lost' THEN UPDATE public.ledger_links SET status='auth_lost' WHERE shop_id=p_shop AND id=v_link; END IF;
  END IF;
  UPDATE public.ledger_links SET write_lease_id=NULL,write_lease_until=NULL WHERE shop_id=p_shop AND id=v_link;
  RETURN true;
END
$fn$;
