-- TASK-135: 완성 사진 원본은 한 번 쓰고, 안내마다 첨부 당시 사진 ID를 보존한다.
ALTER TABLE public.completion_photos ADD COLUMN upload_digest text UNIQUE CHECK (upload_digest ~ '^[0-9a-f]{64}$');
ALTER TABLE public.notifications ADD COLUMN completion_photo_ids uuid[]
  CHECK (completion_photo_ids IS NULL OR (kind='completion_photo' AND
    cardinality(completion_photo_ids) BETWEEN 1 AND 5 AND array_position(completion_photo_ids,NULL) IS NULL));
COMMENT ON COLUMN public.completion_photos.upload_digest IS '같은 임시 완성 사진을 두 명령에서 쓰지 않게 하는 SHA-256';
COMMENT ON COLUMN public.notifications.completion_photo_ids IS '완성 사진 안내를 만들 때 첨부한 사진 ID와 순서';

ALTER TABLE public.file_deletions DROP CONSTRAINT file_deletions_source_check;
ALTER TABLE public.file_deletions ADD CONSTRAINT file_deletions_source_check
  CHECK (source IN ('reference_photo','issue_photo','license_photo','review_photo')
    OR (source='completion_photo' AND shop_id='de000000-0000-4000-8000-000000000001'));
COMMENT ON COLUMN public.file_deletions.source IS '지운 참고·신고 사진, 옛 신고증, 중단된 후기 사진 또는 초기화한 시연 완성 사진';

-- 공개 역할에는 추가 권한을 부여하지 않는다. 0084의 함수 권한을 유지한다.
CREATE OR REPLACE FUNCTION public.clear_demo_with_production_undos(p_operator uuid,p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $demo_clear$
DECLARE demo_shop constant uuid := 'de000000-0000-4000-8000-000000000001';
BEGIN
  IF public.operator_demo_lock(p_operator) THEN
    PERFORM 1 FROM public.shops WHERE id=demo_shop FOR NO KEY UPDATE;
    PERFORM 1 FROM public.orders WHERE shop_id=demo_shop ORDER BY id FOR UPDATE;
    DELETE FROM public.portfolio_items WHERE shop_id=demo_shop AND completion_photo_id IS NOT NULL;
    DELETE FROM public.photo_consents WHERE shop_id=demo_shop AND scope='completion_photo';
    WITH removed AS (
      DELETE FROM public.completion_photos WHERE shop_id=demo_shop RETURNING storage_key
    )
    INSERT INTO public.file_deletions(shop_id,storage_key,source,queued_at)
      SELECT demo_shop,storage_key,'completion_photo',p_at FROM removed ON CONFLICT(storage_key) DO NOTHING;
    DELETE FROM public.production_undos WHERE shop_id=demo_shop;
  END IF;
  RETURN public.operator_demo_fixtures(p_operator,NULL,p_at,true);
END
$demo_clear$;

DO $completion_photo_acl$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT INSERT (shop_id,production_id,position,storage_key,content_type,byte_size,upload_digest),
      SELECT (upload_digest) ON public.completion_photos TO siljang_runtime;
    GRANT INSERT (completion_photo_ids), SELECT (completion_photo_ids) ON public.notifications TO siljang_runtime;
    GRANT INSERT (shop_id,order_id,scope,completion_photo_id,consented,decided_at,publishable)
      ON public.photo_consents TO siljang_runtime;
  END IF;
END
$completion_photo_acl$;
