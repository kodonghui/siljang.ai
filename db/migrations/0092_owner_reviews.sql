-- API-066: 현재 후기만 읽으며 사진 경로는 서버의 서명에만 쓴다.
CREATE FUNCTION public.read_owner_reviews(
  p_shop uuid, p_owner uuid, p_after_at timestamptz, p_after_id uuid, p_limit integer
)
RETURNS TABLE (
  review_id uuid, order_id uuid, order_no text, customer_id uuid, version integer, body text,
  created_at timestamptz, cursor_at text, time_zone text, photos jsonb
)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $owner_reviews$
  SELECT page.id,page.order_id,page.order_no,page.customer_id,page.version,page.body,page.created_at,
    to_char(page.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),page.time_zone,
    coalesce((
      SELECT jsonb_agg(jsonb_build_object(
        'id',photo.id,'storageKey',photo.storage_key,
        'consent',CASE WHEN pc.withdrawn_at IS NOT NULL THEN 'withdrawn'
          WHEN pc.publishable THEN 'consented' ELSE 'not_consented' END,
        'inPortfolio',coalesce(pc.publishable,false) AND EXISTS (
          SELECT 1 FROM public.portfolio_items item
          WHERE item.shop_id=p_shop AND item.photo_consent_id=pc.id
            AND item.review_photo_id=photo.id AND item.unpublished_at IS NULL
        )
      ) ORDER BY photo.position)
      FROM public.review_photos photo
      LEFT JOIN public.photo_consents pc ON pc.shop_id=p_shop AND pc.order_id=page.order_id
        AND pc.scope='review_photo' AND pc.review_photo_id=photo.id
      WHERE photo.shop_id=p_shop AND photo.review_id=page.id
    ),'[]'::jsonb)
  FROM (
    SELECT r.id,r.order_id,o.order_no::text,o.customer_id,r.version,r.body,r.created_at,s.time_zone::text
    FROM public.reviews r
    JOIN public.shops s ON s.id=p_shop AND s.owner_id=p_owner
    JOIN public.orders o ON o.shop_id=p_shop AND o.id=r.order_id
    JOIN public.consultations c ON c.shop_id=p_shop AND c.id=o.consultation_id AND c.status<>'deleted'
    WHERE r.shop_id=p_shop AND r.superseded_at IS NULL
      AND o.status='received' AND o.personal_data_purged_at IS NULL
      AND (p_after_at IS NULL OR r.created_at<p_after_at OR (r.created_at=p_after_at AND r.id>p_after_id))
    ORDER BY r.created_at DESC,r.id
    LIMIT least(greatest(coalesce(p_limit,0),0),101)
  ) page
  ORDER BY page.created_at DESC,page.id
$owner_reviews$;
REVOKE ALL ON FUNCTION public.read_owner_reviews(uuid,uuid,timestamptz,uuid,integer) FROM PUBLIC;

DO $owner_reviews_acl$
DECLARE
  signature constant text := 'public.read_owner_reviews(uuid,uuid,timestamptz,uuid,integer)';
  denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO siljang_runtime',signature);
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname IN ('anon','authenticated','service_role','siljang_purge')
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',signature,denied);
    IF pg_catalog.has_function_privilege(denied,signature,'EXECUTE') THEN
      RAISE EXCEPTION '0092: 후기 목록 함수의 공개 역할 실행 권한 상속';
    END IF;
  END LOOP;
END
$owner_reviews_acl$;
