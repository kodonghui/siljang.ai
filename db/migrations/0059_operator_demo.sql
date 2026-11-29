-- TBL-063 operator_demo_deposits (CTX-004) ← SPEC-071 | terms: none
CREATE TABLE public.operator_demo_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 시연 입금 식별자
  shop_id uuid NOT NULL CHECK (shop_id = 'de000000-0000-4000-8000-000000000001'), -- 고정 시연 가게
  payment_request_id uuid NOT NULL, -- 같은 가게의 합성 결제 안내
  amount integer NOT NULL CHECK (amount BETWEEN 1 AND 100000000), -- 대조할 시연 금액
  received_at timestamptz NOT NULL, -- 시연에서 입금을 입력한 시각
  CONSTRAINT operator_demo_deposits_request_fk FOREIGN KEY (shop_id, payment_request_id) REFERENCES public.payment_requests (shop_id, id) ON DELETE RESTRICT
);
COMMENT ON TABLE public.operator_demo_deposits IS 'TBL-063 시연 입금 기록: 합성 결제 안내의 대조 입력';

-- Internal staging fixtures. Grant only these routines to the staging application role.
-- The reserved shop and synthetic owner stay as access-log anchors after clearing.
CREATE FUNCTION public.operator_demo_lock(p_operator uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $demo_lock$
DECLARE
  demo_shop constant uuid := 'de000000-0000-4000-8000-000000000001';
  demo_owner constant uuid := 'de000000-0000-4000-8000-000000000002';
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.operators
      WHERE id = p_operator AND disabled_at IS NULL AND mfa_enrolled_at IS NOT NULL) THEN
    RAISE insufficient_privilege;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('siljang:operator-demo:v1', 0));
  IF EXISTS (SELECT 1 FROM public.shops WHERE id = demo_shop) AND NOT EXISTS (
    SELECT 1 FROM public.shops s JOIN public.owners o ON o.id = s.owner_id
     WHERE s.id = demo_shop AND o.id = demo_owner AND o.kakao_account_id = -990001
       AND s.contact_email = 'siljang-demo@example.com'
  ) THEN
    RAISE integrity_constraint_violation;
  END IF;
  RETURN EXISTS (SELECT 1 FROM public.kakao_channels
    WHERE shop_id = demo_shop AND id = 'de000000-0000-4000-8000-000000000003'
      AND bot_id = 'de0000000000000000000001' AND status = 'linked');
END
$demo_lock$;
REVOKE ALL ON FUNCTION public.operator_demo_lock(uuid) FROM PUBLIC;

CREATE FUNCTION public.operator_demo_fixtures(p_operator uuid, p_account text, p_now timestamptz, p_clear boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, public, pg_temp AS $demo_fixtures$
DECLARE
  demo_shop constant uuid := 'de000000-0000-4000-8000-000000000001';
  demo_owner constant uuid := 'de000000-0000-4000-8000-000000000002';
  demo_channel constant uuid := 'de000000-0000-4000-8000-000000000003';
  v_price uuid;
  v_rules uuid;
  v_account uuid;
  v_size uuid;
  v_flavor uuid;
  v_design uuid;
  v_customer uuid;
  v_consultation uuid;
  v_draft uuid;
  v_quote uuid;
  v_order uuid;
  v_request uuid;
  v_payment uuid;
  v_day date;
  v_pickup timestamptz;
  v_active boolean := public.operator_demo_lock(p_operator);
BEGIN
  IF p_clear AND NOT v_active THEN
    RETURN false;
  ELSIF NOT p_clear AND v_active THEN
    RETURN true;
  END IF;

  IF p_clear AND v_active THEN
    -- Scope every write. Unknown dependencies cause the entire clear to roll back.
    DELETE FROM public.operator_demo_deposits WHERE shop_id = demo_shop;
    DELETE FROM public.notifications WHERE shop_id = demo_shop;
    DELETE FROM public.owner_alerts WHERE shop_id = demo_shop;
    DELETE FROM public.owner_tasks WHERE shop_id = demo_shop;
    DELETE FROM public.handoff_questions WHERE shop_id = demo_shop;
    DELETE FROM public.handoffs WHERE shop_id = demo_shop;
    DELETE FROM public.slot_holds WHERE shop_id = demo_shop;
    DELETE FROM public.productions WHERE shop_id = demo_shop;
    WITH removed_orders AS (DELETE FROM public.orders WHERE shop_id = demo_shop),
      removed_details AS (DELETE FROM public.order_details WHERE shop_id = demo_shop),
      removed_payments AS (DELETE FROM public.payments WHERE shop_id = demo_shop),
      removed_requests AS (DELETE FROM public.payment_requests WHERE shop_id = demo_shop)
    DELETE FROM public.confirm_cards WHERE shop_id = demo_shop;
    DELETE FROM public.quotes WHERE shop_id = demo_shop;
    DELETE FROM public.order_draft_extras WHERE shop_id = demo_shop;
    DELETE FROM public.order_drafts WHERE shop_id = demo_shop;
    DELETE FROM public.masked_values WHERE shop_id = demo_shop;
    DELETE FROM public.messages WHERE shop_id = demo_shop;
    DELETE FROM public.consultations WHERE shop_id = demo_shop;
    DELETE FROM public.customers WHERE shop_id = demo_shop;
    DELETE FROM public.designs WHERE shop_id = demo_shop;
    DELETE FROM public.price_options WHERE shop_id = demo_shop;
    DELETE FROM public.price_lists WHERE shop_id = demo_shop;
    DELETE FROM public.rule_clauses WHERE shop_id = demo_shop;
    DELETE FROM public.operating_rules WHERE shop_id = demo_shop;
    DELETE FROM public.payment_accounts WHERE shop_id = demo_shop;
    DELETE FROM public.calendar_days WHERE shop_id = demo_shop;
    DELETE FROM public.business_calendars WHERE shop_id = demo_shop;
    DELETE FROM public.privacy_policies WHERE shop_id = demo_shop;
    DELETE FROM public.kakao_channels WHERE shop_id = demo_shop AND id = demo_channel;
    DELETE FROM public.ops_events WHERE shop_id = demo_shop;
    UPDATE public.shops SET booking_slug = NULL, booking_issued_at = NULL, license_status = 'pending',
      license_reviewed_by = NULL, license_reviewed_at = NULL WHERE id = demo_shop;
    RETURN false;
  END IF;

  IF p_now IS NULL OR p_clear IS NULL OR (NOT p_clear AND p_account IS NULL) THEN
    RAISE invalid_parameter_value;
  END IF;
  INSERT INTO public.owners (id, kakao_account_id) VALUES (demo_owner, -990001)
    ON CONFLICT (id) DO NOTHING;
  IF NOT EXISTS (SELECT 1 FROM public.owners WHERE id = demo_owner AND kakao_account_id = -990001)
     OR EXISTS (SELECT 1 FROM public.shops WHERE owner_id = demo_owner AND id <> demo_shop) THEN
    RAISE integrity_constraint_violation;
  END IF;
  INSERT INTO public.shops (id, owner_id, name, contact_phone, contact_email, business_address, pickup_address,
    business_name, representative_name, business_reg_no, mail_order_exemption, food_license_no,
    food_business_type, license_photo_key, entrustment_terms_version, entrustment_consented_at)
  VALUES (demo_shop, demo_owner, '[시연] 달빛 케이크', '010-0000-0000', 'siljang-demo@example.com',
    '시연용 주소', '시연용 픽업 장소', '달빛 케이크', '시연대표', '0000000000', '시연용',
    'DEMO-001', 'bakery', 'demo/license-placeholder', 'demo-v1', p_now)
  ON CONFLICT (id) DO NOTHING;

  INSERT INTO public.kakao_channels (id, shop_id, bot_id, channel_public_id, status, linked_at, card_block_id,
    orderer_block_id, allergy_block_id, depositor_block_id, review_block_id, verified_blocks)
  VALUES (demo_channel, demo_shop, 'de0000000000000000000001', NULL, 'linked', p_now,
    'demo-card', 'demo-orderer', 'demo-allergy', 'demo-depositor', 'demo-review',
    ARRAY['card', 'orderer_info', 'allergy_answer', 'depositor_name', 'review']);

  INSERT INTO public.business_calendars (shop_id, closed_weekdays, daily_capacity, order_cutoff_days, order_cutoff_time)
    VALUES (demo_shop, ARRAY[1]::smallint[], 10, 1, '18:00');
  INSERT INTO public.price_lists (shop_id, version) VALUES (demo_shop, 1) RETURNING id INTO v_price;
  INSERT INTO public.price_options (shop_id, price_list_id, option_group, name, price_kind, amount, in_standard, position)
    VALUES (demo_shop, v_price, 'size', '1호', 'fixed', 35000, true, 1) RETURNING id INTO v_size;
  INSERT INTO public.price_options (shop_id, price_list_id, option_group, name, price_kind, amount, in_standard, position)
    VALUES (demo_shop, v_price, 'flavor', '생크림', 'fixed', 0, true, 2) RETURNING id INTO v_flavor;
  INSERT INTO public.price_options (shop_id, price_list_id, option_group, name, price_kind, amount, in_standard, position)
    VALUES (demo_shop, v_price, 'design', '레터링', 'fixed', 0, true, 3) RETURNING id INTO v_design;
  INSERT INTO public.designs (shop_id, price_list_id, price_option_id, name, image_key)
    VALUES (demo_shop, v_price, v_design, '달빛 레터링', 'demo/design-placeholder');
  INSERT INTO public.operating_rules (shop_id, version, change_deadline_hours, date_change_refund_basis)
    VALUES (demo_shop, 1, 48, 'original_pickup') RETURNING id INTO v_rules;
  INSERT INTO public.rule_clauses (shop_id, operating_rules_id, clause_key, position, title, condition_text, effect_text)
    VALUES (demo_shop, v_rules, 'pre_production_cancel', 1, '제작 전 취소', '제작을 시작하기 전에 취소하면', '결제 금액을 전액 환불해요.'),
           (demo_shop, v_rules, 'change_deadline', 2, '변경 마감', '픽업 48시간 전까지', '주문 변경을 요청할 수 있어요.');
  INSERT INTO public.payment_accounts (shop_id, bank_name, account_number_enc, account_last4, holder_name,
    holder_checked_by, holder_checked_at)
    VALUES (demo_shop, '시연은행', p_account, '0000', '시연대표', p_operator, p_now) RETURNING id INTO v_account;
  INSERT INTO public.privacy_policies (shop_id, version, body, overseas_transfers)
    VALUES (demo_shop, 1, '합성 상담 시연용 처리방침',
      '[{"items":"합성 대화","country":"시연","recipient":"시연 환경","purpose":"기능 확인","refuse":"시연 중단"}]');
  UPDATE public.shops SET license_status = 'verified', license_reviewed_at = p_now, license_reviewed_by = p_operator,
    booking_slug = 'siljang-demo-fixtures', booking_issued_at = p_now WHERE id = demo_shop;

  INSERT INTO public.customers (shop_id, kakao_channel_id, kakao_user_key, channel_friend)
    VALUES (demo_shop, demo_channel, 'siljang-demo-guest-0', true) RETURNING id INTO v_customer;
  INSERT INTO public.consultations (shop_id, customer_id, opened_at, last_customer_message_at)
    VALUES (demo_shop, v_customer, p_now, p_now) RETURNING id INTO v_consultation;
  INSERT INTO public.messages (shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id, created_at)
    VALUES (demo_shop, v_consultation, 'inbound', 'customer', 'text', 'demo-fixture-inbound', '레터링 케이크를 예약하고 싶어요.', 'demo-fixture', p_now);

  FOR i IN 1..3 LOOP
    v_day := (p_now AT TIME ZONE 'Asia/Seoul')::date + CASE i WHEN 1 THEN 3 WHEN 2 THEN 1 ELSE -1 END;
    v_pickup := (v_day + time '15:00') AT TIME ZONE 'Asia/Seoul';
    INSERT INTO public.calendar_days (shop_id, day) VALUES (demo_shop, v_day);
    INSERT INTO public.customers (shop_id, kakao_channel_id, kakao_user_key, channel_friend)
      VALUES (demo_shop, demo_channel, 'siljang-demo-guest-' || i, true) RETURNING id INTO v_customer;
    INSERT INTO public.consultations (shop_id, customer_id, status, opened_at, last_customer_message_at)
      VALUES (demo_shop, v_customer, 'ordered', p_now - interval '2 days', p_now - interval '2 days')
      RETURNING id INTO v_consultation;
    INSERT INTO public.order_drafts (shop_id, consultation_id, status, revision, price_list_id, pickup_day,
      pickup_time, size_option_id, flavor_option_id, allergy_consent, allergy_consent_version, allergy_consent_at,
      customer_name, customer_phone, order_kind)
    VALUES (demo_shop, v_consultation, 'submitted', 1, v_price, v_day, '15:00', v_size, v_flavor,
      'declined', 'demo-v1', p_now, '시연손님 ' || i, '010-0000-000' || i, 'standard') RETURNING id INTO v_draft;
    INSERT INTO public.quotes (shop_id, draft_id, draft_revision, price_list_id, operating_rules_id,
      order_kind, display_kind, amount, basis, quoted_at, valid_until)
    VALUES (demo_shop, v_draft, 1, v_price, v_rules, 'standard', 'fixed', 35000, '{"lines":["1호","생크림"]}',
      p_now - interval '2 days', p_now + interval '3 days')
      RETURNING id INTO v_quote;
    INSERT INTO public.orders (shop_id, order_no, customer_id, consultation_id, draft_id, kind, status,
      price_list_id, operating_rules_id, details_confirmed_at, terms_consented_at, pickup_at, pickup_day, amount, requested_at)
    VALUES (demo_shop, 'DEMO000' || i, v_customer, v_consultation, v_draft, 'standard', 'awaiting_payment',
      v_price, v_rules, p_now, p_now, v_pickup, v_day, 35000, p_now - interval '2 days') RETURNING id INTO v_order;
    INSERT INTO public.order_details (shop_id, order_id, version, source, quote_id, price_list_id, pickup_at,
      size_option_id, flavor_option_id, allergy_consent, allergy_consent_version, allergy_consent_at, customer_name, customer_phone, amount)
    VALUES (demo_shop, v_order, 1, 'request', v_quote, v_price, v_pickup, v_size, v_flavor,
      'declined', 'demo-v1', p_now, '시연손님 ' || i, '010-0000-000' || i, 35000);
    INSERT INTO public.payment_requests (shop_id, order_id, kind, event_key, status, amount, payment_account_id,
      issued_at, delivered_at, due_at, due_cap_at, paid_at, arrived_at, arrived_amount)
    VALUES (demo_shop, v_order, 'first', 'pay:' || v_order || ':first', CASE i WHEN 1 THEN 'open' ELSE 'paid' END,
      35000, v_account, p_now - interval '2 days', p_now - interval '2 days', p_now - interval '1 day', p_now + interval '1 day',
      CASE WHEN i > 1 THEN p_now - interval '2 days' END, CASE WHEN i > 1 THEN p_now - interval '2 days' END,
      CASE WHEN i > 1 THEN 35000 END) RETURNING id INTO v_request;
    INSERT INTO public.slot_holds (shop_id, day, order_id, payment_request_id, hold_key, status, fixed_at, done_at, created_at)
    VALUES (demo_shop, v_day, v_order, v_request, 'hold:' || v_order || ':' || v_request,
      CASE i WHEN 1 THEN 'held' WHEN 2 THEN 'fixed' ELSE 'done' END,
      CASE WHEN i > 1 THEN p_now - interval '2 days' END, CASE WHEN i = 3 THEN v_pickup END, p_now - interval '2 days');
    IF i > 1 THEN
      INSERT INTO public.payments (shop_id, order_id, payment_request_id, amount, confirmed_at)
        VALUES (demo_shop, v_order, v_request, 35000, p_now - interval '2 days') RETURNING id INTO v_payment;
      UPDATE public.orders SET status = CASE i WHEN 2 THEN 'confirmed' ELSE 'received' END,
        confirmed_at = p_now - interval '2 days', confirmed_payment_id = v_payment, lock_version = lock_version + 1
        WHERE shop_id = demo_shop AND id = v_order;
      INSERT INTO public.productions (shop_id, order_id, production_started_at, completed_at, handed_over_at, handover_kind)
      VALUES (demo_shop, v_order, p_now - interval '2 days', CASE WHEN i = 3 THEN v_pickup END,
        CASE WHEN i = 3 THEN v_pickup END, CASE WHEN i = 3 THEN 'pickup' END);
    END IF;
  END LOOP;
  RETURN true;
END
$demo_fixtures$;
REVOKE ALL ON FUNCTION public.operator_demo_fixtures(uuid,text,timestamptz,boolean) FROM PUBLIC;

REVOKE ALL ON TABLE public.operator_demo_deposits FROM PUBLIC;
DO $demo_privileges$
DECLARE
  api_role text;
BEGIN
  FOREACH api_role IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = api_role) THEN
      EXECUTE format('REVOKE ALL ON TABLE public.operator_demo_deposits FROM %I', api_role);
      EXECUTE format('REVOKE ALL ON FUNCTION public.operator_demo_lock(uuid),
        public.operator_demo_fixtures(uuid,text,timestamptz,boolean) FROM %I', api_role);
    END IF;
  END LOOP;
END
$demo_privileges$;
COMMENT ON COLUMN operator_demo_deposits.id IS '시연 입금 식별자';
COMMENT ON COLUMN operator_demo_deposits.shop_id IS '고정 시연 가게';
COMMENT ON COLUMN operator_demo_deposits.payment_request_id IS '같은 가게의 합성 결제 안내';
COMMENT ON COLUMN operator_demo_deposits.amount IS '대조할 시연 금액';
COMMENT ON COLUMN operator_demo_deposits.received_at IS '시연에서 입금을 입력한 시각';
