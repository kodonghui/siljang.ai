-- TASK-146: 사진 출처를 한 곳에서 확인한다. 보관 주문의 사진은 남기고, 지운 상담은 제외한다.
CREATE VIEW public.portfolio_photo_sources AS
SELECT p.shop_id,p.id AS photo_id,'completion_photo'::text AS source,p.storage_key,p.created_at,w.order_id
FROM public.completion_photos p
JOIN public.productions w ON w.shop_id=p.shop_id AND w.id=p.production_id
UNION ALL
SELECT p.shop_id,p.id,'review_photo',p.storage_key,p.created_at,r.order_id
FROM public.review_photos p
JOIN public.reviews r ON r.shop_id=p.shop_id AND r.id=p.review_id;

CREATE VIEW public.portfolio_photo_details AS
SELECT p.*,o.customer_id,o.consultation_id,
  CASE WHEN o.personal_data_purged_at IS NULL THEN o.id END AS visible_order_id,
  CASE WHEN o.personal_data_purged_at IS NULL THEN o.order_no::text END AS order_no,
  s.time_zone::text AS time_zone,pc.id AS consent_id,pc.publishable AS publishable,
  CASE WHEN pc.withdrawn_at IS NOT NULL THEN 'withdrawn'
    WHEN pc.publishable THEN 'consented' ELSE 'not_consented' END AS consent
FROM public.portfolio_photo_sources p
JOIN public.orders o ON o.shop_id=p.shop_id AND o.id=p.order_id
JOIN public.shops s ON s.id=p.shop_id
JOIN public.consultations c ON c.shop_id=p.shop_id AND c.id=o.consultation_id AND c.status<>'deleted'
LEFT JOIN public.photo_consents pc ON pc.shop_id=p.shop_id AND pc.order_id=p.order_id AND pc.scope=p.source
  AND coalesce(pc.completion_photo_id,pc.review_photo_id)=p.photo_id;
REVOKE ALL ON public.portfolio_photo_sources,public.portfolio_photo_details FROM PUBLIC;

CREATE FUNCTION public.read_owner_portfolio(p_shop uuid,p_owner uuid,p_now timestamptz,p_item uuid)
RETURNS TABLE(item_id uuid, source text, photo_id uuid, storage_key text, order_id uuid,
  order_no text, customer_id uuid, time_zone text, consent text, published_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  (SELECT i.id,p.source,p.photo_id,p.storage_key,p.visible_order_id,p.order_no,p.customer_id,p.time_zone,p.consent,i.published_at
   FROM public.portfolio_items i
   JOIN public.portfolio_photo_details p ON p.shop_id=p_shop AND
     ((p.source='completion_photo' AND p.photo_id=i.completion_photo_id) OR
      (p.source='review_photo' AND p.photo_id=i.review_photo_id))
   JOIN public.shops s ON s.id=p_shop AND s.owner_id=p_owner
   WHERE i.shop_id=p_shop AND (i.id=p_item OR (p_item IS NULL AND i.unpublished_at IS NULL
     AND i.published_at<=p_now AND p.publishable AND p.consent_id=i.photo_consent_id))
   ORDER BY i.published_at DESC,i.id LIMIT 200)
  UNION ALL
  (SELECT NULL::uuid,p.source,p.photo_id,p.storage_key,p.visible_order_id,p.order_no,p.customer_id,p.time_zone,
     p.consent,NULL::timestamptz
   FROM public.portfolio_photo_details p
   JOIN public.shops s ON s.id=p_shop AND s.owner_id=p_owner
   WHERE p.shop_id=p_shop AND p_item IS NULL
   ORDER BY p.created_at DESC,p.photo_id,p.source LIMIT 200)
$fn$;

-- 공개 조회에는 사진 서명에 필요한 저장 위치만 넘긴다.
CREATE FUNCTION public.read_public_portfolio(p_shop uuid,p_now timestamptz)
RETURNS TABLE(storage_key text)
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT p.storage_key FROM public.portfolio_items i
  JOIN public.portfolio_photo_details p ON p.shop_id=p_shop AND p.consent_id=i.photo_consent_id
    AND ((p.source='completion_photo' AND p.photo_id=i.completion_photo_id) OR
         (p.source='review_photo' AND p.photo_id=i.review_photo_id))
  JOIN public.shops s ON s.id=p_shop AND s.booking_issued_at IS NOT NULL
  WHERE i.shop_id=p_shop AND i.unpublished_at IS NULL AND i.published_at<=p_now AND p.publishable
  ORDER BY i.published_at DESC,i.id LIMIT 100
$fn$;

CREATE FUNCTION public.publish_owner_portfolio_photo(p_shop uuid,p_owner uuid,p_source text,p_photo uuid,p_now timestamptz)
RETURNS TABLE(outcome text,item_id uuid)
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE
  target record;
  consent public.photo_consents%ROWTYPE;
  existing uuid;
BEGIN
  SELECT p.order_id,p.consultation_id INTO target FROM public.portfolio_photo_details p
  JOIN public.shops s ON s.id=p_shop AND s.owner_id=p_owner
  WHERE p.shop_id=p_shop AND p.source=p_source AND p.photo_id=p_photo;
  IF NOT FOUND THEN RETURN QUERY SELECT 'reference_not_found'::text,NULL::uuid; RETURN; END IF;

  -- 상담 삭제와 같은 순서로 상담 → 주문 → 사진 → 동의를 잠근다.
  PERFORM 1 FROM public.consultations c
  WHERE c.shop_id=p_shop AND c.id=target.consultation_id AND c.status<>'deleted' FOR SHARE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'reference_not_found'::text,NULL::uuid; RETURN; END IF;
  PERFORM 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id=target.order_id FOR UPDATE;
  IF p_source='completion_photo' THEN
    PERFORM 1 FROM public.completion_photos p WHERE p.shop_id=p_shop AND p.id=p_photo FOR UPDATE;
  ELSE
    PERFORM 1 FROM public.review_photos p WHERE p.shop_id=p_shop AND p.id=p_photo FOR UPDATE;
  END IF;
  IF NOT FOUND THEN RETURN QUERY SELECT 'reference_not_found'::text,NULL::uuid; RETURN; END IF;
  SELECT c.* INTO consent FROM public.photo_consents c
  JOIN public.portfolio_photo_details p ON p.shop_id=p_shop AND p.consent_id=c.id
    AND p.source=p_source AND p.photo_id=p_photo AND p.order_id=target.order_id
  WHERE c.shop_id=p_shop FOR UPDATE OF c;
  IF NOT FOUND OR NOT consent.consented OR NOT consent.publishable OR consent.withdrawn_at IS NOT NULL THEN
    RETURN QUERY SELECT 'photo_consent_missing'::text,NULL::uuid; RETURN;
  END IF;

  SELECT i.id INTO existing FROM public.portfolio_items i
  WHERE i.shop_id=p_shop AND i.photo_consent_id=consent.id AND i.unpublished_at IS NULL FOR UPDATE;
  IF FOUND THEN RETURN QUERY SELECT 'unchanged'::text,existing; RETURN; END IF;
  INSERT INTO public.portfolio_items(shop_id,photo_consent_id,completion_photo_id,review_photo_id,published_at,consent_live)
  VALUES(p_shop,consent.id,consent.completion_photo_id,consent.review_photo_id,p_now,true)
  RETURNING id INTO existing;
  RETURN QUERY SELECT 'done'::text,existing;
END
$fn$;

CREATE FUNCTION public.unpublish_owner_portfolio_item(p_shop uuid,p_owner uuid,p_item uuid,p_now timestamptz)
RETURNS text
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE removed_at timestamptz;
BEGIN
  SELECT i.unpublished_at INTO removed_at FROM public.portfolio_items i
  JOIN public.shops s ON s.id=p_shop AND s.owner_id=p_owner
  WHERE i.shop_id=p_shop AND i.id=p_item FOR UPDATE OF i;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF removed_at IS NOT NULL THEN RETURN 'unchanged'; END IF;
  UPDATE public.portfolio_items SET unpublished_at=p_now,unpublish_reason='owner_removed',consent_live=NULL
  WHERE shop_id=p_shop AND id=p_item;
  RETURN 'done';
END
$fn$;

-- 호출자가 잠근 동의의 게시를 먼저 내린 뒤, 같은 트랜잭션에서 동의를 철회한다.
CREATE FUNCTION public.revoke_portfolio_consents(p_shop uuid,p_ids uuid[],p_now timestamptz)
RETURNS void
LANGUAGE sql STRICT SET search_path=pg_catalog AS $fn$
  UPDATE public.portfolio_items SET unpublished_at=p_now,unpublish_reason='consent_withdrawn',consent_live=NULL
  WHERE shop_id=p_shop AND photo_consent_id=ANY(p_ids) AND unpublished_at IS NULL;
  UPDATE public.photo_consents SET withdrawn_at=p_now,publishable=false
  WHERE shop_id=p_shop AND id=ANY(p_ids) AND consented AND withdrawn_at IS NULL;
$fn$;

-- 같은 사진을 다시 게시했는지 판별할 수 있게 현재 항목 ID도 카드 내부에 묶는다.
CREATE OR REPLACE FUNCTION read_prepared_consent_withdrawal_card(requesting_shop uuid, requested_customer uuid,
  requested_consultation uuid, requested_order uuid)
RETURNS TABLE(order_no text, time_zone text, review_id uuid, review_version integer, photos jsonb)
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog AS $withdrawal_card_source$
DECLARE
  order_source record;
  current_review uuid;
  current_review_version integer;
  photo_metadata jsonb := '[]'::jsonb;
BEGIN
  SELECT o.order_no,s.time_zone INTO order_source
  FROM public.orders o JOIN public.shops s ON s.id=requesting_shop
  JOIN public.consultations c ON c.shop_id=requesting_shop AND c.id=requested_consultation
    AND c.customer_id=requested_customer AND c.status NOT IN ('ended','deleted','dropped')
  WHERE o.shop_id=requesting_shop AND o.id=requested_order AND o.customer_id=requested_customer
    AND o.personal_data_purged_at IS NULL FOR UPDATE OF o;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT r.id,r.version INTO current_review,current_review_version FROM public.reviews r
  WHERE r.shop_id=requesting_shop AND r.order_id=requested_order AND r.superseded_at IS NULL FOR UPDATE OF r;
  -- 동의 행을 먼저 잠근다. 사진 본문과 저장 위치는 반환하지 않는다.
  PERFORM p.id FROM public.photo_consents p
  WHERE p.shop_id=requesting_shop AND p.order_id=requested_order AND p.publishable
    AND p.consented AND p.withdrawn_at IS NULL ORDER BY p.id FOR UPDATE OF p;
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',p.id,'scope',p.scope,'publishedItemId',(
    SELECT i.id FROM public.portfolio_items i WHERE i.shop_id=requesting_shop AND i.photo_consent_id=p.id
      AND i.unpublished_at IS NULL
  )) ORDER BY p.id),'[]'::jsonb) INTO photo_metadata
  FROM public.photo_consents p
  WHERE p.shop_id=requesting_shop AND p.order_id=requested_order AND p.publishable
    AND p.consented AND p.withdrawn_at IS NULL AND (
      (p.scope='completion_photo' AND EXISTS (
        SELECT 1 FROM public.completion_photos cp JOIN public.productions pr
          ON pr.shop_id=requesting_shop AND pr.id=cp.production_id AND pr.order_id=requested_order
        WHERE cp.shop_id=requesting_shop AND cp.id=p.completion_photo_id
      )) OR (p.scope='review_photo' AND EXISTS (
        SELECT 1 FROM public.review_photos rp JOIN public.reviews r
          ON r.shop_id=requesting_shop AND r.id=rp.review_id AND r.order_id=requested_order
        WHERE rp.shop_id=requesting_shop AND rp.id=p.review_photo_id
      ))
    );
  RETURN QUERY SELECT order_source.order_no::text,order_source.time_zone::text,
    current_review,current_review_version,photo_metadata;
END
$withdrawal_card_source$;

CREATE FUNCTION public.withdraw_customer_portfolio_consent(
  p_shop uuid,p_customer uuid,p_consultation uuid,p_order uuid,p_card uuid,p_now timestamptz
)
RETURNS boolean
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE current_ids uuid[];
BEGIN
  -- 0045와 같은 주문·동의 잠금을 얻고 사진별 범위를 다시 확인한다.
  SELECT ARRAY(SELECT (v->>'id')::uuid FROM jsonb_array_elements(src.photos) v ORDER BY v->>'id')
  INTO current_ids FROM public.read_prepared_consent_withdrawal_card(p_shop,p_customer,p_consultation,p_order) src;
  IF coalesce(cardinality(current_ids),0)=0 THEN RETURN false; END IF;
  PERFORM 1 FROM public.confirm_cards c
  JOIN public.orders o ON o.shop_id=p_shop AND o.id=p_order AND o.version=c.order_version
  WHERE c.shop_id=p_shop AND c.id=p_card AND c.kind='consent_withdrawal' AND c.order_id=p_order
    AND c.customer_id=p_customer AND c.consultation_id=p_consultation AND c.used_at IS NULL
    AND c.created_at<=p_now AND c.expires_at>p_now FOR UPDATE OF c;
  IF NOT FOUND THEN RETURN false; END IF;

  PERFORM public.revoke_portfolio_consents(p_shop,current_ids,p_now);
  RETURN true;
END
$fn$;

-- 상담 삭제는 그 상담에서 나온 사진의 게시 동의 철회로 처리한다.
CREATE FUNCTION public.withdraw_portfolio_after_consultation_deletion()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE consent_ids uuid[];
BEGIN
  PERFORM o.id FROM public.orders o
  WHERE o.shop_id=NEW.shop_id AND o.consultation_id=NEW.id ORDER BY o.id FOR UPDATE;
  SELECT ARRAY(
    SELECT pc.id FROM public.photo_consents pc
    JOIN public.orders o ON o.shop_id=NEW.shop_id AND o.id=pc.order_id
    WHERE pc.shop_id=NEW.shop_id AND o.consultation_id=NEW.id AND pc.consented AND pc.withdrawn_at IS NULL
    ORDER BY pc.id FOR UPDATE OF pc
  ) INTO consent_ids;
  PERFORM public.revoke_portfolio_consents(NEW.shop_id,consent_ids,NEW.deleted_at);
  RETURN NEW;
END
$fn$;
CREATE TRIGGER consultation_deletion_withdraws_portfolio
AFTER UPDATE OF status ON public.consultations
FOR EACH ROW WHEN (OLD.status<>'deleted' AND NEW.status='deleted')
EXECUTE FUNCTION public.withdraw_portfolio_after_consultation_deletion();

-- 이전에 지운 상담의 활성 동의도 같은 규칙으로 정리한다.
DO $backfill$
DECLARE deleted record;
BEGIN
  FOR deleted IN
    SELECT c.shop_id,c.id,c.deleted_at FROM public.consultations c WHERE c.status='deleted' AND EXISTS (
      SELECT 1 FROM public.orders o JOIN public.photo_consents pc ON pc.shop_id=o.shop_id AND pc.order_id=o.id
      WHERE o.shop_id=c.shop_id AND o.consultation_id=c.id AND pc.consented AND pc.withdrawn_at IS NULL
    )
  LOOP
    PERFORM public.revoke_portfolio_consents(deleted.shop_id,ARRAY(
      SELECT pc.id FROM public.photo_consents pc
      JOIN public.orders o ON o.shop_id=deleted.shop_id AND o.id=pc.order_id
      WHERE pc.shop_id=deleted.shop_id AND o.consultation_id=deleted.id AND pc.consented AND pc.withdrawn_at IS NULL
      ORDER BY pc.id FOR UPDATE OF pc
    ),deleted.deleted_at);
  END LOOP;
END
$backfill$;

REVOKE ALL ON FUNCTION public.revoke_portfolio_consents(uuid,uuid[],timestamptz),
  public.withdraw_portfolio_after_consultation_deletion() FROM PUBLIC;

DO $acl$
DECLARE signature text;
  denied name;
BEGIN
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname IN ('anon','authenticated','service_role','siljang_purge','siljang_runtime')
  LOOP
    EXECUTE format('REVOKE ALL ON public.portfolio_photo_sources,public.portfolio_photo_details FROM %I',denied);
    EXECUTE format('REVOKE ALL ON FUNCTION public.revoke_portfolio_consents(uuid,uuid[],timestamptz),'
      'public.withdraw_portfolio_after_consultation_deletion() FROM %I',denied);
    IF pg_catalog.has_table_privilege(denied,'public.portfolio_photo_sources','SELECT')
      OR pg_catalog.has_table_privilege(denied,'public.portfolio_photo_details','SELECT')
      OR pg_catalog.has_function_privilege(denied,'public.revoke_portfolio_consents(uuid,uuid[],timestamptz)','EXECUTE')
      OR pg_catalog.has_function_privilege(denied,'public.withdraw_portfolio_after_consultation_deletion()','EXECUTE') THEN
      RAISE EXCEPTION '0093: 내부 포트폴리오 객체에 접근 권한 상속';
    END IF;
  END LOOP;
  FOREACH signature IN ARRAY ARRAY[
    'public.read_owner_portfolio(uuid,uuid,timestamptz,uuid)',
    'public.read_public_portfolio(uuid,timestamptz)',
    'public.publish_owner_portfolio_photo(uuid,uuid,text,uuid,timestamptz)',
    'public.unpublish_owner_portfolio_item(uuid,uuid,uuid,timestamptz)',
    'public.withdraw_customer_portfolio_consent(uuid,uuid,uuid,uuid,uuid,timestamptz)'
  ]
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',signature);
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO siljang_runtime',signature);
    END IF;
    FOR denied IN SELECT rolname FROM pg_catalog.pg_roles
      WHERE rolname IN ('anon','authenticated','service_role','siljang_purge')
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',signature,denied);
      IF pg_catalog.has_function_privilege(denied,signature,'EXECUTE') THEN
        RAISE EXCEPTION '0093: 포트폴리오 함수의 공개 역할 실행 권한 상속';
      END IF;
    END LOOP;
  END LOOP;
END
$acl$;
