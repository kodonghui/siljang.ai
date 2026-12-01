-- TBL-064 ledger_rollbacks (CTX-009) ← SPEC-064, SPEC-065 | terms: none
CREATE TABLE ledger_rollbacks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 작업 ID
  shop_id uuid NOT NULL, -- 가게 ID
  order_id uuid NOT NULL, -- 주문 ID
  link_id uuid NOT NULL, -- 요청을 보낼 때의 연결 ID
  spreadsheet_id text NOT NULL, -- 원래 스프레드시트 ID
  sheet_id integer NOT NULL CHECK (sheet_id >= 0), -- 원래 탭의 고정 ID
  column_proof text NOT NULL CHECK (column_proof ~ '^c1[.][a-z0-9]{1,3}[.][01][.][A-Za-z0-9_-]{43}$'), -- 전송한 장부 열의 소유 표지
  event_id text NOT NULL CHECK (event_id ~ '^[0-9a-f]{32}$'), -- 시트에서 대조할 이벤트 키
  attempt_id uuid NOT NULL, -- 외부 쓰기 시도 ID
  status text NOT NULL CHECK (status IN ('sending','pending','done')), -- 전송 중·되돌리기 대기·완료
  reason text NOT NULL DEFAULT 'privacy_purge' CHECK (reason IN ('privacy_purge','link_changed')), -- 대기를 등록한 이유
  check_state text NOT NULL DEFAULT 'waiting' CHECK (check_state IN ('waiting','manual','unverified','oversize','attention')), -- 원래 장부의 최근 확인 상태
  send_evidence jsonb, -- 전송과 이전 행 및 개인정보 열의 대조용 HMAC만 보관
  attempts smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 6), -- 현재 연결에서 시작한 되돌리기 시도 수
  retry_link_id uuid, -- 시도 수가 적용되는 연결 ID
  next_attempt_at timestamptz NOT NULL, -- 다음 재시도 또는 작업 임대 만료 시각
  created_at timestamptz NOT NULL DEFAULT now(), -- 최초 기록 시각
  CONSTRAINT ledger_rollbacks_order_fk FOREIGN KEY (shop_id,order_id) REFERENCES orders (shop_id,id) ON DELETE CASCADE,
  CONSTRAINT ledger_rollbacks_event_key UNIQUE (shop_id,order_id,spreadsheet_id,sheet_id,event_id,column_proof)
);
CREATE INDEX ledger_rollbacks_due_idx ON ledger_rollbacks (next_attempt_at) WHERE status = 'pending';
CREATE INDEX ledger_rollbacks_attempt_idx ON ledger_rollbacks (shop_id,attempt_id);
CREATE INDEX ledger_rollbacks_sending_link_idx ON ledger_rollbacks (shop_id,link_id) WHERE status='sending';
COMMENT ON TABLE ledger_rollbacks IS 'TBL-064 장부 되돌리기 작업: 전송과 삭제·연결 변경이 겹친 시트의 식별자와 대조용 서명만 보관';
COMMENT ON COLUMN ledger_rollbacks.id IS '작업 ID';
COMMENT ON COLUMN ledger_rollbacks.shop_id IS '가게 ID';
COMMENT ON COLUMN ledger_rollbacks.order_id IS '주문 ID';
COMMENT ON COLUMN ledger_rollbacks.link_id IS '요청을 보낼 때의 연결 ID';
COMMENT ON COLUMN ledger_rollbacks.spreadsheet_id IS '원래 스프레드시트 ID';
COMMENT ON COLUMN ledger_rollbacks.sheet_id IS '원래 탭의 고정 ID';
COMMENT ON COLUMN ledger_rollbacks.column_proof IS '전송한 장부 열의 소유 표지';
COMMENT ON COLUMN ledger_rollbacks.event_id IS '시트에서 대조할 이벤트 키';
COMMENT ON COLUMN ledger_rollbacks.attempt_id IS '외부 쓰기 시도 ID';
COMMENT ON COLUMN ledger_rollbacks.status IS '전송 중·되돌리기 대기·완료';
COMMENT ON COLUMN ledger_rollbacks.reason IS '대기를 등록한 이유';
COMMENT ON COLUMN ledger_rollbacks.check_state IS '원래 장부의 최근 확인 상태';
COMMENT ON COLUMN ledger_rollbacks.send_evidence IS '전송과 이전 행 및 개인정보 열의 대조용 HMAC만 보관';
COMMENT ON COLUMN ledger_rollbacks.attempts IS '현재 연결에서 시작한 되돌리기 시도 수';
COMMENT ON COLUMN ledger_rollbacks.retry_link_id IS '시도 수가 적용되는 연결 ID';
COMMENT ON COLUMN ledger_rollbacks.next_attempt_at IS '다음 재시도 또는 작업 임대 만료 시각';
COMMENT ON COLUMN ledger_rollbacks.created_at IS '최초 기록 시각';
ALTER TABLE public.ledger_links ADD COLUMN connected_sheet_id integer CHECK (connected_sheet_id >= 0);
COMMENT ON COLUMN public.ledger_links.connected_sheet_id IS '연결할 때 확인한 구글 탭 ID. 같은 파일의 다른 탭은 되돌리기를 재개하지 않음';

CREATE FUNCTION public.set_ledger_connected_sheet() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog AS $fn$
BEGIN
  NEW.connected_sheet_id := (NEW.our_columns->>'sheetId')::integer;
  NEW.our_columns := NEW.our_columns - 'sheetId';
  RETURN NEW;
END
$fn$;
CREATE TRIGGER ledger_links_set_connected_sheet BEFORE INSERT ON public.ledger_links
FOR EACH ROW WHEN (NEW.our_columns ? 'sheetId')
EXECUTE FUNCTION public.set_ledger_connected_sheet();

-- 두 삭제 경로 모두 주문의 기존 personal_data_purged_at 표시와 같은 트랜잭션에서 전송 중 작업을 승격한다.
CREATE FUNCTION public.queue_ledger_rollback() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  UPDATE public.ledger_rollbacks SET status='pending'
  WHERE shop_id=NEW.shop_id AND order_id=NEW.id AND status='sending'
    AND next_attempt_at>pg_catalog.statement_timestamp();
  DELETE FROM public.ledger_rollbacks
  WHERE shop_id=NEW.shop_id AND order_id=NEW.id AND status='sending'
    AND next_attempt_at<=pg_catalog.statement_timestamp();
  RETURN NEW;
END
$fn$;
CREATE TRIGGER orders_queue_ledger_rollback AFTER UPDATE OF personal_data_purged_at ON public.orders
FOR EACH ROW WHEN (OLD.personal_data_purged_at IS NULL AND NEW.personal_data_purged_at IS NOT NULL)
EXECUTE FUNCTION public.queue_ledger_rollback();

-- 연결 해제와 교체는 원래 연결 행을 갱신한다. 외부 호출과 독립적으로 짧게 대기를 보존한다.
CREATE FUNCTION public.queue_unlinked_ledger_send() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  UPDATE public.ledger_rollbacks SET status='pending',reason='link_changed'
  WHERE shop_id=NEW.shop_id AND link_id=NEW.id AND status='sending'
    AND next_attempt_at>pg_catalog.statement_timestamp();
  DELETE FROM public.ledger_rollbacks
  WHERE shop_id=NEW.shop_id AND link_id=NEW.id AND status='sending'
    AND next_attempt_at<=pg_catalog.statement_timestamp();
  RETURN NEW;
END
$fn$;
CREATE TRIGGER ledger_links_queue_unlinked_send AFTER UPDATE OF status ON public.ledger_links
FOR EACH ROW WHEN (OLD.status<>'unlinked' AND NEW.status='unlinked')
EXECUTE FUNCTION public.queue_unlinked_ledger_send();

REVOKE ALL ON FUNCTION public.set_ledger_connected_sheet(),public.queue_ledger_rollback(),public.queue_unlinked_ledger_send() FROM PUBLIC;
DO $revoke_triggers$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=role_name) THEN
      EXECUTE 'REVOKE ALL ON FUNCTION public.set_ledger_connected_sheet(),public.queue_ledger_rollback(),public.queue_unlinked_ledger_send() FROM '
        ||pg_catalog.quote_ident(role_name);
    END IF;
  END LOOP;
END
$revoke_triggers$;

-- 외부 요청 직전의 가게·대상·임대 검증. 외부 호출을 기다리는 행 잠금은 없다.
CREATE FUNCTION siljang_ledger_private.ledger_write_is_current(
  p_shop uuid,p_link uuid,p_write uuid,p_lease timestamptz,p_file text,p_tab text
) RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM public.ledger_links l
    JOIN public.shops s ON s.id=l.shop_id
    JOIN public.ledger_writes w ON w.shop_id=l.shop_id AND w.id=p_write
    JOIN public.ledger_rows r ON r.shop_id=w.shop_id AND r.id=w.ledger_row_id
    JOIN public.orders o ON o.shop_id=r.shop_id AND o.id=r.order_id
    WHERE l.shop_id=p_shop AND l.id=p_link AND l.spreadsheet_id=p_file AND l.sheet_name=p_tab
      AND s.ledger_write_enabled AND o.personal_data_purged_at IS NULL
      AND l.status IN ('linked','auth_lost') AND l.write_lease_id=p_write AND l.write_lease_until=p_lease
      AND p_lease>pg_catalog.statement_timestamp()
      AND ((w.status IN ('pending','retrying','alerted') AND w.next_attempt_at=p_lease)
        OR (w.status='written' AND w.audit_due_at=p_lease))
  )
$fn$;

-- 연결을 교체할 때 이전 사후 확인의 대상은 파일 ID와 고정 탭 ID로 비교한다.
CREATE FUNCTION siljang_ledger_private.create_owner_ledger_with_target(p_shop uuid,p_owner uuid,p_link uuid,p_spreadsheet text,p_sheet text,p_columns jsonb,p_revision text,p_now timestamptz)
RETURNS TABLE(outcome text) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE old_id uuid; old_status text; old_ref text; old_revision text; old_lease timestamptz; old_file text; old_sheet_id integer; new_sheet_id integer;
BEGIN
  IF p_link IS NULL OR p_spreadsheet IS NULL OR p_sheet IS NULL OR p_columns IS NULL OR p_now IS NULL OR NOT pg_catalog.isfinite(p_now) THEN
    RAISE EXCEPTION 'invalid ledger input' USING ERRCODE='22023';
  END IF;
  new_sheet_id := (p_columns->>'sheetId')::integer;
  PERFORM s.id FROM public.shops s WHERE s.id=p_shop AND s.owner_id=p_owner FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT l.id,l.status,l.credential_ref,l.id::text||CASE WHEN l.status='unlinked' THEN '.u' ELSE '.l' END,l.write_lease_until,l.spreadsheet_id,l.connected_sheet_id INTO old_id,old_status,old_ref,old_revision,old_lease,old_file,old_sheet_id
    FROM public.ledger_links l WHERE l.shop_id=p_shop
    ORDER BY (l.status<>'unlinked') DESC,l.linked_at DESC,l.id DESC LIMIT 1 FOR UPDATE;
  IF (old_id IS NULL AND p_revision IS NOT NULL) OR (old_id IS NOT NULL AND p_revision IS DISTINCT FROM old_revision) THEN
    RETURN QUERY SELECT 'conflict'::text; RETURN;
  END IF;
  IF old_id IS NOT NULL AND old_status<>'unlinked' THEN
    UPDATE public.ledger_links SET status='unlinked', unlinked_at=least(p_now,pg_catalog.statement_timestamp()) WHERE shop_id=p_shop AND id=old_id;
    IF pg_catalog.to_regclass('vault.secrets') IS NOT NULL THEN
      EXECUTE 'DELETE FROM vault.secrets WHERE id::text=$1 AND name=$2' USING old_ref, 'siljang-ledger:'||p_shop::text||':'||old_id::text;
    END IF;
  END IF;
  INSERT INTO public.ledger_links(id,shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref,linked_at)
    VALUES(p_link,p_shop,p_spreadsheet,p_sheet,p_columns,pg_catalog.gen_random_uuid()::text,least(p_now,pg_catalog.statement_timestamp()));
  IF old_id IS NOT NULL AND (old_file IS DISTINCT FROM p_spreadsheet OR old_sheet_id IS NULL OR new_sheet_id IS NULL
    OR old_sheet_id IS DISTINCT FROM new_sheet_id) THEN
    UPDATE public.ledger_writes SET checkpoint_hashes=NULL,write_uncertain=false,write_in_flight=false WHERE shop_id=p_shop AND status<>'written' AND checkpoint_hashes IS NOT NULL;
    UPDATE public.ledger_writes SET audit_due_at=NULL,audit_deadline=NULL,write_uncertain=false WHERE shop_id=p_shop AND status='written' AND audit_due_at IS NOT NULL;
    UPDATE public.ledger_writes w SET status='written',
      written_at=coalesce((SELECT r.last_written_at FROM public.ledger_rows r WHERE r.shop_id=p_shop AND r.id=w.ledger_row_id),
        pg_catalog.statement_timestamp()),
      next_attempt_at=NULL,write_uncertain=false,write_in_flight=false,audit_due_at=NULL,audit_deadline=NULL,audit_repair_link_id=NULL
    WHERE w.shop_id=p_shop AND w.status<>'written' AND EXISTS (
      SELECT 1 FROM public.ledger_links origin WHERE origin.shop_id=w.shop_id AND origin.id=w.audit_repair_link_id
        AND (origin.spreadsheet_id IS DISTINCT FROM p_spreadsheet OR origin.connected_sheet_id IS NULL
          OR new_sheet_id IS NULL OR origin.connected_sheet_id IS DISTINCT FROM new_sheet_id)
    );
  END IF;
  -- 재인증은 확인이 아니다. 충돌·중복 주문은 사장님의 주문별 확인까지 보류한다.
  UPDATE public.ledger_writes w SET status='pending',next_attempt_at=greatest(pg_catalog.statement_timestamp(),coalesce(old_lease,pg_catalog.statement_timestamp()), CASE WHEN write_uncertain THEN coalesce(next_attempt_at,pg_catalog.statement_timestamp()) ELSE pg_catalog.statement_timestamp() END)
    WHERE w.shop_id=p_shop AND w.status IN ('unlinked','alerted','retrying','pending')
      AND NOT EXISTS (SELECT 1 FROM public.ledger_rows r JOIN public.owner_tasks t ON t.shop_id=r.shop_id AND t.order_id=r.order_id
        WHERE r.shop_id=p_shop AND r.id=w.ledger_row_id AND t.closed_at IS NULL
          AND t.event_key IN ('task:ledger_conflict:'||r.order_id::text,'task:ledger_duplicate:'||r.order_id::text));
  RETURN QUERY SELECT CASE WHEN old_id IS NULL THEN 'created' ELSE 'relinked' END;
END
$fn$;

-- 기존 임대와 같은 연결에서 고정 탭 ID를 돌려준다.
CREATE FUNCTION siljang_ledger_private.claim_ledger_write_with_target(p_shop uuid,p_write uuid,p_lease timestamptz)
RETURNS TABLE(link_id uuid,spreadsheet_id text,sheet_name text,row_values jsonb,uncertain boolean,auditing boolean,
  order_id uuid,expected_hash text,expected_hashes jsonb,checkpoint_hashes jsonb,sheet_key_version text,
  confirmed_target_key text,connected_sheet_id integer)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT w.*,l.connected_sheet_id
  FROM siljang_ledger_private.claim_ledger_write(p_shop,p_write,p_lease) w
  JOIN public.ledger_links l ON l.shop_id=p_shop AND l.id=w.link_id
$fn$;

-- 일반 쓰기와 복원이 보내기 직전에 원문 없는 전송 기록을 남긴다.
-- 연결과 주문 잠금은 이 문장 안에서만 유지한다. 연결 변경 또는 삭제가 먼저 끝나면 전송하지 않는다.
CREATE FUNCTION siljang_ledger_private.begin_ledger_send(
  p_shop uuid,p_link uuid,p_write uuid,p_lease timestamptz,p_sheet integer,
  p_key_version text,p_checkpoint_key_version text,p_target text,p_rows jsonb,p_attempt uuid,p_column_proof text
) RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='3s' AS $fn$
  WITH connection AS MATERIALIZED (
    SELECT l.spreadsheet_id FROM public.ledger_links l
    WHERE l.shop_id=p_shop AND l.id=p_link AND l.status IN ('linked','auth_lost')
      AND l.write_lease_id=p_write AND l.write_lease_until=p_lease
      AND (l.connected_sheet_id IS NULL OR l.connected_sheet_id=p_sheet)
    FOR SHARE OF l
  ), eligible AS MATERIALIZED (
    SELECT o.id AS order_id,l.spreadsheet_id,candidate."eventId" AS event_id,
      CASE WHEN candidate.evidence IS NOT NULL THEN pg_catalog.jsonb_build_object(
        'version',2,'sentDigest',candidate.digest,'keyVersion',p_checkpoint_key_version,
        'previousDigest',candidate.evidence->>'previousDigest','fields',COALESCE((
          SELECT pg_catalog.jsonb_agg(pg_catalog.jsonb_build_object('column',(field->>'column')::integer,
            'valueDigest',field->>'valueDigest','peersDigest',field->>'peersDigest'))
          FROM pg_catalog.jsonb_array_elements(candidate.evidence->'fields') AS f(field)
        ),'[]'::jsonb)) END AS evidence
    FROM public.orders o
    JOIN public.ledger_rows r ON r.shop_id=o.shop_id AND r.order_id=o.id
    JOIN pg_catalog.jsonb_to_recordset(CASE WHEN pg_catalog.jsonb_typeof(p_rows)='array'
      THEN CASE WHEN pg_catalog.jsonb_array_length(p_rows)<=5000 THEN p_rows ELSE '[]'::jsonb END
      ELSE '[]'::jsonb END) candidate("orderId" uuid,"eventId" text,digest text,evidence jsonb) ON candidate."orderId"=o.id
    JOIN public.ledger_writes w ON w.shop_id=o.shop_id AND w.id=p_write
    CROSS JOIN connection l
    JOIN public.shops s ON s.id=o.shop_id
    WHERE o.shop_id=p_shop AND o.personal_data_purged_at IS NULL
      AND s.ledger_write_enabled AND p_lease>pg_catalog.statement_timestamp()
      AND w.status IN ('pending','retrying','alerted') AND w.next_attempt_at=p_lease AND w.write_in_flight
      AND candidate."eventId" ~ '^[0-9a-f]{32}$' AND candidate.digest ~ '^[A-Za-z0-9_-]{43}$'
      AND (candidate.evidence IS NULL OR CASE
        WHEN pg_catalog.jsonb_typeof(candidate.evidence->'fields')='array' THEN
          candidate.evidence->'version'='2'::jsonb AND pg_catalog.jsonb_array_length(candidate.evidence->'fields')<=4
          AND (candidate.evidence->>'previousDigest' IS NULL OR candidate.evidence->>'previousDigest' ~ '^[A-Za-z0-9_-]{43}$')
          AND NOT EXISTS (
            SELECT 1 FROM pg_catalog.jsonb_array_elements(candidate.evidence->'fields') AS f(field)
            WHERE (field->>'column' IN ('1','2','4','5') AND field->>'valueDigest' ~ '^[A-Za-z0-9_-]{43}$'
              AND field->>'peersDigest' ~ '^[A-Za-z0-9_-]{43}$') IS NOT TRUE
          ) ELSE false END)
      AND w.checkpoint_hashes->>'keyVersion'=p_checkpoint_key_version
      AND (
        (w.ledger_row_id=r.id AND candidate."eventId"=replace(p_write::text,'-','')
          AND w.checkpoint_hashes->>'sentDigest'=candidate.digest)
        OR ((o.finished_at IS NULL OR o.finished_at>pg_catalog.statement_timestamp()-interval '30 days')
          AND r.confirmed_target_key IS NULL AND r.sheet_key_version=p_key_version
          AND r.sheet_hashes->p_target->>candidate."eventId"=candidate.digest
          AND EXISTS (
            SELECT 1 FROM pg_catalog.jsonb_to_recordset(w.checkpoint_hashes->'rows') saved("orderId" uuid,digest text)
            WHERE saved."orderId"=o.id AND saved.digest=candidate.digest
          ))
      )
    ORDER BY o.id FOR SHARE OF o
  )
  INSERT INTO public.ledger_rollbacks AS q
    (shop_id,order_id,link_id,spreadsheet_id,sheet_id,column_proof,event_id,attempt_id,status,send_evidence,next_attempt_at)
  SELECT p_shop,e.order_id,p_link,e.spreadsheet_id,p_sheet,p_column_proof,e.event_id,p_attempt,'sending',e.evidence,
    greatest(p_lease,pg_catalog.statement_timestamp())+interval '5 minutes'
  FROM eligible e
  ON CONFLICT ON CONSTRAINT ledger_rollbacks_event_key DO UPDATE
    SET attempt_id=excluded.attempt_id,link_id=excluded.link_id,status='sending',reason='privacy_purge',
      send_evidence=excluded.send_evidence,check_state='waiting',attempts=0,retry_link_id=NULL,
      next_attempt_at=greatest(q.next_attempt_at,excluded.next_attempt_at)
    WHERE (q.status='sending' AND q.link_id=excluded.link_id)
       OR (q.status IN ('pending','done') AND q.reason='link_changed' AND q.link_id<>excluded.link_id)
  RETURNING q.order_id
$fn$;

-- 응답을 확인했을 때만 보내기 기록을 정리한다. 삭제 또는 실행 중단으로 승격된 작업은 보존한다.
CREATE FUNCTION siljang_ledger_private.finish_ledger_send(p_shop uuid,p_attempt uuid)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='3s' AS $fn$
BEGIN
  PERFORM l.id FROM public.ledger_links l
  WHERE l.shop_id=p_shop AND EXISTS (
    SELECT 1 FROM public.ledger_rollbacks q WHERE q.shop_id=l.shop_id AND q.link_id=l.id
      AND q.attempt_id=p_attempt AND q.status='sending'
  ) ORDER BY l.id FOR SHARE OF l;
  PERFORM o.id FROM public.orders o
  WHERE o.shop_id=p_shop AND EXISTS (
    SELECT 1 FROM public.ledger_rollbacks q WHERE q.shop_id=o.shop_id AND q.order_id=o.id AND q.attempt_id=p_attempt
  ) ORDER BY o.id FOR SHARE OF o;
  UPDATE public.ledger_rollbacks q SET status='pending',
    reason=CASE WHEN l.status='unlinked' THEN 'link_changed' ELSE 'privacy_purge' END
  FROM public.orders o JOIN public.ledger_links l ON l.shop_id=o.shop_id
  WHERE q.shop_id=p_shop AND q.attempt_id=p_attempt AND q.status='sending'
    AND o.shop_id=q.shop_id AND o.id=q.order_id AND l.id=q.link_id
    AND ((l.status='unlinked' AND l.unlinked_at<q.next_attempt_at)
      OR (o.personal_data_purged_at IS NOT NULL AND q.next_attempt_at>pg_catalog.statement_timestamp()));
  DELETE FROM public.ledger_rollbacks WHERE shop_id=p_shop AND attempt_id=p_attempt AND status='sending';
END
$fn$;

-- 응답 유실 뒤 이벤트와 행 서명이 확인된 정상 쓰기의 전송 기록만 제거한다.
CREATE FUNCTION siljang_ledger_private.reconcile_ledger_send(
  p_shop uuid,p_link uuid,p_write uuid,p_lease timestamptz,p_sheet integer,p_column_proof text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='3s' AS $fn$
DECLARE v_order uuid; v_file text; v_digest text; v_sheet integer;
BEGIN
  PERFORM l.id FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.id=p_link
    AND l.status IN ('linked','auth_lost') FOR SHARE OF l;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT o.id,l.spreadsheet_id,w.checkpoint_hashes->>'sentDigest',l.connected_sheet_id
    INTO v_order,v_file,v_digest,v_sheet FROM public.ledger_writes w
  JOIN public.ledger_rows r ON r.shop_id=w.shop_id AND r.id=w.ledger_row_id
  JOIN public.orders o ON o.shop_id=r.shop_id AND o.id=r.order_id
  JOIN public.ledger_links l ON l.shop_id=w.shop_id AND l.id=p_link
  WHERE w.shop_id=p_shop AND w.id=p_write AND o.personal_data_purged_at IS NULL
    AND siljang_ledger_private.ledger_write_is_current(p_shop,p_link,p_write,p_lease,l.spreadsheet_id,l.sheet_name)
  FOR SHARE OF o;
  IF FOUND THEN
    -- 같은 탭에서 재조회로 채택한 살아 있는 주문은 수동 정리 대기에서 제외한다.
    UPDATE public.ledger_rollbacks q SET status='done',send_evidence=NULL,check_state='waiting'
    WHERE q.shop_id=p_shop AND q.order_id=v_order AND q.reason='link_changed' AND q.status='pending'
      AND q.spreadsheet_id=v_file AND q.sheet_id=p_sheet AND q.sheet_id=v_sheet
      AND q.column_proof=p_column_proof AND q.event_id=replace(p_write::text,'-','')
      AND q.send_evidence->>'sentDigest'=v_digest;
    DELETE FROM public.ledger_rollbacks q WHERE q.shop_id=p_shop AND q.order_id=v_order
      AND q.link_id=p_link AND q.spreadsheet_id=v_file AND q.sheet_id=p_sheet AND q.column_proof=p_column_proof
      AND q.event_id=replace(p_write::text,'-','') AND q.status='sending';
  END IF;
END
$fn$;

-- 연결 해제 시 작업은 보존되고, 정확히 같은 스프레드시트와 탭을 연결하면 다시 실행 대상이 된다.
CREATE FUNCTION siljang_ledger_private.ledger_rollback_link(p_shop uuid,p_job uuid)
RETURNS uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT l.id FROM public.ledger_rollbacks q
  JOIN public.ledger_links l ON l.shop_id=q.shop_id AND l.spreadsheet_id=q.spreadsheet_id
  WHERE q.shop_id=p_shop AND q.id=p_job AND q.status='pending' AND l.status='linked'
    AND (l.connected_sheet_id=q.sheet_id OR (l.connected_sheet_id IS NULL AND l.id=q.link_id))
$fn$;

CREATE FUNCTION siljang_ledger_private.ledger_rollback_retryable(p_shop uuid,p_job uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT EXISTS (
    SELECT 1 FROM public.ledger_rollbacks q
    JOIN LATERAL (SELECT siljang_ledger_private.ledger_rollback_link(p_shop,p_job) AS id) active ON active.id IS NOT NULL
    WHERE q.shop_id=p_shop AND q.id=p_job AND q.status='pending'
      AND (q.attempts<6 OR q.retry_link_id IS DISTINCT FROM active.id)
  )
$fn$;

CREATE FUNCTION siljang_ledger_private.lease_ledger_rollback(p_shop uuid,p_job uuid,p_lease timestamptz)
RETURNS TABLE(link_id uuid,spreadsheet_id text,sheet_name text,sheet_id integer,order_id uuid,event_id text,column_proof text,envelope text,send_evidence jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE v_link public.ledger_links%ROWTYPE; v_envelope text; v_purged_at timestamptz;
v_now timestamptz := pg_catalog.statement_timestamp();
BEGIN
  SELECT l.* INTO v_link FROM public.ledger_links l
    WHERE l.shop_id=p_shop AND l.id=siljang_ledger_private.ledger_rollback_link(p_shop,p_job)
      AND l.status='linked' FOR UPDATE OF l SKIP LOCKED;
  IF NOT FOUND OR p_lease IS NULL OR p_lease<=v_now OR p_lease>v_now+interval '5 minutes'
    OR v_link.write_lease_until>v_now THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM public.ledger_rollbacks q
    WHERE q.shop_id=p_shop AND q.id=p_job AND q.reason='link_changed') THEN
    -- 주문 삭제가 진행 중이면 그 트랜잭션과 기다리지 않고 다음 차례로 넘긴다.
    SELECT o.personal_data_purged_at INTO v_purged_at FROM public.orders o
    JOIN public.ledger_rollbacks q ON q.shop_id=o.shop_id AND q.order_id=o.id
    WHERE q.shop_id=p_shop AND q.id=p_job FOR SHARE OF o SKIP LOCKED;
    IF NOT FOUND THEN RETURN; END IF;
    IF v_purged_at IS NULL THEN
      UPDATE public.ledger_rollbacks q SET status='done',send_evidence=NULL,check_state='waiting'
      WHERE q.shop_id=p_shop AND q.id=p_job AND q.status='pending' AND q.next_attempt_at<=v_now;
      RETURN;
    END IF;
  END IF;
  -- 일반 쓰기와 같은 구글 호출 한도와 연결의 작업 임대를 사용한다.
  PERFORM pg_catalog.pg_advisory_xact_lock(157,1);
  DELETE FROM siljang_ledger_private.ledger_call_slots WHERE started_at<=v_now-interval '60 seconds';
  IF (SELECT count(*) FROM siljang_ledger_private.ledger_call_slots)>=5 THEN RETURN; END IF;
  UPDATE public.ledger_rollbacks q SET next_attempt_at=p_lease, retry_link_id=v_link.id,check_state='waiting',
    attempts=CASE WHEN q.retry_link_id=v_link.id THEN q.attempts+1 ELSE 1 END
  WHERE q.shop_id=p_shop AND q.id=p_job AND q.status='pending' AND q.next_attempt_at<=v_now
    AND (q.attempts<6 OR q.retry_link_id IS DISTINCT FROM v_link.id);
  IF NOT FOUND THEN RETURN; END IF;
  INSERT INTO siljang_ledger_private.ledger_call_slots(started_at) VALUES(v_now);
  UPDATE public.ledger_links SET write_lease_id=p_job,write_lease_until=p_lease
    WHERE shop_id=p_shop AND id=v_link.id;
  IF pg_catalog.to_regclass('vault.decrypted_secrets') IS NOT NULL THEN
    EXECUTE 'SELECT decrypted_secret FROM vault.decrypted_secrets WHERE id::text=$1 AND name=$2'
      INTO v_envelope USING v_link.credential_ref, 'siljang-ledger:'||p_shop::text||':'||v_link.id::text;
  END IF;
  RETURN QUERY SELECT v_link.id,q.spreadsheet_id,v_link.sheet_name,q.sheet_id,q.order_id,q.event_id,q.column_proof,
    CASE WHEN v_envelope ~ '^v[1-9][0-9]{0,2}:[A-Za-z0-9_-]{39,}$' AND length(v_envelope)<=12000 THEN v_envelope END,
    q.send_evidence
    FROM public.ledger_rollbacks q WHERE q.shop_id=p_shop AND q.id=p_job;
END
$fn$;

CREATE FUNCTION siljang_ledger_private.ledger_rollback_is_current(
  p_shop uuid,p_job uuid,p_lease timestamptz,p_link uuid
) RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT p_lease>pg_catalog.statement_timestamp()
    AND siljang_ledger_private.ledger_rollback_link(p_shop,p_job)=p_link
    AND EXISTS (SELECT 1 FROM public.ledger_rollbacks q WHERE q.shop_id=p_shop AND q.id=p_job
      AND q.next_attempt_at=p_lease)
    AND EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.id=p_link
      AND l.write_lease_id=p_job AND l.write_lease_until=p_lease)
$fn$;

CREATE FUNCTION siljang_ledger_private.finish_ledger_rollback(
  p_shop uuid,p_job uuid,p_lease timestamptz,p_link uuid,p_result text
) RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  UPDATE public.ledger_rollbacks q SET status=CASE WHEN p_result='cleared' AND
    siljang_ledger_private.ledger_rollback_link(p_shop,p_job)=p_link THEN 'done' ELSE 'pending' END,
    send_evidence=CASE WHEN p_result='cleared' AND
      siljang_ledger_private.ledger_rollback_link(p_shop,p_job)=p_link THEN NULL ELSE q.send_evidence END,
    check_state=CASE WHEN p_result IN ('manual','unverified','oversize','attention') THEN p_result ELSE 'waiting' END,
    attempts=CASE WHEN p_result IN ('attention','auth_lost','oversize') THEN 6 ELSE q.attempts END,
    next_attempt_at=pg_catalog.statement_timestamp()+
      CASE WHEN p_result IN ('attention','auth_lost','oversize') OR q.attempts>=6
        OR siljang_ledger_private.ledger_rollback_link(p_shop,p_job) IS DISTINCT FROM p_link THEN interval '0'
        ELSE CASE q.attempts WHEN 1 THEN interval '30 minutes' WHEN 2 THEN interval '2 hours'
          WHEN 3 THEN interval '6 hours' ELSE interval '1 day' END
      END
  WHERE q.shop_id=p_shop AND q.id=p_job AND q.status='pending' AND q.next_attempt_at=p_lease;
  IF FOUND THEN
    UPDATE public.ledger_links SET write_lease_id=NULL,write_lease_until=NULL,
      status=CASE WHEN p_result='auth_lost' AND status='linked' THEN 'auth_lost' ELSE status END
      WHERE shop_id=p_shop AND id=p_link AND write_lease_id=p_job AND write_lease_until=p_lease;
  END IF;
END
$fn$;

REVOKE ALL ON TABLE public.ledger_rollbacks FROM PUBLIC;
DO $acl$
DECLARE role_name text; signature text;
BEGIN
  FOREACH signature IN ARRAY ARRAY[
    'ledger_write_is_current(uuid,uuid,uuid,timestamptz,text,text)',
    'claim_ledger_write_with_target(uuid,uuid,timestamptz)',
    'create_owner_ledger_with_target(uuid,uuid,uuid,text,text,jsonb,text,timestamptz)',
    'begin_ledger_send(uuid,uuid,uuid,timestamptz,integer,text,text,text,jsonb,uuid,text)',
    'finish_ledger_send(uuid,uuid)', 'reconcile_ledger_send(uuid,uuid,uuid,timestamptz,integer,text)',
    'ledger_rollback_link(uuid,uuid)', 'ledger_rollback_retryable(uuid,uuid)',
    'ledger_rollback_is_current(uuid,uuid,timestamptz,uuid)',
    'lease_ledger_rollback(uuid,uuid,timestamptz)', 'finish_ledger_rollback(uuid,uuid,timestamptz,uuid,text)'
  ] LOOP
    EXECUTE 'REVOKE ALL ON FUNCTION siljang_ledger_private.'||signature||' FROM PUBLIC';
    FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
      IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=role_name) THEN
        EXECUTE 'REVOKE ALL ON FUNCTION siljang_ledger_private.'||signature||' FROM '||pg_catalog.quote_ident(role_name);
      END IF;
    END LOOP;
  END LOOP;
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=role_name) THEN
      EXECUTE 'REVOKE ALL ON TABLE public.ledger_rollbacks FROM '||pg_catalog.quote_ident(role_name);
    END IF;
  END LOOP;
END
$acl$;
