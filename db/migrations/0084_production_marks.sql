-- TASK-133 / SPEC-051: 제작 행이 제거되어도 되돌림 이력의 주문과 원래 제작 ID를 남긴다.
ALTER TABLE public.production_undos ADD COLUMN order_id uuid;
UPDATE public.production_undos u SET order_id=p.order_id
  FROM public.productions p WHERE p.shop_id=u.shop_id AND p.id=u.production_id;
ALTER TABLE public.production_undos
  ALTER COLUMN order_id SET NOT NULL,
  ADD CONSTRAINT production_undos_order_fk FOREIGN KEY (shop_id,order_id)
    REFERENCES public.orders (shop_id,id) ON DELETE RESTRICT,
  DROP CONSTRAINT production_undos_production_fk;
CREATE INDEX production_undos_order_idx ON public.production_undos (shop_id,order_id);
COMMENT ON COLUMN public.production_undos.order_id IS '같은 가게의 주문';
COMMENT ON COLUMN public.production_undos.production_id IS '되돌릴 때의 제작 ID. 결제 확인 취소로 제작 행이 지워져도 보존';

-- API-045·051의 읽기 값과 API-052·053의 잠금 후 비교에 같은 revision을 쓴다.
CREATE FUNCTION public.production_revision(p_xmin xid,p_order_version integer)
RETURNS text LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog,pg_temp
AS $revision$ SELECT p_xmin::text || '.' || p_order_version::text $revision$;

CREATE FUNCTION public.change_production_mark(p_shop uuid,p_order uuid,p_owner uuid,p_revision text,p_mark text,p_undo boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $production_mark$
DECLARE
  ord public.orders%ROWTYPE;
  prod record;
  marked_at timestamptz;
  changed_at timestamptz;
  new_mark_at timestamptz;
BEGIN
  IF p_revision IS NULL OR p_revision !~ '^[A-Za-z0-9._-]{1,64}$'
    OR p_mark IS NULL OR p_mark NOT IN ('custom_material_ordered','production_started','completed')
    OR p_undo IS NULL THEN RETURN 'validation_failed'; END IF;
  -- 다른 명령과 같은 순서(주문 → 제작)로 잠근 뒤 현재 상태와 revision을 확인한다.
  SELECT o.* INTO ord FROM public.orders o JOIN public.shops s ON s.id=p_shop AND s.owner_id=p_owner
    WHERE o.shop_id=p_shop AND o.id=p_order AND o.personal_data_purged_at IS NULL FOR UPDATE OF o;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  SELECT p.*,public.production_revision(p.xmin,ord.version) AS revision INTO prod
    FROM public.productions p WHERE p.shop_id=p_shop AND p.order_id=p_order FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  changed_at := clock_timestamp();
  IF ord.finished_at<=changed_at-interval '30 days' THEN RETURN 'not_found'; END IF;
  IF ord.status<>'confirmed' OR ord.finished_at IS NOT NULL OR prod.handed_over_at IS NOT NULL
    OR prod.no_pickup_at IS NOT NULL OR prod.discarded_at IS NOT NULL THEN RETURN 'invalid_state'; END IF;

  marked_at := CASE p_mark
    WHEN 'custom_material_ordered' THEN prod.custom_material_ordered_at
    WHEN 'production_started' THEN prod.production_started_at
    WHEN 'completed' THEN prod.completed_at
  END;
  IF (marked_at IS NULL)=p_undo THEN RETURN 'unchanged'; END IF;
  IF prod.revision<>p_revision THEN RETURN 'version_conflict'; END IF;
  IF p_undo THEN
    IF changed_at<marked_at OR changed_at>=marked_at+interval '5 minutes' THEN RETURN 'undo_window_passed'; END IF;
    IF p_mark='completed' AND EXISTS (
      SELECT 1 FROM public.completion_photos cp WHERE cp.shop_id=p_shop AND cp.production_id=prod.id
    ) THEN RETURN 'invalid_state'; END IF;
    INSERT INTO public.production_undos(shop_id,order_id,production_id,mark,marked_at,undone_at)
      VALUES(p_shop,p_order,prod.id,p_mark,marked_at,changed_at);
  ELSE
    new_mark_at := changed_at;
  END IF;
  UPDATE public.productions p SET
    custom_material_ordered_at=CASE WHEN p_mark='custom_material_ordered' THEN new_mark_at ELSE p.custom_material_ordered_at END,
    production_started_at=CASE WHEN p_mark='production_started' THEN new_mark_at ELSE p.production_started_at END,
    completed_at=CASE WHEN p_mark='completed' THEN new_mark_at ELSE p.completed_at END
    WHERE p.shop_id=p_shop AND p.id=prod.id;
  RETURN 'done';
END
$production_mark$;

-- 0059의 시연 초기화에 앞서 같은 트랜잭션에서 합성 제작 이력만 지운다.
CREATE FUNCTION public.clear_demo_with_production_undos(p_operator uuid,p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $demo_clear$
DECLARE demo_shop constant uuid := 'de000000-0000-4000-8000-000000000001';
BEGIN
  IF public.operator_demo_lock(p_operator) THEN
    PERFORM 1 FROM public.orders WHERE shop_id=demo_shop ORDER BY id FOR UPDATE;
    DELETE FROM public.production_undos WHERE shop_id=demo_shop;
  END IF;
  RETURN public.operator_demo_fixtures(p_operator,NULL,p_at,true);
END
$demo_clear$;

REVOKE ALL ON FUNCTION public.production_revision(xid,integer),
  public.change_production_mark(uuid,uuid,uuid,text,text,boolean),
  public.clear_demo_with_production_undos(uuid,timestamptz) FROM PUBLIC;
DO $production_mark_acl$
DECLARE denied name;
DECLARE signature text;
BEGIN
  FOREACH signature IN ARRAY ARRAY[
    'public.production_revision(xid,integer)',
    'public.change_production_mark(uuid,uuid,uuid,text,text,boolean)',
    'public.clear_demo_with_production_undos(uuid,timestamptz)'
  ] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO siljang_runtime',signature);
    END IF;
    FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',signature,denied);
      IF pg_catalog.has_function_privilege(denied,signature,'EXECUTE') THEN
        RAISE EXCEPTION '0084: 제작 함수의 공개 역할 실행 권한 상속';
      END IF;
    END LOOP;
  END LOOP;
END
$production_mark_acl$;
