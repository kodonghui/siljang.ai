-- 05단계 규칙 테스트: db/schema.sql의 테이블이 정상 플로우를 수락하고, 테이블로 지키기로 한 규칙을 어기는 쓰기는 막는지 봄.
-- check_erd.py가 마이그레이션으로 만든 빈 DB에서 돌림. 모든 쓰기는 마지막에 되돌림(ROLLBACK).
-- 1부: 정상 플로우(알레르기 정보 동의 → 기본 디자인 주문 → 입금 알리기 → 확정 → 완성 사진의 게시 동의 → 인도 → 신고 → 재제작 →
--      후기·포트폴리오 → 완성 사진 동의 철회(먼저 내림), 주문 4는 알레르기 정보 동의 안 함,
--      맞춤 주문 → 금액 변경 수락 → 확정 → 차액 결제(더 들어온 금액은 환불) 변경 반영, 확정 뒤 손님 취소 → 환불,
--      잘못 누른 결제 확인 취소 → 입금했다고 알린 뒤 손님 취소 → 들어온 입금 남기기 → 환불 → 환불 보내기,
--      사업자 정보 변경 요청 반영 → 다음 변경 요청 확인 기다림).
-- 2부: 규칙마다 어기는 쓰기 하나. 기대한 제약으로 막히면 ok, 들어가거나 다른 제약에 걸리면 테스트 실패.
--      같은 잠금 번호를 읽고 늦게 쓴 쓰기(expect_stale)는 0행이면 ok, 덮어쓰면 테스트 실패(설계 재검토 H12, README 4절 A6).
--      넓힌 범위 안의 쓰기(expect_ok)는 들어가면 ok, 막히면 테스트 실패. 들어간 것은 되돌림(Codex 후속).
--      1부의 주문·변경 요청 쓰기는 앱처럼 잠금 번호를 하나씩 올림.
--      끝에서 지우기(README 6절)를 정한 차례대로 실제로 돌려(pg_temp.purge_run) 남은 행과 값이 기대한 값인지 봄(expect_left,
--      설계 재검토 H3). 지운 것도 끝의 ROLLBACK으로 함께 되돌림.
-- 계좌번호·원래 값의 암호문('v1:TEST…')과 해시(sha256('hmac-test-…'))는 모양만 맞춘 시험용 값이고 진짜 키로 만든 값이 아님(README 5절 E20).
\set ON_ERROR_STOP 1
BEGIN;

CREATE TEMP TABLE rule_results (name text PRIMARY KEY, ok boolean NOT NULL, detail text);

-- 문장들을 차례로 돌려 기대한 규칙(expected: 제약 이름이나 컬럼 이름)으로 막히는지 봄. 막히면 그 문장들은 되돌아감.
CREATE FUNCTION pg_temp.expect_fail(test_name text, expected text, stmts text[]) RETURNS void
LANGUAGE plpgsql AS $fn$
DECLARE
  stmt text;
BEGIN
  BEGIN
    FOREACH stmt IN ARRAY stmts LOOP
      EXECUTE stmt;
    END LOOP;
    SET CONSTRAINTS ALL IMMEDIATE;  -- 트랜잭션 끝에 보는 규칙도 지금 봄
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'not blocked';
  EXCEPTION
    WHEN integrity_constraint_violation THEN
      -- 막혔어도 기대한 규칙(제약 이름)이 아닌 다른 규칙에 걸렸으면 실패로 셈
      INSERT INTO rule_results VALUES (test_name, position(expected IN SQLERRM) > 0, SQLSTATE || ' ' || SQLERRM);
    WHEN raise_exception THEN
      INSERT INTO rule_results VALUES (test_name, false, '막히지 않음');
  END;
  SET CONSTRAINTS ALL DEFERRED;
END
$fn$;

-- 먼저 쓴 쪽(first_stmts의 마지막 문장)이 잠금 번호를 올린 뒤, 같은 잠금 번호를 읽고 늦게 쓴 문장(stale_stmt)이 0행인지 봄.
-- 먼저 쓴 쪽이 1행이 아니면(시험이 헛돎) 실패로 셈. 쓴 것은 모두 되돌아감.
CREATE FUNCTION pg_temp.expect_stale(test_name text, first_stmts text[], stale_stmt text) RETURNS void
LANGUAGE plpgsql AS $fn$
DECLARE
  stmt text;
  first_rows bigint := -1;
  stale_rows bigint := -1;
  err text;
BEGIN
  BEGIN
    FOREACH stmt IN ARRAY first_stmts LOOP
      EXECUTE stmt;
      GET DIAGNOSTICS first_rows = ROW_COUNT;
    END LOOP;
    EXECUTE stale_stmt;
    GET DIAGNOSTICS stale_rows = ROW_COUNT;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rollback';  -- 쓴 것을 되돌림(변수 값은 남음)
  EXCEPTION
    WHEN raise_exception THEN NULL;
    WHEN integrity_constraint_violation THEN err := SQLSTATE || ' ' || SQLERRM;
  END;
  INSERT INTO rule_results VALUES (test_name, err IS NULL AND first_rows = 1 AND stale_rows = 0,
    coalesce(err, CASE WHEN first_rows <> 1 THEN '먼저 쓴 쪽이 ' || first_rows || '행'
                       WHEN stale_rows <> 0 THEN '늦은 쓰기가 ' || stale_rows || '행을 덮어씀' ELSE '0행' END));
END
$fn$;

-- 값 하나를 돌려주는 쿼리를 돌려 기대한 값(want)과 같은지 봄. 오류가 나면 그 오류를 실패로 남김. 쓴 것은 되돌리지 않음(설계 재검토 H3, 지우기 결과)
CREATE FUNCTION pg_temp.expect_left(test_name text, query text, want text) RETURNS void
LANGUAGE plpgsql AS $fn$
DECLARE
  got text;
  err text;
BEGIN
  BEGIN
    EXECUTE query INTO got;
  EXCEPTION
    WHEN OTHERS THEN err := SQLSTATE || ' ' || SQLERRM;
  END;
  INSERT INTO rule_results VALUES (test_name, err IS NULL AND got IS NOT DISTINCT FROM want,
    coalesce(err, '값 ' || coalesce(got, '(빈 값)') || ', 기대 ' || want));
END
$fn$;

-- 문장들을 돌려 막히지 않고 들어가는지 봄(트랜잭션 끝에 보는 규칙까지). 들어간 것은 되돌림(Codex 후속: 넓힌 범위와 트리거가 받아야 할 값)
CREATE FUNCTION pg_temp.expect_ok(test_name text, stmts text[]) RETURNS void
LANGUAGE plpgsql AS $fn$
DECLARE
  stmt text;
  err text;
BEGIN
  BEGIN
    FOREACH stmt IN ARRAY stmts LOOP
      EXECUTE stmt;
    END LOOP;
    SET CONSTRAINTS ALL IMMEDIATE;
    RAISE EXCEPTION USING ERRCODE = 'P0001', MESSAGE = 'rollback';  -- 쓴 것을 되돌림
  EXCEPTION
    WHEN raise_exception THEN NULL;
    WHEN integrity_constraint_violation THEN err := SQLSTATE || ' ' || SQLERRM;
  END;
  SET CONSTRAINTS ALL DEFERRED;
  INSERT INTO rule_results VALUES (test_name, err IS NULL, coalesce(err, '들어감'));
END
$fn$;

-- ───────────── 1부: 정상 플로우 ─────────────

-- 가게 등록·연결 (CTX-007)
INSERT INTO owners (id, kakao_account_id, alert_channel_friend, alert_friend_checked_at) VALUES
  ('a0000000-0000-0000-0000-000000000001', 1001, true, now()),
  ('a0000000-0000-0000-0000-000000000002', 1002, false, now());
INSERT INTO operators (id, email, display_name, auth_user_id, mfa_factor_id, mfa_enrolled_at) VALUES
  ('a1000000-0000-0000-0000-000000000001', 'ops@example.com', '운영자', 'a1100000-0000-0000-0000-000000000001', 'a1200000-0000-0000-0000-000000000001', now());
INSERT INTO shops (id, owner_id, name, contact_phone, contact_email, business_address, business_name, representative_name, business_reg_no,
                   mail_order_reg_no, mail_order_authority, food_license_no, food_business_type, license_photo_key, license_status,
                   license_reviewed_by, license_reviewed_at, entrustment_terms_version, entrustment_consented_at,
                   booking_slug, booking_issued_at) VALUES
  ('a2000000-0000-0000-0000-000000000001', 'a0000000-0000-0000-0000-000000000001', '달콤케이크', '010-1234-5678', 'dalkom@example.com',
   '서울 강남구 달콤로 1', '달콤케이크', '김사장', '1234567890', '2026-서울강남-0001', '서울특별시 강남구청', '2026-0123', 'instant_sale_manufacturing',
   'license/a.jpg', 'verified', 'a1000000-0000-0000-0000-000000000001', now(), 'entrust-v1', now(), 'dalkom', now());
INSERT INTO shops (id, owner_id, name, contact_phone, contact_email, business_address, business_name, representative_name, business_reg_no,
                   mail_order_exemption, food_license_no, food_business_type, license_photo_key,
                   entrustment_terms_version, entrustment_consented_at) VALUES
  ('a2000000-0000-0000-0000-000000000002', 'a0000000-0000-0000-0000-000000000002', '다른가게', '02-123-4567', 'other@example.com',
   '서울 마포구 다른로 2', '다른가게', '박사장', '1234567890', '간이과세자 면제', '2026-0456', 'bakery', 'license/b.jpg', 'entrust-v1', now());
-- 연결됨: 버튼 블록 ID 다섯이 시험 버튼으로 모두 닿고, 시험 안내가 닿아 먼저 보내기 됨(REQ-206, REQ-180)
INSERT INTO kakao_channels (id, shop_id, bot_id, channel_public_id, status, check_started_at, linked_at, card_block_id, orderer_block_id,
                            allergy_block_id, depositor_block_id, review_block_id, verified_blocks, test_user_key, event_status, event_task_id, event_checked_at,
                            claim_expires_at) VALUES
  ('a3000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'bot-a', '_abcde', 'linked', now(), now(), 'blk-card-a',
   'blk-orderer-a', 'blk-allergy-a', 'blk-depositor-a', 'blk-review-a', ARRAY['card', 'orderer_info', 'allergy_answer', 'depositor_name', 'review'],
   'owner-a', 'ready', 'task-a', now(), NULL),
  ('a3000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000002', 'bot-b', '_fghij', 'pending', now(), NULL, 'blk-card-b',
   NULL, NULL, NULL, NULL, ARRAY['card'], 'owner-b', 'unchecked', NULL, NULL, now() + interval '30 minutes');
INSERT INTO privacy_policies (id, shop_id, version, body, overseas_transfers) VALUES
  ('a4000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 1, '처리방침 글',
   '[{"items":"대화","country":"미국","recipient":"모델 회사","purpose":"답 만들기","refuse":"상담 대신 전화"}]');

-- 가게 규칙 (CTX-002)
INSERT INTO price_lists (id, shop_id, version) VALUES
  ('b0000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 1);
INSERT INTO price_options (id, shop_id, price_list_id, option_group, name, price_kind, amount, amount_max, in_standard, position) VALUES
  ('b1000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'size', '1호', 'fixed', 35000, NULL, true, 1),
  ('b1000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'flavor', '생크림', 'fixed', 0, NULL, true, 2),
  ('b1000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'design', '레터링', 'fixed', 5000, NULL, true, 3),
  ('b1000000-0000-0000-0000-000000000004', 'a2000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'extra', '2단', 'range', 20000, 40000, false, 4);
INSERT INTO price_option_rules (id, shop_id, price_list_id, rule_kind, option_a_id, option_b_id, amount) VALUES
  ('b2000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'surcharge',
   'b1000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000004', 2000);
INSERT INTO designs (id, shop_id, price_list_id, price_option_id, name, image_key) VALUES
  ('b3000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001',
   'b1000000-0000-0000-0000-000000000003', '꽃 도안', 'designs/flower.png');
INSERT INTO operating_rules (id, shop_id, version, change_deadline_hours, date_change_refund_basis) VALUES
  ('b4000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 1, 48, 'original_pickup');
INSERT INTO rule_clauses (id, shop_id, operating_rules_id, clause_key, position, title, condition_text, effect_text) VALUES
  ('b5000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001',
   'pre_production_cancel', 1, '제작 전 취소', '맞춤 재료 주문 전이고 제작 시작 전', '취소 수수료만 빼고 전액 환불'),
  ('b5000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001',
   'other_shop_design', 2, '다른 가게 디자인', '다른 가게의 시그니처·캐릭터·로고', '만들지 않음');
INSERT INTO refund_tiers (id, shop_id, operating_rules_id, hours_before_min, hours_before_max, refund_pct) VALUES
  ('b6000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', 0, 24, 0),
  ('b6000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', 24, 72, 50),
  ('b6000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', 72, NULL, 100);
INSERT INTO business_calendars (shop_id, closed_weekdays, daily_capacity, order_cutoff_days, order_cutoff_time) VALUES
  ('a2000000-0000-0000-0000-000000000001', '{1}', 3, 2, '18:00');
INSERT INTO calendar_days (shop_id, day) VALUES
  ('a2000000-0000-0000-0000-000000000001', '2026-12-24'),
  ('a2000000-0000-0000-0000-000000000001', '2026-12-26'),
  ('a2000000-0000-0000-0000-000000000001', '2026-12-28');
-- 가게 계좌는 암호문과 끝 4자리로만(REQ-191). 운영자가 영업 신고를 확인하며 예금주가 대표자와 같은지 봄(REQ-197)
INSERT INTO payment_accounts (id, shop_id, bank_name, account_number_enc, account_last4, holder_name, holder_checked_by, holder_checked_at) VALUES
  ('b7000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', '국민은행', 'v1:TESTnonce000000000000ciphertext0001tag16', '9012', '김사장',
   'a1000000-0000-0000-0000-000000000001', now());

-- 상담 (CTX-001)
INSERT INTO customers (id, shop_id, kakao_channel_id, kakao_user_key, channel_friend, friend_checked_at) VALUES
  ('c0000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'a3000000-0000-0000-0000-000000000001', 'user-key-1', true, now()),
  ('c0000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'a3000000-0000-0000-0000-000000000001', 'user-key-2', false, now());
INSERT INTO consultations (id, shop_id, customer_id, status, ai_disclosed_at, ai_disclosed_policy_version, last_customer_message_at) VALUES
  ('c1000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001', 'ordered', now(), 1, now()),
  ('c1000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000002', 'ordered', now(), 1, now());
INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id, delivery, sent_at) VALUES
  ('c2000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'inbound', 'customer', 'text', 'km-1', '24일 1호 생크림요, 연락처 [전화번호1]', 'trace-1', NULL, NULL),
  ('c2000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'outbound', 'ai', 'text', NULL, '1호 생크림은 40,000원이에요', 'trace-1', 'skill_response', now()),
  ('c2000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'inbound', 'customer', 'photo', 'km-2', NULL, 'trace-2', NULL, NULL),
  ('c2000000-0000-0000-0000-000000000004', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'inbound', 'customer', 'photo', 'km-3', NULL, 'trace-3', NULL, NULL);
-- 전화번호는 암호문·해시·끝 4자리, 카드번호는 끝 4자리만, 주민등록번호처럼 보이는 숫자(긴 숫자)는 아무것도 남기지 않음(REQ-191, REQ-192)
INSERT INTO masked_values (id, shop_id, consultation_id, kind, placeholder, original_enc, value_hmac, last4) VALUES
  ('c3000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'phone', '[전화번호1]', 'v1:TESTnonce000000000000ciphertext0011tag16', encode(sha256('hmac-test-1'::bytea), 'hex'), '8888'),
  ('c3000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'card', '[카드번호1]', NULL, NULL, '1111'),
  ('c3000000-0000-0000-0000-000000000004', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'long_number', '[긴숫자1]', NULL, NULL, NULL);
INSERT INTO order_drafts (id, shop_id, consultation_id, status, revision, price_list_id, pickup_day, pickup_time, size_option_id, flavor_option_id,
                          design_option_id, design_id, lettering, allergy_answer, allergy_consent, allergy_consent_version, allergy_consent_at, customer_name, customer_phone, order_kind) VALUES
  ('c4000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'submitted', 2,
   'b0000000-0000-0000-0000-000000000001', '2026-12-24', '15:00', 'b1000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000002',
   'b1000000-0000-0000-0000-000000000003', 'b3000000-0000-0000-0000-000000000001', '생일 축하해', '없음', 'agreed', 'allergy-v1', now(), '이손님', '010-9999-8888', 'standard'),
  ('c4000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'submitted', 1,
   'b0000000-0000-0000-0000-000000000001', '2026-12-28', '15:00', 'b1000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000002',
   NULL, NULL, '사랑해', '땅콩', 'agreed', 'allergy-v1', now(), '최손님', '010-7777-6666', 'custom'),
  ('c4000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'submitted', 1,
   'b0000000-0000-0000-0000-000000000001', '2026-12-24', '16:00', 'b1000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000002',
   NULL, NULL, NULL, NULL, 'declined', 'allergy-v1', now(), '이손님', '010-9999-8888', 'standard');
INSERT INTO order_draft_extras (shop_id, draft_id, price_list_id, option_id) VALUES ('a2000000-0000-0000-0000-000000000001', 'c4000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000004');
INSERT INTO reference_photos (id, shop_id, draft_id, message_id, position, storage_key, content_type, byte_size) VALUES
  ('c5000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'c4000000-0000-0000-0000-000000000002',
   'c2000000-0000-0000-0000-000000000003', 1, 'ref/2-1.jpg', 'image/jpeg', 2048000);
INSERT INTO quotes (id, shop_id, draft_id, draft_revision, price_list_id, operating_rules_id, order_kind, display_kind, amount, amount_max, basis, valid_until) VALUES
  ('c6000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'c4000000-0000-0000-0000-000000000001', 2,
   'b0000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', 'standard', 'fixed', 40000, NULL, '{"lines":["1호","생크림","레터링"]}', now() + interval '72 hours'),
  ('c6000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'c4000000-0000-0000-0000-000000000002', 1,
   'b0000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', 'custom', 'range', 50000, 70000, '{"lines":["1호","2단"]}', now() + interval '72 hours'),
  ('c6000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'c4000000-0000-0000-0000-000000000003', 1,
   'b0000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', 'standard', 'fixed', 35000, NULL, '{"lines":["1호","생크림"]}', now() + interval '72 hours');
-- 알레르기 정보 카드(SPEC-075): 주문자 정보 카드 앞에서 알레르기 정보에 따로 동의를 받고, 동의하면 전용 블록으로 답을 받음(REQ-201, REQ-202).
-- 초안 1·2·5는 동의함, 초안 3(주문 4)은 동의 안 함이라 알레르기 답 없이 빼야 할 재료만(REQ-203)
INSERT INTO confirm_cards (id, shop_id, consultation_id, customer_id, card_key, kind, draft_id, draft_revision, payload, expires_at, used_at, outcome) VALUES
  ('c7000000-0000-0000-0000-000000000018', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
   'card-allergy-info-0001', 'allergy_info', 'c4000000-0000-0000-0000-000000000001', 2, '{"consent_version":"allergy-v1"}', now() + interval '30 minutes', now(), 'done');
-- 주문자 정보 카드(SPEC-072): 주문 요청 카드 앞에서 이름·연락처를 AI를 거치지 않는 입력으로 받음(REQ-175)
INSERT INTO confirm_cards (id, shop_id, consultation_id, customer_id, card_key, kind, draft_id, draft_revision, payload, expires_at, used_at, outcome) VALUES
  ('c7000000-0000-0000-0000-000000000010', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
   'card-orderer-info-0001', 'orderer_info', 'c4000000-0000-0000-0000-000000000001', 2, '{"fields":["customer_name","customer_phone"]}', now() + interval '30 minutes', now(), 'done');
INSERT INTO confirm_cards (id, shop_id, consultation_id, customer_id, card_key, kind, draft_id, draft_revision, payload, expires_at, used_at, outcome) VALUES
  ('c7000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
   'card-order-request-0001', 'order_request', 'c4000000-0000-0000-0000-000000000001', 2, '{"amount":40000}', now() + interval '30 minutes', now(), 'done'),
  ('c7000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'c0000000-0000-0000-0000-000000000002',
   'card-order-request-0002', 'order_request', 'c4000000-0000-0000-0000-000000000002', 1, '{"amount":50000}', now() + interval '30 minutes', now(), 'done'),
  ('c7000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
   'card-order-request-0003', 'order_request', 'c4000000-0000-0000-0000-000000000003', 1, '{"amount":35000}', now() + interval '30 minutes', now(), 'done');

-- 주문 1: 기본 디자인 주문 요청(한 트랜잭션: 주문·첫 버전(초안의 알레르기 정보 동의를 옮김)·결제 안내·자리). 사진 게시 동의는 묻지 않음
INSERT INTO orders (id, shop_id, order_no, customer_id, consultation_id, draft_id, kind, status, version, price_list_id, operating_rules_id,
                    details_confirmed_at, terms_consented_at, pickup_at, pickup_day, amount) VALUES
  ('d0000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'K7Q2M9', 'c0000000-0000-0000-0000-000000000001',
   'c1000000-0000-0000-0000-000000000001', 'c4000000-0000-0000-0000-000000000001', 'standard', 'awaiting_payment', 1,
   'b0000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', now(), now(), '2026-12-24 06:00:00+00', '2026-12-24', 40000);
INSERT INTO order_details (id, shop_id, order_id, version, source, quote_id, price_list_id, pickup_at, size_option_id, flavor_option_id,
                           design_option_id, design_id, lettering, allergy_answer, allergy_consent, allergy_consent_version, allergy_consent_at, customer_name, customer_phone, amount) VALUES
  ('d1000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 1, 'request',
   'c6000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', '2026-12-24 06:00:00+00', 'b1000000-0000-0000-0000-000000000001',
   'b1000000-0000-0000-0000-000000000002', 'b1000000-0000-0000-0000-000000000003', 'b3000000-0000-0000-0000-000000000001', '생일 축하해', '없음', 'agreed', 'allergy-v1', now(),
   '이손님', '010-9999-8888', 40000);
UPDATE confirm_cards SET order_id = 'd0000000-0000-0000-0000-000000000001' WHERE id = 'c7000000-0000-0000-0000-000000000001';
-- 결제 안내가 손님에게 전해진 때부터 12시간, 결제 기한 상한(그날 주문 마감)을 넘지 않음(REQ-218)
INSERT INTO payment_requests (id, shop_id, order_id, kind, event_key, status, amount, payment_account_id, delivered_at, due_at, due_cap_at) VALUES
  ('e0000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'first',
   'pay:d0..01:first', 'open', 40000, 'b7000000-0000-0000-0000-000000000001', now(), now() + interval '12 hours', now() + interval '2 days');
INSERT INTO slot_holds (id, shop_id, day, order_id, payment_request_id, hold_key, status) VALUES
  ('e3000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', '2026-12-24', 'd0000000-0000-0000-0000-000000000001',
   'e0000000-0000-0000-0000-000000000001', 'hold:d0..01:e0..01', 'held');
SET CONSTRAINTS ALL IMMEDIATE;  -- 주문 행과 첫 버전 행이 맞는지 여기서 봄
SET CONSTRAINTS ALL DEFERRED;

-- 입금 알리기 → 입금됨 → 확정 → 인도
INSERT INTO confirm_cards (id, shop_id, consultation_id, customer_id, card_key, kind, order_id, order_version, payload, expires_at, used_at, outcome) VALUES
  ('c7000000-0000-0000-0000-000000000011', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
   'card-payment-claim-0001', 'payment_claim', 'd0000000-0000-0000-0000-000000000001', 1, '{}', now() + interval '30 minutes', now(), 'done');
UPDATE payment_requests SET status = 'claimed', claimed_at = now(), claim_card_id = 'c7000000-0000-0000-0000-000000000011', version = version + 1
 WHERE id = 'e0000000-0000-0000-0000-000000000001';
INSERT INTO owner_tasks (id, shop_id, kind, event_key, order_id, payment_request_id, wait_status, wait_due_at) VALUES
  ('f7000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'payment_claim', 'task:claim:e0..01',
   'd0000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000001', 'waiting', now() + interval '2 hours');
INSERT INTO owner_alerts (id, shop_id, owner_task_id, kind, event_key, status, attempts, sent_at, kakao_task_id, requested_at) VALUES
  ('f8000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'f7000000-0000-0000-0000-000000000001', 'new_task',
   'alert:task:f7..01', 'sent', 1, now(), 'task-alert-1', now());
UPDATE payment_requests SET status = 'paid', paid_at = now(), arrived_amount = 40000, arrived_at = now(), version = version + 1
 WHERE id = 'e0000000-0000-0000-0000-000000000001';
INSERT INTO payments (id, shop_id, order_id, payment_request_id, amount) VALUES
  ('e1000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001',
   'e0000000-0000-0000-0000-000000000001', 40000);
UPDATE owner_tasks SET wait_status = 'answered', closed_at = now() WHERE id = 'f7000000-0000-0000-0000-000000000001';
UPDATE orders SET lock_version = lock_version + 1, status = 'confirmed', confirmed_at = now(), confirmed_payment_id = 'e1000000-0000-0000-0000-000000000001' WHERE id = 'd0000000-0000-0000-0000-000000000001';
UPDATE slot_holds SET status = 'fixed', fixed_at = now() WHERE id = 'e3000000-0000-0000-0000-000000000001';
INSERT INTO productions (id, shop_id, order_id) VALUES
  ('f0000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001');
-- 친구인 손님에게 Event API로 보내고 발송 결과로 닿은 것을 확인한 뒤 보냄(REQ-182)
INSERT INTO notifications (id, shop_id, customer_id, consultation_id, order_id, kind, event_key, template_key, body, status, attempts, sent_at,
                           kakao_task_id, requested_at, delivery_checked_at) VALUES
  ('f9000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
   'c1000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'order_confirmed', 'notice:d0..01:confirmed',
   'order_confirmed_v1', '주문이 확정됐어요. 12월 24일 15:00에 뵐게요.', 'sent', 1, now(), 'task-notice-1', now(), now());
INSERT INTO ledger_links (id, shop_id, spreadsheet_id, sheet_name, our_columns, credential_ref) VALUES
  ('fa000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'sheet-file-1', '주문', '{"주문번호":"A"}', 'secret-store/ledger/shop-a');
INSERT INTO ledger_rows (id, shop_id, order_id, first_written_at, last_written_at) VALUES
  ('fb000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', now(), now());
INSERT INTO ledger_writes (id, shop_id, ledger_row_id, event_key, event_kind, status, attempts, written_at) VALUES
  ('fc000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'fb000000-0000-0000-0000-000000000001',
   'ledger:d0..01:confirmed', 'confirmed', 'written', 1, now());
UPDATE productions SET production_started_at = now(), completed_at = now(), handed_over_at = now(), handover_kind = 'pickup'
 WHERE id = 'f0000000-0000-0000-0000-000000000001';
-- 완성 사진 안내의 한 문장 동의(SPEC-053): '올려도 돼요'를 누르면 그 안내의 사진마다 동의를 남김(REQ-207)
INSERT INTO completion_photos (id, shop_id, production_id, position, storage_key, content_type, byte_size) VALUES
  ('f4100000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-000000000001', 1, 'completion/1-1.jpg', 'image/jpeg', 2500000);
INSERT INTO confirm_cards (id, shop_id, consultation_id, customer_id, card_key, kind, order_id, order_version, payload, expires_at, used_at, outcome) VALUES
  ('c7000000-0000-0000-0000-000000000019', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
   'card-photo-consent-0001', 'photo_consent', 'd0000000-0000-0000-0000-000000000001', 1, '{"photos":1}', now() + interval '30 minutes', now(), 'done');
INSERT INTO photo_consents (id, shop_id, order_id, scope, completion_photo_id, consented, publishable) VALUES
  ('d3000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'completion_photo',
   'f4100000-0000-0000-0000-000000000001', true, true);
UPDATE orders SET lock_version = lock_version + 1, status = 'received' WHERE id = 'd0000000-0000-0000-0000-000000000001';
UPDATE slot_holds SET status = 'done', done_at = now() WHERE id = 'e3000000-0000-0000-0000-000000000001';

-- 신고 → 재제작 주문(결제 없음, 확정으로 시작, 확정 자리)
INSERT INTO issue_details (id, shop_id, consultation_id, order_id, description, status) VALUES
  ('f1000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001',
   'd0000000-0000-0000-0000-000000000001', '케이크 옆면이 무너졌어요', 'reported');
INSERT INTO issue_photos (id, shop_id, issue_details_id, message_id, position, storage_key, content_type, byte_size) VALUES
  ('f1100000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'f1000000-0000-0000-0000-000000000001',
   'c2000000-0000-0000-0000-000000000004', 1, 'issue/1-1.jpg', 'image/jpeg', 1024000);
INSERT INTO confirm_cards (id, shop_id, consultation_id, customer_id, card_key, kind, order_id, order_version, payload, expires_at, used_at, outcome) VALUES
  ('c7000000-0000-0000-0000-000000000012', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
   'card-issue-report-0001', 'issue_report', 'd0000000-0000-0000-0000-000000000001', 1, '{}', now() + interval '30 minutes', now(), 'done');
INSERT INTO issue_reports (id, shop_id, order_id, issue_details_id, card_id, late) VALUES
  ('f2000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001',
   'f1000000-0000-0000-0000-000000000001', 'c7000000-0000-0000-0000-000000000012', false);
INSERT INTO orders (id, shop_id, order_no, customer_id, consultation_id, kind, status, version, price_list_id, operating_rules_id,
                    pickup_at, pickup_day, amount, confirmed_at, remake_of_order_id) VALUES
  ('d0000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'R4T8W2', 'c0000000-0000-0000-0000-000000000001',
   'c1000000-0000-0000-0000-000000000001', 'standard', 'confirmed', 1, 'b0000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001',
   '2026-12-26 06:00:00+00', '2026-12-26', 0, now(), 'd0000000-0000-0000-0000-000000000001');
INSERT INTO order_details (id, shop_id, order_id, version, source, price_list_id, pickup_at, size_option_id, flavor_option_id, lettering, allergy_answer, allergy_consent, allergy_consent_version, allergy_consent_at, amount) VALUES
  ('d1000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000002', 1, 'remake',
   'b0000000-0000-0000-0000-000000000001', '2026-12-26 06:00:00+00', 'b1000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000002',
   '생일 축하해', '없음', 'agreed', 'allergy-v1', now(), 0);
UPDATE issue_reports SET status = 'decided', compensation = 'remake', problem_kind = 'other', decided_at = now(), remake_order_id = 'd0000000-0000-0000-0000-000000000002'
 WHERE id = 'f2000000-0000-0000-0000-000000000001';
INSERT INTO slot_holds (id, shop_id, day, order_id, hold_key, status, overbooked, fixed_at) VALUES
  ('e3000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', '2026-12-26', 'd0000000-0000-0000-0000-000000000002',
   'hold:d0..02:remake', 'fixed', true, now());
INSERT INTO productions (id, shop_id, order_id) VALUES
  ('f0000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000002');
INSERT INTO ledger_writes (id, shop_id, ledger_row_id, event_key, event_kind) VALUES
  ('fc000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'fb000000-0000-0000-0000-000000000001',
   'ledger:d0..01:remake', 'remake');
UPDATE issue_reports SET status = 'closed', closed_at = now() WHERE id = 'f2000000-0000-0000-0000-000000000001';
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;

-- 후기 → 사진마다 게시 동의(REQ-208) → 동의한 사진만 포트폴리오(REQ-209) → 완성 사진 동의 철회는 먼저 내리고 남김(REQ-098, 4절 A26)
INSERT INTO reviews (id, shop_id, order_id, version, body) VALUES
  ('f3000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 1, '다시 만들어 주셔서 감사해요');
INSERT INTO review_photos (id, shop_id, review_id, position, storage_key, content_type, byte_size) VALUES
  ('f4000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'f3000000-0000-0000-0000-000000000001', 1, 'review/1.jpg', 'image/png', 3000000),
  ('f4000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'f3000000-0000-0000-0000-000000000001', 2, 'review/2.jpg', 'image/png', 2800000);
INSERT INTO photo_consents (id, shop_id, order_id, scope, review_photo_id, consented, publishable) VALUES
  ('d3000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'review_photo',
   'f4000000-0000-0000-0000-000000000001', true, true),
  ('d3000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'review_photo',
   'f4000000-0000-0000-0000-000000000002', false, false);
INSERT INTO portfolio_items (id, shop_id, photo_consent_id, review_photo_id) VALUES
  ('f5000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'd3000000-0000-0000-0000-000000000002', 'f4000000-0000-0000-0000-000000000001');
INSERT INTO portfolio_items (id, shop_id, photo_consent_id, completion_photo_id) VALUES
  ('f5000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'd3000000-0000-0000-0000-000000000003', 'f4100000-0000-0000-0000-000000000001');
UPDATE portfolio_items SET unpublished_at = now(), unpublish_reason = 'consent_withdrawn', consent_live = NULL
 WHERE id = 'f5000000-0000-0000-0000-000000000002';
UPDATE photo_consents SET withdrawn_at = now(), publishable = false WHERE id = 'd3000000-0000-0000-0000-000000000003';

-- 에스컬레이션 건(먹어도 되는지) → 사장님 답 기다림
INSERT INTO handoffs (id, shop_id, consultation_id, source_message_id, reason) VALUES
  ('f6000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001',
   'c2000000-0000-0000-0000-000000000001', 'edibility');
-- 열린 건에 덧붙은 질문(SPEC-022): 같은 상담의 다음 손님 말(사진)을 '답할 수 없음'으로 덧붙임
INSERT INTO handoff_questions (id, shop_id, handoff_id, message_id, reason) VALUES
  ('f6100000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'f6000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-000000000004', 'cannot_answer');
INSERT INTO owner_tasks (id, shop_id, kind, event_key, handoff_id, wait_status, wait_due_at) VALUES
  ('f7000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'handoff', 'task:handoff:f6..01',
   'f6000000-0000-0000-0000-000000000001', 'waiting', now() + interval '2 hours');

-- AI 호출 기록
INSERT INTO ai_calls (id, shop_id, consultation_id, trace_id, attempt, provider, model, prompt_version, reasoning, sent_at, first_token_ms, total_ms,
                      input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd, cost_krw, cost_basis, result, stop_reason) VALUES
  ('fd000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'trace-1', 1,
   'provider-x', 'model-x', 'consult-v1', '{"effort":"low"}', now(), 800, 2400, 1800, 120, 1500, 0, 0.004100, 5.60, 'price-2026-11, 1366원/달러', 'success', 'end_turn');
INSERT INTO ai_tool_calls (id, shop_id, ai_call_id, consultation_id, tool_name, target_id, args_masked, result, duration_ms) VALUES
  ('fe000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'fd000000-0000-0000-0000-000000000001',
   'c1000000-0000-0000-0000-000000000001', 'quote', 'c4000000-0000-0000-0000-000000000001', '{"size":"1호","flavor":"생크림"}', 'ok', 35);
INSERT INTO request_keys (actor_kind, actor_id, request_key, command, request_hash, state, response_status, response_code, response_ref, done_at) VALUES
  ('owner', 'a0000000-0000-0000-0000-000000000001', 'screen-key-000000001', 'confirm_payment', encode(sha256('hmac-test-7'::bytea), 'hex'), 'done', 200, 'paid',
   '{"payment_request":"e0000000-0000-0000-0000-000000000001","order":"d0000000-0000-0000-0000-000000000001"}', now());
INSERT INTO ops_events (shop_id, kind, count, detail) VALUES
  (NULL, 'purge_run', 0, '{"consultations":0,"orders":0}');

-- 주문 3: 맞춤 주문 → 금액 변경 수락(버전 2) → 결제 → 확정 → 차액 결제 변경(버전 3)
INSERT INTO orders (id, shop_id, order_no, customer_id, consultation_id, draft_id, kind, status, version, price_list_id, operating_rules_id,
                    details_confirmed_at, terms_consented_at, pickup_at, pickup_day, amount) VALUES
  ('d0000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'P2N6X3', 'c0000000-0000-0000-0000-000000000002',
   'c1000000-0000-0000-0000-000000000002', 'c4000000-0000-0000-0000-000000000002', 'custom', 'requested', 1,
   'b0000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', now(), now(), '2026-12-28 06:00:00+00', '2026-12-28', 50000);
INSERT INTO order_details (id, shop_id, order_id, version, source, quote_id, price_list_id, pickup_at, size_option_id, flavor_option_id,
                           lettering, allergy_answer, allergy_consent, allergy_consent_version, allergy_consent_at, customer_name, customer_phone, amount) VALUES
  ('d1000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 1, 'request',
   'c6000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001', '2026-12-28 06:00:00+00', 'b1000000-0000-0000-0000-000000000001',
   'b1000000-0000-0000-0000-000000000002', '사랑해', '땅콩', 'agreed', 'allergy-v1', now(), '최손님', '010-7777-6666', 50000);
INSERT INTO order_detail_extras (shop_id, order_detail_id, price_list_id, option_id) VALUES ('a2000000-0000-0000-0000-000000000001', 'd1000000-0000-0000-0000-000000000003', 'b0000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000004');
INSERT INTO owner_tasks (id, shop_id, kind, event_key, order_id, wait_status, wait_due_at) VALUES
  ('f7000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'custom_order', 'task:custom:d0..03',
   'd0000000-0000-0000-0000-000000000003', 'waiting', now() + interval '2 hours');
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;
INSERT INTO order_details (id, shop_id, order_id, version, source, price_list_id, pickup_at, size_option_id, flavor_option_id,
                           lettering, allergy_answer, allergy_consent, allergy_consent_version, allergy_consent_at, customer_name, customer_phone, amount, amount_change_reason) VALUES
  ('d1000000-0000-0000-0000-000000000004', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 2, 'owner_amount_change',
   'b0000000-0000-0000-0000-000000000001', '2026-12-28 06:00:00+00', 'b1000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000002',
   '사랑해', '땅콩', 'agreed', 'allergy-v1', now(), '최손님', '010-7777-6666', 55000, '2단 받침 재료를 더함');
INSERT INTO order_detail_extras (shop_id, order_detail_id, price_list_id, option_id) VALUES ('a2000000-0000-0000-0000-000000000001', 'd1000000-0000-0000-0000-000000000004', 'b0000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000004');
UPDATE orders SET lock_version = lock_version + 1, version = 2, amount = 55000, accepted_at = now(), accepted_version = 2, status = 'awaiting_payment'
 WHERE id = 'd0000000-0000-0000-0000-000000000003';
UPDATE owner_tasks SET wait_status = 'answered', closed_at = now() WHERE id = 'f7000000-0000-0000-0000-000000000003';
INSERT INTO payment_requests (id, shop_id, order_id, kind, event_key, status, amount, requested_amount, payment_account_id, due_at, due_cap_at) VALUES
  ('e0000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'first',
   'pay:d0..03:first', 'open', 55000, 50000, 'b7000000-0000-0000-0000-000000000001', now() + interval '12 hours', now() + interval '12 hours');
INSERT INTO slot_holds (id, shop_id, day, order_id, payment_request_id, hold_key, status) VALUES
  ('e3000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', '2026-12-28', 'd0000000-0000-0000-0000-000000000003',
   'e0000000-0000-0000-0000-000000000003', 'hold:d0..03:e0..03', 'held');
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;
UPDATE payment_requests SET status = 'paid', paid_at = now(), arrived_amount = 55000, arrived_at = now() WHERE id = 'e0000000-0000-0000-0000-000000000003';
INSERT INTO payments (id, shop_id, order_id, payment_request_id, amount) VALUES
  ('e1000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003',
   'e0000000-0000-0000-0000-000000000003', 55000);
UPDATE orders SET lock_version = lock_version + 1, status = 'confirmed', confirmed_at = now(), confirmed_payment_id = 'e1000000-0000-0000-0000-000000000003' WHERE id = 'd0000000-0000-0000-0000-000000000003';
UPDATE slot_holds SET status = 'fixed', fixed_at = now() WHERE id = 'e3000000-0000-0000-0000-000000000003';
INSERT INTO productions (id, shop_id, order_id, needs_custom_material) VALUES
  ('f0000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', true);
INSERT INTO confirm_cards (id, shop_id, consultation_id, customer_id, card_key, kind, order_id, order_version, payload, expires_at, used_at, outcome) VALUES
  ('c7000000-0000-0000-0000-000000000013', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'c0000000-0000-0000-0000-000000000002',
   'card-change-request-0001', 'change_request', 'd0000000-0000-0000-0000-000000000003', 2, '{"lettering":"사랑해 엄마"}', now() + interval '30 minutes', now(), 'done');
INSERT INTO change_requests (id, shop_id, order_id, card_id, base_version, changes) VALUES
  ('d2000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003',
   'c7000000-0000-0000-0000-000000000013', 2, '{"lettering":"사랑해 엄마","topper":"추가"}');
UPDATE change_requests SET lock_version = lock_version + 1, status = 'awaiting_difference', amount_delta = 5000, decided_at = now() WHERE id = 'd2000000-0000-0000-0000-000000000001';
INSERT INTO payment_requests (id, shop_id, order_id, kind, change_request_id, event_key, status, amount, needs_amount_confirm, payment_account_id, due_at, due_cap_at) VALUES
  ('e0000000-0000-0000-0000-000000000004', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'difference',
   'd2000000-0000-0000-0000-000000000001', 'pay:d2..01:difference', 'open', 5000, true, 'b7000000-0000-0000-0000-000000000001', now() + interval '12 hours', now() + interval '12 hours');
-- 손님이 새 금액 확인 카드에서 '바꿀게요'를 누름: 그때가 전해진 때이고 그때부터 계좌와 결제 기한을 보임(SPEC-076, REQ-232)
INSERT INTO confirm_cards (id, shop_id, consultation_id, customer_id, card_key, kind, order_id, order_version, payload, expires_at, used_at, outcome) VALUES
  ('c7000000-0000-0000-0000-000000000023', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'c0000000-0000-0000-0000-000000000002',
   'card-amount-confirm-0001', 'amount_confirm', 'd0000000-0000-0000-0000-000000000003', 2, '{"amount":60000,"difference":5000}', now() + interval '30 minutes', now(), 'done');
UPDATE payment_requests SET amount_confirmed_at = now(), amount_card_id = 'c7000000-0000-0000-0000-000000000023', delivered_at = now()
 WHERE id = 'e0000000-0000-0000-0000-000000000004';
-- 차액 6,000원이 들어옴 → 금액 불일치(맞추는 중) → 대조 완료(더 들어옴) → 더 들어온 1,000원은 환불(SPEC-035, SPEC-071)
UPDATE payment_requests SET status = 'mismatch', mismatch_amount = 6000, mismatch_at = now(), arrived_amount = 6000, arrived_at = now()
 WHERE id = 'e0000000-0000-0000-0000-000000000004';
UPDATE payment_requests SET status = 'paid', paid_at = now() WHERE id = 'e0000000-0000-0000-0000-000000000004';
INSERT INTO payments (id, shop_id, order_id, payment_request_id, amount, resolution) VALUES
  ('e1000000-0000-0000-0000-000000000004', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003',
   'e0000000-0000-0000-0000-000000000004', 5000, 'excess_returned');
INSERT INTO refunds (id, shop_id, order_id, cause, payment_request_id, event_key, decision, amount, calculated_amount, calc_basis) VALUES
  ('e2000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'over_received',
   'e0000000-0000-0000-0000-000000000004', 'refund:e0..04:over_received', 'full', 1000, 1000, '{"arrived":6000,"amount":5000}');
INSERT INTO order_details (id, shop_id, order_id, version, source, change_request_id, price_list_id, pickup_at, size_option_id, flavor_option_id,
                           lettering, allergy_answer, allergy_consent, allergy_consent_version, allergy_consent_at, customer_name, customer_phone, amount) VALUES
  ('d1000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 3, 'change_request',
   'd2000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', '2026-12-28 06:00:00+00', 'b1000000-0000-0000-0000-000000000001',
   'b1000000-0000-0000-0000-000000000002', '사랑해 엄마', '땅콩', 'agreed', 'allergy-v1', now(), '최손님', '010-7777-6666', 60000);
INSERT INTO order_detail_extras (shop_id, order_detail_id, price_list_id, option_id) VALUES ('a2000000-0000-0000-0000-000000000001', 'd1000000-0000-0000-0000-000000000005', 'b0000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000004');
UPDATE orders SET lock_version = lock_version + 1, version = 3, amount = 60000 WHERE id = 'd0000000-0000-0000-0000-000000000003';
UPDATE change_requests SET lock_version = lock_version + 1, status = 'applied', applied_version = 3, applied_at = now() WHERE id = 'd2000000-0000-0000-0000-000000000001';
UPDATE productions SET changed_after_start = true WHERE id = 'f0000000-0000-0000-0000-000000000003';
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;

-- 주문 4: 기본 디자인 주문 → 확정 → 손님 취소 → 가예약 해제 → 일부 환불
INSERT INTO orders (id, shop_id, order_no, customer_id, consultation_id, draft_id, kind, status, version, price_list_id, operating_rules_id,
                    details_confirmed_at, terms_consented_at, pickup_at, pickup_day, amount) VALUES
  ('d0000000-0000-0000-0000-000000000004', 'a2000000-0000-0000-0000-000000000001', 'H5J9L4', 'c0000000-0000-0000-0000-000000000001',
   'c1000000-0000-0000-0000-000000000001', 'c4000000-0000-0000-0000-000000000003', 'standard', 'awaiting_payment', 1,
   'b0000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', now(), now(), '2026-12-24 07:00:00+00', '2026-12-24', 35000);
INSERT INTO order_details (id, shop_id, order_id, version, source, quote_id, price_list_id, pickup_at, size_option_id, flavor_option_id,
                           allergy_answer, allergy_consent, allergy_consent_version, allergy_consent_at, customer_name, customer_phone, amount) VALUES
  ('d1000000-0000-0000-0000-000000000006', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000004', 1, 'request',
   'c6000000-0000-0000-0000-000000000003', 'b0000000-0000-0000-0000-000000000001', '2026-12-24 07:00:00+00', 'b1000000-0000-0000-0000-000000000001',
   'b1000000-0000-0000-0000-000000000002', NULL, 'declined', 'allergy-v1', now(), '이손님', '010-9999-8888', 35000);
INSERT INTO payment_requests (id, shop_id, order_id, kind, event_key, status, amount, payment_account_id, due_at, due_cap_at, paid_at, arrived_amount, arrived_at) VALUES
  ('e0000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000004', 'first',
   'pay:d0..04:first', 'paid', 35000, 'b7000000-0000-0000-0000-000000000001', now() + interval '12 hours', now() + interval '12 hours', now(), 35000, now());
INSERT INTO payments (id, shop_id, order_id, payment_request_id, amount) VALUES
  ('e1000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000004',
   'e0000000-0000-0000-0000-000000000005', 35000);
INSERT INTO slot_holds (id, shop_id, day, order_id, payment_request_id, hold_key, status, fixed_at) VALUES
  ('e3000000-0000-0000-0000-000000000004', 'a2000000-0000-0000-0000-000000000001', '2026-12-24', 'd0000000-0000-0000-0000-000000000004',
   'e0000000-0000-0000-0000-000000000005', 'hold:d0..04:e0..05', 'fixed', now());
INSERT INTO confirm_cards (id, shop_id, consultation_id, customer_id, card_key, kind, order_id, order_version, payload, expires_at, used_at, outcome) VALUES
  ('c7000000-0000-0000-0000-000000000014', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
   'card-cancel-000000001', 'cancel', 'd0000000-0000-0000-0000-000000000004', 1, '{"refund":17500}', now() + interval '30 minutes', now(), 'done');
UPDATE orders SET lock_version = lock_version + 1, status = 'cancelled', confirmed_at = now(), confirmed_payment_id = 'e1000000-0000-0000-0000-000000000005', cancelled_at = now(), cancel_kind = 'customer' WHERE id = 'd0000000-0000-0000-0000-000000000004';
UPDATE slot_holds SET status = 'released', released_at = now(), release_reason = 'order_cancelled' WHERE id = 'e3000000-0000-0000-0000-000000000004';
INSERT INTO refunds (id, shop_id, order_id, cause, cancelled_order_id, event_key, decision, amount, calculated_amount, calc_basis, method,
                     refund_bank_name, refund_account_enc, refund_account_last4, refund_holder_name, sent_at) VALUES
  ('e2000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000004', 'customer_cancel',
   'd0000000-0000-0000-0000-000000000004',
   'refund:d0..04:cancel', 'partial', 17500, 17500, '{"rules":"b4..01","tier":"24~72시간 50%","received":35000}', 'bank_transfer',
   '신한은행', 'v1:TESTnonce000000000000ciphertext0021tag16', '6789', '이손님', now());
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;

-- 주문 5: 입금됨 → 확정 → 잘못 누른 결제 확인 취소(SPEC-070) → 입금했다고 알린 뒤 손님 취소 → 들어온 입금 대조 할 일 →
--         들어온 입금 남기기(SPEC-071) → 손님 취소의 환불 → 환불 보내기 할 일 → 24시간 뒤 다시 알림 → 보냄(REQ-172, REQ-173)
INSERT INTO order_drafts (id, shop_id, consultation_id, status, revision, price_list_id, pickup_day, pickup_time, size_option_id, flavor_option_id,
                          design_option_id, design_id, lettering, allergy_answer, allergy_consent, allergy_consent_version, allergy_consent_at, customer_name, customer_phone, order_kind) VALUES
  ('c4000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'submitted', 1,
   'b0000000-0000-0000-0000-000000000001', '2026-12-28', '16:00', 'b1000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000002',
   NULL, NULL, NULL, '없음', 'agreed', 'allergy-v1', now(), '최손님', '010-7777-6666', 'standard');
INSERT INTO orders (id, shop_id, order_no, customer_id, consultation_id, draft_id, kind, status, version, price_list_id, operating_rules_id,
                    details_confirmed_at, terms_consented_at, pickup_at, pickup_day, amount) VALUES
  ('d0000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'M3V7B5', 'c0000000-0000-0000-0000-000000000002',
   'c1000000-0000-0000-0000-000000000002', 'c4000000-0000-0000-0000-000000000005', 'standard', 'awaiting_payment', 1,
   'b0000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', now(), now(), '2026-12-28 07:00:00+00', '2026-12-28', 35000);
INSERT INTO order_details (id, shop_id, order_id, version, source, price_list_id, pickup_at, size_option_id, flavor_option_id,
                           allergy_answer, allergy_consent, allergy_consent_version, allergy_consent_at, customer_name, customer_phone, amount) VALUES
  ('d1000000-0000-0000-0000-000000000007', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000005', 1, 'request',
   'b0000000-0000-0000-0000-000000000001', '2026-12-28 07:00:00+00', 'b1000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000002',
   '없음', 'agreed', 'allergy-v1', now(), '최손님', '010-7777-6666', 35000);
INSERT INTO payment_requests (id, shop_id, order_id, kind, event_key, status, amount, payment_account_id, due_at, due_cap_at) VALUES
  ('e0000000-0000-0000-0000-000000000006', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000005', 'first',
   'pay:d0..05:first', 'open', 35000, 'b7000000-0000-0000-0000-000000000001', now() + interval '12 hours', now() + interval '12 hours');
INSERT INTO slot_holds (id, shop_id, day, order_id, payment_request_id, hold_key, status) VALUES
  ('e3000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', '2026-12-28', 'd0000000-0000-0000-0000-000000000005',
   'e0000000-0000-0000-0000-000000000006', 'hold:d0..05:e0..06', 'held');
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;
UPDATE payment_requests SET status = 'paid', paid_at = now(), arrived_amount = 35000, arrived_at = now(), version = version + 1
 WHERE id = 'e0000000-0000-0000-0000-000000000006';
INSERT INTO payments (id, shop_id, order_id, payment_request_id, amount) VALUES
  ('e1000000-0000-0000-0000-000000000006', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000005',
   'e0000000-0000-0000-0000-000000000006', 35000);
UPDATE orders SET lock_version = lock_version + 1, status = 'confirmed', confirmed_at = now(), confirmed_payment_id = 'e1000000-0000-0000-0000-000000000006' WHERE id = 'd0000000-0000-0000-0000-000000000005';
UPDATE slot_holds SET status = 'fixed', fixed_at = now() WHERE id = 'e3000000-0000-0000-0000-000000000005';
INSERT INTO productions (id, shop_id, order_id) VALUES
  ('f0000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000005');
INSERT INTO ledger_rows (id, shop_id, order_id, first_written_at, last_written_at) VALUES
  ('fb000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000005', now(), now());
INSERT INTO ledger_writes (id, shop_id, ledger_row_id, event_key, event_kind) VALUES
  ('fc000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'fb000000-0000-0000-0000-000000000005',
   'ledger:d0..05:confirmed', 'confirmed');
-- 잘못 누른 결제 확인 취소: 확인된 결제에 취소 시각·사유, 결제 안내는 나감, 주문은 결제 기다림, 확정 자리는 잡힌 자리, 제작 목록에서 뺌
UPDATE payments SET voided_at = now(), void_reason = '다른 손님이 보낸 돈을 이 주문의 결제로 잘못 봄' WHERE id = 'e1000000-0000-0000-0000-000000000006';
UPDATE payment_requests SET status = 'open', paid_at = NULL, arrived_amount = NULL, arrived_at = NULL, version = version + 1
 WHERE id = 'e0000000-0000-0000-0000-000000000006';
UPDATE orders SET lock_version = lock_version + 1, status = 'awaiting_payment', confirmed_at = NULL, confirmed_payment_id = NULL WHERE id = 'd0000000-0000-0000-0000-000000000005';
UPDATE slot_holds SET status = 'held', fixed_at = NULL WHERE id = 'e3000000-0000-0000-0000-000000000005';
DELETE FROM productions WHERE id = 'f0000000-0000-0000-0000-000000000005';
INSERT INTO notifications (id, shop_id, customer_id, consultation_id, order_id, kind, event_key, template_key, body, status) VALUES
  ('f9000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000002',
   'c1000000-0000-0000-0000-000000000002', 'd0000000-0000-0000-0000-000000000005', 'payment_corrected', 'notice:e1..06:payment_corrected',
   'payment_corrected_v1', '결제 확인을 잘못 남겨 바로잡았어요. 이미 보내셨다면 알려 주세요.', 'deferred');
INSERT INTO ledger_writes (id, shop_id, ledger_row_id, event_key, event_kind) VALUES
  ('fc000000-0000-0000-0000-000000000006', 'a2000000-0000-0000-0000-000000000001', 'fb000000-0000-0000-0000-000000000005',
   'ledger:e1..06:payment_voided', 'payment_voided');
-- 손님이 보냈다고 알림 → 손님 취소(결제 확인 요청 중) → 결제 안내 닫힘 → 들어온 입금 대조 할 일(REQ-167)
INSERT INTO confirm_cards (id, shop_id, consultation_id, customer_id, card_key, kind, order_id, order_version, payload, expires_at, used_at, outcome) VALUES
  ('c7000000-0000-0000-0000-000000000015', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'c0000000-0000-0000-0000-000000000002',
   'card-payment-claim-0002', 'payment_claim', 'd0000000-0000-0000-0000-000000000005', 1, '{}', now() + interval '30 minutes', now(), 'done'),
  ('c7000000-0000-0000-0000-000000000016', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'c0000000-0000-0000-0000-000000000002',
   'card-cancel-000000002', 'cancel', 'd0000000-0000-0000-0000-000000000005', 1, '{"refund":35000,"when_arrived":true}', now() + interval '30 minutes', now(), 'done');
UPDATE payment_requests SET status = 'claimed', claimed_at = now(), claim_card_id = 'c7000000-0000-0000-0000-000000000015', version = version + 1
 WHERE id = 'e0000000-0000-0000-0000-000000000006';
UPDATE orders SET lock_version = lock_version + 1, status = 'cancelled', cancelled_at = now(), cancel_kind = 'customer' WHERE id = 'd0000000-0000-0000-0000-000000000005';
UPDATE payment_requests SET status = 'closed', closed_at = now(), close_reason = 'order_cancelled', version = version + 1
 WHERE id = 'e0000000-0000-0000-0000-000000000006';
UPDATE slot_holds SET status = 'released', released_at = now(), release_reason = 'order_cancelled' WHERE id = 'e3000000-0000-0000-0000-000000000005';
INSERT INTO owner_tasks (id, shop_id, kind, event_key, order_id, payment_request_id) VALUES
  ('f7000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'arrival_check', 'task:arrival:e0..06',
   'd0000000-0000-0000-0000-000000000005', 'e0000000-0000-0000-0000-000000000006');
-- 들어온 입금 남기기(닫힌 결제 안내에 35,000원) → 손님 취소의 환불 정할 일 → 환불(받은 금액 35,000원)
UPDATE payment_requests SET arrived_amount = 35000, arrived_at = now(), version = version + 1 WHERE id = 'e0000000-0000-0000-0000-000000000006';
UPDATE owner_tasks SET closed_at = now() WHERE id = 'f7000000-0000-0000-0000-000000000005';
INSERT INTO owner_tasks (id, shop_id, kind, event_key, order_id, wait_status, wait_due_at) VALUES
  ('f7000000-0000-0000-0000-000000000006', 'a2000000-0000-0000-0000-000000000001', 'refund_decision', 'task:refund_decision:d0..05',
   'd0000000-0000-0000-0000-000000000005', 'waiting', now() + interval '2 hours');
INSERT INTO refunds (id, shop_id, order_id, cause, cancelled_order_id, event_key, decision, amount, calculated_amount, calc_basis) VALUES
  ('e2000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000005', 'customer_cancel',
   'd0000000-0000-0000-0000-000000000005',
   'refund:d0..05:cancel', 'full', 35000, 35000, '{"rules":"b4..01","clause":"pre_production_cancel","received":35000,"confirmed":0,"arrived_unconfirmed":35000}');
UPDATE owner_tasks SET wait_status = 'answered', closed_at = now() WHERE id = 'f7000000-0000-0000-0000-000000000006';
INSERT INTO ledger_writes (id, shop_id, ledger_row_id, event_key, event_kind) VALUES
  ('fc000000-0000-0000-0000-000000000007', 'a2000000-0000-0000-0000-000000000001', 'fb000000-0000-0000-0000-000000000005',
   'ledger:e2..02:refund', 'refund');
-- 환불 보내기 할 일과 알림, 24시간 뒤 다시 알림 한 번(REQ-173)
INSERT INTO owner_tasks (id, shop_id, kind, event_key, order_id, refund_id) VALUES
  ('f7000000-0000-0000-0000-000000000007', 'a2000000-0000-0000-0000-000000000001', 'refund_send', 'task:refund_send:e2..02',
   'd0000000-0000-0000-0000-000000000005', 'e2000000-0000-0000-0000-000000000002');
INSERT INTO owner_alerts (id, shop_id, owner_task_id, kind, event_key, status, attempts, sent_at, kakao_task_id, requested_at) VALUES
  ('f8000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'f7000000-0000-0000-0000-000000000007', 'new_task',
   'alert:task:f7..07', 'sent', 1, now(), 'task-alert-5', now()),
  ('f8000000-0000-0000-0000-000000000006', 'a2000000-0000-0000-0000-000000000001', 'f7000000-0000-0000-0000-000000000007', 'task_realert',
   'alert:realert:f7..07', 'sent', 1, now(), 'task-alert-6', now());
UPDATE owner_tasks SET realerted_at = now() WHERE id = 'f7000000-0000-0000-0000-000000000007';
-- 손님이 상담에서 알려 준 계좌로 보냄(SPEC-049) → 보냄 표시: 손님 안내·장부 쓰기·할 일 닫힘(REQ-172)
UPDATE refunds SET method = 'bank_transfer', refund_bank_name = '우리은행', refund_account_enc = 'v1:TESTnonce000000000000ciphertext0022tag16', refund_account_last4 = '4321', refund_holder_name = '최손님',
                   sent_at = now()
 WHERE id = 'e2000000-0000-0000-0000-000000000002';
UPDATE owner_tasks SET closed_at = now() WHERE id = 'f7000000-0000-0000-0000-000000000007';
INSERT INTO notifications (id, shop_id, customer_id, consultation_id, order_id, kind, event_key, template_key, body, status) VALUES
  ('f9000000-0000-0000-0000-000000000006', 'a2000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000002',
   'c1000000-0000-0000-0000-000000000002', 'd0000000-0000-0000-0000-000000000005', 'refund_sent', 'notice:e2..02:refund_sent',
   'refund_sent_v1', '환불 35,000원을 보냈어요.', 'deferred');
INSERT INTO ledger_writes (id, shop_id, ledger_row_id, event_key, event_kind) VALUES
  ('fc000000-0000-0000-0000-000000000008', 'a2000000-0000-0000-0000-000000000001', 'fb000000-0000-0000-0000-000000000005',
   'ledger:e2..02:refund_sent', 'refund_sent');
-- 계좌 바꾸기(SPEC-006, REQ-198): 옛 계좌는 그만 쓴 행으로 남고 새 계좌가 지금 계좌. 사장님께 할 일 없이 알림(계좌번호 없음)
INSERT INTO payment_accounts (id, shop_id, bank_name, account_number_enc, account_last4, holder_name, created_at, retired_at) VALUES
  ('b7000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000002', '농협은행', 'v1:TESTnonce000000000000ciphertext0002tag16', '3456', '박사장', now() - interval '1 day', now());
INSERT INTO payment_accounts (id, shop_id, bank_name, account_number_enc, account_last4, holder_name) VALUES
  ('b7000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000002', '하나은행', 'v1:TESTnonce000000000000ciphertext0003tag16', '7890', '박사장');
INSERT INTO owner_alerts (id, shop_id, kind, event_key, status) VALUES
  ('f8000000-0000-0000-0000-000000000009', 'a2000000-0000-0000-0000-000000000002', 'payment_account_changed', 'alert:account:b7..03', 'pending');
-- 사업자 정보 변경 요청(SPEC-078, REQ-245): 상호를 바꾸는 요청을 운영자가 반영하고 사장님께 할 일 없이 알림, 그 뒤 대표자를 바꾸는 요청이 확인 기다림
INSERT INTO shop_identity_changes (id, shop_id, business_name, representative_name, business_reg_no, prev_business_name,
                                   prev_representative_name, prev_business_reg_no, evidence_photo_key, status, reviewed_by, reviewed_at, requested_at) VALUES
  ('a5000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000002', '다른가게 공방', '박사장', '1234567890', '다른가게',
   '박사장', '1234567890', 'identity/b-1.jpg', 'applied', 'a1000000-0000-0000-0000-000000000001', now(), now() - interval '1 day');
UPDATE shops SET business_name = '다른가게 공방', updated_at = now() WHERE id = 'a2000000-0000-0000-0000-000000000002';
INSERT INTO owner_alerts (id, shop_id, kind, event_key, status) VALUES
  ('f8000000-0000-0000-0000-000000000010', 'a2000000-0000-0000-0000-000000000002', 'identity_change_applied', 'alert:identity_change_applied:a5..01', 'pending');
INSERT INTO shop_identity_changes (id, shop_id, business_name, representative_name, business_reg_no, prev_business_name,
                                   prev_representative_name, prev_business_reg_no, evidence_photo_key) VALUES
  ('a5000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000002', '다른가게 공방', '이사장', '1234567890', '다른가게 공방',
   '박사장', '1234567890', 'identity/b-2.jpg');
-- 접속기록(SPEC-074): 1년 전 사장님의 주문 상세 읽음, 지금 운영자가 사유를 적고 대화 속 전화번호를 엶(SPEC-073),
-- 2년 1일 전 운영자의 보관 기록 열기(지우기가 지울 행), 지금 운영자가 사유를 적고 상담의 대화 글을 엶(REQ-227). 접속지는 문서용 주소
INSERT INTO access_logs (id, shop_id, actor_kind, owner_id, operator_id, action, api_id, request_path, subject_ids,
                         target_kind, target_id, reason, client_ip, accessed_at) VALUES
  ('ac000000-0000-0000-0000-000000000001', 'a2000000-0000-0000-0000-000000000001', 'owner', 'a0000000-0000-0000-0000-000000000001', NULL, 'read', 'API-045',
   '/owner/orders/d0000000-0000-0000-0000-000000000001', '["c0000000-0000-0000-0000-000000000001"]', NULL, NULL, NULL, '203.0.113.10',
   now() - interval '1 year'),
  ('ac000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'operator', NULL, 'a1000000-0000-0000-0000-000000000001', 'open_original', 'API-077',
   '/operator/shops/a2000000-0000-0000-0000-000000000001/originals', '["c0000000-0000-0000-0000-000000000001"]', 'masked_value', 'c3000000-0000-0000-0000-000000000001',
   '손님 문의: 픽업 연락이 안 됨', '2001:db8::1', now()),
  ('ac000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'operator', NULL, 'a1000000-0000-0000-0000-000000000001', 'open_kept', 'API-077',
   '/operator/shops/a2000000-0000-0000-0000-000000000001/originals', '["c0000000-0000-0000-0000-000000000002"]', 'kept_record', 'ad000000-0000-0000-0000-000000000001',
   '사장님 요청: 분쟁 기록 확인', '198.51.100.7', now() - interval '2 years 1 day'),
  ('ac000000-0000-0000-0000-000000000004', 'a2000000-0000-0000-0000-000000000001', 'operator', NULL, 'a1000000-0000-0000-0000-000000000001', 'open_original', 'API-077',
   '/operator/shops/a2000000-0000-0000-0000-000000000001/originals', '["c0000000-0000-0000-0000-000000000001"]', 'consultation_text', 'c1000000-0000-0000-0000-000000000001',
   '손님 문의: 알레르기 안내 확인', '2001:db8::1', now());
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;

-- ───────────── 2부: 규칙을 어기는 쓰기 ─────────────

-- 가게 나누기(G1, SPEC-068)
SELECT pg_temp.expect_fail('G1 다른 가게의 주문을 참조하는 결제 안내', 'payment_requests_order_fk', ARRAY[$$
  INSERT INTO payment_requests (shop_id, order_id, kind, event_key, amount, payment_account_id, due_at, due_cap_at)
  VALUES ('a2000000-0000-0000-0000-000000000002', 'd0000000-0000-0000-0000-000000000001', 'first', 'x-1', 40000,
          'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour')$$]);
SELECT pg_temp.expect_fail('G1 다른 가게 채널에 손님 붙이기', 'customers_channel_fk', ARRAY[$$
  INSERT INTO customers (shop_id, kakao_channel_id, kakao_user_key)
  VALUES ('a2000000-0000-0000-0000-000000000002', 'a3000000-0000-0000-0000-000000000001', 'user-key-9')$$]);

-- 가게 등록·연결 (CTX-007)
SELECT pg_temp.expect_fail('SPEC-002 카카오 계정 하나에 가게 둘', 'shops_one_per_owner', ARRAY[$$
  INSERT INTO shops (owner_id, name, contact_phone, contact_email, business_address, business_name, representative_name, business_reg_no, mail_order_reg_no,
                     mail_order_authority, food_license_no, food_business_type, license_photo_key, entrustment_terms_version, entrustment_consented_at)
  VALUES ('a0000000-0000-0000-0000-000000000001', '두번째', '010-1111-2222', 'second@example.com', '서울 강남구 달콤로 3', '두번째', '김사장', '1112223334',
          '2026-0002', '서울특별시 강남구청', '1', 'bakery', 'x', 'v1', now())$$]);
SELECT pg_temp.expect_fail('REQ-107 처리 위탁 동의 없는 가게', 'entrustment_consented_at', ARRAY[$$
  INSERT INTO owners (id, kakao_account_id) VALUES ('a0000000-0000-0000-0000-000000000009', 1009)$$, $$
  INSERT INTO shops (owner_id, name, contact_phone, contact_email, business_address, business_name, representative_name, business_reg_no, mail_order_reg_no,
                     mail_order_authority, food_license_no, food_business_type, license_photo_key, entrustment_terms_version)
  VALUES ('a0000000-0000-0000-0000-000000000009', '동의없음', '010-1111-2222', 'none@example.com', '서울 종로구 동의로 4', '동의없음', '정사장', '1112223334',
          '2026-0003', '서울특별시 종로구청', '1', 'bakery', 'x', 'v1')$$]);
SELECT pg_temp.expect_fail('SPEC-002 영업 종류가 둘 밖', 'shops_food_business_type_check', ARRAY[$$
  UPDATE shops SET food_business_type = 'none' WHERE id = 'a2000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('REQ-239 통신판매업 신고번호도 면제 사유도 없음', 'shops_mail_order_chk', ARRAY[$$
  UPDATE shops SET mail_order_exemption = NULL WHERE id = 'a2000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('REQ-239 신고번호만 있고 신고를 받은 기관이 없음', 'shops_mail_order_authority_chk', ARRAY[$$
  UPDATE shops SET mail_order_authority = NULL WHERE id = 'a2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-239 신고번호 없이 신고를 받은 기관만', 'shops_mail_order_authority_chk', ARRAY[$$
  UPDATE shops SET mail_order_authority = '서울특별시 마포구청' WHERE id = 'a2000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('REQ-239 전자우편주소 형식이 아님', 'shops_contact_email_check', ARRAY[$$
  UPDATE shops SET contact_email = 'dalkom at example.com' WHERE id = 'a2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-239 사업장 주소 없음', 'business_address', ARRAY[$$
  UPDATE shops SET business_address = NULL WHERE id = 'a2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-078 한 가게에 확인을 기다리는 변경 요청 둘', 'shop_identity_changes_one_pending', ARRAY[$$
  INSERT INTO shop_identity_changes (shop_id, business_name, representative_name, business_reg_no, prev_business_name, prev_representative_name,
                                     prev_business_reg_no, evidence_photo_key)
  VALUES ('a2000000-0000-0000-0000-000000000002', '다른가게 공방', '박사장', '9876543210', '다른가게 공방', '박사장', '1234567890', 'identity/b-3.jpg')$$]);
SELECT pg_temp.expect_fail('SPEC-078 세 값이 모두 그대로인 변경 요청', 'shop_identity_changes_differs_chk', ARRAY[$$
  INSERT INTO shop_identity_changes (shop_id, business_name, representative_name, business_reg_no, prev_business_name, prev_representative_name,
                                     prev_business_reg_no, evidence_photo_key)
  VALUES ('a2000000-0000-0000-0000-000000000001', '달콤케이크', '김사장', '1234567890', '달콤케이크', '김사장', '1234567890', 'identity/a-1.jpg')$$]);
SELECT pg_temp.expect_fail('SPEC-078 이유 없는 보류', 'shop_identity_changes_hold_chk', ARRAY[$$
  UPDATE shop_identity_changes SET status = 'on_hold', reviewed_by = 'a1000000-0000-0000-0000-000000000001', reviewed_at = now()
   WHERE id = 'a5000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('SPEC-078 운영자·시각 없는 반영', 'shop_identity_changes_reviewed_chk', ARRAY[$$
  UPDATE shop_identity_changes SET status = 'applied' WHERE id = 'a5000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('SPEC-078 확인 기다림에 남은 운영자', 'shop_identity_changes_reviewed_chk', ARRAY[$$
  UPDATE shop_identity_changes SET reviewed_by = 'a1000000-0000-0000-0000-000000000001', reviewed_at = now() WHERE id = 'a5000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_ok('SPEC-078 보류한 뒤 새 변경 요청', ARRAY[$$
  UPDATE shop_identity_changes SET status = 'on_hold', hold_reason = '증빙 사진의 대표자 이름이 보이지 않아요', reviewed_by = 'a1000000-0000-0000-0000-000000000001',
         reviewed_at = now() WHERE id = 'a5000000-0000-0000-0000-000000000002'$$, $$
  INSERT INTO shop_identity_changes (shop_id, business_name, representative_name, business_reg_no, prev_business_name, prev_representative_name,
                                     prev_business_reg_no, evidence_photo_key)
  VALUES ('a2000000-0000-0000-0000-000000000002', '다른가게 공방', '이사장', '1234567890', '다른가게 공방', '박사장', '1234567890', 'identity/b-4.jpg')$$]);
SELECT pg_temp.expect_fail('SPEC-003 이유 없는 보류', 'shops_hold_reason_chk', ARRAY[$$
  UPDATE shops SET license_status = 'on_hold', license_reviewed_by = 'a1000000-0000-0000-0000-000000000001', license_reviewed_at = now()
   WHERE id = 'a2000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('REQ-103 영업 신고 확인 전 예약 링크', 'shops_booking_needs_license', ARRAY[$$
  UPDATE shops SET booking_slug = 'other-shop', booking_issued_at = now() WHERE id = 'a2000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('SPEC-008 채널 하나를 두 가게에', 'kakao_channels_bot_active_uq', ARRAY[$$
  INSERT INTO kakao_channels (shop_id, bot_id, status, claim_expires_at)
  VALUES ('a2000000-0000-0000-0000-000000000002', 'bot-a', 'pending', now() + interval '30 minutes')$$]);
SELECT pg_temp.expect_fail('REQ-206 블록 ID 없이 연결됨', 'kakao_channels_blocks_chk', ARRAY[$$
  UPDATE kakao_channels SET status = 'linked', linked_at = now() WHERE id = 'a3000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('REQ-206 시험 버튼이 닿지 않은 블록으로 연결됨', 'kakao_channels_blocks_chk', ARRAY[$$
  UPDATE kakao_channels SET status = 'linked', linked_at = now(), orderer_block_id = 'blk-o', allergy_block_id = 'blk-l', depositor_block_id = 'blk-d',
         review_block_id = 'blk-r'
  WHERE id = 'a3000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('REQ-206 알레르기 답 블록 없이 블록 넷으로 연결됨', 'kakao_channels_blocks_chk', ARRAY[$$
  UPDATE kakao_channels SET status = 'linked', linked_at = now(), orderer_block_id = 'blk-o', depositor_block_id = 'blk-d', review_block_id = 'blk-r',
         verified_blocks = ARRAY['card', 'orderer_info', 'depositor_name', 'review']
  WHERE id = 'a3000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('SPEC-008 모르는 블록 이름', 'kakao_channels_verified_blocks_check', ARRAY[$$
  UPDATE kakao_channels SET verified_blocks = ARRAY['card', 'menu'] WHERE id = 'a3000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('REQ-180 사유 없는 먼저 보내기 안 됨', 'kakao_channels_event_chk', ARRAY[$$
  UPDATE kakao_channels SET event_status = 'unavailable' WHERE id = 'a3000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-180 연결 전 시험 안내', 'kakao_channels_event_chk', ARRAY[$$
  UPDATE kakao_channels SET event_status = 'checking', event_task_id = 'task-b' WHERE id = 'a3000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('REQ-237 키를 바꾸지 않았는데 앞 버전 키를 받음', 'kakao_channels_prev_key_chk', ARRAY[$$
  UPDATE kakao_channels SET previous_key_until = now() + interval '1 hour' WHERE id = 'a3000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-237 앞 버전 키를 24시간 넘게 받음', 'kakao_channels_prev_key_chk', ARRAY[$$
  UPDATE kakao_channels SET skill_key_version = 2, skill_key_issued_at = now(), previous_key_until = now() + interval '25 hours' WHERE id = 'a3000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-237 스킬 키 버전 0', 'kakao_channels_skill_key_version_check', ARRAY[$$
  UPDATE kakao_channels SET skill_key_version = 0 WHERE id = 'a3000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_ok('REQ-237 키를 바꾸고 앞 버전 키를 24시간까지 받음', ARRAY[$$
  UPDATE kakao_channels SET skill_key_version = 2, skill_key_issued_at = now(), previous_key_until = now() + interval '24 hours' WHERE id = 'a3000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_ok('REQ-237 키를 바꾸고 앞 버전 키를 바로 끊음', ARRAY[$$
  UPDATE kakao_channels SET skill_key_version = 2, skill_key_issued_at = now(), previous_key_until = NULL WHERE id = 'a3000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-238 선점이 풀리는 시각 없는 연결 확인 중', 'kakao_channels_claim_chk', ARRAY[$$
  UPDATE kakao_channels SET claim_expires_at = NULL WHERE id = 'a3000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('REQ-238 연결됨에 남은 선점', 'kakao_channels_claim_chk', ARRAY[$$
  UPDATE kakao_channels SET claim_expires_at = now() + interval '30 minutes' WHERE id = 'a3000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-238 선점이 남은 봇을 다른 가게가 넣음', 'kakao_channels_bot_active_uq', ARRAY[$$
  INSERT INTO kakao_channels (shop_id, bot_id, status, claim_expires_at) VALUES ('a2000000-0000-0000-0000-000000000001', 'bot-b', 'pending', now() + interval '30 minutes')$$]);
SELECT pg_temp.expect_ok('REQ-238 30분이 지난 선점을 풀고 다른 가게가 같은 봇을 넣음', ARRAY[$$
  UPDATE kakao_channels SET claim_expires_at = now() - interval '1 minute' WHERE id = 'a3000000-0000-0000-0000-000000000002'$$, $$
  UPDATE kakao_channels SET status = 'failed', claim_expires_at = NULL WHERE bot_id = 'bot-b' AND status = 'pending' AND claim_expires_at < now()$$, $$
  INSERT INTO kakao_channels (shop_id, bot_id, status, claim_expires_at) VALUES ('a2000000-0000-0000-0000-000000000001', 'bot-b', 'pending', now() + interval '30 minutes')$$]);
SELECT pg_temp.expect_fail('REQ-141 국외 이전 항목 빈 처리방침', 'privacy_policies_transfers_chk', ARRAY[$$
  INSERT INTO privacy_policies (shop_id, version, body, overseas_transfers) VALUES ('a2000000-0000-0000-0000-000000000001', 2, '글', '[]')$$]);
SELECT pg_temp.expect_fail('R2 대소문자만 다른 운영자 이메일', 'operators_email_uq', ARRAY[$$
  INSERT INTO operators (email, display_name) VALUES ('OPS@example.com', '다른 운영자')$$]);
SELECT pg_temp.expect_ok('DEC-26 운영자 세션은 로그인한 때부터 12시간', ARRAY[$$
  INSERT INTO operator_sessions (operator_id, token_hash, created_at, expires_at)
  VALUES ('a1000000-0000-0000-0000-000000000001', repeat('a', 64), '2026-11-18 10:00+09', '2026-11-18 22:00+09')$$]);
SELECT pg_temp.expect_fail('DEC-26 운영자 세션을 12시간 넘게 늘림', 'operator_sessions_fixed_chk', ARRAY[$$
  INSERT INTO operator_sessions (operator_id, token_hash, created_at, expires_at)
  VALUES ('a1000000-0000-0000-0000-000000000001', repeat('b', 64), '2026-11-18 10:00+09', '2026-11-19 10:00+09')$$]);
SELECT pg_temp.expect_fail('REQ-135 운영자 세션에 쿠키 값을 그대로 둠', 'operator_sessions_token_hash_check', ARRAY[$$
  INSERT INTO operator_sessions (operator_id, token_hash, created_at, expires_at)
  VALUES ('a1000000-0000-0000-0000-000000000001', 'example-session-not-real', '2026-11-18 10:00+09', '2026-11-18 22:00+09')$$]);
SELECT pg_temp.expect_fail('운영자 세션 쿠키 하나에 세션 둘', 'operator_sessions_token_uq', ARRAY[$$
  INSERT INTO operator_sessions (operator_id, token_hash, created_at, expires_at)
  VALUES ('a1000000-0000-0000-0000-000000000001', repeat('c', 64), '2026-11-18 10:00+09', '2026-11-18 22:00+09')$$, $$
  INSERT INTO operator_sessions (operator_id, token_hash, created_at, expires_at)
  VALUES ('a1000000-0000-0000-0000-000000000001', repeat('c', 64), '2026-11-18 11:00+09', '2026-11-18 23:00+09')$$]);
SELECT pg_temp.expect_fail('운영자 세션을 로그인 전에 끝냄', 'operator_sessions_ended_chk', ARRAY[$$
  INSERT INTO operator_sessions (operator_id, token_hash, created_at, expires_at, ended_at)
  VALUES ('a1000000-0000-0000-0000-000000000001', repeat('d', 64), '2026-11-18 10:00+09', '2026-11-18 22:00+09', '2026-11-18 09:00+09')$$]);
SELECT pg_temp.expect_fail('운영자 로그인 실패에 이메일 글을 그대로 둠', 'operator_login_failures_email_hash_check', ARRAY[$$
  INSERT INTO operator_login_failures (email_hash, attempted_at) VALUES ('ops@example.com', now())$$]);
SELECT pg_temp.expect_fail('DEC-27 2단계 인증을 켠 시각만 있고 인증 수단 ID가 없음', 'operators_mfa_chk', ARRAY[$$
  INSERT INTO operators (email, display_name, auth_user_id, mfa_enrolled_at) VALUES ('ops-mfa@example.com', '운영자', 'a1100000-0000-0000-0000-000000000009', now())$$]);
SELECT pg_temp.expect_fail('DEC-27 인증 수단 ID는 있는데 Supabase 사용자 ID가 없음', 'operators_mfa_chk', ARRAY[$$
  INSERT INTO operators (email, display_name, mfa_factor_id, mfa_enrolled_at) VALUES ('ops-mfa@example.com', '운영자', 'a1200000-0000-0000-0000-000000000009', now())$$]);
SELECT pg_temp.expect_fail('DEC-27 Supabase 사용자 하나에 운영자 둘', 'operators_auth_user_uq', ARRAY[$$
  INSERT INTO operators (email, display_name, auth_user_id) VALUES ('ops-other@example.com', '다른 운영자', 'a1100000-0000-0000-0000-000000000001')$$]);

-- DEC-27 막기·2단계 인증 바꾸기가 그 운영자의 열린 세션을 끝냄(트리거 operators_end_sessions). 운영자 둘(…0002, …0003)과 세션 넷
INSERT INTO operators (id, email, display_name, auth_user_id, mfa_factor_id, mfa_enrolled_at) VALUES
  ('a1000000-0000-0000-0000-000000000002', 'ops2@example.com', '운영자 둘', 'a1100000-0000-0000-0000-000000000002', 'a1200000-0000-0000-0000-000000000002', now()),
  ('a1000000-0000-0000-0000-000000000003', 'ops3@example.com', '운영자 셋', 'a1100000-0000-0000-0000-000000000003', 'a1200000-0000-0000-0000-000000000003', now());
INSERT INTO operator_sessions (operator_id, token_hash, created_at, expires_at) VALUES
  ('a1000000-0000-0000-0000-000000000002', repeat('1', 64), now() - interval '1 hour', now() + interval '11 hours'),
  ('a1000000-0000-0000-0000-000000000002', repeat('2', 64), now() - interval '2 hours', now() + interval '10 hours'),
  ('a1000000-0000-0000-0000-000000000003', repeat('3', 64), now() - interval '1 hour', now() + interval '11 hours');
UPDATE operators SET display_name = '운영자 둘 새 이름', mfa_factor_id = mfa_factor_id WHERE id = 'a1000000-0000-0000-0000-000000000002';
SELECT pg_temp.expect_left('DEC-27 이름만 바꾸거나 같은 인증 수단을 다시 쓰면 세션은 그대로',
  $$SELECT count(*)::text FROM operator_sessions WHERE operator_id = 'a1000000-0000-0000-0000-000000000002' AND ended_at IS NULL$$, '2');
UPDATE operators SET disabled_at = now() WHERE id = 'a1000000-0000-0000-0000-000000000002';
UPDATE operators SET disabled_at = NULL WHERE id = 'a1000000-0000-0000-0000-000000000002';
SELECT pg_temp.expect_left('DEC-27 막으면 그 운영자의 열린 세션이 모두 끝나고 풀어도 다시 열리지 않음',
  $$SELECT count(*)::text FROM operator_sessions WHERE operator_id = 'a1000000-0000-0000-0000-000000000002' AND ended_at IS NULL$$, '0');
SELECT pg_temp.expect_left('DEC-27 다른 운영자를 막아도 이 운영자의 세션은 그대로',
  $$SELECT count(*)::text FROM operator_sessions WHERE operator_id = 'a1000000-0000-0000-0000-000000000003' AND ended_at IS NULL$$, '1');
UPDATE operators SET mfa_factor_id = 'a1200000-0000-0000-0000-000000000033', mfa_enrolled_at = now() WHERE id = 'a1000000-0000-0000-0000-000000000003';
SELECT pg_temp.expect_left('DEC-27 2단계 인증을 다시 등록하면 그 운영자의 열린 세션이 끝남',
  $$SELECT count(*)::text FROM operator_sessions WHERE operator_id = 'a1000000-0000-0000-0000-000000000003' AND ended_at IS NULL$$, '0');
SELECT pg_temp.expect_left('DEC-27 트리거가 끝낸 시각은 로그인한 시각보다 앞서지 않음',
  $$SELECT bool_and(ended_at >= created_at)::text FROM operator_sessions WHERE operator_id IN ('a1000000-0000-0000-0000-000000000002', 'a1000000-0000-0000-0000-000000000003')$$, 'true');

-- 가게 규칙 (CTX-002)
SELECT pg_temp.expect_fail('SPEC-004 가게마다 지금 가격표 둘', 'price_lists_one_current', ARRAY[$$
  INSERT INTO price_lists (shop_id, version) VALUES ('a2000000-0000-0000-0000-000000000001', 2)$$]);
SELECT pg_temp.expect_fail('SPEC-004 같은 조합의 옵션 규칙 둘(허용이자 금지)', 'price_option_rules_pair_uq', ARRAY[$$
  INSERT INTO price_option_rules (shop_id, price_list_id, rule_kind, option_a_id, option_b_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', 'exclude',
          'b1000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000004')$$]);
SELECT pg_temp.expect_fail('M6 범위 값의 옵션을 기본 디자인 범위에 넣음', 'price_options_standard_fixed_chk', ARRAY[$$
  UPDATE price_options SET in_standard = true WHERE id = 'b1000000-0000-0000-0000-000000000004'$$]);
SELECT pg_temp.expect_fail('M6 범위 견적의 기본 디자인 주문', 'quotes_standard_fixed_chk', ARRAY[$$
  UPDATE quotes SET order_kind = 'standard' WHERE id = 'c6000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('SPEC-004 값이 1,000만 원을 넘음', 'price_options_amount_check', ARRAY[$$
  UPDATE price_options SET amount = 10000001 WHERE id = 'b1000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-013 다른 버전의 옵션으로 초안 채우기', 'order_drafts_size_fk', ARRAY[$$
  UPDATE price_lists SET superseded_at = now() WHERE id = 'b0000000-0000-0000-0000-000000000001'$$, $$
  INSERT INTO price_lists (id, shop_id, version) VALUES ('b0000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 2)$$, $$
  INSERT INTO price_options (id, shop_id, price_list_id, option_group, name, amount)
  VALUES ('b1000000-0000-0000-0000-000000000009', 'a2000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000002', 'size', '2호', 45000)$$, $$
  INSERT INTO order_drafts (shop_id, consultation_id, price_list_id, size_option_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001',
          'b1000000-0000-0000-0000-000000000009')$$]);
SELECT pg_temp.expect_fail('REQ-032 제작 전 취소 환불을 낮추고 확인 없음', 'operating_rules_lowered_chk', ARRAY[$$
  INSERT INTO operating_rules (shop_id, version, change_deadline_hours, date_change_refund_basis, pre_production_refund_pct, superseded_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 2, 48, 'new_pickup', 80, now())$$]);
SELECT pg_temp.expect_fail('SPEC-005 단계별 환불 기간 중복됨', 'refund_tiers_no_overlap', ARRAY[$$
  INSERT INTO refund_tiers (shop_id, operating_rules_id, hours_before_min, hours_before_max, refund_pct)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', 48, 96, 70)$$]);
SELECT pg_temp.expect_fail('SPEC-005 기한이 720시간을 넘음', 'operating_rules_payment_due_hours_check', ARRAY[$$
  UPDATE operating_rules SET payment_due_hours = 721 WHERE id = 'b4000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-007 답하는 시간이 거꾸로', 'business_calendars_reply_chk', ARRAY[$$
  UPDATE business_calendars SET reply_start = '22:00' WHERE shop_id = 'a2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-052 전날 안내가 20:50 뒤', 'business_calendars_day_before_notice_time_check', ARRAY[$$
  UPDATE business_calendars SET day_before_notice_time = '21:00' WHERE shop_id = 'a2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-007 하루 최대 개수 100 넘음', 'business_calendars_daily_capacity_check', ARRAY[$$
  UPDATE business_calendars SET daily_capacity = 101 WHERE shop_id = 'a2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('G3 날짜 행 없는 날의 자리', 'slot_holds_day_fk', ARRAY[$$
  INSERT INTO slot_holds (shop_id, day, order_id, hold_key, status, fixed_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', '2027-01-05', 'd0000000-0000-0000-0000-000000000004', 'hold:x', 'fixed', now())$$]);
SELECT pg_temp.expect_fail('1-4 주문 하나에 확정된 자리 둘', 'slot_holds_one_fixed_per_order', ARRAY[$$
  INSERT INTO slot_holds (shop_id, day, order_id, hold_key, status, fixed_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', '2026-12-28', 'd0000000-0000-0000-0000-000000000003', 'hold:y', 'fixed', now())$$]);
SELECT pg_temp.expect_fail('M5 주문 하나에 잡힌 자리 둘', 'slot_holds_one_held_per_order', ARRAY[$$
  INSERT INTO slot_holds (shop_id, day, order_id, payment_request_id, hold_key, status)
  VALUES ('a2000000-0000-0000-0000-000000000001', '2026-12-26', 'd0000000-0000-0000-0000-000000000003', 'e0000000-0000-0000-0000-000000000004', 'hold:m5-1', 'held')$$, $$
  INSERT INTO slot_holds (shop_id, day, order_id, payment_request_id, hold_key, status)
  VALUES ('a2000000-0000-0000-0000-000000000001', '2026-12-24', 'd0000000-0000-0000-0000-000000000003', 'e0000000-0000-0000-0000-000000000004', 'hold:m5-2', 'held')$$]);
SELECT pg_temp.expect_fail('M5 차액 결제가 아닌 잡힌 자리를 확정된 자리와 함께', 'slot_holds_pair', ARRAY[$$
  INSERT INTO slot_holds (shop_id, day, order_id, payment_request_id, hold_key, status)
  VALUES ('a2000000-0000-0000-0000-000000000001', '2026-12-26', 'd0000000-0000-0000-0000-000000000003', 'e0000000-0000-0000-0000-000000000003', 'hold:m5-3', 'held')$$]);
SELECT pg_temp.expect_ok('M5 금액이 오르는 날짜 변경의 새 날 자리를 잡고 변경이 닫혀 풂', ARRAY[$$
  INSERT INTO slot_holds (id, shop_id, day, order_id, payment_request_id, hold_key, status)
  VALUES ('e3000000-0000-0000-0000-0000000000f5', 'a2000000-0000-0000-0000-000000000001', '2026-12-26', 'd0000000-0000-0000-0000-000000000003', 'e0000000-0000-0000-0000-000000000004', 'hold:m5-4', 'held')$$, $$
  UPDATE slot_holds SET status = 'released', released_at = now(), release_reason = 'change_closed' WHERE id = 'e3000000-0000-0000-0000-0000000000f5'$$]);
SELECT pg_temp.expect_fail('R13 결제 안내 없이 잡힘', 'slot_holds_held_chk', ARRAY[$$
  INSERT INTO slot_holds (shop_id, day, order_id, hold_key, status)
  VALUES ('a2000000-0000-0000-0000-000000000001', '2026-12-24', 'd0000000-0000-0000-0000-000000000004', 'hold:z', 'held')$$]);
SELECT pg_temp.expect_fail('1-4 사유 없이 풀림', 'slot_holds_released_chk', ARRAY[$$
  UPDATE slot_holds SET status = 'released', released_at = now() WHERE id = 'e3000000-0000-0000-0000-000000000003'$$]);

-- 상담 (CTX-001)
SELECT pg_temp.expect_fail('REQ-132 같은 카카오 메시지 두 번', 'messages_kakao_id_uq', ARRAY[$$
  INSERT INTO messages (shop_id, consultation_id, direction, author, kakao_message_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'inbound', 'customer', 'km-1')$$]);
SELECT pg_temp.expect_fail('SPEC-017 손님 하나에 상담 둘', 'consultations_one_live_per_customer', ARRAY[$$
  INSERT INTO consultations (shop_id, customer_id) VALUES ('a2000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001')$$]);
SELECT pg_temp.expect_fail('REQ-192 카드번호의 원래 값을 남김', 'masked_values_kept_chk', ARRAY[$$
  INSERT INTO masked_values (shop_id, consultation_id, kind, placeholder, original_enc, value_hmac, last4)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'card', '[카드번호2]', 'v1:TESTnonce000000000000ciphertext0012tag16', encode(sha256('hmac-test-2'::bytea), 'hex'), '5678')$$]);
SELECT pg_temp.expect_fail('REQ-192 주민등록번호처럼 보이는 숫자의 끝 4자리를 남김', 'masked_values_last4_chk', ARRAY[$$
  INSERT INTO masked_values (shop_id, consultation_id, kind, placeholder, last4)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'long_number', '[긴숫자2]', '1234')$$]);
SELECT pg_temp.expect_fail('REQ-191 대화 속 전화번호를 평문으로', 'masked_values_original_enc_check', ARRAY[$$
  INSERT INTO masked_values (shop_id, consultation_id, kind, placeholder, original_enc, value_hmac, last4)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'phone', '[전화번호2]', '010-1111-2222', encode(sha256('hmac-test-3'::bytea), 'hex'), '2222')$$]);
SELECT pg_temp.expect_fail('SPEC-021 원래 값 없이 해시만', 'masked_values_hmac_chk', ARRAY[$$
  INSERT INTO masked_values (shop_id, consultation_id, kind, placeholder, value_hmac, last4)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'card', '[카드번호2]', encode(sha256('hmac-test-4'::bytea), 'hex'), '5678')$$]);
SELECT pg_temp.expect_fail('SPEC-021 같은 번호를 다른 플레이스홀더로', 'masked_values_value_uq', ARRAY[$$
  INSERT INTO masked_values (shop_id, consultation_id, kind, placeholder, original_enc, value_hmac, last4)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'phone', '[전화번호2]', 'v1:TESTnonce000000000000ciphertext0013tag16', encode(sha256('hmac-test-1'::bytea), 'hex'), '8888')$$]);
SELECT pg_temp.expect_fail('SPEC-021 플레이스홀더 형식이 아님', 'masked_values_placeholder_check', ARRAY[$$
  INSERT INTO masked_values (shop_id, consultation_id, kind, placeholder, original_enc, value_hmac, last4)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'phone', '전화번호', 'v1:TESTnonce000000000000ciphertext0014tag16', encode(sha256('hmac-test-5'::bytea), 'hex'), '2222')$$]);
SELECT pg_temp.expect_fail('상담마다 채우는 초안 둘', 'order_drafts_one_active', ARRAY[$$
  INSERT INTO order_drafts (shop_id, consultation_id) VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001')$$, $$
  INSERT INTO order_drafts (shop_id, consultation_id) VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001')$$]);
SELECT pg_temp.expect_fail('AI-1 문구 50자 넘음', 'order_drafts_lettering_check', ARRAY[$$
  UPDATE order_drafts SET lettering = repeat('가', 51) WHERE id = 'c4000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('SPEC-019 20MB 넘는 참고 사진', 'reference_photos_byte_size_check', ARRAY[$$
  UPDATE reference_photos SET byte_size = 20971521 WHERE id = 'c5000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('G9 30분 넘는 카드 기한', 'confirm_cards_expiry_chk', ARRAY[$$
  INSERT INTO confirm_cards (shop_id, consultation_id, customer_id, card_key, kind, order_id, order_version, payload, expires_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
          'card-too-long-00001', 'cancel', 'd0000000-0000-0000-0000-000000000001', 1, '{}', now() + interval '31 minutes')$$]);
SELECT pg_temp.expect_fail('G9 버전 없는 취소 카드', 'confirm_cards_order_chk', ARRAY[$$
  INSERT INTO confirm_cards (shop_id, consultation_id, customer_id, card_key, kind, order_id, payload, expires_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
          'card-no-version-0001', 'cancel', 'd0000000-0000-0000-0000-000000000001', '{}', now() + interval '10 minutes')$$]);
SELECT pg_temp.expect_fail('G2 같은 카드 키 두 번', 'confirm_cards_key_uq', ARRAY[$$
  INSERT INTO confirm_cards (shop_id, consultation_id, customer_id, card_key, kind, order_id, order_version, payload, expires_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
          'card-cancel-000000001', 'cancel', 'd0000000-0000-0000-0000-000000000001', 1, '{}', now() + interval '10 minutes')$$]);
SELECT pg_temp.expect_fail('SPEC-022 상담마다 열린 에스컬레이션 건 둘', 'handoffs_one_open_per_consultation', ARRAY[$$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-000000000004', 'cannot_answer')$$]);
SELECT pg_temp.expect_fail('SPEC-023 답 없이 답함', 'handoffs_answer_chk', ARRAY[$$
  UPDATE handoffs SET status = 'answered', answered_at = now() WHERE id = 'f6000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-057 주문번호 없는 신고 내용으로 신고', 'issue_details_order_chk', ARRAY[$$
  INSERT INTO issue_details (shop_id, consultation_id, status) VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'reported')$$]);
SELECT pg_temp.expect_fail('SPEC-057 신고 사진 6장째', 'issue_photos_position_check', ARRAY[$$
  INSERT INTO issue_photos (shop_id, issue_details_id, message_id, position, storage_key, content_type, byte_size)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'f1000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-000000000004', 6, 'k', 'image/png', 10)$$]);
SELECT pg_temp.expect_fail('AI-1 성공한 AI 호출에 토큰·비용 없음', 'ai_calls_success_chk', ARRAY[$$
  INSERT INTO ai_calls (shop_id, consultation_id, trace_id, attempt, provider, model, prompt_version, sent_at, result)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'trace-9', 1, 'p', 'm', 'v1', now(), 'success')$$]);
SELECT pg_temp.expect_fail('AI-1 쓰기 도구 기록', 'ai_tool_calls_tool_name_check', ARRAY[$$
  INSERT INTO ai_tool_calls (shop_id, ai_call_id, consultation_id, tool_name, args_masked, result)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'fd000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'save_draft', '{}', 'ok')$$]);
SELECT pg_temp.expect_fail('AI-1 같은 차례 같은 시도 두 번', 'ai_calls_attempt_uq', ARRAY[$$
  INSERT INTO ai_calls (shop_id, consultation_id, trace_id, attempt, provider, model, prompt_version, sent_at, result)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'trace-1', 1, 'p', 'm', 'v1', now(), 'failure')$$]);
SELECT pg_temp.expect_ok('AI-1 한 차례에 도구 뒤 이어 하기·다시 하기·다시 쓰기로 8번 호출', ARRAY[$$
  INSERT INTO ai_calls (shop_id, consultation_id, trace_id, attempt, call_kind, provider, model, prompt_version, sent_at, result)
  SELECT 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'trace-1', n,
         (ARRAY['after_tool', 'after_tool', 'retry', 'after_tool', 'regenerate', 'after_tool', 'retry'])[n - 1], 'p', 'm', 'v1', now(), 'failure'
  FROM generate_series(2, 8) AS n$$]);
SELECT pg_temp.expect_fail('AI-1 두 번째 호출을 처음으로 남김', 'ai_calls_kind_chk', ARRAY[$$
  INSERT INTO ai_calls (shop_id, consultation_id, trace_id, attempt, call_kind, provider, model, prompt_version, sent_at, result)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'trace-1', 2, 'first', 'p', 'm', 'v1', now(), 'failure')$$]);
SELECT pg_temp.expect_fail('AI-1 첫 호출을 다시 하기로 남김', 'ai_calls_kind_chk', ARRAY[$$
  INSERT INTO ai_calls (shop_id, consultation_id, trace_id, attempt, call_kind, provider, model, prompt_version, sent_at, result)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'trace-8', 1, 'retry', 'p', 'm', 'v1', now(), 'failure')$$]);
SELECT pg_temp.expect_fail('AI-1 호출 순번 0', 'ai_calls_attempt_check', ARRAY[$$
  INSERT INTO ai_calls (shop_id, consultation_id, trace_id, attempt, call_kind, provider, model, prompt_version, sent_at, result)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'trace-8', 0, 'retry', 'p', 'm', 'v1', now(), 'failure')$$]);
SELECT pg_temp.expect_fail('AI-1 모르는 다시 한 종류', 'ai_calls_call_kind_check', ARRAY[$$
  INSERT INTO ai_calls (shop_id, consultation_id, trace_id, attempt, call_kind, provider, model, prompt_version, sent_at, result)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'trace-8', 2, 'repair', 'p', 'm', 'v1', now(), 'failure')$$]);
SELECT pg_temp.expect_ok('AI-1 차례마다 호출 상한을 정해진 문장을 쓴 이유로 남김', ARRAY[$$
  UPDATE ai_calls SET fallback_reason = 'call_limit' WHERE id = 'fd000000-0000-0000-0000-000000000001'$$]);

SELECT pg_temp.expect_fail('RC-20 고지 시각만 있고 고지한 처리방침 버전 없음', 'consultations_disclosed_policy_chk', ARRAY[$$
  UPDATE consultations SET ai_disclosed_policy_version = NULL WHERE id = 'c1000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('RC-20 그 가게에 없는 처리방침 버전을 고지', 'consultations_disclosed_policy_fk', ARRAY[$$
  UPDATE consultations SET ai_disclosed_policy_version = 9 WHERE id = 'c1000000-0000-0000-0000-000000000002'$$]);

-- 주문 (CTX-003)
SELECT pg_temp.expect_fail('REQ-054 규정 동의 없는 주문 요청', 'orders_consent_chk', ARRAY[$$
  INSERT INTO orders (shop_id, order_no, customer_id, consultation_id, draft_id, kind, status, price_list_id, operating_rules_id,
                      details_confirmed_at, pickup_at, pickup_day, amount)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'ZZ1111', 'c0000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001',
          'c4000000-0000-0000-0000-000000000003', 'standard', 'awaiting_payment', 'b0000000-0000-0000-0000-000000000001',
          'b4000000-0000-0000-0000-000000000001', now(), now() + interval '3 days', current_date + 3, 35000)$$]);
SELECT pg_temp.expect_fail('1-2 기본 디자인 주문이 사장님 답 기다림', 'orders_requested_custom_chk', ARRAY[$$
  UPDATE orders SET status = 'requested', confirmed_at = NULL WHERE id = 'd0000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('REQ-058 수락 없이 결제로 간 맞춤 주문', 'orders_accepted_before_payment_chk', ARRAY[$$
  UPDATE orders SET accepted_at = NULL, accepted_version = NULL WHERE id = 'd0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('REQ-060 확정 시각 없는 확정', 'orders_confirmed_chk', ARRAY[$$
  UPDATE orders SET confirmed_at = NULL WHERE id = 'd0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('1-2 없는 주문 상태', 'orders_status_check', ARRAY[$$
  UPDATE orders SET status = 'done' WHERE id = 'd0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('R21 결제 있는 재제작 주문', 'orders_remake_chk', ARRAY[$$
  UPDATE orders SET amount = 1000 WHERE id = 'd0000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('RC-19 재제작이 아닌 주문의 0원', 'orders_amount_paid_chk', ARRAY[$$
  UPDATE orders SET amount = 0 WHERE id = 'd0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('RB-24 9자 주문번호(SPEC-029는 6~8자)', 'orders_order_no_check', ARRAY[$$
  UPDATE orders SET order_no = 'ABCDE1234' WHERE id = 'd0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('E2 주문 행 금액이 현재 버전과 다름', 'orders_current_details_fk', ARRAY[$$
  UPDATE orders SET amount = 61000 WHERE id = 'd0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('E2 없는 버전을 현재 버전으로', 'orders_current_details_fk', ARRAY[$$
  UPDATE orders SET version = 4 WHERE id = 'd0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('SPEC-048 사유 없는 가게 사정 취소', 'orders_shop_cancel_reason_chk', ARRAY[$$
  UPDATE orders SET cancel_kind = 'shop' WHERE id = 'd0000000-0000-0000-0000-000000000004'$$]);
SELECT pg_temp.expect_ok('SPEC-048·065 취소 사유는 개인정보 삭제 전까지 보존하고 최초 삭제 전환에 제거', ARRAY[$$
  UPDATE orders SET cancel_kind='shop',cancel_reason='합성 사유',finished_at=now() WHERE id='d0000000-0000-0000-0000-000000000004'$$,$$
  DO $test$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM orders WHERE id='d0000000-0000-0000-0000-000000000004'
      AND cancel_reason='합성 사유' AND personal_data_purged_at IS NULL) THEN
      RAISE EXCEPTION '삭제 전 취소 사유' USING ERRCODE='23514';
    END IF;
    UPDATE orders SET personal_data_purged_at=now() WHERE id='d0000000-0000-0000-0000-000000000004';
    IF NOT EXISTS (SELECT 1 FROM orders WHERE id='d0000000-0000-0000-0000-000000000004'
      AND cancel_reason IS NULL AND personal_data_purged_at IS NOT NULL) THEN
      RAISE EXCEPTION '삭제 뒤 취소 사유' USING ERRCODE='23514';
    END IF;
  END $test$;
  $$]);
SELECT pg_temp.expect_fail('SPEC-045 같은 버전의 주문 내용 둘', 'order_details_version_uq', ARRAY[$$
  INSERT INTO order_details (shop_id, order_id, version, source, price_list_id, pickup_at, amount, amount_change_reason, allergy_consent, allergy_consent_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 3, 'owner_amount_change',
          'b0000000-0000-0000-0000-000000000001', '2026-12-28 06:00:00+00', 60000, '같은 버전', 'not_required', now())$$]);
SELECT pg_temp.expect_fail('SPEC-045 같은 변경을 두 번 반영', 'order_details_change_uq', ARRAY[$$
  INSERT INTO order_details (shop_id, order_id, version, source, change_request_id, price_list_id, pickup_at, amount, allergy_consent, allergy_consent_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 4, 'change_request',
          'd2000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-000000000001', '2026-12-28 06:00:00+00', 60000, 'not_required', now())$$]);
SELECT pg_temp.expect_fail('1-5 한 주문에 열린 변경 요청 둘', 'change_requests_one_open_per_order', ARRAY[$$
  INSERT INTO confirm_cards (id, shop_id, consultation_id, customer_id, card_key, kind, order_id, order_version, payload, expires_at)
  VALUES ('c7000000-0000-0000-0000-000000000021', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'c0000000-0000-0000-0000-000000000002', 'card-change-0000000021', 'change_request', 'd0000000-0000-0000-0000-000000000003', 3, '{}',
          now() + interval '10 minutes')$$, $$
  INSERT INTO confirm_cards (id, shop_id, consultation_id, customer_id, card_key, kind, order_id, order_version, payload, expires_at)
  VALUES ('c7000000-0000-0000-0000-000000000022', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'c0000000-0000-0000-0000-000000000002', 'card-change-0000000022', 'change_request', 'd0000000-0000-0000-0000-000000000003', 3, '{}',
          now() + interval '10 minutes')$$, $$
  INSERT INTO change_requests (shop_id, order_id, card_id, base_version, changes)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'c7000000-0000-0000-0000-000000000021', 3, '{}')$$, $$
  INSERT INTO change_requests (shop_id, order_id, card_id, base_version, changes)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'c7000000-0000-0000-0000-000000000022', 3, '{}')$$]);
SELECT pg_temp.expect_fail('REQ-067 금액이 오르지 않는 차액 결제 기다림', 'change_requests_difference_chk', ARRAY[$$
  UPDATE change_requests SET status = 'awaiting_difference', amount_delta = NULL, applied_version = NULL, applied_at = NULL
   WHERE id = 'd2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-045 버전을 건너뛴 반영', 'change_requests_applied_version_chk', ARRAY[$$
  UPDATE change_requests SET applied_version = 4 WHERE id = 'd2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('M5 닿을 수 없던 오래된 버전 상태의 변경 요청', 'change_requests_status_check', ARRAY[$$
  INSERT INTO change_requests (shop_id, order_id, card_id, base_version, changes, status)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'c7000000-0000-0000-0000-000000000013', 3, '{}', 'stale')$$]);
SELECT pg_temp.expect_fail('M5 이전 버전 변경 할 일', 'owner_tasks_kind_check', ARRAY[$$
  INSERT INTO owner_tasks (shop_id, kind, event_key, order_id, change_request_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'stale_change', 'task:m5-stale', 'd0000000-0000-0000-0000-000000000003', 'd2000000-0000-0000-0000-000000000001')$$]);
SELECT pg_temp.expect_fail('SPEC-060 재제작이 아닌 보상에 재제작 주문', 'issue_reports_remake_chk', ARRAY[$$
  UPDATE issue_reports SET compensation = 'none' WHERE id = 'f2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('G2 신고 카드 하나에 신고 둘', 'issue_reports_card_uq', ARRAY[$$
  INSERT INTO issue_details (id, shop_id, consultation_id, order_id, status)
  VALUES ('f1000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001',
          'd0000000-0000-0000-0000-000000000001', 'reported')$$, $$
  INSERT INTO issue_reports (shop_id, order_id, issue_details_id, card_id, late, follows_report_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'f1000000-0000-0000-0000-000000000002',
          'c7000000-0000-0000-0000-000000000012', true, 'f2000000-0000-0000-0000-000000000001')$$]);
-- 문제 종류·보상 없음 사유·그 밖의 보상, 에스컬레이션 건에서 사장님이 남긴 신고(설계 재검토 M12, 4절 A38, 5절 E32)
SELECT pg_temp.expect_fail('REQ-247 보상을 정하면서 문제 종류 없음', 'issue_reports_problem_kind_chk', ARRAY[$$
  UPDATE issue_reports SET problem_kind = NULL WHERE id = 'f2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-248 상함·변질에 사유 없는 보상 없음', 'issue_reports_none_reason_needed_chk', ARRAY[$$
  INSERT INTO handoffs (id, shop_id, consultation_id, source_message_id, order_id, reason)
  VALUES ('f6000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'c2000000-0000-0000-0000-000000000003', 'd0000000-0000-0000-0000-000000000001', 'other_user')$$, $$
  INSERT INTO issue_details (id, shop_id, consultation_id, order_id, description, status)
  VALUES ('f1000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'd0000000-0000-0000-0000-000000000001', '선물로 받은 케이크에 머리카락이 있었어요', 'reported')$$, $$
  INSERT INTO issue_reports (id, shop_id, order_id, issue_details_id, late, reported_by, handoff_id)
  VALUES ('f2000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001',
          'f1000000-0000-0000-0000-000000000005', true, 'owner_from_handoff', 'f6000000-0000-0000-0000-000000000005')$$, $$
  UPDATE issue_reports SET status = 'decided', compensation = 'none', problem_kind = 'spoiled', decided_at = now() WHERE id = 'f2000000-0000-0000-0000-000000000005'$$]);
SELECT pg_temp.expect_fail('REQ-248 보상 없음 사유는 상함·변질·이물의 보상 없음에만', 'issue_reports_none_reason_chk', ARRAY[$$
  UPDATE issue_reports SET no_compensation_reason = '손님이 하루 밖에 두셨어요' WHERE id = 'f2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-249 그 밖의 보상에 사장님이 한 일 없음', 'issue_reports_other_note_needed_chk', ARRAY[$$
  INSERT INTO handoffs (id, shop_id, consultation_id, source_message_id, order_id, reason)
  VALUES ('f6000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'c2000000-0000-0000-0000-000000000003', 'd0000000-0000-0000-0000-000000000001', 'other_user')$$, $$
  INSERT INTO issue_details (id, shop_id, consultation_id, order_id, description, status)
  VALUES ('f1000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'd0000000-0000-0000-0000-000000000001', '선물로 받은 케이크에 머리카락이 있었어요', 'reported')$$, $$
  INSERT INTO issue_reports (id, shop_id, order_id, issue_details_id, late, reported_by, handoff_id)
  VALUES ('f2000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001',
          'f1000000-0000-0000-0000-000000000005', true, 'owner_from_handoff', 'f6000000-0000-0000-0000-000000000005')$$, $$
  UPDATE issue_reports SET status = 'decided', compensation = 'other_compensation', problem_kind = 'foreign_matter', decided_at = now() WHERE id = 'f2000000-0000-0000-0000-000000000005'$$]);
SELECT pg_temp.expect_fail('REQ-249 한 일은 그 밖의 보상에만', 'issue_reports_other_note_chk', ARRAY[$$
  UPDATE issue_reports SET other_compensation_note = '꽃다발을 드림' WHERE id = 'f2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-249 금액은 그 밖의 보상에만', 'issue_reports_other_amount_chk', ARRAY[$$
  UPDATE issue_reports SET other_compensation_amount = 30000 WHERE id = 'f2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-065 비운 뒤 다시 쓴 보상 없음 사유', 'issue_reports_notes_purged_chk', ARRAY[$$
  INSERT INTO handoffs (id, shop_id, consultation_id, source_message_id, order_id, reason)
  VALUES ('f6000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'c2000000-0000-0000-0000-000000000003', 'd0000000-0000-0000-0000-000000000001', 'other_user')$$, $$
  INSERT INTO issue_details (id, shop_id, consultation_id, order_id, description, status)
  VALUES ('f1000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'd0000000-0000-0000-0000-000000000001', '선물로 받은 케이크에 머리카락이 있었어요', 'reported')$$, $$
  INSERT INTO issue_reports (id, shop_id, order_id, issue_details_id, late, reported_by, handoff_id)
  VALUES ('f2000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001',
          'f1000000-0000-0000-0000-000000000005', true, 'owner_from_handoff', 'f6000000-0000-0000-0000-000000000005')$$, $$
  UPDATE issue_reports SET status = 'decided', compensation = 'none', problem_kind = 'spoiled', decided_at = now(),
         no_compensation_reason = '손님이 하루 밖에 두셨어요', notes_purged_at = now() WHERE id = 'f2000000-0000-0000-0000-000000000005'$$]);
-- 관련 주문이 있는 다른 카카오 사용자의 사정은 다른 열린 건(상담 1의 먹어도 되는지)에 덧붙지 않고 상담과 주문마다 따로 건(SPEC-022, PR #40 Codex 의견)
SELECT pg_temp.expect_ok('RB-15 다른 열린 건이 있는 상담에서 관련 주문이 있는 다른 카카오 사용자 건은 따로 열림', ARRAY[$$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000f1', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'inbound', 'customer', 'text', 'km-f1', '선물로 받은 케이크가 상했어요', 'trace-f1')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, order_id, reason)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-0000000000f1', 'd0000000-0000-0000-0000-000000000003', 'other_user')$$]);
SELECT pg_temp.expect_fail('RB-15 같은 상담·같은 주문의 열린 다른 카카오 사용자 건 둘', 'handoffs_one_open_other_user_per_order', ARRAY[$$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000f1', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'inbound', 'customer', 'text', 'km-f1', '선물로 받은 케이크가 상했어요', 'trace-f1')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, order_id, reason)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-000000000004', 'd0000000-0000-0000-0000-000000000003', 'other_user')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, order_id, reason)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-0000000000f1', 'd0000000-0000-0000-0000-000000000003', 'other_user')$$]);
SELECT pg_temp.expect_fail('RB-15 관련 주문이 없는 다른 카카오 사용자 건은 열린 건 하나 규칙을 따름', 'handoffs_one_open_per_consultation', ARRAY[$$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-000000000004', 'other_user')$$]);
SELECT pg_temp.expect_fail('RB-15 신고 카드 없는 주문자 신고', 'issue_reports_reporter_chk', ARRAY[$$
  INSERT INTO issue_details (id, shop_id, consultation_id, order_id, status)
  VALUES ('f1000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001',
          'd0000000-0000-0000-0000-000000000001', 'reported')$$, $$
  INSERT INTO issue_reports (shop_id, order_id, issue_details_id, late)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'f1000000-0000-0000-0000-000000000005', false)$$]);
SELECT pg_temp.expect_fail('RB-15 주문자 신고에 에스컬레이션 건', 'issue_reports_handoff_chk', ARRAY[$$
  UPDATE issue_reports SET handoff_id = 'f6000000-0000-0000-0000-000000000001' WHERE id = 'f2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('RB-15 다른 주문의 에스컬레이션 건에서 남긴 신고', 'issue_reports_handoff_fk', ARRAY[$$
  INSERT INTO handoffs (id, shop_id, consultation_id, source_message_id, order_id, reason)
  VALUES ('f6000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'c2000000-0000-0000-0000-000000000003', 'd0000000-0000-0000-0000-000000000003', 'other_user')$$, $$
  INSERT INTO issue_details (id, shop_id, consultation_id, order_id, description, status)
  VALUES ('f1000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'd0000000-0000-0000-0000-000000000001', '선물로 받은 케이크에 머리카락이 있었어요', 'reported')$$, $$
  INSERT INTO issue_reports (id, shop_id, order_id, issue_details_id, late, reported_by, handoff_id)
  VALUES ('f2000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001',
          'f1000000-0000-0000-0000-000000000005', true, 'owner_from_handoff', 'f6000000-0000-0000-0000-000000000005')$$]);
SELECT pg_temp.expect_fail('RB-15 에스컬레이션 건 하나에 신고 둘', 'issue_reports_handoff_uq', ARRAY[$$
  INSERT INTO handoffs (id, shop_id, consultation_id, source_message_id, order_id, reason)
  VALUES ('f6000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'c2000000-0000-0000-0000-000000000003', 'd0000000-0000-0000-0000-000000000001', 'other_user')$$, $$
  INSERT INTO issue_details (id, shop_id, consultation_id, order_id, description, status)
  VALUES ('f1000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'd0000000-0000-0000-0000-000000000001', '선물로 받은 케이크에 머리카락이 있었어요', 'reported')$$, $$
  INSERT INTO issue_reports (id, shop_id, order_id, issue_details_id, late, reported_by, handoff_id)
  VALUES ('f2000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001',
          'f1000000-0000-0000-0000-000000000005', true, 'owner_from_handoff', 'f6000000-0000-0000-0000-000000000005')$$, $$
  INSERT INTO issue_details (id, shop_id, consultation_id, order_id, status)
  VALUES ('f1000000-0000-0000-0000-000000000006', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'd0000000-0000-0000-0000-000000000001', 'reported')$$, $$
  INSERT INTO issue_reports (shop_id, order_id, issue_details_id, late, reported_by, handoff_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'f1000000-0000-0000-0000-000000000006', true,
          'owner_from_handoff', 'f6000000-0000-0000-0000-000000000005')$$]);
SELECT pg_temp.expect_fail('E32 신고 연결을 끊지 않고 에스컬레이션 건을 지움', 'issue_reports_handoff_fk', ARRAY[$$
  INSERT INTO handoffs (id, shop_id, consultation_id, source_message_id, order_id, reason)
  VALUES ('f6000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'c2000000-0000-0000-0000-000000000003', 'd0000000-0000-0000-0000-000000000001', 'other_user')$$, $$
  INSERT INTO issue_details (id, shop_id, consultation_id, order_id, description, status)
  VALUES ('f1000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'd0000000-0000-0000-0000-000000000001', '선물로 받은 케이크에 머리카락이 있었어요', 'reported')$$, $$
  INSERT INTO issue_reports (id, shop_id, order_id, issue_details_id, late, reported_by, handoff_id)
  VALUES ('f2000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001',
          'f1000000-0000-0000-0000-000000000005', true, 'owner_from_handoff', 'f6000000-0000-0000-0000-000000000005')$$, $$
  DELETE FROM handoffs WHERE id = 'f6000000-0000-0000-0000-000000000005'$$]);
SELECT pg_temp.expect_ok('RB-15 다른 카카오 사용자의 에스컬레이션 건에서 사장님이 남긴 신고(신고 카드 없음)', ARRAY[$$
  INSERT INTO handoffs (id, shop_id, consultation_id, source_message_id, order_id, reason)
  VALUES ('f6000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'c2000000-0000-0000-0000-000000000003', 'd0000000-0000-0000-0000-000000000001', 'other_user')$$, $$
  INSERT INTO issue_details (id, shop_id, consultation_id, order_id, description, status)
  VALUES ('f1000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'd0000000-0000-0000-0000-000000000001', '선물로 받은 케이크에 머리카락이 있었어요', 'reported')$$, $$
  INSERT INTO issue_reports (id, shop_id, order_id, issue_details_id, late, reported_by, handoff_id)
  VALUES ('f2000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001',
          'f1000000-0000-0000-0000-000000000005', true, 'owner_from_handoff', 'f6000000-0000-0000-0000-000000000005')$$]);
SELECT pg_temp.expect_ok('REQ-248 상함·변질에 사유를 남긴 보상 없음', ARRAY[$$
  INSERT INTO handoffs (id, shop_id, consultation_id, source_message_id, order_id, reason)
  VALUES ('f6000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'c2000000-0000-0000-0000-000000000003', 'd0000000-0000-0000-0000-000000000001', 'other_user')$$, $$
  INSERT INTO issue_details (id, shop_id, consultation_id, order_id, description, status)
  VALUES ('f1000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'd0000000-0000-0000-0000-000000000001', '선물로 받은 케이크에 머리카락이 있었어요', 'reported')$$, $$
  INSERT INTO issue_reports (id, shop_id, order_id, issue_details_id, late, reported_by, handoff_id)
  VALUES ('f2000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001',
          'f1000000-0000-0000-0000-000000000005', true, 'owner_from_handoff', 'f6000000-0000-0000-0000-000000000005')$$, $$
  UPDATE issue_reports SET status = 'decided', compensation = 'none', problem_kind = 'spoiled', decided_at = now(),
         no_compensation_reason = '냉장 보관 안내를 했는데 하루 밖에 두셨어요' WHERE id = 'f2000000-0000-0000-0000-000000000005'$$]);
SELECT pg_temp.expect_ok('REQ-249 그 밖의 보상(한 일과 금액, 환불 없음)', ARRAY[$$
  INSERT INTO handoffs (id, shop_id, consultation_id, source_message_id, order_id, reason)
  VALUES ('f6000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'c2000000-0000-0000-0000-000000000003', 'd0000000-0000-0000-0000-000000000001', 'other_user')$$, $$
  INSERT INTO issue_details (id, shop_id, consultation_id, order_id, description, status)
  VALUES ('f1000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'd0000000-0000-0000-0000-000000000001', '선물로 받은 케이크에 머리카락이 있었어요', 'reported')$$, $$
  INSERT INTO issue_reports (id, shop_id, order_id, issue_details_id, late, reported_by, handoff_id)
  VALUES ('f2000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001',
          'f1000000-0000-0000-0000-000000000005', true, 'owner_from_handoff', 'f6000000-0000-0000-0000-000000000005')$$, $$
  UPDATE issue_reports SET status = 'decided', compensation = 'other_compensation', problem_kind = 'foreign_matter', decided_at = now(),
         other_compensation_note = '진료비 30,000원을 직접 보내 드림', other_compensation_amount = 30000 WHERE id = 'f2000000-0000-0000-0000-000000000005'$$]);
SELECT pg_temp.expect_ok('REQ-247 그 밖 문제의 보상 없음은 사유 없이', ARRAY[$$
  INSERT INTO handoffs (id, shop_id, consultation_id, source_message_id, order_id, reason)
  VALUES ('f6000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'c2000000-0000-0000-0000-000000000003', 'd0000000-0000-0000-0000-000000000001', 'other_user')$$, $$
  INSERT INTO issue_details (id, shop_id, consultation_id, order_id, description, status)
  VALUES ('f1000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002',
          'd0000000-0000-0000-0000-000000000001', '선물로 받은 케이크에 머리카락이 있었어요', 'reported')$$, $$
  INSERT INTO issue_reports (id, shop_id, order_id, issue_details_id, late, reported_by, handoff_id)
  VALUES ('f2000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001',
          'f1000000-0000-0000-0000-000000000005', true, 'owner_from_handoff', 'f6000000-0000-0000-0000-000000000005')$$, $$
  UPDATE issue_reports SET status = 'decided', compensation = 'none', problem_kind = 'other', decided_at = now() WHERE id = 'f2000000-0000-0000-0000-000000000005'$$]);

-- 결제·환불 (CTX-004)
SELECT pg_temp.expect_fail('1-3 한 주문에 열린 결제 안내 둘', 'payment_requests_one_open_per_order', ARRAY[$$
  INSERT INTO payment_requests (shop_id, order_id, kind, event_key, amount, payment_account_id, due_at, due_cap_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'reissue', 'x-2', 40000,
          'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour')$$, $$
  INSERT INTO payment_requests (shop_id, order_id, kind, event_key, amount, payment_account_id, due_at, due_cap_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'reissue', 'x-3', 40000,
          'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour')$$]);
SELECT pg_temp.expect_fail('REQ-153 결제 안내 하나에 확인된 결제 둘', 'payments_one_live_per_request', ARRAY[$$
  INSERT INTO payments (shop_id, order_id, payment_request_id, amount)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000001', 40000)$$]);
SELECT pg_temp.expect_fail('REQ-081 안내 금액과 다른 확인된 결제', 'payments_match_fk', ARRAY[$$
  INSERT INTO payment_requests (id, shop_id, order_id, kind, event_key, amount, payment_account_id, due_at, due_cap_at)
  VALUES ('e0000000-0000-0000-0000-000000000009', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'reissue',
          'x-4', 40000, 'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour')$$, $$
  INSERT INTO payments (shop_id, order_id, payment_request_id, amount)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000009', 39000)$$]);
SELECT pg_temp.expect_fail('REQ-081 다른 주문의 결제 안내로 확인', 'payments_match_fk', ARRAY[$$
  INSERT INTO payment_requests (id, shop_id, order_id, kind, event_key, amount, payment_account_id, due_at, due_cap_at)
  VALUES ('e0000000-0000-0000-0000-000000000009', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'reissue',
          'x-5', 40000, 'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour')$$, $$
  INSERT INTO payments (shop_id, order_id, payment_request_id, amount)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'e0000000-0000-0000-0000-000000000009', 40000)$$]);
SELECT pg_temp.expect_fail('R13 변경 요청 없는 차액 결제', 'payment_requests_difference_chk', ARRAY[$$
  INSERT INTO payment_requests (shop_id, order_id, kind, event_key, amount, payment_account_id, due_at, due_cap_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'difference', 'x-6', 1000,
          'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour')$$]);
SELECT pg_temp.expect_fail('M5 새 금액 확인이 없는 차액 결제', 'payment_requests_needs_confirm_chk', ARRAY[$$
  INSERT INTO payment_requests (shop_id, order_id, kind, change_request_id, event_key, amount, payment_account_id, due_at, due_cap_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'difference', 'd2000000-0000-0000-0000-000000000001', 'x-m5-1', 1000, 'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour')$$]);
SELECT pg_temp.expect_fail('M5 요청한 금액보다 높지 않은 다시 낸 결제의 새 금액 확인', 'payment_requests_needs_confirm_chk', ARRAY[$$
  INSERT INTO payment_requests (shop_id, order_id, kind, event_key, amount, requested_amount, needs_amount_confirm, payment_account_id, due_at, due_cap_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'reissue', 'x-m5-2', 50000, 50000, true, 'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour')$$]);
SELECT pg_temp.expect_fail('M5 새 금액을 확인하기 전에 전해짐', 'payment_requests_amount_delivered_chk', ARRAY[$$
  INSERT INTO payment_requests (shop_id, order_id, kind, change_request_id, event_key, status, amount, needs_amount_confirm, payment_account_id, due_at, due_cap_at, delivered_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'difference', 'd2000000-0000-0000-0000-000000000001', 'x-m5-3', 'open', 1000, true, 'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour', now())$$]);
SELECT pg_temp.expect_fail('M5 새 금액을 확인하기 전 결제 확인 요청', 'payment_requests_amount_claim_chk', ARRAY[$$
  INSERT INTO payment_requests (shop_id, order_id, kind, change_request_id, event_key, status, amount, needs_amount_confirm, payment_account_id, due_at, due_cap_at, claimed_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'difference', 'd2000000-0000-0000-0000-000000000001', 'x-m5-4', 'claimed', 1000, true, 'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour', now())$$]);
SELECT pg_temp.expect_fail('M5 새 금액 확인 없이 확인됨', 'payment_requests_amount_paid_chk', ARRAY[$$
  INSERT INTO payment_requests (shop_id, order_id, kind, change_request_id, event_key, status, amount, needs_amount_confirm, payment_account_id, due_at, due_cap_at, arrived_amount, arrived_at, paid_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'difference', 'd2000000-0000-0000-0000-000000000001', 'x-m5-5', 'paid', 1000, true, 'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour', 1000, now(), now())$$]);
SELECT pg_temp.expect_fail('M5 새 금액을 받지 않았는데 열린 결제 안내', 'payment_requests_amount_declined_chk', ARRAY[$$
  INSERT INTO payment_requests (shop_id, order_id, kind, change_request_id, event_key, status, amount, needs_amount_confirm, payment_account_id, due_at, due_cap_at, amount_declined_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'difference', 'd2000000-0000-0000-0000-000000000001', 'x-m5-6', 'open', 1000, true, 'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour', now())$$]);
SELECT pg_temp.expect_fail('M5 새 금액 확인이 필요 없는 결제 안내의 확인 시각', 'payment_requests_amount_answer_chk', ARRAY[$$
  UPDATE payment_requests SET amount_confirmed_at = now(), version = version + 1 WHERE id = 'e0000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('R12 결제 기한이 낸 시각보다 앞', 'payment_requests_due_chk', ARRAY[$$
  INSERT INTO payment_requests (shop_id, order_id, kind, event_key, amount, payment_account_id, due_at, due_cap_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'reissue', 'x-7', 40000,
          'b7000000-0000-0000-0000-000000000001', now() - interval '1 hour', now() - interval '1 hour')$$]);
SELECT pg_temp.expect_fail('REQ-218 결제 기한이 결제 기한 상한을 넘음', 'payment_requests_due_cap_chk', ARRAY[$$
  UPDATE payment_requests SET due_at = due_cap_at + interval '1 hour', version = version + 1 WHERE id = 'e0000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-218 전해지기 전인데 결제 기한이 상한과 다름', 'payment_requests_delivered_chk', ARRAY[$$
  UPDATE payment_requests SET due_at = due_cap_at - interval '1 hour', version = version + 1 WHERE id = 'e0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('G2 같은 이벤트의 결제 안내 둘', 'payment_requests_event_uq', ARRAY[$$
  INSERT INTO payment_requests (shop_id, order_id, kind, event_key, amount, payment_account_id, due_at, due_cap_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'reissue', 'pay:d0..01:first', 40000,
          'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour')$$]);
SELECT pg_temp.expect_fail('SPEC-035 다르게 들어온 금액이 10배를 넘음', 'payment_requests_arrived_amount_chk', ARRAY[$$
  INSERT INTO payment_requests (shop_id, order_id, kind, event_key, status, amount, payment_account_id, due_at, due_cap_at, mismatch_amount, mismatch_at,
                                arrived_amount, arrived_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'reissue', 'x-8', 'mismatch', 40000,
          'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour', 400001, now(), 400001, now())$$]);
SELECT pg_temp.expect_fail('SPEC-033 미입금 뒤 다시 확인 요청됨', 'payment_requests_claimed_chk', ARRAY[$$
  INSERT INTO payment_requests (shop_id, order_id, kind, event_key, status, amount, payment_account_id, due_at, due_cap_at, claimed_at, claim_rejected_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'reissue', 'x-9', 'claimed', 40000,
          'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour', now(), now())$$]);
SELECT pg_temp.expect_fail('REQ-165 확인됨인데 들어온 금액 없음', 'payment_requests_arrived_paid_chk', ARRAY[$$
  UPDATE payment_requests SET arrived_amount = NULL, arrived_at = NULL WHERE id = 'e0000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-165 들어온 금액에 남긴 시각 없음', 'payment_requests_arrived_chk', ARRAY[$$
  UPDATE payment_requests SET arrived_at = NULL WHERE id = 'e0000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-165 나간 결제 안내에 들어온 금액', 'payment_requests_arrived_status_chk', ARRAY[$$
  INSERT INTO payment_requests (shop_id, order_id, kind, event_key, amount, payment_account_id, due_at, due_cap_at, arrived_amount, arrived_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'reissue', 'x-10', 40000,
          'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour', 40000, now())$$]);
SELECT pg_temp.expect_fail('SPEC-035 맞추는 중의 들어온 금액이 다르게 들어온 금액과 다름', 'payment_requests_arrived_mismatch_chk', ARRAY[$$
  INSERT INTO payment_requests (shop_id, order_id, kind, event_key, status, amount, payment_account_id, due_at, due_cap_at, mismatch_amount, mismatch_at,
                                arrived_amount, arrived_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'reissue', 'x-11', 'mismatch', 40000,
          'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour', 45000, now(), 40000, now())$$]);
SELECT pg_temp.expect_fail('REQ-169 사유 없는 결제 확인 취소', 'payments_void_chk', ARRAY[$$
  UPDATE payments SET voided_at = now() WHERE id = 'e1000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-169 결제 확인 취소 뒤 다시 확인한 결제 둘', 'payments_one_live_per_request', ARRAY[$$
  UPDATE payments SET voided_at = now(), void_reason = '잘못 누름' WHERE id = 'e1000000-0000-0000-0000-000000000001'$$, $$
  INSERT INTO payments (shop_id, order_id, payment_request_id, amount)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000001', 40000)$$, $$
  INSERT INTO payments (shop_id, order_id, payment_request_id, amount)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000001', 40000)$$]);
SELECT pg_temp.expect_fail('REQ-085 환불 없음인데 금액', 'refunds_decision_chk', ARRAY[$$
  UPDATE refunds SET decision = 'none' WHERE id = 'e2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-047 계산값보다 높은 금액에 사유 없음', 'refunds_override_chk', ARRAY[$$
  UPDATE refunds SET amount = 20000 WHERE id = 'e2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-170 계산값보다 낮은 환불', 'refunds_floor_chk', ARRAY[$$
  UPDATE refunds SET amount = 15000, override_reason = '손님과 따로 이야기함' WHERE id = 'e2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-170 계산값이 있는데 환불 없이 취소', 'refunds_floor_chk', ARRAY[$$
  UPDATE refunds SET decision = 'none', amount = 0, override_reason = '손님과 따로 이야기함', method = NULL, sent_at = NULL
   WHERE id = 'e2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-071 결제 안내 없는 취소 뒤 들어온 입금 환불', 'refunds_request_chk', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000004', 'paid_after_cancel', 'refund:x-2', 'full', 1000, 1000, '{}')$$]);
SELECT pg_temp.expect_fail('SPEC-071 없는 결제 안내의 들어온 입금 환불', 'refunds_request_fk', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, payment_request_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000004', 'paid_after_cancel', 'e0000000-0000-0000-0000-0000000000ff',
          'refund:x-3', 'full', 1000, 1000, '{}')$$]);
SELECT pg_temp.expect_fail('Codex 후속 더 들어온 금액의 환불 계산값이 들어온 금액 전부', 'refunds_unconfirmed', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, payment_request_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'over_received', 'e0000000-0000-0000-0000-000000000004',
          'refund:x-4', 'full', 6000, 6000, '{"arrived":6000}')$$]);
SELECT pg_temp.expect_fail('Codex 후속 정한 환불의 계산값을 더 들어온 금액보다 크게 고침', 'refunds_unconfirmed', ARRAY[$$
  UPDATE refunds SET calculated_amount = 1001, amount = 1001 WHERE id = 'e2000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_ok('Codex 후속 1천만 원을 넘게 더 들어온 금액의 환불(확인된 결제를 뺀 몫)', ARRAY[$$
  INSERT INTO payment_requests (id, shop_id, order_id, kind, event_key, status, amount, payment_account_id, due_at, due_cap_at, paid_at, arrived_amount, arrived_at)
  VALUES ('e0000000-0000-0000-0000-0000000000f1', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'reissue',
          'pay:x-big', 'paid', 1500000, 'b7000000-0000-0000-0000-000000000001', now() + interval '1 hour', now() + interval '1 hour', now(), 15000000, now())$$, $$
  INSERT INTO payments (shop_id, order_id, payment_request_id, amount, resolution)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'e0000000-0000-0000-0000-0000000000f1', 1500000, 'excess_returned')$$, $$
  INSERT INTO refunds (shop_id, order_id, cause, payment_request_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'over_received', 'e0000000-0000-0000-0000-0000000000f1',
          'refund:x-big', 'full', 13500000, 13500000, '{"arrived":15000000,"confirmed":1500000}')$$]);
SELECT pg_temp.expect_ok('Codex 후속 결제 확인을 취소한 결제는 확인된 결제로 세지 않음', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, payment_request_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000005', 'paid_after_cancel', 'e0000000-0000-0000-0000-000000000006',
          'refund:x-5', 'full', 35000, 35000, '{"arrived":35000,"confirmed":0}')$$]);
-- 설계 재검토 남은 빈 곳: 환불을 정한 뒤 같은 결제 안내에 또 들어온 돈(SPEC-016, SPEC-071, 4절 A29). 차액 결제 안내 e0..04(안내 5,000원,
-- 들어온 6,000원, 확인된 결제 5,000원)에는 더 들어온 1,000원의 환불 e2..03이 들어온 금액 6,000원까지 셈함(트리거가 채움)
SELECT pg_temp.expect_ok('남은 빈 곳 환불을 정한 뒤 같은 결제 안내에 또 들어온 5,000원의 새 환불(앞 환불이 셈한 몫은 빼고)', ARRAY[$$
  UPDATE payment_requests SET arrived_amount = 11000, arrived_at = now() WHERE id = 'e0000000-0000-0000-0000-000000000004'$$, $$
  INSERT INTO refunds (shop_id, order_id, cause, payment_request_id, counted_arrived_amount, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'over_received', 'e0000000-0000-0000-0000-000000000004', NULL, 'refund:j2-1', 'full', 5000, 5000, '{}')$$]);
SELECT pg_temp.expect_fail('남은 빈 곳 또 들어온 입금의 환불이 앞 환불이 셈한 1,000원까지 다시 돌려줌', 'refunds_unconfirmed', ARRAY[$$
  UPDATE payment_requests SET arrived_amount = 11000, arrived_at = now() WHERE id = 'e0000000-0000-0000-0000-000000000004'$$, $$
  INSERT INTO refunds (shop_id, order_id, cause, payment_request_id, counted_arrived_amount, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'over_received', 'e0000000-0000-0000-0000-000000000004', NULL, 'refund:j2-2', 'full', 6000, 6000, '{}')$$]);
SELECT pg_temp.expect_fail('남은 빈 곳 앞 환불보다 적게 셈한 환불', 'refunds_unconfirmed', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, payment_request_id, counted_arrived_amount, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'over_received', 'e0000000-0000-0000-0000-000000000004', 5500, 'refund:j2-3', 'none', 0, 0, '{}')$$]);
SELECT pg_temp.expect_fail('남은 빈 곳 셈한 들어온 금액이 그 결제 안내의 들어온 금액을 넘음', 'refunds_unconfirmed', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, payment_request_id, counted_arrived_amount, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'over_received', 'e0000000-0000-0000-0000-000000000004', 7000, 'refund:j2-4', 'full', 1000, 1000, '{}')$$]);
SELECT pg_temp.expect_fail('남은 빈 곳 결제 안내 없이 셈한 들어온 금액', 'refunds_counted_chk', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, change_request_id, counted_arrived_amount, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'change_reduced', 'd2000000-0000-0000-0000-000000000001', 1000, 'refund:j2-5', 'partial', 1000, 1000, '{}')$$]);
SELECT pg_temp.expect_fail('남은 빈 곳 금액이 내려간 변경의 환불에 결제 안내', 'refunds_request_chk', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, change_request_id, payment_request_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'change_reduced', 'd2000000-0000-0000-0000-000000000001', 'e0000000-0000-0000-0000-000000000004', 'refund:j2-6', 'partial', 1000, 1000, '{}')$$]);
SELECT pg_temp.expect_fail('Codex 후속 1억 원을 넘는 환불', 'refunds_amount_check', ARRAY[$$
  UPDATE refunds SET amount = 100000001, override_reason = '손님과 따로 이야기함' WHERE id = 'e2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('G2 같은 환불을 두 번 정함', 'refunds_event_uq', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, cancelled_order_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000004', 'customer_cancel', 'd0000000-0000-0000-0000-000000000004', 'refund:d0..04:cancel',
          'partial', 17500, 17500, '{}')$$]);
SELECT pg_temp.expect_fail('SPEC-059 신고 없는 보상 환불', 'refunds_issue_chk', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'compensation', 'refund:x', 'full', 40000, 40000, '{}')$$]);
SELECT pg_temp.expect_fail('M4 금액이 내려간 변경에 전액 환불', 'refunds_change_decision_chk', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, change_request_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'change_reduced', 'd2000000-0000-0000-0000-000000000001',
          'refund:x-reduced', 'full', 10000, 10000, '{}')$$]);
SELECT pg_temp.expect_ok('M4 금액이 내려간 변경의 차액 돌려주기(일부 환불)', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, change_request_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'change_reduced', 'd2000000-0000-0000-0000-000000000001',
          'refund:x-reduced', 'partial', 10000, 10000, '{}')$$]);
SELECT pg_temp.expect_fail('M13 재제작 주문을 가리키는 재제작', 'orders_remake_root', ARRAY[$$
  INSERT INTO orders (id, shop_id, order_no, customer_id, consultation_id, kind, status, version, price_list_id, operating_rules_id,
                      pickup_at, pickup_day, amount, confirmed_at, remake_of_order_id)
  VALUES ('d0000000-0000-0000-0000-0000000000f2', 'a2000000-0000-0000-0000-000000000001', 'R4T8W3', 'c0000000-0000-0000-0000-000000000001',
          'c1000000-0000-0000-0000-000000000001', 'standard', 'confirmed', 1, 'b0000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001',
          '2026-12-28 06:00:00+00', '2026-12-28', 0, now(), 'd0000000-0000-0000-0000-000000000002')$$]);
SELECT pg_temp.expect_fail('M13 재제작 주문에 결제 안내', 'payment_requests_remake', ARRAY[$$
  INSERT INTO payment_requests (id, shop_id, order_id, kind, event_key, status, amount, payment_account_id, delivered_at, due_at, due_cap_at)
  VALUES ('e0000000-0000-0000-0000-0000000000f2', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000002', 'first',
          'pay:d0..02:first', 'open', 40000, 'b7000000-0000-0000-0000-000000000001', now(), now() + interval '12 hours', now() + interval '2 days')$$]);
SELECT pg_temp.expect_fail('M13 재제작 주문에 환불', 'refunds_remake', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, cancelled_order_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000002', 'customer_cancel', 'd0000000-0000-0000-0000-000000000002', 'refund:d0..02:cancel',
          'full', 45000, 45000, '{}')$$]);
SELECT pg_temp.expect_fail('M13 재제작 주문의 장부 행', 'ledger_rows_remake', ARRAY[$$
  INSERT INTO ledger_rows (shop_id, order_id) VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000002')$$]);
SELECT pg_temp.expect_fail('M13 끝나지 않은 재제작 주문이 있는 원래 주문을 끝냄', 'orders_remake_finish', ARRAY[$$
  UPDATE orders SET finished_at = now(), lock_version = lock_version + 1 WHERE id = 'd0000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-006 https가 아닌 카드 결제 링크', 'payment_accounts_card_payment_url_check', ARRAY[$$
  UPDATE payment_accounts SET card_payment_url = 'http://pay.example.com' WHERE id = 'b7000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-006 가게마다 지금 계좌 둘', 'payment_accounts_one_current', ARRAY[$$
  INSERT INTO payment_accounts (shop_id, bank_name, account_number_enc, account_last4, holder_name)
  VALUES ('a2000000-0000-0000-0000-000000000001', '우리은행', 'v1:TESTnonce000000000000ciphertext0004tag16', '6789', '김사장')$$]);
SELECT pg_temp.expect_fail('REQ-191 가게 계좌번호를 평문으로', 'payment_accounts_account_number_enc_check', ARRAY[$$
  UPDATE payment_accounts SET account_number_enc = '123-456-789012' WHERE id = 'b7000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-197 예금주를 확인한 운영자 없이 시각만', 'payment_accounts_holder_checked_chk', ARRAY[$$
  UPDATE payment_accounts SET holder_checked_by = NULL WHERE id = 'b7000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-191 환불 계좌번호를 평문으로', 'refunds_refund_account_enc_check', ARRAY[$$
  UPDATE refunds SET refund_account_enc = '110-123-456789' WHERE id = 'e2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-049 환불 계좌의 끝 4자리 없이 암호문만', 'refunds_account_pair_chk', ARRAY[$$
  UPDATE refunds SET refund_account_last4 = NULL WHERE id = 'e2000000-0000-0000-0000-000000000001'$$]);

-- 제작·전달, 후기·포트폴리오 (CTX-005, CTX-006)
SELECT pg_temp.expect_fail('A27 받음인데 제작 행에 인도 시각 없음', 'orders_production_sync', ARRAY[$$
  UPDATE orders SET status = 'received', lock_version = lock_version + 1 WHERE id = 'd0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('A27 인도 시각을 남기고 주문은 확정된 그대로', 'orders_production_sync', ARRAY[$$
  UPDATE productions SET handed_over_at = now(), handover_kind = 'pickup' WHERE id = 'f0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('A27 인도한 주문을 미수령으로', 'orders_production_sync', ARRAY[$$
  UPDATE orders SET status = 'no_pickup', lock_version = lock_version + 1 WHERE id = 'd0000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-055 폐기한 케이크를 인도함', 'productions_discard_chk', ARRAY[$$
  UPDATE productions SET no_pickup_at = now(), discarded_at = now() WHERE id = 'f0000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-051 5분 지나 되돌림', 'production_undos_window_chk', ARRAY[$$
  INSERT INTO production_undos (shop_id, production_id, order_id, mark, marked_at, undone_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'f0000000-0000-0000-0000-000000000003',
    'd0000000-0000-0000-0000-000000000003', 'production_started', now() - interval '6 minutes', now())$$]);
SELECT pg_temp.expect_fail('SPEC-062 주문마다 지금 후기 둘', 'reviews_one_current_per_order', ARRAY[$$
  INSERT INTO reviews (shop_id, order_id, version, body) VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 2, '또 씀')$$]);
SELECT pg_temp.expect_fail('REQ-209 사진 없는 포트폴리오 항목', 'portfolio_items_one_photo_chk', ARRAY[$$
  INSERT INTO portfolio_items (shop_id, photo_consent_id) VALUES ('a2000000-0000-0000-0000-000000000001', 'd3000000-0000-0000-0000-000000000002')$$]);
SELECT pg_temp.expect_fail('REQ-098 동의하지 않은 것을 철회함', 'photo_consents_withdraw_chk', ARRAY[$$
  UPDATE photo_consents SET withdrawn_at = now() WHERE id = 'd3000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-209 동의하지 않은 후기 사진을 올림', 'portfolio_items_consent_live_fk', ARRAY[$$
  INSERT INTO portfolio_items (shop_id, photo_consent_id, review_photo_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd3000000-0000-0000-0000-000000000001', 'f4000000-0000-0000-0000-000000000002')$$]);
SELECT pg_temp.expect_fail('REQ-209 철회한 완성 사진을 다시 올림', 'portfolio_items_consent_live_fk', ARRAY[$$
  INSERT INTO portfolio_items (shop_id, photo_consent_id, completion_photo_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd3000000-0000-0000-0000-000000000003', 'f4100000-0000-0000-0000-000000000001')$$]);
SELECT pg_temp.expect_fail('REQ-209 다른 후기 사진의 동의로 올림', 'portfolio_items_consent_review_photo_fk', ARRAY[$$
  INSERT INTO portfolio_items (shop_id, photo_consent_id, review_photo_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd3000000-0000-0000-0000-000000000002', 'f4000000-0000-0000-0000-000000000002')$$]);
SELECT pg_temp.expect_fail('REQ-209 후기 사진의 동의로 완성 사진을 올림', 'portfolio_items_consent_completion_photo_fk', ARRAY[$$
  INSERT INTO portfolio_items (shop_id, photo_consent_id, completion_photo_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd3000000-0000-0000-0000-000000000002', 'f4100000-0000-0000-0000-000000000001')$$]);
SELECT pg_temp.expect_fail('REQ-098 올려 둔 채 동의를 철회함', 'portfolio_items_consent_live_fk', ARRAY[$$
  UPDATE photo_consents SET withdrawn_at = now(), publishable = false WHERE id = 'd3000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('REQ-098 철회했는데 게시 가능', 'photo_consents_publishable_chk', ARRAY[$$
  UPDATE photo_consents SET withdrawn_at = now() WHERE id = 'd3000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('REQ-209 내린 항목에 동의가 살아 있음', 'portfolio_items_live_chk', ARRAY[$$
  UPDATE portfolio_items SET unpublished_at = now(), unpublish_reason = 'owner_removed' WHERE id = 'f5000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-207 사진 없는 완성 사진 동의', 'photo_consents_scope_chk', ARRAY[$$
  INSERT INTO photo_consents (shop_id, order_id, scope, consented)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'completion_photo', false)$$]);
SELECT pg_temp.expect_fail('REQ-207 완성 사진 하나에 동의 둘', 'photo_consents_completion_photo_uq', ARRAY[$$
  INSERT INTO photo_consents (shop_id, order_id, scope, completion_photo_id, consented)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'completion_photo', 'f4100000-0000-0000-0000-000000000001', false)$$]);

-- 알림·장부 (CTX-008, CTX-009)
SELECT pg_temp.expect_fail('REQ-154 같은 이벤트의 안내 둘', 'notifications_event_uq', ARRAY[$$
  INSERT INTO notifications (shop_id, customer_id, consultation_id, kind, event_key, template_key, body)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001',
          'order_confirmed', 'notice:d0..01:confirmed', 't', '다시')$$]);
SELECT pg_temp.expect_fail('REQ-182 taskId 없이 발송 결과 확인 중인 안내', 'notifications_kakao_task_chk', ARRAY[$$
  UPDATE notifications SET status = 'confirming' WHERE id = 'f9000000-0000-0000-0000-000000000006'$$]);
SELECT pg_temp.expect_fail('REQ-182 taskId 없이 보낸 사장님 알림', 'owner_alerts_kakao_task_chk', ARRAY[$$
  UPDATE owner_alerts SET kakao_task_id = NULL WHERE id = 'f8000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-066 모르는 전하지 못한 사유', 'notifications_fail_code_check', ARRAY[$$
  UPDATE notifications SET fail_code = 'lost' WHERE id = 'f9000000-0000-0000-0000-000000000006'$$]);
SELECT pg_temp.expect_fail('G4 다섯 번째 보내기', 'notifications_attempts_check', ARRAY[$$
  UPDATE notifications SET attempts = 5 WHERE id = 'f9000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('SPEC-067 대상 없는 신고 할 일', 'owner_tasks_subject_chk', ARRAY[$$
  INSERT INTO owner_tasks (shop_id, kind, event_key, wait_status, wait_due_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'issue_report', 'task:x', 'waiting', now())$$]);
SELECT pg_temp.expect_fail('REQ-173 보낼 환불 없는 환불 보내기 할 일', 'owner_tasks_subject_chk', ARRAY[$$
  INSERT INTO owner_tasks (shop_id, kind, event_key, order_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'refund_send', 'task:refund_send:x', 'd0000000-0000-0000-0000-000000000004')$$]);
SELECT pg_temp.expect_fail('REQ-167 결제 안내 없는 들어온 입금 대조 할 일', 'owner_tasks_subject_chk', ARRAY[$$
  INSERT INTO owner_tasks (shop_id, kind, event_key, order_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'arrival_check', 'task:arrival:x', 'd0000000-0000-0000-0000-000000000004')$$]);
SELECT pg_temp.expect_fail('1-7 기다림이 없는 할 일에 기다림 상태', 'owner_tasks_wait_kind_chk', ARRAY[$$
  INSERT INTO owner_tasks (shop_id, kind, event_key, order_id, wait_status, wait_due_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'payment_overdue', 'task:overdue:x', 'd0000000-0000-0000-0000-000000000001', 'waiting', now())$$]);
SELECT pg_temp.expect_fail('1-7 지연 안내 없이 지연', 'owner_tasks_late_chk', ARRAY[$$
  UPDATE owner_tasks SET wait_status = 'late' WHERE id = 'f7000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('REQ-215 기다림 없는 결제 확인 요청 할 일', 'owner_tasks_wait_kind_chk', ARRAY[$$
  INSERT INTO owner_tasks (shop_id, kind, event_key, order_id, payment_request_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'payment_claim', 'task:claim:x', 'd0000000-0000-0000-0000-000000000001',
          'e0000000-0000-0000-0000-000000000001')$$]);
SELECT pg_temp.expect_fail('1-7 환불 결정을 답 없어 닫힘으로', 'owner_tasks_no_answer_chk', ARRAY[$$
  UPDATE owner_tasks SET wait_status = 'closed_no_answer' WHERE id = 'f7000000-0000-0000-0000-000000000006'$$]);
SELECT pg_temp.expect_fail('REQ-213 수락한 맞춤 주문을 답 없어 닫힘으로', 'orders_no_answer_chk', ARRAY[$$
  UPDATE orders SET status = 'cancelled', cancelled_at = now(), cancel_kind = 'no_answer', lock_version = lock_version + 1
   WHERE id = 'd0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('REQ-214 사장님이 답한 변경 요청을 답 없어 닫힘으로', 'change_requests_no_answer_chk', ARRAY[$$
  UPDATE change_requests SET status = 'closed_no_answer', applied_at = NULL, applied_version = NULL, closed_at = now(),
         lock_version = lock_version + 1 WHERE id = 'd2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-216 닫힌 시각 없는 답 없어 닫힘', 'handoffs_closed_chk', ARRAY[$$
  UPDATE handoffs SET status = 'closed_no_answer' WHERE id = 'f6000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-126 주문 하나에 장부 행 둘', 'ledger_rows_order_uq', ARRAY[$$
  INSERT INTO ledger_rows (shop_id, order_id) VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001')$$]);
SELECT pg_temp.expect_fail('REQ-132 같은 이벤트의 장부 쓰기 둘', 'ledger_writes_event_uq', ARRAY[$$
  INSERT INTO ledger_writes (shop_id, ledger_row_id, event_key, event_kind)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'fb000000-0000-0000-0000-000000000001', 'ledger:d0..01:confirmed', 'confirmed')$$]);
SELECT pg_temp.expect_fail('SPEC-009 가게마다 유효한 장부 연결 둘', 'ledger_links_one_live_per_shop', ARRAY[$$
  INSERT INTO ledger_links (shop_id, spreadsheet_id, sheet_name, our_columns, credential_ref)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'sheet-2', '주문', '{}', 'secret-store/ledger/shop-a-2')$$]);
SELECT pg_temp.expect_fail('G2 같은 화면 요청 키 두 번', 'request_keys_pkey', ARRAY[$$
  INSERT INTO request_keys (actor_kind, actor_id, request_key, command, request_hash, processing_expires_at)
  VALUES ('owner', 'a0000000-0000-0000-0000-000000000001', 'screen-key-000000001', 'confirm_payment', encode(sha256('hmac-test-8'::bytea), 'hex'),
          now() + interval '60 seconds')$$]);

-- 설계 재검토 M7(같은 요청 거르기: 요청 키의 지문·처리 상태·처음 결과, 대상마다 환불 하나, 주문을 확정한 결제, 이벤트 키 중복)
SELECT pg_temp.expect_fail('DEC-04 처리 중인 요청 키에 처음 결과', 'request_keys_state_chk', ARRAY[$$
  INSERT INTO request_keys (actor_kind, actor_id, request_key, command, request_hash, processing_expires_at, response_status, response_code)
  VALUES ('owner', 'a0000000-0000-0000-0000-000000000001', 'screen-key-000000002', 'confirm_payment', encode(sha256('hmac-test-8'::bytea), 'hex'),
          now() + interval '60 seconds', 200, 'paid')$$]);
SELECT pg_temp.expect_fail('DEC-04 처리 중 기한 없는 요청 키', 'request_keys_state_chk', ARRAY[$$
  INSERT INTO request_keys (actor_kind, actor_id, request_key, command, request_hash)
  VALUES ('owner', 'a0000000-0000-0000-0000-000000000001', 'screen-key-000000003', 'confirm_payment', encode(sha256('hmac-test-8'::bytea), 'hex'))$$]);
SELECT pg_temp.expect_fail('DEC-04 끝난 요청 키에 결과 종류가 없음', 'request_keys_state_chk', ARRAY[$$
  UPDATE request_keys SET response_code = NULL WHERE request_key = 'screen-key-000000001'$$]);
SELECT pg_temp.expect_fail('DEC-04 요청 지문이 16진수 64자가 아님', 'request_keys_request_hash_check', ARRAY[$$
  INSERT INTO request_keys (actor_kind, actor_id, request_key, command, request_hash, processing_expires_at)
  VALUES ('owner', 'a0000000-0000-0000-0000-000000000001', 'screen-key-000000004', 'confirm_payment', 'not-a-hash', now() + interval '60 seconds')$$]);
SELECT pg_temp.expect_fail('DEC-04 서버 오류를 처음 결과로 남김', 'request_keys_response_status_check', ARRAY[$$
  INSERT INTO request_keys (actor_kind, actor_id, request_key, command, request_hash, state, response_status, response_code, done_at)
  VALUES ('owner', 'a0000000-0000-0000-0000-000000000001', 'screen-key-000000005', 'confirm_payment', encode(sha256('hmac-test-8'::bytea), 'hex'),
          'done', 500, 'internal_error', now())$$]);
SELECT pg_temp.expect_fail('M7 취소 환불에 취소한 주문 없음', 'refunds_cancelled_chk', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, change_request_id, issue_report_id, payment_request_id, cancelled_order_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000004', 'customer_cancel', NULL, NULL, NULL, NULL, 'refund:m7-1', 'none', 0, 0, '{}')$$]);
SELECT pg_temp.expect_fail('M7 다른 주문의 취소로 환불', 'refunds_cancelled', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, change_request_id, issue_report_id, payment_request_id, cancelled_order_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000004', 'customer_cancel', NULL, NULL, NULL, 'd0000000-0000-0000-0000-000000000005', 'refund:m7-2', 'none', 0, 0, '{}')$$]);
SELECT pg_temp.expect_ok('M7 재제작 주문의 취소 환불은 원래 주문에', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, change_request_id, issue_report_id, payment_request_id, cancelled_order_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'customer_cancel', NULL, NULL, NULL, 'd0000000-0000-0000-0000-000000000002', 'refund:d0..02:cancel', 'none', 0, 0, '{}')$$]);
SELECT pg_temp.expect_fail('M7 다른 이벤트 키로 같은 주문의 취소 환불 둘', 'refunds_cancelled_uq', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, change_request_id, issue_report_id, payment_request_id, cancelled_order_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000004', 'customer_cancel', NULL, NULL, NULL, 'd0000000-0000-0000-0000-000000000004', 'refund:m7-3', 'none', 0, 0, '{}')$$]);
SELECT pg_temp.expect_fail('M7 같은 변경 요청에 환불 둘', 'refunds_change_uq', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, change_request_id, issue_report_id, payment_request_id, cancelled_order_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'change_reduced', 'd2000000-0000-0000-0000-000000000001', NULL, NULL, NULL, 'refund:m7-4', 'partial', 1000, 1000, '{}')$$, $$
  INSERT INTO refunds (shop_id, order_id, cause, change_request_id, issue_report_id, payment_request_id, cancelled_order_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'change_reduced', 'd2000000-0000-0000-0000-000000000001', NULL, NULL, NULL, 'refund:m7-5', 'partial', 1000, 1000, '{}')$$]);
SELECT pg_temp.expect_fail('M7 같은 신고에 보상 환불 둘', 'refunds_issue_uq', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, change_request_id, issue_report_id, payment_request_id, cancelled_order_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'compensation', NULL, 'f2000000-0000-0000-0000-000000000001', NULL, NULL, 'refund:m7-6', 'partial', 1000, 1000, '{}')$$, $$
  INSERT INTO refunds (shop_id, order_id, cause, change_request_id, issue_report_id, payment_request_id, cancelled_order_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', 'compensation', NULL, 'f2000000-0000-0000-0000-000000000001', NULL, NULL, 'refund:m7-7', 'partial', 1000, 1000, '{}')$$]);
SELECT pg_temp.expect_fail('M7 같은 결제 안내의 들어온 입금에 환불 둘', 'refunds_request_uq', ARRAY[$$
  INSERT INTO refunds (shop_id, order_id, cause, change_request_id, issue_report_id, payment_request_id, cancelled_order_id, event_key, decision, amount, calculated_amount, calc_basis)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000003', 'over_received', NULL, NULL, 'e0000000-0000-0000-0000-000000000004', NULL, 'refund:m7-8', 'none', 0, 0, '{}')$$]);
SELECT pg_temp.expect_fail('M7 주문을 확정한 결제 없는 주문 확정', 'orders_confirmed_payment_chk', ARRAY[$$
  UPDATE orders SET confirmed_payment_id = NULL, lock_version = lock_version + 1 WHERE id = 'd0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('M7 다른 주문의 결제로 주문 확정', 'orders_confirmed_payment_fk', ARRAY[$$
  UPDATE orders SET confirmed_payment_id = 'e1000000-0000-0000-0000-000000000001', lock_version = lock_version + 1 WHERE id = 'd0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('M7 주문을 확정한 결제의 확인을 취소하고 주문은 확정된 그대로', 'payments_confirmed_void', ARRAY[$$
  UPDATE payments SET voided_at = now(), void_reason = '잘못 누름' WHERE id = 'e1000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('G2 같은 가예약 키 둘', 'slot_holds_key_uq', ARRAY[$$
  INSERT INTO slot_holds (shop_id, day, order_id, payment_request_id, hold_key, status)
  VALUES ('a2000000-0000-0000-0000-000000000001', '2026-12-24', 'd0000000-0000-0000-0000-000000000004', 'e0000000-0000-0000-0000-000000000005', 'hold:d0..04:e0..05', 'held')$$]);
SELECT pg_temp.expect_fail('G2 같은 이벤트의 할 일 둘', 'owner_tasks_event_uq', ARRAY[$$
  INSERT INTO owner_tasks (shop_id, kind, event_key, handoff_id, wait_status, wait_due_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'handoff', 'task:handoff:f6..01', 'f6000000-0000-0000-0000-000000000001', 'waiting', now() + interval '2 hours')$$]);
SELECT pg_temp.expect_fail('G2 같은 이벤트의 사장님 알림 둘', 'owner_alerts_event_uq', ARRAY[$$
  INSERT INTO owner_alerts (shop_id, owner_task_id, kind, event_key)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'f7000000-0000-0000-0000-000000000001', 'new_task', 'alert:task:f7..01')$$]);

-- 설계 재검토 M17(덧붙은 질문과 마감된 날 질문, 초안의 픽업 날짜·시각, 더하는 옵션 연결 테이블, 상담과 손님의 쌍)
SELECT pg_temp.expect_ok('M17 열린 건이 있어도 마감된 날 질문은 날짜마다 따로 건', ARRAY[$$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000e1', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'inbound', 'customer', 'text', 'km-e1', '25일에도 받으실 수 있나요', 'trace-e1')$$, $$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000e2', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'inbound', 'customer', 'text', 'km-e2', '26일에도 받으실 수 있나요', 'trace-e2')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason, requested_day)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-0000000000e1', 'closed_day', '2026-12-26')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason, requested_day)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-0000000000e2', 'closed_day', '2026-12-27')$$]);
SELECT pg_temp.expect_fail('M17 같은 날의 마감된 날 질문 건 둘', 'handoffs_one_open_day_per_consultation', ARRAY[$$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000e1', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'inbound', 'customer', 'text', 'km-e1', '25일에도 받으실 수 있나요', 'trace-e1')$$, $$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000e2', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'inbound', 'customer', 'text', 'km-e2', '26일에도 받으실 수 있나요', 'trace-e2')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason, requested_day)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-0000000000e1', 'closed_day', '2026-12-26')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason, requested_day)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-0000000000e2', 'closed_day', '2026-12-26')$$]);
SELECT pg_temp.expect_fail('M17 날짜 없는 마감된 날 질문', 'handoffs_day_chk', ARRAY[$$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000e3', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'inbound', 'customer', 'text', 'km-e3', '27일에도 받으실 수 있나요', 'trace-e3')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'c2000000-0000-0000-0000-0000000000e3', 'closed_day')$$]);
SELECT pg_temp.expect_fail('M17 마감된 날이 아닌 질문에 날짜', 'handoffs_day_chk', ARRAY[$$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000e3', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'inbound', 'customer', 'text', 'km-e3', '27일에도 받으실 수 있나요', 'trace-e3')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason, requested_day)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'c2000000-0000-0000-0000-0000000000e3', 'cannot_answer', '2026-12-26')$$]);
SELECT pg_temp.expect_fail('M17 추가 수락 없이 쓴 주문 요청', 'handoffs_day_used_chk', ARRAY[$$
  UPDATE handoffs SET day_used_order_id = 'd0000000-0000-0000-0000-000000000001' WHERE id = 'f6000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('M17 주문 요청 하나가 추가 수락 둘을 씀', 'handoffs_day_used_uq', ARRAY[$$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000e3', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'inbound', 'customer', 'text', 'km-e3', '27일에도 받으실 수 있나요', 'trace-e3')$$, $$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000e4', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'inbound', 'customer', 'text', 'km-e4', '28일에도 받으실 수 있나요', 'trace-e4')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason, requested_day, status, day_decision, day_accept_expires_at, answered_at, day_used_order_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'c2000000-0000-0000-0000-0000000000e3', 'closed_day', '2026-12-26', 'answered', 'accepted', now() + interval '24 hours', now(), 'd0000000-0000-0000-0000-000000000003')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason, requested_day, status, day_decision, day_accept_expires_at, answered_at, day_used_order_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'c2000000-0000-0000-0000-0000000000e4', 'closed_day', '2026-12-27', 'answered', 'accepted', now() + interval '24 hours', now(), 'd0000000-0000-0000-0000-000000000003')$$]);
SELECT pg_temp.expect_fail('M17 마감된 날 질문을 덧붙임', 'handoff_questions_reason_check', ARRAY[$$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000e1', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'inbound', 'customer', 'text', 'km-e1', '25일에도 받으실 수 있나요', 'trace-e1')$$, $$
  INSERT INTO handoff_questions (shop_id, handoff_id, message_id, reason)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'f6000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-0000000000e1', 'closed_day')$$]);
SELECT pg_temp.expect_fail('M17 같은 손님 말을 두 번 덧붙임', 'handoff_questions_message_uq', ARRAY[$$
  INSERT INTO handoff_questions (shop_id, handoff_id, message_id, reason)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'f6000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-000000000004', 'cannot_answer')$$]);
-- 동희님 결정 반영(2026-11-15 14:19 결정 카드 '가게가 한도를 정함', 설계 재검토 RB-25): 결제 기다림 주문 한도와 그 에스컬레이션 건
SELECT pg_temp.expect_fail('RB-25 결제 기다림 주문 한도 11건', 'shops_awaiting_payment_limit_check', ARRAY[$$
  UPDATE shops SET awaiting_payment_limit = 11 WHERE id = 'a2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_ok('RB-25 열린 건이 있어도 한도 건은 따로 열림', ARRAY[$$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000f1', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'inbound', 'customer', 'text', 'km-f1', '하나 더 주문할게요', 'trace-f1')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-0000000000f1', 'order_limit')$$]);
SELECT pg_temp.expect_fail('RB-25 한 상담의 열린 한도 건 둘', 'handoffs_one_open_limit_per_consultation', ARRAY[$$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000f1', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'inbound', 'customer', 'text', 'km-f1', '하나 더 주문할게요', 'trace-f1')$$, $$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000f2', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'inbound', 'customer', 'text', 'km-f2', '하나 더 주문할게요', 'trace-f2')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'c2000000-0000-0000-0000-0000000000f1', 'order_limit')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'c2000000-0000-0000-0000-0000000000f2', 'order_limit')$$]);
SELECT pg_temp.expect_fail('RB-25 한도 건이 아닌 건에 한도 결정', 'handoffs_limit_chk', ARRAY[$$
  UPDATE handoffs SET limit_decision = 'declined' WHERE id = 'f6000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('RB-25 기한 없이 한도를 넘겨 받음', 'handoffs_limit_accept_chk', ARRAY[$$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000f1', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'inbound', 'customer', 'text', 'km-f1', '하나 더 주문할게요', 'trace-f1')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason, status, limit_decision, answered_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'c2000000-0000-0000-0000-0000000000f1', 'order_limit', 'answered', 'accepted', now())$$]);
SELECT pg_temp.expect_fail('RB-25 받지 않은 한도 건을 쓴 주문 요청', 'handoffs_limit_used_chk', ARRAY[$$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000f1', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'inbound', 'customer', 'text', 'km-f1', '하나 더 주문할게요', 'trace-f1')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason, status, limit_decision, answered_at, limit_used_order_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'c2000000-0000-0000-0000-0000000000f1', 'order_limit', 'answered', 'declined', now(), 'd0000000-0000-0000-0000-000000000003')$$]);
SELECT pg_temp.expect_fail('RB-25 주문 요청 하나가 한도 넘겨 받기 둘을 씀', 'handoffs_limit_used_uq', ARRAY[$$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000f1', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'inbound', 'customer', 'text', 'km-f1', '하나 더 주문할게요', 'trace-f1')$$, $$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000f2', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'inbound', 'customer', 'text', 'km-f2', '하나 더 주문할게요', 'trace-f2')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason, status, limit_decision, limit_accept_expires_at, answered_at, limit_used_order_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'c2000000-0000-0000-0000-0000000000f1', 'order_limit', 'answered', 'accepted', now() + interval '24 hours', now(), 'd0000000-0000-0000-0000-000000000003')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason, status, limit_decision, limit_accept_expires_at, answered_at, limit_used_order_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'c2000000-0000-0000-0000-0000000000f2', 'order_limit', 'answered', 'accepted', now() + interval '24 hours', now(), 'd0000000-0000-0000-0000-000000000003')$$]);
SELECT pg_temp.expect_ok('RB-25 한도를 넘겨 받은 건과 그것을 쓴 주문 요청', ARRAY[$$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000f1', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'inbound', 'customer', 'text', 'km-f1', '하나 더 주문할게요', 'trace-f1')$$, $$
  INSERT INTO handoffs (shop_id, consultation_id, source_message_id, reason, status, limit_decision, limit_accept_expires_at, answered_at, limit_used_order_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', 'c2000000-0000-0000-0000-0000000000f1', 'order_limit', 'answered', 'accepted', now() + interval '24 hours', now(), 'd0000000-0000-0000-0000-000000000003')$$]);
SELECT pg_temp.expect_fail('RB-25 한도 건을 덧붙은 질문으로', 'handoff_questions_reason_check', ARRAY[$$
  INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id)
  VALUES ('c2000000-0000-0000-0000-0000000000f1', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'inbound', 'customer', 'text', 'km-f1', '하나 더 주문할게요', 'trace-f1')$$, $$
  INSERT INTO handoff_questions (shop_id, handoff_id, message_id, reason)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'f6000000-0000-0000-0000-000000000001', 'c2000000-0000-0000-0000-0000000000f1', 'order_limit')$$]);
SELECT pg_temp.expect_ok('M17 날짜만 아는 초안', ARRAY[$$
  INSERT INTO order_drafts (shop_id, consultation_id, pickup_day) VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', '2026-12-26')$$]);
SELECT pg_temp.expect_fail('M17 날짜 없이 시각만 있는 초안', 'order_drafts_pickup_time_chk', ARRAY[$$
  INSERT INTO order_drafts (shop_id, consultation_id, pickup_time) VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000002', '15:00')$$]);
SELECT pg_temp.expect_fail('M17 다른 가격표 버전의 더하는 옵션을 초안에', 'order_draft_extras_draft_fk', ARRAY[$$
  UPDATE price_lists SET superseded_at = now() WHERE id = 'b0000000-0000-0000-0000-000000000001'$$, $$
  INSERT INTO price_lists (id, shop_id, version) VALUES ('b0000000-0000-0000-0000-0000000000a2', 'a2000000-0000-0000-0000-000000000001', 2)$$, $$
  INSERT INTO price_options (id, shop_id, price_list_id, option_group, name, amount)
  VALUES ('b1000000-0000-0000-0000-0000000000a1', 'a2000000-0000-0000-0000-000000000001', 'b0000000-0000-0000-0000-0000000000a2', 'extra', '3단', 30000)$$, $$
  INSERT INTO order_draft_extras (shop_id, draft_id, price_list_id, option_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c4000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-0000000000a2', 'b1000000-0000-0000-0000-0000000000a1')$$]);
SELECT pg_temp.expect_fail('M17 크기 옵션을 더하는 옵션으로', 'order_draft_extras_option_fk', ARRAY[$$
  INSERT INTO order_draft_extras (shop_id, draft_id, price_list_id, option_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c4000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000001')$$]);
SELECT pg_temp.expect_fail('M17 같은 더하는 옵션을 초안에 두 번', 'order_draft_extras_pkey', ARRAY[$$
  INSERT INTO order_draft_extras (shop_id, draft_id, price_list_id, option_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c4000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000004')$$]);
SELECT pg_temp.expect_fail('M17 다른 가게의 더하는 옵션을 주문 내용에', 'order_detail_extras_detail_fk', ARRAY[$$
  INSERT INTO price_lists (id, shop_id, version) VALUES ('b0000000-0000-0000-0000-0000000000b2', 'a2000000-0000-0000-0000-000000000002', 9)$$, $$
  INSERT INTO price_options (id, shop_id, price_list_id, option_group, name, amount)
  VALUES ('b1000000-0000-0000-0000-0000000000b1', 'a2000000-0000-0000-0000-000000000002', 'b0000000-0000-0000-0000-0000000000b2', 'extra', '초 세트', 3000)$$, $$
  INSERT INTO order_detail_extras (shop_id, order_detail_id, price_list_id, option_id)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd1000000-0000-0000-0000-000000000003', 'b0000000-0000-0000-0000-0000000000b2', 'b1000000-0000-0000-0000-0000000000b1')$$]);
SELECT pg_temp.expect_fail('M17 다른 손님의 상담으로 주문', 'orders_consultation_fk', ARRAY[$$
  UPDATE orders SET customer_id = 'c0000000-0000-0000-0000-000000000001', lock_version = lock_version + 1 WHERE id = 'd0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('M17 다른 손님의 상담으로 확인 카드', 'confirm_cards_consultation_fk', ARRAY[$$
  UPDATE confirm_cards SET customer_id = 'c0000000-0000-0000-0000-000000000002' WHERE id = 'c7000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('M17 다른 손님의 상담으로 손님 안내', 'notifications_consultation_fk', ARRAY[$$
  UPDATE notifications SET customer_id = 'c0000000-0000-0000-0000-000000000002' WHERE id = 'f9000000-0000-0000-0000-000000000001'$$]);

-- 설계 재검토 H11(주문자 정보 카드)·H12(잠금 번호)·H5(알레르기 정보 따로 동의)·H10(사진 게시 동의 카드)
SELECT pg_temp.expect_fail('H12 잠금 번호 0인 주문', 'orders_lock_version_check', ARRAY[$$
  UPDATE orders SET lock_version = 0 WHERE id = 'd0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('H12 잠금 번호 0인 변경 요청', 'change_requests_lock_version_check', ARRAY[$$
  UPDATE change_requests SET lock_version = 0 WHERE id = 'd2000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-201 초안 없는 알레르기 정보 카드', 'confirm_cards_draft_chk', ARRAY[$$
  INSERT INTO confirm_cards (shop_id, consultation_id, customer_id, card_key, kind, payload, expires_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
          'card-allergy-info-x001', 'allergy_info', '{}', now() + interval '30 minutes')$$]);
SELECT pg_temp.expect_fail('REQ-207 주문 없는 사진 게시 동의 카드', 'confirm_cards_order_chk', ARRAY[$$
  INSERT INTO confirm_cards (shop_id, consultation_id, customer_id, card_key, kind, payload, expires_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
          'card-photo-consent-x001', 'photo_consent', '{}', now() + interval '30 minutes')$$]);
SELECT pg_temp.expect_fail('REQ-200 동의 없이 알레르기 답', 'order_drafts_allergy_answer_chk', ARRAY[$$
  UPDATE order_drafts SET allergy_consent = NULL, allergy_consent_version = NULL, allergy_consent_at = NULL
   WHERE id = 'c4000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('REQ-201 동의 글 버전 없는 동의', 'order_drafts_allergy_consent_chk', ARRAY[$$
  UPDATE order_drafts SET allergy_consent_version = NULL WHERE id = 'c4000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('REQ-201 알레르기 정보 동의의 답이 없는 주문 내용 버전', 'column "allergy_consent"', ARRAY[$$
  UPDATE order_details SET allergy_consent = NULL, allergy_consent_version = NULL WHERE id = 'd1000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-203 동의하지 않은 주문에 알레르기 답', 'order_details_allergy_answer_chk', ARRAY[$$
  UPDATE order_details SET allergy_consent = 'declined' WHERE id = 'd1000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-205 동의 필요 없음에 동의 글 버전', 'order_details_allergy_consent_chk', ARRAY[$$
  UPDATE order_details SET allergy_consent = 'not_required' WHERE id = 'd1000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-175 초안 없는 주문자 정보 카드', 'confirm_cards_draft_chk', ARRAY[$$
  INSERT INTO confirm_cards (shop_id, consultation_id, customer_id, card_key, kind, payload, expires_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
          'card-orderer-info-x001', 'orderer_info', '{}', now() + interval '30 minutes')$$]);
SELECT pg_temp.expect_stale('H12 같은 잠금 번호를 읽은 결제 확인 뒤 손님 취소', ARRAY[
  $$INSERT INTO payments (id, shop_id, order_id, payment_request_id, amount) VALUES ('e1000000-0000-0000-0000-0000000000f6', 'a2000000-0000-0000-0000-000000000001',
    'd0000000-0000-0000-0000-000000000005', 'e0000000-0000-0000-0000-000000000006', 35000)$$,
  $$UPDATE orders SET status = 'awaiting_payment', confirmed_at = NULL, cancelled_at = NULL, cancel_kind = NULL, lock_version = 5
    WHERE id = 'd0000000-0000-0000-0000-000000000005'$$,
  $$UPDATE orders SET status = 'confirmed', confirmed_at = now(), confirmed_payment_id = 'e1000000-0000-0000-0000-0000000000f6', lock_version = lock_version + 1, updated_at = now()
    WHERE id = 'd0000000-0000-0000-0000-000000000005' AND lock_version = 5$$], $$
  UPDATE orders SET status = 'cancelled', cancelled_at = now(), cancel_kind = 'customer', lock_version = lock_version + 1, updated_at = now()
  WHERE id = 'd0000000-0000-0000-0000-000000000005' AND lock_version = 5$$);
SELECT pg_temp.expect_stale('H12 같은 잠금 번호를 읽은 손님 취소 뒤 결제 확인', ARRAY[
  $$INSERT INTO payments (id, shop_id, order_id, payment_request_id, amount) VALUES ('e1000000-0000-0000-0000-0000000000f6', 'a2000000-0000-0000-0000-000000000001',
    'd0000000-0000-0000-0000-000000000005', 'e0000000-0000-0000-0000-000000000006', 35000)$$,
  $$UPDATE orders SET status = 'awaiting_payment', confirmed_at = NULL, cancelled_at = NULL, cancel_kind = NULL, lock_version = 5
    WHERE id = 'd0000000-0000-0000-0000-000000000005'$$,
  $$UPDATE orders SET status = 'cancelled', cancelled_at = now(), cancel_kind = 'customer', lock_version = lock_version + 1, updated_at = now()
    WHERE id = 'd0000000-0000-0000-0000-000000000005' AND lock_version = 5$$], $$
  UPDATE orders SET status = 'confirmed', confirmed_at = now(), confirmed_payment_id = 'e1000000-0000-0000-0000-0000000000f6', lock_version = lock_version + 1, updated_at = now()
  WHERE id = 'd0000000-0000-0000-0000-000000000005' AND lock_version = 5$$);
SELECT pg_temp.expect_stale('H12 같은 잠금 번호를 읽은 변경 수락 뒤 취소로 닫기', ARRAY[
  $$UPDATE change_requests SET status = 'requested', amount_delta = NULL, decided_at = NULL, applied_version = NULL, applied_at = NULL, lock_version = 3
    WHERE id = 'd2000000-0000-0000-0000-000000000001'$$,
  $$UPDATE change_requests SET status = 'awaiting_difference', amount_delta = 5000, decided_at = now(), lock_version = lock_version + 1
    WHERE id = 'd2000000-0000-0000-0000-000000000001' AND lock_version = 3$$], $$
  UPDATE change_requests SET status = 'closed_by_cancel', closed_at = now(), lock_version = lock_version + 1
  WHERE id = 'd2000000-0000-0000-0000-000000000001' AND lock_version = 3$$);

-- 설계 재검토 H3(보관과 지우기, README 6절)
SELECT pg_temp.expect_fail('REQ-190 키를 지운 손님에 지운 시각 없음', 'customers_purged_chk', ARRAY[$$
  UPDATE customers SET kakao_user_key = NULL WHERE id = 'c0000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('REQ-189 닫은 시각 없는 상담 끝남', 'consultations_ended_chk', ARRAY[$$
  UPDATE consultations SET status = 'ended' WHERE id = 'c1000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_fail('SPEC-025 받기 전 주문에 끝난 시각', 'orders_finished_chk', ARRAY[$$
  UPDATE orders SET finished_at = now(), lock_version = lock_version + 1 WHERE id = 'd0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('SPEC-065 끝나지 않은 주문의 개인정보를 지움', 'orders_purged_chk', ARRAY[$$
  UPDATE orders SET personal_data_purged_at = now(), lock_version = lock_version + 1 WHERE id = 'd0000000-0000-0000-0000-000000000003'$$]);
SELECT pg_temp.expect_fail('REQ-188 설명을 둔 채 지운 시각', 'issue_details_purged_chk', ARRAY[$$
  UPDATE issue_details SET content_purged_at = now() WHERE id = 'f1000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-187 끝난 날까지만 두는 보관 기록', 'kept_records_keep_chk', ARRAY[$$
  INSERT INTO kept_records (shop_id, order_id, finished_at, contract_keep_until)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', now(), now())$$]);
SELECT pg_temp.expect_fail('REQ-188 신고 기록 없이 신고를 지운 표시', 'kept_records_issue_purged_chk', ARRAY[$$
  INSERT INTO kept_records (shop_id, order_id, finished_at, contract_keep_until, issue_purged_at)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', now(), now() + interval '5 years', now())$$]);
SELECT pg_temp.expect_fail('SPEC-065 주문 하나에 보관 기록 둘', 'kept_records_order_uq', ARRAY[$$
  INSERT INTO kept_records (shop_id, order_id, finished_at, contract_keep_until)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', now(), now() + interval '5 years')$$, $$
  INSERT INTO kept_records (shop_id, order_id, finished_at, contract_keep_until)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001', now(), now() + interval '5 years')$$]);

-- 접속기록 (공통, SPEC-073·074)
SELECT pg_temp.expect_fail('SPEC-074 사장님과 운영자를 함께 남김', 'access_logs_actor_chk', ARRAY[$$
  INSERT INTO access_logs (shop_id, actor_kind, owner_id, operator_id, action, api_id, request_path, client_ip)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'owner', 'a0000000-0000-0000-0000-000000000001', 'a1000000-0000-0000-0000-000000000001', 'read', 'API-045',
          '/owner/orders/d0000000-0000-0000-0000-000000000001', '203.0.113.10')$$]);
SELECT pg_temp.expect_fail('REQ-195 사유 없이 원래 값 열기', 'access_logs_open_chk', ARRAY[$$
  INSERT INTO access_logs (shop_id, actor_kind, operator_id, action, api_id, request_path, target_kind, target_id, client_ip)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'operator', 'a1000000-0000-0000-0000-000000000001', 'open_original', 'API-077', '/operator/shops/a2000000-0000-0000-0000-000000000001/originals',
          'masked_value', 'c3000000-0000-0000-0000-000000000001', '2001:db8::1')$$]);
SELECT pg_temp.expect_fail('REQ-195 사장님이 원래 값 열기', 'access_logs_open_operator_chk', ARRAY[$$
  INSERT INTO access_logs (shop_id, actor_kind, owner_id, action, api_id, request_path, target_kind, target_id, reason, client_ip)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'owner', 'a0000000-0000-0000-0000-000000000001', 'open_original', 'API-077', '/operator/shops/a2000000-0000-0000-0000-000000000001/originals',
          'masked_value', 'c3000000-0000-0000-0000-000000000001', '손님 연락이 필요함', '203.0.113.10')$$]);
SELECT pg_temp.expect_fail('SPEC-073 보관 기록을 원래 값 열기로', 'access_logs_target_chk', ARRAY[$$
  INSERT INTO access_logs (shop_id, actor_kind, operator_id, action, api_id, request_path, target_kind, target_id, reason, client_ip)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'operator', 'a1000000-0000-0000-0000-000000000001', 'open_original', 'API-077', '/operator/shops/a2000000-0000-0000-0000-000000000001/originals',
          'kept_record', 'ad000000-0000-0000-0000-000000000001', '사장님 요청: 분쟁 기록 확인', '2001:db8::1')$$]);
SELECT pg_temp.expect_fail('REQ-227 상담의 대화 글을 보관 기록 열기로', 'access_logs_target_chk', ARRAY[$$
  INSERT INTO access_logs (shop_id, actor_kind, operator_id, action, api_id, request_path, target_kind, target_id, reason, client_ip)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'operator', 'a1000000-0000-0000-0000-000000000001', 'open_kept', 'API-077', '/operator/shops/a2000000-0000-0000-0000-000000000001/originals',
          'consultation_text', 'c1000000-0000-0000-0000-000000000001', '손님 문의: 알레르기 안내 확인', '2001:db8::1')$$]);
SELECT pg_temp.expect_fail('SPEC-074 요청 주소의 쿼리 문자열을 남김', 'access_logs_request_path_check', ARRAY[$$
  INSERT INTO access_logs (shop_id, actor_kind, owner_id, action, api_id, request_path, client_ip)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'owner', 'a0000000-0000-0000-0000-000000000001', 'read', 'API-044', '/owner/orders?phone=010-9999-8888', '203.0.113.10')$$]);
SELECT pg_temp.expect_fail('REQ-196 1년 전 접속기록을 고침', 'access_logs_guard', ARRAY[$$
  UPDATE access_logs SET client_ip = '192.0.2.1' WHERE id = 'ac000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-196 1년 전 접속기록을 지움', 'access_logs_guard', ARRAY[$$
  DELETE FROM access_logs WHERE id = 'ac000000-0000-0000-0000-000000000001'$$]);
SELECT pg_temp.expect_fail('REQ-196 접속기록을 비움', 'access_logs_guard', ARRAY[$$
  TRUNCATE access_logs$$]);

-- 지울 파일 (공통, SPEC-065, Codex 후속)
SELECT pg_temp.expect_fail('SPEC-065 같은 사진 파일을 지울 파일에 두 번', 'file_deletions_key_uq', ARRAY[$$
  INSERT INTO file_deletions (shop_id, storage_key, source) VALUES
    ('a2000000-0000-0000-0000-000000000001', 'ref/x-1.jpg', 'reference_photo'),
    ('a2000000-0000-0000-0000-000000000001', 'ref/x-1.jpg', 'reference_photo')$$]);
SELECT pg_temp.expect_fail('SPEC-065 실패한 시각 없는 실패 횟수', 'file_deletions_tried_chk', ARRAY[$$
  INSERT INTO file_deletions (shop_id, storage_key, source, attempts)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'ref/x-2.jpg', 'reference_photo', 1)$$]);
SELECT pg_temp.expect_fail('SPEC-065 완성 사진을 지울 파일로', 'file_deletions_source_check', ARRAY[$$
  INSERT INTO file_deletions (shop_id, storage_key, source)
  VALUES ('a2000000-0000-0000-0000-000000000001', 'done/x-3.jpg', 'completion_photo')$$]);

-- 지우기(README 6절)를 now_at 시각에 돌린 것처럼 차례대로 씀: 1 끝나고 30일 지난 주문 → 2 닫히고 30일 지난 상담 →
-- 3 3년 지난 문제 신고 기록 → 4 5년 지난 보관 기록 → 5 손님의 카카오 사용자 키 → 6 2년 지난 접속기록 → 저장소의 사진 파일 →
-- 운영 기록에 건수만. 앱은 주문 하나·상담 하나를 한 트랜잭션으로 하고(여기서는 한 번에 함), 사진 행을 지우는 문장이 그 저장 위치를
-- 같은 트랜잭션에서 지울 파일(file_deletions)로 넣음(5절 E24). 저장소는 이 테스트에 없어 failed_keys에 든 파일만 실패한 것으로 보고,
-- 지운 파일의 행만 지우고 실패한 행은 횟수와 시각을 남겨 다음 날 다시 지움. 30일·3년·5년은 잠정(5-2 질문 7)
CREATE FUNCTION pg_temp.purge_run(now_at timestamptz, failed_keys text[] DEFAULT '{}') RETURNS text
LANGUAGE plpgsql AS $fn$
DECLARE
  due uuid[];
  cons uuid[];
  n_orders int;
  n_cons int;
  n_issues int;
  n_kept int;
  n_customers int;
  n_logs int;
  n_files int;
  n_files_left int;
  n_keys int;
  n_tools int;
BEGIN
  -- 1. 끝나고 30일 지난 주문: 보관 기록으로 나누고(주문자 이름은 마지막 버전에서 옮김) 개인정보를 지움
  SELECT coalesce(array_agg(id), '{}') INTO due FROM orders
   WHERE finished_at <= now_at - interval '30 days' AND personal_data_purged_at IS NULL;
  INSERT INTO kept_records (shop_id, order_id, customer_name, finished_at, contract_keep_until, issue_keep_until, created_at)
  SELECT o.shop_id, o.id,
         (SELECT d.customer_name FROM order_details d WHERE d.order_id = o.id AND d.customer_name IS NOT NULL ORDER BY d.version DESC LIMIT 1),
         o.finished_at, o.finished_at + interval '5 years',
         CASE WHEN EXISTS (SELECT 1 FROM issue_reports r WHERE r.order_id = o.id) THEN o.finished_at + interval '3 years' END,
         now_at
    FROM orders o WHERE o.id = ANY (due);
  UPDATE order_details SET customer_name = NULL, customer_phone = NULL, allergy_answer = NULL, excluded_ingredients = NULL,
         lettering = NULL, design_notes = NULL
   WHERE order_id = ANY (due);
  UPDATE order_drafts SET customer_name = NULL, customer_phone = NULL, allergy_answer = NULL, excluded_ingredients = NULL,
         lettering = NULL, design_notes = NULL, updated_at = now_at
   WHERE id IN (SELECT draft_id FROM orders WHERE id = ANY (due));
  WITH gone AS (DELETE FROM reference_photos WHERE draft_id IN (SELECT draft_id FROM orders WHERE id = ANY (due)) RETURNING shop_id, storage_key)
  INSERT INTO file_deletions (shop_id, storage_key, source, queued_at)
  SELECT shop_id, storage_key, 'reference_photo', now_at FROM gone ON CONFLICT (storage_key) DO NOTHING;
  UPDATE payment_requests SET depositor_name = NULL, version = version + 1 WHERE order_id = ANY (due) AND depositor_name IS NOT NULL;
  UPDATE refunds SET refund_bank_name = NULL, refund_account_enc = NULL, refund_account_last4 = NULL, refund_holder_name = NULL
   WHERE order_id = ANY (due) AND num_nonnulls(refund_bank_name, refund_account_enc, refund_account_last4, refund_holder_name) > 0;
  UPDATE confirm_cards SET payload = '{}'
   WHERE payload <> '{}' AND (order_id = ANY (due) OR draft_id IN (SELECT draft_id FROM orders WHERE id = ANY (due)));
  UPDATE change_requests SET changes = '{}', lock_version = lock_version + 1 WHERE order_id = ANY (due) AND changes <> '{}';
  UPDATE owner_tasks SET detail = NULL
   WHERE detail IS NOT NULL AND (order_id = ANY (due)
      OR change_request_id IN (SELECT id FROM change_requests WHERE order_id = ANY (due))
      OR issue_report_id IN (SELECT id FROM issue_reports WHERE order_id = ANY (due))
      OR payment_request_id IN (SELECT id FROM payment_requests WHERE order_id = ANY (due))
      OR refund_id IN (SELECT id FROM refunds WHERE order_id = ANY (due)));
  DELETE FROM notifications WHERE order_id = ANY (due);
  UPDATE orders SET personal_data_purged_at = now_at, lock_version = lock_version + 1, updated_at = now_at WHERE id = ANY (due);
  n_orders := cardinality(due);

  -- 2. 문의 끊김·상담 끝남 뒤 30일 지난 상담: 열린 에스컬레이션 건이 없고 다룬 주문이 모두 1을 지났으면 내용을 지움
  SELECT coalesce(array_agg(c.id), '{}') INTO cons FROM consultations c
   WHERE ((c.status = 'dropped' AND c.dropped_at <= now_at - interval '30 days')
       OR (c.status = 'ended' AND c.ended_at <= now_at - interval '30 days'))
     AND NOT EXISTS (SELECT 1 FROM handoffs h WHERE h.consultation_id = c.id AND h.status = 'open')
     AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.personal_data_purged_at IS NULL AND (o.consultation_id = c.id
           OR o.id IN (SELECT order_id FROM confirm_cards WHERE consultation_id = c.id)
           OR o.id IN (SELECT order_id FROM issue_details WHERE consultation_id = c.id)
           OR o.id IN (SELECT order_id FROM handoffs WHERE consultation_id = c.id)
           OR o.id IN (SELECT day_used_order_id FROM handoffs WHERE consultation_id = c.id)
           OR o.id IN (SELECT limit_used_order_id FROM handoffs WHERE consultation_id = c.id)
           OR o.id IN (SELECT q.order_id FROM handoff_questions q JOIN handoffs h ON h.id = q.handoff_id WHERE h.consultation_id = c.id)
           OR o.id IN (SELECT order_id FROM notifications WHERE consultation_id = c.id)));
  -- 묶인 사장님 알림(batched_into_id)이 자기 테이블을 참조해도 알림은 지우지 않고 할 일 연결만 비움(RC-03)
  UPDATE owner_alerts SET owner_task_id = NULL
   WHERE owner_task_id IN (SELECT t.id FROM owner_tasks t JOIN handoffs h ON h.id = t.handoff_id WHERE h.consultation_id = ANY (cons));
  DELETE FROM owner_tasks WHERE handoff_id IN (SELECT id FROM handoffs WHERE consultation_id = ANY (cons));
  DELETE FROM handoff_questions WHERE handoff_id IN (SELECT id FROM handoffs WHERE consultation_id = ANY (cons));
  -- 그 건에서 사장님이 남긴 문제 신고는 보관 기록이라 남기고 건과의 연결만 끊음(설계 재검토 M12, 5절 E32)
  UPDATE issue_reports SET handoff_id = NULL WHERE handoff_id IN (SELECT id FROM handoffs WHERE consultation_id = ANY (cons));
  DELETE FROM handoffs WHERE consultation_id = ANY (cons);
  DELETE FROM confirm_cards WHERE draft_id IN (SELECT d.id FROM order_drafts d
    WHERE d.consultation_id = ANY (cons) AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.draft_id = d.id));
  DELETE FROM quotes WHERE draft_id IN (SELECT d.id FROM order_drafts d
    WHERE d.consultation_id = ANY (cons) AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.draft_id = d.id));
  WITH gone AS (DELETE FROM reference_photos WHERE draft_id IN (SELECT id FROM order_drafts WHERE consultation_id = ANY (cons)) RETURNING shop_id, storage_key)
  INSERT INTO file_deletions (shop_id, storage_key, source, queued_at)
  SELECT shop_id, storage_key, 'reference_photo', now_at FROM gone ON CONFLICT (storage_key) DO NOTHING;
  WITH gone AS (DELETE FROM issue_photos WHERE issue_details_id IN (SELECT id FROM issue_details WHERE consultation_id = ANY (cons) AND status <> 'reported')
                RETURNING shop_id, storage_key)
  INSERT INTO file_deletions (shop_id, storage_key, source, queued_at)
  SELECT shop_id, storage_key, 'issue_photo', now_at FROM gone ON CONFLICT (storage_key) DO NOTHING;
  DELETE FROM issue_details WHERE consultation_id = ANY (cons) AND status <> 'reported';
  UPDATE issue_photos SET message_id = NULL WHERE message_id IN (SELECT id FROM messages WHERE consultation_id = ANY (cons));
  DELETE FROM order_draft_extras WHERE draft_id IN (SELECT d.id FROM order_drafts d
    WHERE d.consultation_id = ANY (cons) AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.draft_id = d.id));
  DELETE FROM order_drafts d WHERE d.consultation_id = ANY (cons) AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.draft_id = d.id);
  DELETE FROM masked_values WHERE consultation_id = ANY (cons);
  DELETE FROM notifications WHERE consultation_id = ANY (cons);
  DELETE FROM ai_tool_calls WHERE consultation_id = ANY (cons);
  DELETE FROM messages WHERE consultation_id = ANY (cons);
  UPDATE consultations SET status = 'deleted', deleted_at = now_at, turn_trace_id = NULL, turn_started_at = NULL WHERE id = ANY (cons);
  n_cons := cardinality(cons);

  -- 3. 끝나고 3년 지난 문제 신고 기록: 신고 설명과 신고 사진(신고·보상 행은 남음)
  SELECT coalesce(array_agg(order_id), '{}') INTO due FROM kept_records
   WHERE issue_keep_until <= now_at AND issue_purged_at IS NULL;
  WITH gone AS (DELETE FROM issue_photos WHERE issue_details_id IN (SELECT id FROM issue_details WHERE order_id = ANY (due) AND status = 'reported')
                RETURNING shop_id, storage_key)
  INSERT INTO file_deletions (shop_id, storage_key, source, queued_at)
  SELECT shop_id, storage_key, 'issue_photo', now_at FROM gone ON CONFLICT (storage_key) DO NOTHING;
  UPDATE issue_details SET description = NULL, content_purged_at = now_at, updated_at = now_at
   WHERE order_id = ANY (due) AND status = 'reported';
  UPDATE issue_reports SET no_compensation_reason = NULL, other_compensation_note = NULL, notes_purged_at = now_at
   WHERE order_id = ANY (due) AND notes_purged_at IS NULL;  -- 보상 없음 사유와 그 밖의 보상의 한 일(설계 재검토 M12)
  UPDATE kept_records SET issue_purged_at = now_at WHERE order_id = ANY (due);
  n_issues := cardinality(due);

  -- 4. 끝나고 5년 지난 보관 기록: 주문자 이름과 함께 지움. 주문·결제·환불 행은 개인정보 없이 남음
  DELETE FROM kept_records WHERE contract_keep_until <= now_at;
  GET DIAGNOSTICS n_kept = ROW_COUNT;

  -- 5. 상담이 모두 지워지고 주문이 모두 보관 기록이 된 손님의 카카오 사용자 키
  UPDATE customers u SET kakao_user_key = NULL, purged_at = now_at
   WHERE u.kakao_user_key IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM consultations c WHERE c.customer_id = u.id AND c.status <> 'deleted')
     AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_id = u.id AND o.personal_data_purged_at IS NULL);
  GET DIAGNOSTICS n_customers = ROW_COUNT;

  -- 6. 2년 지난 접속기록(REQ-196). 접속기록을 지키는 트리거(access_logs_guard)는 지금 시각(now())으로 2년을 보므로
  --    now_at이 지금보다 뒤여도 지금 시각으로 셈(앱의 지우기는 늘 지금 시각에 돎)
  DELETE FROM access_logs WHERE accessed_at <= least(now_at, now()) - interval '2 years';
  GET DIAGNOSTICS n_logs = ROW_COUNT;

  -- 7. 하루 지난 화면 요청 키(06 DEC-04): 같은 키를 다시 보내는 것은 하루 안에만 받음
  DELETE FROM request_keys WHERE created_at <= now_at - interval '24 hours';
  GET DIAGNOSTICS n_keys = ROW_COUNT;

  -- 8. 30일 지난 AI 도구 호출 기록(AI-1의 30일 보관, README 5절 E11): 상담이 열려 있거나 다룬 주문이 끝나지 않아 2가 지나간 상담의 것도 지움.
  --    닫힌 상담의 기록은 2에서 상담과 함께 지움. AI 호출 기록(ai_calls, 비용)은 남김(설계 재검토 M8, RC-15)
  DELETE FROM ai_tool_calls WHERE called_at <= now_at - interval '30 days';
  GET DIAGNOSTICS n_tools = ROW_COUNT;

  -- 저장소의 사진 파일: 이번과 지난번에 남은 지울 파일을 저장소에서 지우고(이미 없는 파일은 지운 것으로 봄) 지운 파일의 행만 지움.
  -- 저장소가 실패한 파일은 행이 남고 실패 횟수와 시각을 남겨 다음 날 다시 지움(5절 E24)
  DELETE FROM file_deletions WHERE storage_key <> ALL (failed_keys);
  GET DIAGNOSTICS n_files = ROW_COUNT;
  UPDATE file_deletions SET attempts = attempts + 1, last_tried_at = now_at WHERE storage_key = ANY (failed_keys);
  SELECT count(*) INTO n_files_left FROM file_deletions;

  INSERT INTO ops_events (kind, count, detail, created_at)
  VALUES ('purge_run', n_orders + n_cons + n_issues + n_kept + n_customers + n_logs + n_keys + n_tools,
          jsonb_build_object('orders', n_orders, 'consultations', n_cons, 'issues', n_issues, 'kept_ended', n_kept, 'customers', n_customers,
                             'access_logs', n_logs, 'files', n_files, 'files_left', n_files_left, 'request_keys', n_keys,
                             'ai_tool_calls', n_tools),
          now_at);
  RETURN format('orders %s, consultations %s, issues %s, kept_ended %s, customers %s, access_logs %s',
                n_orders, n_cons, n_issues, n_kept, n_customers, n_logs);
END
$fn$;

-- 끝나 30일 뒤 지울 주문 넷(d0..01·02·04·05)에 남은 개인정보: 주문 내용·초안의 이름·연락처·알레르기·빼야 할 재료·문구·디자인 설명,
-- 참고 사진, 입금자 이름, 환불 계좌, 카드·변경 요청 내용, 손님 안내 글, 할 일의 글감
CREATE FUNCTION pg_temp.order_personal_left() RETURNS bigint
LANGUAGE sql AS $fn$
  WITH o AS (SELECT id, draft_id FROM orders WHERE id IN ('d0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000002',
                                                         'd0000000-0000-0000-0000-000000000004', 'd0000000-0000-0000-0000-000000000005'))
  SELECT (SELECT count(*) FROM order_details WHERE order_id IN (SELECT id FROM o)
            AND num_nonnulls(customer_name, customer_phone, allergy_answer, excluded_ingredients, lettering, design_notes) > 0)
       + (SELECT count(*) FROM order_drafts WHERE id IN (SELECT draft_id FROM o)
            AND num_nonnulls(customer_name, customer_phone, allergy_answer, excluded_ingredients, lettering, design_notes) > 0)
       + (SELECT count(*) FROM reference_photos WHERE draft_id IN (SELECT draft_id FROM o))
       + (SELECT count(*) FROM payment_requests WHERE order_id IN (SELECT id FROM o) AND depositor_name IS NOT NULL)
       + (SELECT count(*) FROM refunds WHERE order_id IN (SELECT id FROM o)
            AND num_nonnulls(refund_bank_name, refund_account_enc, refund_account_last4, refund_holder_name) > 0)
       + (SELECT count(*) FROM confirm_cards WHERE (order_id IN (SELECT id FROM o) OR draft_id IN (SELECT draft_id FROM o)) AND payload <> '{}')
       + (SELECT count(*) FROM change_requests WHERE order_id IN (SELECT id FROM o) AND changes <> '{}')
       + (SELECT count(*) FROM notifications WHERE order_id IN (SELECT id FROM o))
       + (SELECT count(*) FROM owner_tasks WHERE order_id IN (SELECT id FROM o) AND detail IS NOT NULL)
$fn$;

-- 30일 뒤 지울 상담 둘(손님 1의 상담 끝남 c1..01, 손님 3의 문의 끊김 c1..03)에 남은 내용: 대화, 마스킹 원본 값, 에스컬레이션 건과
-- 그 할 일·덧붙은 질문, 주문이 되지 않은 초안과 그 더하는 옵션·견적·카드, 참고 사진, 신고되지 않은 신고 내용, 대화에 묶인 신고 사진, 손님 안내,
-- AI 도구 호출 기록
CREATE FUNCTION pg_temp.consult_content_left() RETURNS bigint
LANGUAGE sql AS $fn$
  WITH c AS (SELECT unnest(ARRAY['c1000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003']::uuid[]) AS id),
       u AS (SELECT d.id FROM order_drafts d WHERE d.consultation_id IN (SELECT id FROM c) AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.draft_id = d.id))
  SELECT (SELECT count(*) FROM messages WHERE consultation_id IN (SELECT id FROM c))
       + (SELECT count(*) FROM masked_values WHERE consultation_id IN (SELECT id FROM c))
       + (SELECT count(*) FROM handoffs WHERE consultation_id IN (SELECT id FROM c))
       + (SELECT count(*) FROM owner_tasks WHERE handoff_id IN (SELECT id FROM handoffs WHERE consultation_id IN (SELECT id FROM c)))
       + (SELECT count(*) FROM handoff_questions WHERE handoff_id IN (SELECT id FROM handoffs WHERE consultation_id IN (SELECT id FROM c)))
       + (SELECT count(*) FROM u)
       + (SELECT count(*) FROM order_draft_extras WHERE draft_id IN (SELECT id FROM u))
       + (SELECT count(*) FROM quotes WHERE draft_id IN (SELECT id FROM u))
       + (SELECT count(*) FROM confirm_cards WHERE draft_id IN (SELECT id FROM u))
       + (SELECT count(*) FROM reference_photos WHERE draft_id IN (SELECT id FROM order_drafts WHERE consultation_id IN (SELECT id FROM c)))
       + (SELECT count(*) FROM issue_details WHERE consultation_id IN (SELECT id FROM c) AND status <> 'reported')
       + (SELECT count(*) FROM issue_photos WHERE message_id IN (SELECT id FROM messages WHERE consultation_id IN (SELECT id FROM c))
            OR issue_details_id IN (SELECT id FROM issue_details WHERE consultation_id IN (SELECT id FROM c) AND status <> 'reported'))
       + (SELECT count(*) FROM notifications WHERE consultation_id IN (SELECT id FROM c))
       + (SELECT count(*) FROM ai_tool_calls WHERE consultation_id IN (SELECT id FROM c))
$fn$;

-- 지우기가 건드리지 않아야 할 계약·결제 기록과 남겨 두는 행의 수
CREATE FUNCTION pg_temp.kept_counts() RETURNS text
LANGUAGE sql AS $fn$
  SELECT concat_ws('/', (SELECT count(*) FROM orders), (SELECT count(*) FROM order_details), (SELECT count(*) FROM payment_requests),
         (SELECT count(*) FROM payments), (SELECT count(*) FROM refunds), (SELECT count(*) FROM change_requests),
         (SELECT count(*) FROM issue_reports), (SELECT count(*) FROM slot_holds), (SELECT count(*) FROM productions),
         (SELECT count(*) FROM ledger_rows), (SELECT count(*) FROM ledger_writes), (SELECT count(*) FROM reviews),
         (SELECT count(*) FROM photo_consents), (SELECT count(*) FROM owner_alerts), (SELECT count(*) FROM ai_calls),
         (SELECT count(*) FROM customers), (SELECT count(*) FROM order_detail_extras))
$fn$;

-- 지우기가 건드리는 테이블의 모든 행과 값(운영 기록은 빼고)
CREATE FUNCTION pg_temp.purge_fingerprint() RETURNS text
LANGUAGE sql AS $fn$
  SELECT md5(string_agg(r, E'\n' ORDER BY r)) FROM (
              SELECT 'customers ' || t::text AS r FROM customers t
    UNION ALL SELECT 'consultations ' || t::text FROM consultations t
    UNION ALL SELECT 'messages ' || t::text FROM messages t
    UNION ALL SELECT 'masked_values ' || t::text FROM masked_values t
    UNION ALL SELECT 'order_drafts ' || t::text FROM order_drafts t
    UNION ALL SELECT 'order_draft_extras ' || t::text FROM order_draft_extras t
    UNION ALL SELECT 'reference_photos ' || t::text FROM reference_photos t
    UNION ALL SELECT 'quotes ' || t::text FROM quotes t
    UNION ALL SELECT 'orders ' || t::text FROM orders t
    UNION ALL SELECT 'confirm_cards ' || t::text FROM confirm_cards t
    UNION ALL SELECT 'change_requests ' || t::text FROM change_requests t
    UNION ALL SELECT 'order_details ' || t::text FROM order_details t
    UNION ALL SELECT 'order_detail_extras ' || t::text FROM order_detail_extras t
    UNION ALL SELECT 'handoffs ' || t::text FROM handoffs t
    UNION ALL SELECT 'handoff_questions ' || t::text FROM handoff_questions t
    UNION ALL SELECT 'issue_details ' || t::text FROM issue_details t
    UNION ALL SELECT 'issue_photos ' || t::text FROM issue_photos t
    UNION ALL SELECT 'issue_reports ' || t::text FROM issue_reports t
    UNION ALL SELECT 'payment_requests ' || t::text FROM payment_requests t
    UNION ALL SELECT 'payments ' || t::text FROM payments t
    UNION ALL SELECT 'refunds ' || t::text FROM refunds t
    UNION ALL SELECT 'owner_tasks ' || t::text FROM owner_tasks t
    UNION ALL SELECT 'owner_alerts ' || t::text FROM owner_alerts t
    UNION ALL SELECT 'notifications ' || t::text FROM notifications t
    UNION ALL SELECT 'ai_tool_calls ' || t::text FROM ai_tool_calls t
    UNION ALL SELECT 'kept_records ' || t::text FROM kept_records t
    UNION ALL SELECT 'access_logs ' || t::text FROM access_logs t
    UNION ALL SELECT 'file_deletions ' || t::text FROM file_deletions t
    UNION ALL SELECT 'request_keys ' || t::text FROM request_keys t) s
$fn$;

-- 지우기를 돌려 볼 데이터. 손님 1의 상담은 다룬 주문(주문 1·재제작 2·주문 4)이 모두 끝나 상담 끝남, 손님 2의 상담은 주문 3이
-- 끝나지 않아(보내지 않은 환불) 그대로, 손님 3의 상담은 주문 없이 문의 끊김. 사장님 알림 하나(f8..08)는 에스컬레이션 할 일의 알림(f8..07)에 묶임
UPDATE productions SET production_started_at = now(), completed_at = now(), handed_over_at = now(), handover_kind = 'pickup'
 WHERE id = 'f0000000-0000-0000-0000-000000000002';
UPDATE orders SET lock_version = lock_version + 1, status = 'received' WHERE id = 'd0000000-0000-0000-0000-000000000002';
UPDATE slot_holds SET status = 'done', done_at = now() WHERE id = 'e3000000-0000-0000-0000-000000000002';
UPDATE handoffs SET status = 'answered', answer_text = '드셔도 괜찮아요', answered_at = now() WHERE id = 'f6000000-0000-0000-0000-000000000001';
UPDATE owner_tasks SET wait_status = 'answered', closed_at = now() WHERE id = 'f7000000-0000-0000-0000-000000000002';
UPDATE payment_requests SET depositor_name = '이손님', version = version + 1 WHERE id = 'e0000000-0000-0000-0000-000000000001';
UPDATE owner_tasks SET detail = '{"depositor":"이손님"}' WHERE id = 'f7000000-0000-0000-0000-000000000001';
INSERT INTO owner_alerts (id, shop_id, owner_task_id, kind, event_key, status, attempts, sent_at, kakao_task_id, requested_at) VALUES
  ('f8000000-0000-0000-0000-000000000007', 'a2000000-0000-0000-0000-000000000001', 'f7000000-0000-0000-0000-000000000002', 'new_task',
   'alert:task:f7..02', 'sent', 1, now(), 'task-alert-7', now());
INSERT INTO owner_alerts (id, shop_id, owner_task_id, kind, event_key, status, batched_into_id) VALUES
  ('f8000000-0000-0000-0000-000000000008', 'a2000000-0000-0000-0000-000000000001', 'f7000000-0000-0000-0000-000000000001', 'new_task',
   'alert:batch:f7..01', 'batched', 'f8000000-0000-0000-0000-000000000007');
UPDATE orders SET finished_at = now(), lock_version = lock_version + 1
 WHERE id IN ('d0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000002',
              'd0000000-0000-0000-0000-000000000004', 'd0000000-0000-0000-0000-000000000005');
UPDATE consultations SET status = 'ended', ended_at = now() WHERE id = 'c1000000-0000-0000-0000-000000000001';
INSERT INTO customers (id, shop_id, kakao_channel_id, kakao_user_key, channel_friend, friend_checked_at) VALUES
  ('c0000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'a3000000-0000-0000-0000-000000000001', 'user-key-3', false, now());
INSERT INTO consultations (id, shop_id, customer_id, status, ai_disclosed_at, ai_disclosed_policy_version, last_customer_message_at, dropped_at) VALUES
  ('c1000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000003', 'dropped', now(), 1, now(), now());
INSERT INTO messages (id, shop_id, consultation_id, direction, author, kind, kakao_message_id, body_masked, trace_id, delivery, sent_at) VALUES
  ('c2000000-0000-0000-0000-000000000005', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003', 'inbound', 'customer', 'photo', 'km-5', NULL, 'trace-5', NULL, NULL),
  ('c2000000-0000-0000-0000-000000000006', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003', 'inbound', 'customer', 'photo', 'km-6', NULL, 'trace-6', NULL, NULL),
  ('c2000000-0000-0000-0000-000000000007', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003', 'inbound', 'customer', 'text', 'km-7', '연락처는 [전화번호1]이에요', 'trace-7', NULL, NULL);
INSERT INTO masked_values (id, shop_id, consultation_id, kind, placeholder, original_enc, value_hmac, last4) VALUES
  ('c3000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003', 'phone', '[전화번호1]', 'v1:TESTnonce000000000000ciphertext0015tag16', encode(sha256('hmac-test-6'::bytea), 'hex'), '4444');
INSERT INTO order_drafts (id, shop_id, consultation_id, status, revision, price_list_id, pickup_day, pickup_time, size_option_id, flavor_option_id,
                          lettering, customer_name, customer_phone, order_kind) VALUES
  ('c4000000-0000-0000-0000-000000000006', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003', 'active', 1,
   'b0000000-0000-0000-0000-000000000001', '2026-12-26', '15:00', 'b1000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000002',
   '축하해', '박손님', '010-5555-4444', 'custom');
INSERT INTO order_draft_extras (shop_id, draft_id, price_list_id, option_id) VALUES ('a2000000-0000-0000-0000-000000000001', 'c4000000-0000-0000-0000-000000000006', 'b0000000-0000-0000-0000-000000000001', 'b1000000-0000-0000-0000-000000000004');
INSERT INTO reference_photos (id, shop_id, draft_id, message_id, position, storage_key, content_type, byte_size) VALUES
  ('c5000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'c4000000-0000-0000-0000-000000000006',
   'c2000000-0000-0000-0000-000000000005', 1, 'ref/3-1.jpg', 'image/jpeg', 1500000);
INSERT INTO quotes (id, shop_id, draft_id, draft_revision, price_list_id, operating_rules_id, order_kind, display_kind, amount, amount_max, basis, valid_until) VALUES
  ('c6000000-0000-0000-0000-000000000004', 'a2000000-0000-0000-0000-000000000001', 'c4000000-0000-0000-0000-000000000006', 1,
   'b0000000-0000-0000-0000-000000000001', 'b4000000-0000-0000-0000-000000000001', 'custom', 'range', 35000, 50000, '{"lines":["1호","사진 디자인"]}', now() + interval '72 hours');
INSERT INTO confirm_cards (id, shop_id, consultation_id, customer_id, card_key, kind, draft_id, draft_revision, payload, expires_at) VALUES
  ('c7000000-0000-0000-0000-000000000017', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003', 'c0000000-0000-0000-0000-000000000003',
   'card-orderer-info-0003', 'orderer_info', 'c4000000-0000-0000-0000-000000000006', 1, '{"fields":["customer_name","customer_phone"]}', now() + interval '30 minutes');
INSERT INTO issue_details (id, shop_id, consultation_id, description, status) VALUES
  ('f1000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003', '다른 가게 케이크였어요', 'abandoned');
INSERT INTO issue_photos (id, shop_id, issue_details_id, message_id, position, storage_key, content_type, byte_size) VALUES
  ('f1100000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'f1000000-0000-0000-0000-000000000003',
   'c2000000-0000-0000-0000-000000000006', 1, 'issue/3-1.jpg', 'image/jpeg', 900000);
INSERT INTO notifications (id, shop_id, customer_id, consultation_id, kind, event_key, template_key, body, status) VALUES
  ('f9000000-0000-0000-0000-000000000007', 'a2000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000003',
   'c1000000-0000-0000-0000-000000000003', 'owner_reply', 'notice:c1..03:owner_reply', 'owner_reply_v1', '사장님 답이 왔어요: 사진 디자인은 3일 전까지 주문해 주세요.', 'deferred');
INSERT INTO ai_calls (id, shop_id, consultation_id, trace_id, attempt, provider, model, prompt_version, sent_at, result, error_kind) VALUES
  ('fd000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003', 'trace-7', 1,
   'provider-x', 'model-x', 'consult-v1', now(), 'failure', 'model_error');
INSERT INTO ai_tool_calls (id, shop_id, ai_call_id, consultation_id, tool_name, target_id, args_masked, result, duration_ms) VALUES
  ('fe000000-0000-0000-0000-000000000002', 'a2000000-0000-0000-0000-000000000001', 'fd000000-0000-0000-0000-000000000002',
   'c1000000-0000-0000-0000-000000000003', 'quote', 'c4000000-0000-0000-0000-000000000006', '{"size":"1호","photo":true}', 'ok', 40);
-- 손님 3은 주문 1을 선물로 받은 사람(설계 재검토 M12, RB-15): 그 말은 다른 사용자의 에스컬레이션 건이 되고, 사장님이 그 건에서 주문 1의 문제 신고로
-- 남겨 상함·변질에 보상 없음(사유)으로 닫고 답함. 손님 3의 상담을 지울 때 그 건은 지우고 신고는 연결만 끊김(5절 E32)
INSERT INTO handoffs (id, shop_id, consultation_id, source_message_id, order_id, reason, status, answer_text, answered_at) VALUES
  ('f6000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003',
   'c2000000-0000-0000-0000-000000000007', 'd0000000-0000-0000-0000-000000000001', 'other_user', 'answered', '확인했어요. 주문하신 분께 연락드릴게요', now());
INSERT INTO issue_details (id, shop_id, consultation_id, order_id, description, status) VALUES
  ('f1000000-0000-0000-0000-000000000004', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003',
   'd0000000-0000-0000-0000-000000000001', '선물로 받은 케이크에서 상한 냄새가 났어요', 'reported');
INSERT INTO issue_reports (id, shop_id, order_id, issue_details_id, late, reported_by, handoff_id, status, problem_kind, compensation,
                           no_compensation_reason, decided_at, closed_at) VALUES
  ('f2000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000001',
   'f1000000-0000-0000-0000-000000000004', true, 'owner_from_handoff', 'f6000000-0000-0000-0000-000000000003', 'closed', 'spoiled', 'none',
   '냉장 보관 안내를 했는데 하루 밖에 두셨어요', now(), now());
SET CONSTRAINTS ALL IMMEDIATE;
SET CONSTRAINTS ALL DEFERRED;

-- 끝난 원래 주문 1과 재제작 주문 2: 원래 주문이 끝난 채 재제작 주문만 다시 열지 못하고, 둘을 함께 다시 열면 들어감(설계 재검토 M13의 Codex 자동 검토 의견)
SELECT pg_temp.expect_fail('M13 원래 주문이 끝난 채 재제작 주문만 다시 엶', 'orders_remake_finish', ARRAY[$$
  UPDATE orders SET finished_at = NULL, lock_version = lock_version + 1 WHERE id = 'd0000000-0000-0000-0000-000000000002'$$]);
SELECT pg_temp.expect_ok('M13 원래 주문과 재제작 주문을 함께 다시 엶', ARRAY[$$
  UPDATE orders SET finished_at = NULL, lock_version = lock_version + 1
   WHERE id IN ('d0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000002')$$]);

SELECT pg_temp.expect_left('REQ-189 상담 끝남 뒤 같은 손님의 새 상담', $$
  WITH c AS (INSERT INTO consultations (id, shop_id, customer_id, status, ai_disclosed_at, ai_disclosed_policy_version, last_customer_message_at)
             VALUES ('c1000000-0000-0000-0000-000000000004', 'a2000000-0000-0000-0000-000000000001', 'c0000000-0000-0000-0000-000000000001',
                     'open', now(), 1, now())
             RETURNING status)
  SELECT status FROM c$$, 'open');
-- 열린 새 상담(c1..04)의 AI 도구 호출 기록 둘: 지금 남긴 것은 31일 뒤 지우기에, 2일 뒤 남긴 것은 32일 뒤 지우기에 30일이 지남(README 6절 8)
INSERT INTO ai_calls (id, shop_id, consultation_id, trace_id, attempt, provider, model, prompt_version, sent_at, result, error_kind) VALUES
  ('fd000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000004', 'trace-g1', 1,
   'provider-x', 'model-x', 'consult-v1', now(), 'failure', 'model_error');
INSERT INTO ai_tool_calls (id, shop_id, ai_call_id, consultation_id, tool_name, target_id, args_masked, result, duration_ms, called_at) VALUES
  ('fe000000-0000-0000-0000-000000000003', 'a2000000-0000-0000-0000-000000000001', 'fd000000-0000-0000-0000-000000000003',
   'c1000000-0000-0000-0000-000000000004', 'check_day', NULL, '{"date":"2026-12-24"}', 'ok', 20, now()),
  ('fe000000-0000-0000-0000-000000000004', 'a2000000-0000-0000-0000-000000000001', 'fd000000-0000-0000-0000-000000000003',
   'c1000000-0000-0000-0000-000000000004', 'quote', NULL, '{"size":"2호"}', 'ok', 30, now() + interval '2 days');
CREATE TEMP TABLE purge_before AS SELECT pg_temp.kept_counts() AS counts;
SELECT pg_temp.expect_left('SPEC-065 지우기 전 끝난 주문의 개인정보', $$SELECT pg_temp.order_personal_left()::text$$, '21');
SELECT pg_temp.expect_left('SPEC-065 지우기 전 지울 상담의 내용', $$SELECT pg_temp.consult_content_left()::text$$, '26');
SELECT pg_temp.expect_left('SPEC-065 첫 지우기(31일 뒤, 저장소가 참고 사진 파일 하나에 실패)',
  $$SELECT pg_temp.purge_run(now() + interval '31 days', ARRAY['ref/3-1.jpg'])$$,
  'orders 4, consultations 2, issues 0, kept_ended 0, customers 1, access_logs 1');
SELECT pg_temp.expect_left('E32 상담을 지우면 에스컬레이션 건은 지우고 그 건에서 남긴 신고는 연결만 끊김', $$
  SELECT (SELECT count(*) FROM handoffs WHERE id = 'f6000000-0000-0000-0000-000000000003') || '/' ||
         (SELECT coalesce(handoff_id::text, '-') || ' ' || reported_by || ' ' || (no_compensation_reason IS NOT NULL)::text
            FROM issue_reports WHERE id = 'f2000000-0000-0000-0000-000000000003')$$, '0/- owner_from_handoff true');
SELECT pg_temp.expect_left('SPEC-065 저장소가 실패한 사진 파일은 지울 파일로 남음', $$
  SELECT (SELECT count(*) FROM reference_photos WHERE storage_key = 'ref/3-1.jpg') || '/' ||
         (SELECT string_agg(storage_key || ' ' || source || ' ' || attempts || ' ' || (last_tried_at = queued_at)::text, ',' ORDER BY storage_key)
            FROM file_deletions) || '/' ||
         (SELECT (detail ->> 'files') || ' ' || (detail ->> 'files_left') FROM ops_events WHERE kind = 'purge_run' AND detail ? 'files')$$,
  '0/ref/3-1.jpg reference_photo 1 true/1 1');
SELECT pg_temp.expect_left('DEC-04 하루 지난 요청 키는 지우기가 지움', $$
  SELECT count(*) || '/' || (SELECT detail ->> 'request_keys' FROM ops_events WHERE kind = 'purge_run' AND created_at = now() + interval '31 days')
    FROM request_keys$$, '0/1');
SELECT pg_temp.expect_left('AI-1 열린 상담이어도 30일 지난 도구 호출 기록은 지움(README 6절 8)', $$
  SELECT (SELECT string_agg(right(id::text, 1), ',' ORDER BY id) FROM ai_tool_calls) || '/' ||
         (SELECT detail ->> 'ai_tool_calls' FROM ops_events WHERE kind = 'purge_run' AND created_at = now() + interval '31 days') || '/' ||
         (SELECT count(*) FROM ai_calls WHERE consultation_id = 'c1000000-0000-0000-0000-000000000004') || '/' ||
         (SELECT status FROM consultations WHERE id = 'c1000000-0000-0000-0000-000000000004')$$, '4/1/1/open');
SELECT pg_temp.expect_left('REQ-196 2년 지난 접속기록만 지움', $$
  SELECT count(*) || '/' || string_agg(right(id::text, 1), ',' ORDER BY id) FROM access_logs$$, '3/1,2,4');
SELECT pg_temp.expect_left('REQ-185 끝나고 30일 지난 주문의 개인정보 0건', $$SELECT pg_temp.order_personal_left()::text$$, '0');
SELECT pg_temp.expect_left('REQ-185 주문자 이름은 보관 기록으로', $$
  SELECT count(*) || '/' || string_agg(customer_name, ',' ORDER BY customer_name) || '/' || count(issue_keep_until) FROM kept_records$$,
  '4/이손님,이손님,최손님/1');
SELECT pg_temp.expect_left('REQ-187 계약·결제 기록은 그대로', $$SELECT (pg_temp.kept_counts() = (SELECT counts FROM purge_before))::text$$, 'true');
SELECT pg_temp.expect_left('REQ-201 지운 뒤에도 알레르기 정보 동의 기록은 남음', $$
  SELECT count(*) FILTER (WHERE allergy_answer IS NULL) || '/' || string_agg(DISTINCT allergy_consent, ',' ORDER BY allergy_consent) || '/' ||
         count(allergy_consent_version) || '/' || count(allergy_consent_at)
    FROM order_details WHERE order_id IN ('d0000000-0000-0000-0000-000000000001', 'd0000000-0000-0000-0000-000000000002',
                                          'd0000000-0000-0000-0000-000000000004', 'd0000000-0000-0000-0000-000000000005')$$,
  '4/agreed,declined/4/4');
SELECT pg_temp.expect_left('REQ-185 끝나지 않은 주문은 지우지 않음', $$
  SELECT (SELECT count(customer_phone) FROM order_details WHERE order_id = 'd0000000-0000-0000-0000-000000000003') || '/' ||
         (SELECT count(*) FROM reference_photos WHERE draft_id = 'c4000000-0000-0000-0000-000000000002') || '/' ||
         (SELECT status FROM consultations WHERE id = 'c1000000-0000-0000-0000-000000000002') || '/' ||
         (SELECT count(*) FROM kept_records WHERE order_id = 'd0000000-0000-0000-0000-000000000003')$$, '3/1/ordered/0');
SELECT pg_temp.expect_left('REQ-186 상담 끝남·문의 끊김 30일 뒤 상담의 내용 0건', $$
  SELECT pg_temp.consult_content_left() || '/' ||
         (SELECT string_agg(status, ',' ORDER BY id) FROM consultations
           WHERE id IN ('c1000000-0000-0000-0000-000000000001', 'c1000000-0000-0000-0000-000000000003'))$$, '0/deleted,deleted');
SELECT pg_temp.expect_left('H3 묶인 사장님 알림은 남고 할 일 연결만 비움(RC-03)', $$
  SELECT (SELECT count(*) FROM owner_alerts WHERE id IN ('f8000000-0000-0000-0000-000000000007', 'f8000000-0000-0000-0000-000000000008')) || '/' ||
         (SELECT count(*) FROM owner_alerts WHERE id = 'f8000000-0000-0000-0000-000000000007' AND owner_task_id IS NULL) || '/' ||
         (SELECT status FROM owner_alerts WHERE id = 'f8000000-0000-0000-0000-000000000008') || '/' ||
         (SELECT count(*) FROM owner_tasks WHERE id = 'f7000000-0000-0000-0000-000000000002')$$, '2/1/batched/0');
SELECT pg_temp.expect_left('REQ-187 신고한 설명과 사진은 남음', $$
  SELECT (SELECT description FROM issue_details WHERE id = 'f1000000-0000-0000-0000-000000000001') || '/' ||
         (SELECT count(*) FROM issue_photos WHERE issue_details_id = 'f1000000-0000-0000-0000-000000000001' AND message_id IS NULL) || '/' ||
         (SELECT count(*) FROM issue_details WHERE id = 'f1000000-0000-0000-0000-000000000003')$$, '케이크 옆면이 무너졌어요/1/0');
SELECT pg_temp.expect_left('REQ-190 상담이 모두 지워지고 주문이 없는 손님의 키', $$
  SELECT string_agg(coalesce(kakao_user_key, '-'), ',' ORDER BY id) || '/' || count(purged_at) FROM customers$$, 'user-key-1,user-key-2,-/1');
SELECT pg_temp.expect_left('SPEC-065 다음 날 지우기', $$SELECT pg_temp.purge_run(now() + interval '32 days')$$,
  'orders 0, consultations 0, issues 0, kept_ended 0, customers 0, access_logs 0');
SELECT pg_temp.expect_left('SPEC-065 다음 날 지우기가 남은 사진 파일을 지움', $$
  SELECT (SELECT count(*) FROM file_deletions) || '/' ||
         (SELECT (detail ->> 'files') || ' ' || (detail ->> 'files_left') FROM ops_events
           WHERE kind = 'purge_run' AND created_at = now() + interval '32 days')$$, '0/1 0');
SELECT pg_temp.expect_left('AI-1 다음 날 30일이 된 도구 호출 기록을 지움', $$
  SELECT (SELECT count(*) FROM ai_tool_calls) || '/' ||
         (SELECT detail ->> 'ai_tool_calls' FROM ops_events WHERE kind = 'purge_run' AND created_at = now() + interval '32 days')$$, '0/1');
CREATE TEMP TABLE purge_after_first AS SELECT pg_temp.purge_fingerprint() AS fp;
SELECT pg_temp.expect_left('SPEC-065 같은 날 두 번째 지우기', $$SELECT pg_temp.purge_run(now() + interval '32 days')$$,
  'orders 0, consultations 0, issues 0, kept_ended 0, customers 0, access_logs 0');
SELECT pg_temp.expect_left('SPEC-065 두 번 돌아도 남은 행과 값이 같음', $$
  SELECT (pg_temp.purge_fingerprint() = (SELECT fp FROM purge_after_first))::text$$, 'true');
SELECT pg_temp.expect_left('REQ-188 3년 지난 문제 신고 기록', $$SELECT pg_temp.purge_run(now() + interval '3 years 1 day')$$,
  'orders 0, consultations 0, issues 1, kept_ended 0, customers 0, access_logs 0');
SELECT pg_temp.expect_left('REQ-188 신고 설명과 사진은 지우고 신고와 보상은 남음', $$
  SELECT coalesce((SELECT description FROM issue_details WHERE id = 'f1000000-0000-0000-0000-000000000001'), '-') || '/' ||
         (SELECT count(*) FROM issue_photos WHERE issue_details_id = 'f1000000-0000-0000-0000-000000000001') || '/' ||
         (SELECT compensation FROM issue_reports WHERE id = 'f2000000-0000-0000-0000-000000000001') || '/' ||
         ((SELECT content_purged_at FROM issue_details WHERE id = 'f1000000-0000-0000-0000-000000000001') IS NOT NULL
          AND (SELECT issue_purged_at FROM kept_records WHERE order_id = 'd0000000-0000-0000-0000-000000000001') IS NOT NULL)::text$$,
  '-/0/remake/true');
SELECT pg_temp.expect_left('M12 3년 지난 신고의 보상 없음 사유도 비우고 문제 종류와 보상은 남음', $$
  SELECT (SELECT coalesce(no_compensation_reason, '-') || '/' || (notes_purged_at IS NOT NULL)::text || '/' || reported_by || '/' ||
                 problem_kind || '/' || compensation FROM issue_reports WHERE id = 'f2000000-0000-0000-0000-000000000003') || '/' ||
         coalesce((SELECT description FROM issue_details WHERE id = 'f1000000-0000-0000-0000-000000000004'), '-')$$,
  '-/true/owner_from_handoff/spoiled/none/-');
SELECT pg_temp.expect_left('SPEC-065 3년 지난 신고 사진의 파일도 지움', $$
  SELECT (SELECT count(*) FROM file_deletions) || '/' ||
         (SELECT (detail ->> 'files') || ' ' || (detail ->> 'files_left') FROM ops_events
           WHERE kind = 'purge_run' AND created_at = now() + interval '3 years 1 day')$$, '0/1 0');
SELECT pg_temp.expect_left('REQ-188 5년 지난 보관 기록', $$SELECT pg_temp.purge_run(now() + interval '5 years 1 day')$$,
  'orders 0, consultations 0, issues 0, kept_ended 4, customers 0, access_logs 0');
SELECT pg_temp.expect_left('REQ-188 이름은 지우고 주문·결제 행은 개인정보 없이 남음', $$
  SELECT (SELECT count(*) FROM kept_records) || '/' ||
         (SELECT count(*) FROM orders WHERE personal_data_purged_at IS NOT NULL) || '/' ||
         (SELECT count(*) FROM payments WHERE order_id IN (SELECT id FROM orders WHERE personal_data_purged_at IS NOT NULL)) || '/' ||
         pg_temp.order_personal_left()$$, '0/4/3/0');
SELECT pg_temp.expect_left('SPEC-065 운영 기록에는 건수만', $$
  SELECT count(*) || '/' || sum((detail ->> 'kept_ended')::int) || '/' ||
         count(*) FILTER (WHERE (SELECT bool_and(jsonb_typeof(value) = 'number') FROM jsonb_each(detail)))
    FROM ops_events WHERE kind = 'purge_run' AND detail ? 'kept_ended'$$, '5/4/5');
SET CONSTRAINTS ALL IMMEDIATE;  -- 지운 뒤에도 주문 행과 현재 버전 행이 맞는지 여기서 봄
SET CONSTRAINTS ALL DEFERRED;

-- TASK-020: 사장님 세션은 마지막 사용부터 30일이고 쿠키의 해시만 남김.
INSERT INTO owners (id, kakao_account_id) VALUES ('00000000-0000-4000-8000-000000000061', 9999900000061);
INSERT INTO owner_sessions (id, owner_id, token_hash, created_at, last_seen_at, expires_at)
VALUES ('00000000-0000-4000-8000-000000000062', '00000000-0000-4000-8000-000000000061', repeat('a',64), '2026-11-21T00:00:00Z', '2026-11-21T00:00:00Z', '2026-12-21T00:00:00Z');
SELECT pg_temp.expect_ok('사장님 세션 30일 연장', ARRAY[$$UPDATE owner_sessions SET last_seen_at = '2026-11-22T00:00:00Z', expires_at = '2026-12-22T00:00:00Z' WHERE id = '00000000-0000-4000-8000-000000000062'$$]);
SELECT pg_temp.expect_fail('사장님 세션 30일 초과', 'owner_sessions_sliding_chk', ARRAY[$$UPDATE owner_sessions SET expires_at = '2027-01-01T00:00:00Z' WHERE id = '00000000-0000-4000-8000-000000000062'$$]);
SELECT pg_temp.expect_fail('사장님 세션 과거 사용', 'owner_sessions_seen_chk', ARRAY[$$UPDATE owner_sessions SET last_seen_at = '2026-11-20T00:00:00Z', expires_at = '2026-12-20T00:00:00Z' WHERE id = '00000000-0000-4000-8000-000000000062'$$]);
SELECT pg_temp.expect_fail('사장님 쿠키 평문 거절', 'owner_sessions_token_hash_check', ARRAY[$$UPDATE owner_sessions SET token_hash = 'synthetic-cookie-value' WHERE id = '00000000-0000-4000-8000-000000000062'$$]);
SELECT pg_temp.expect_fail('사장님 로그인 전 종료 거절', 'owner_sessions_ended_chk', ARRAY[$$UPDATE owner_sessions SET ended_at = '2026-11-20T00:00:00Z' WHERE id = '00000000-0000-4000-8000-000000000062'$$]);

-- TASK-040/A25: 새 계좌 INSERT만 보류를 되돌리고 일반 승인은 바꾸지 않는다.
INSERT INTO operators (id,email,display_name) VALUES ('00000000-0000-4000-8000-000000000064','payment-review@example.com','합성 운영자');
INSERT INTO shops (id,owner_id,name,contact_phone,contact_email,business_address,business_name,representative_name,business_reg_no,mail_order_exemption,food_license_no,food_business_type,license_photo_key,entrustment_terms_version,entrustment_consented_at,license_status,license_hold_reason,license_reviewed_by,license_reviewed_at)
VALUES ('00000000-0000-4000-8000-000000000063','00000000-0000-4000-8000-000000000061','합성 계좌 가게','010-0000-0000','payment@example.com','서울 합성로1','합성 제과','합성 사장','1234567890','합성 면제','2026-0001','bakery','license/synthetic.jpg','test-v1',now(),'on_hold','합성 보류','00000000-0000-4000-8000-000000000064',now());
INSERT INTO payment_accounts (shop_id,bank_name,account_number_enc,account_last4,holder_name)
VALUES ('00000000-0000-4000-8000-000000000063','합성 은행','v1:TESTnonce000000000000ciphertext0001tag16','1234','합성 사장');
SELECT pg_temp.expect_left('A25 새 계좌는 보류를 확인 기다림으로 되돌리고 사유와 검토를 비움', $$
  SELECT license_status || '/' || coalesce(license_hold_reason,'-') || '/' || coalesce(license_reviewed_by::text,'-') || '/' || coalesce(license_reviewed_at::text,'-')
  FROM shops WHERE id='00000000-0000-4000-8000-000000000063'$$,'pending/-/-/-');
UPDATE shops SET license_status='verified',license_reviewed_by='00000000-0000-4000-8000-000000000064',license_reviewed_at=now() WHERE id='00000000-0000-4000-8000-000000000063';
UPDATE payment_accounts SET retired_at=now() WHERE shop_id='00000000-0000-4000-8000-000000000063';
INSERT INTO payment_accounts (shop_id,bank_name,account_number_enc,account_last4,holder_name)
VALUES ('00000000-0000-4000-8000-000000000063','합성 은행','v1:TESTnonce000000000000ciphertext0001tag16','5678','합성 사장');
SELECT pg_temp.expect_left('A25 새 계좌가 이미 확인된 영업 신고를 바꾸지 않음', $$SELECT license_status FROM shops WHERE id='00000000-0000-4000-8000-000000000063'$$,'verified');
UPDATE shops SET license_status='on_hold',license_hold_reason='합성 보류' WHERE id='00000000-0000-4000-8000-000000000063';
SELECT pg_temp.expect_fail('A25 중복 현재 계좌는 여전히 금지', 'payment_accounts_one_current', ARRAY[$$
  INSERT INTO payment_accounts (shop_id,bank_name,account_number_enc,account_last4,holder_name)
  VALUES ('00000000-0000-4000-8000-000000000063','합성 은행','v1:TESTnonce000000000000ciphertext0001tag16','9012','합성 사장')$$]);
SELECT pg_temp.expect_left('A25 실패한 계좌 INSERT는 보류를 되돌리지 않음', $$SELECT license_status FROM shops WHERE id='00000000-0000-4000-8000-000000000063'$$,'on_hold');
SELECT pg_temp.expect_left('A25 보류 해제 함수는 고정 검색 경로와 공개 실행 금지', $$
  SELECT prosecdef::text || '/' || (proconfig=ARRAY['search_path=pg_catalog'])::text || '/' ||
    (NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))::text
  FROM pg_proc WHERE oid='payment_account_license_pending()'::regprocedure$$,'true/true/true');

-- TASK-042/A36: 지난 다른 가게 선점의 해제와 선택 순번.
INSERT INTO owners (id,kakao_account_id) VALUES ('0e420000-0000-4000-8000-000000000001',900000004201),('0e420000-0000-4000-8000-000000000002',900000004202);
INSERT INTO shops (id,owner_id,name,contact_phone,contact_email,business_address,business_name,representative_name,business_reg_no,mail_order_exemption,food_license_no,food_business_type,license_photo_key,entrustment_terms_version,entrustment_consented_at)
VALUES ('0e420000-0000-4000-8000-000000000011','0e420000-0000-4000-8000-000000000001','합성 채널A','010-0000-0000','claim-a@example.com','서울 합성로1','합성 제과A','합성 사장A','1234567890','합성 면제','2026-0001','bakery','license/synthetic-a.jpg','test-v1',now()),
('0e420000-0000-4000-8000-000000000012','0e420000-0000-4000-8000-000000000002','합성 채널B','010-0000-0000','claim-b@example.com','서울 합성로2','합성 제과B','합성 사장B','1234567891','합성 면제','2026-0002','bakery','license/synthetic-b.jpg','test-v1',now());
INSERT INTO kakao_channels (id,shop_id,bot_id,claim_expires_at,created_at) VALUES ('0e420000-0000-4000-8000-000000000021','0e420000-0000-4000-8000-000000000011','042000000000000000000001',now()+interval '30 minutes',now());
SELECT pg_temp.expect_left('A36 30분 전 다른 가게 선점 거절', $$SELECT claim_kakao_bot('0e420000-0000-4000-8000-000000000012','042000000000000000000001',now()+interval '29 minutes')::text$$,'false');
SELECT pg_temp.expect_left('A36 30분 경계의 지난 선점 해제', $$SELECT claim_kakao_bot('0e420000-0000-4000-8000-000000000012','042000000000000000000001',now()+interval '30 minutes')::text$$,'true');
SELECT pg_temp.expect_left('A36 풀린 연결은 실패와 빈 선점 시각', $$SELECT status || '/' || coalesce(claim_expires_at::text,'-') FROM kakao_channels WHERE id='0e420000-0000-4000-8000-000000000021'$$,'failed/-');
INSERT INTO kakao_channels (id,shop_id,bot_id,claim_expires_at,created_at) VALUES ('0e420000-0000-4000-8000-000000000022','0e420000-0000-4000-8000-000000000012','042000000000000000000001',now()+interval '60 minutes',now());
SELECT pg_temp.expect_fail('A36 저장 실패는 다른 가게 선점 해제도 되돌림','kakao_channels_shop_id_fkey',ARRAY[$$SELECT claim_kakao_bot('0e420000-0000-4000-8000-000000000011','042000000000000000000001',now()+interval '60 minutes')$$,$$INSERT INTO kakao_channels (shop_id,bot_id,claim_expires_at) VALUES ('0e420000-0000-4000-8000-000000000099','042000000000000000000001',now()+interval '90 minutes')$$]);
SELECT pg_temp.expect_left('A36 실패 뒤 다른 가게의 선점 보존', $$SELECT status FROM kakao_channels WHERE id='0e420000-0000-4000-8000-000000000022'$$,'pending');
INSERT INTO kakao_channels (id,shop_id,bot_id,claim_expires_at,created_at) VALUES ('0e420000-0000-4000-8000-000000000023','0e420000-0000-4000-8000-000000000011','042000000000000000000002',now()+interval '30 minutes',now());
SELECT pg_temp.expect_left('A36 같은 생성 시각의 최신 설정', $$SELECT id::text FROM kakao_channels WHERE shop_id='0e420000-0000-4000-8000-000000000011' AND status<>'retired' ORDER BY configuration_order DESC LIMIT 1$$,'0e420000-0000-4000-8000-000000000023');
UPDATE kakao_channels SET configuration_order=DEFAULT WHERE id='0e420000-0000-4000-8000-000000000021';
SELECT pg_temp.expect_left('A36 옛 연결을 다시 고르면 그 연결의 순번이 최신', $$SELECT id::text FROM kakao_channels WHERE shop_id='0e420000-0000-4000-8000-000000000011' AND status<>'retired' ORDER BY configuration_order DESC LIMIT 1$$,'0e420000-0000-4000-8000-000000000021');
SELECT pg_temp.expect_left('A36 선점 함수의 고정 검색 경로와 공개 실행 금지', $$SELECT prosecdef::text || '/' || (proconfig=ARRAY['search_path=pg_catalog'])::text || '/' || (NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))::text FROM pg_proc WHERE oid='claim_kakao_bot(uuid,text,timestamptz)'::regprocedure$$,'true/true/true');

-- TASK-034/SPEC-003: 운영자 전용 확인 함수의 세션/현재 상태와 동시 저장 범위.
INSERT INTO owners (id,kakao_account_id) VALUES ('0e340000-0000-4000-8000-000000000001',340000000000000001);
INSERT INTO operators (id,email,display_name,auth_user_id,mfa_factor_id,mfa_enrolled_at)
VALUES ('0e340000-0000-4000-8000-000000000002','license-review@example.com','합성 검토자','0e340000-0000-4000-8000-000000000005','0e340000-0000-4000-8000-000000000006',now());
INSERT INTO shops (id,owner_id,name,contact_phone,contact_email,business_address,business_name,representative_name,business_reg_no,mail_order_exemption,food_license_no,food_business_type,license_photo_key,entrustment_terms_version,entrustment_consented_at)
VALUES ('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000001','합성 영업 신고 가게','010-0000-0000','license@example.com','서울 합성로1','합성 제과','합성 사장','1234567890','합성 면제','2026-0001','bakery','license/synthetic.jpg','test-v1',now());
INSERT INTO operator_sessions (id,operator_id,token_hash,created_at,expires_at)
VALUES ('0e340000-0000-4000-8000-000000000004','0e340000-0000-4000-8000-000000000002',repeat('b',64),now(),now()+interval '12 hours');
CREATE FUNCTION pg_temp.license_review_state(target uuid) RETURNS text LANGUAGE sql AS $state$
SELECT concat(s.id,':',s.xmin::text,':',coalesce((SELECT concat(p.id,':',p.xmin::text) FROM public.payment_accounts p WHERE p.shop_id=s.id AND p.retired_at IS NULL),'-'),':',coalesce((SELECT concat(i.id,':',i.xmin::text) FROM public.shop_identity_changes i WHERE i.shop_id=s.id AND i.status='pending'),'-'))
FROM public.shops s WHERE s.id=target
$state$;
SELECT pg_temp.expect_left('영업 신고 전용 함수의 고정 검색 경로와 공개 실행 금지', $$SELECT prosecdef::text || '/' || (proconfig=ARRAY['search_path=pg_catalog'])::text || '/' || (NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))::text FROM pg_proc WHERE oid='review_shop_license(uuid,uuid,text,timestamptz,text,text,text)'::regprocedure$$,'true/true/true');
SELECT pg_temp.expect_left('영업 신고 세션 지문이 틀리면 인증 거절', $$SELECT review_shop_license('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000002',repeat('a',64),now(),pg_temp.license_review_state('0e340000-0000-4000-8000-000000000003'),'verified',NULL)$$,'unauthenticated');
SELECT pg_temp.expect_left('영업 신고 현재 상태가 다르면 거절', $$SELECT review_shop_license('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000002',repeat('b',64),now(),'stale','verified',NULL)$$,'version_conflict');
SELECT pg_temp.expect_left('영업 신고 계좌 없이는 확인됨 거절', $$SELECT review_shop_license('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000002',repeat('b',64),now(),pg_temp.license_review_state('0e340000-0000-4000-8000-000000000003'),'verified',NULL)$$,'payment_account_missing');
SELECT pg_temp.expect_left('영업 신고 계좌 없이 보류는 허용', $$SELECT review_shop_license('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000002',repeat('b',64),now(),pg_temp.license_review_state('0e340000-0000-4000-8000-000000000003'),'on_hold','합성 계좌를 기다려요')$$,'done');
INSERT INTO payment_accounts (id,shop_id,bank_name,account_number_enc,account_last4,holder_name)
VALUES ('0e340000-0000-4000-8000-000000000007','0e340000-0000-4000-8000-000000000003','합성 은행','v1:'||repeat('A',39),'1234','합성 사장');
SELECT pg_temp.expect_left('영업 신고와 지금 계좌 함께 확인', $$SELECT review_shop_license('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000002',repeat('b',64),now(),pg_temp.license_review_state('0e340000-0000-4000-8000-000000000003'),'verified',NULL)$$,'done');
SELECT pg_temp.expect_left('영업 신고와 계좌의 확인자와 시각이 같음', $$SELECT (s.license_status='verified')::text || '/' || (s.license_reviewed_by=p.holder_checked_by AND s.license_reviewed_by='0e340000-0000-4000-8000-000000000002')::text || '/' || (s.license_reviewed_at=p.holder_checked_at AND s.license_reviewed_at=now())::text FROM shops s JOIN payment_accounts p ON p.shop_id=s.id AND p.retired_at IS NULL WHERE s.id='0e340000-0000-4000-8000-000000000003'$$,'true/true/true');
SELECT pg_temp.expect_left('영업 신고 다시 확인은 그대로', $$SELECT review_shop_license('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000002',repeat('b',64),now(),pg_temp.license_review_state('0e340000-0000-4000-8000-000000000003'),'verified',NULL)$$,'unchanged');
SELECT pg_temp.expect_left('영업 신고 확인됨을 보류로 바꾸지 않음', $$SELECT review_shop_license('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000002',repeat('b',64),now(),pg_temp.license_review_state('0e340000-0000-4000-8000-000000000003'),'on_hold','합성 보류')$$,'invalid_state');
UPDATE shops SET license_status='pending',license_reviewed_by=NULL,license_reviewed_at=NULL WHERE id='0e340000-0000-4000-8000-000000000003';
UPDATE payment_accounts SET holder_checked_by=NULL,holder_checked_at=NULL WHERE id='0e340000-0000-4000-8000-000000000007';
INSERT INTO shop_identity_changes (id,shop_id,business_name,representative_name,business_reg_no,prev_business_name,prev_representative_name,prev_business_reg_no,evidence_photo_key)
VALUES ('0e340000-0000-4000-8000-000000000008','0e340000-0000-4000-8000-000000000003','합성 새 상호','합성 사장','1234567890','합성 제과','합성 사장','1234567890','license/synthetic.jpg');
SELECT pg_temp.expect_left('영업 신고 대기 중인 신원 변경의 확인됨 거절', $$SELECT review_shop_license('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000002',repeat('b',64),now(),pg_temp.license_review_state('0e340000-0000-4000-8000-000000000003'),'verified',NULL)$$,'identity_change_pending');
UPDATE shop_identity_changes SET status='on_hold',hold_reason='합성 보류',reviewed_by='0e340000-0000-4000-8000-000000000002',reviewed_at=now() WHERE id='0e340000-0000-4000-8000-000000000008';
SELECT pg_temp.expect_fail('영업 신고 다음 문장 실패는 판정과 계좌 확인도 되돌림','payment_accounts_bank_name_check',ARRAY[$$SELECT review_shop_license('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000002',repeat('b',64),now()+interval '1 minute',pg_temp.license_review_state('0e340000-0000-4000-8000-000000000003'),'verified',NULL)$$,$$INSERT INTO payment_accounts (shop_id,bank_name,account_number_enc,account_last4,holder_name) VALUES ('0e340000-0000-4000-8000-000000000003','','v1:'||repeat('A',39),'1234','합성 사장')$$]);
SELECT pg_temp.expect_left('영업 신고 실패 뒤 상태와 계좌 확인은 그대로', $$SELECT s.license_status || '/' || (s.license_reviewed_at IS NULL AND s.license_reviewed_by IS NULL)::text || '/' || (p.holder_checked_at IS NULL AND p.holder_checked_by IS NULL)::text FROM shops s JOIN payment_accounts p ON p.shop_id=s.id AND p.retired_at IS NULL WHERE s.id='0e340000-0000-4000-8000-000000000003'$$,'pending/true/true');
-- TASK-034 리뷰 보완: 내부 정리 권한/공백/같은 보류와 계좌 재제출.
CREATE FUNCTION pg_temp.reject_blank_license_reason(reason text) RETURNS boolean LANGUAGE plpgsql AS $blank_reason$
BEGIN
  PERFORM review_shop_license('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000002',repeat('b',64),now(),pg_temp.license_review_state('0e340000-0000-4000-8000-000000000003'),'on_hold',reason);
  RETURN false;
EXCEPTION WHEN invalid_parameter_value THEN RETURN true;
END
$blank_reason$;
SELECT pg_temp.expect_left('보류 공백 이유는 DB에서도 거절', $$SELECT bool_and(pg_temp.reject_blank_license_reason(reason))::text FROM unnest(ARRAY[' ',E'\t\n',U&'\00A0',U&'\3000',U&'\FEFF']) AS reason$$,'true');
SELECT pg_temp.expect_left('보류 정리 내부 함수의 고정 검색 경로와 공개 실행 금지', $$SELECT (NOT prosecdef)::text || '/' || (proconfig=ARRAY['search_path=pg_catalog'])::text || '/' || (NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))::text FROM pg_proc WHERE oid='close_license_on_hold_tasks(uuid,timestamptz)'::regprocedure$$,'true/true/true');
SELECT pg_temp.expect_left('보류 새 이유의 판정', $$SELECT review_shop_license('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000002',repeat('b',64),now(),pg_temp.license_review_state('0e340000-0000-4000-8000-000000000003'),'on_hold','첫 합성 이유')$$,'done');
INSERT INTO owner_tasks (id,shop_id,kind,event_key,detail,opened_at) VALUES ('0e340000-0000-4000-8000-000000000010','0e340000-0000-4000-8000-000000000003','license_on_hold','task:license_on_hold:0e340000-0000-4000-8000-000000000003','{"reason":"첫 합성 이유"}',now());
INSERT INTO owner_alerts (shop_id,owner_task_id,kind,event_key,next_attempt_at) VALUES ('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000010','license_on_hold','alert:license_on_hold:0e340000-0000-4000-8000-000000000010',now());
SELECT pg_temp.expect_left('같은 보류 이유의 새 판정은 그대로', $$SELECT review_shop_license('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000002',repeat('b',64),now(),pg_temp.license_review_state('0e340000-0000-4000-8000-000000000003'),'on_hold','첫 합성 이유')$$,'unchanged');
SELECT pg_temp.expect_left('다른 보류 이유의 판정', $$SELECT review_shop_license('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000002',repeat('b',64),now(),pg_temp.license_review_state('0e340000-0000-4000-8000-000000000003'),'on_hold','새 합성 이유')$$,'done');
SELECT pg_temp.expect_left('새 보류는 옛 할 일과 pending 예약을 닫음', $$SELECT (t.closed_at=now())::text || '/' || (a.next_attempt_at IS NULL)::text FROM owner_tasks t JOIN owner_alerts a ON a.shop_id=t.shop_id AND a.owner_task_id=t.id WHERE t.id='0e340000-0000-4000-8000-000000000010'$$,'true/true');
INSERT INTO owner_tasks (id,shop_id,kind,event_key,detail,opened_at) VALUES ('0e340000-0000-4000-8000-000000000011','0e340000-0000-4000-8000-000000000003','license_on_hold','task:license_on_hold_again:0e340000-0000-4000-8000-000000000003','{"reason":"새 합성 이유"}',now());
INSERT INTO owner_alerts (shop_id,owner_task_id,kind,event_key,next_attempt_at) VALUES ('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000011','license_on_hold','alert:license_on_hold:0e340000-0000-4000-8000-000000000011',now());
UPDATE payment_accounts SET retired_at=now() WHERE shop_id='0e340000-0000-4000-8000-000000000003' AND retired_at IS NULL;
INSERT INTO payment_accounts (shop_id,bank_name,account_number_enc,account_last4,holder_name) VALUES ('0e340000-0000-4000-8000-000000000003','합성 새 은행','v1:'||repeat('A',39),'5678','합성 사장');
SELECT pg_temp.expect_left('계좌 재제출은 보류/할 일/예약을 함께 처리', $$SELECT s.license_status || '/' || (t.closed_at=now())::text || '/' || (a.next_attempt_at IS NULL)::text FROM shops s JOIN owner_tasks t ON t.shop_id=s.id JOIN owner_alerts a ON a.shop_id=t.shop_id AND a.owner_task_id=t.id WHERE t.id='0e340000-0000-4000-8000-000000000011'$$,'pending/true/true');

UPDATE operators SET disabled_at=now() WHERE id='0e340000-0000-4000-8000-000000000002';
SELECT pg_temp.expect_left('영업 신고 직전에 막힌 운영자 거절', $$SELECT review_shop_license('0e340000-0000-4000-8000-000000000003','0e340000-0000-4000-8000-000000000002',repeat('b',64),now(),pg_temp.license_review_state('0e340000-0000-4000-8000-000000000003'),'verified',NULL)$$,'unauthenticated');

-- TASK-036: 전용 신원 판정의 세션/이전 값/현재 계좌와 끝난 판정 보호.
INSERT INTO owners(id,kakao_account_id) VALUES ('0e360000-0000-4000-8000-000000000001','936000001');
INSERT INTO operators(id,email,display_name,auth_user_id,mfa_factor_id,mfa_enrolled_at)
VALUES ('0e360000-0000-4000-8000-000000000002','identity-review@example.com','합성 신원 확인자','0e360000-0000-4000-8000-000000000003','0e360000-0000-4000-8000-000000000004',now()),
('0e360000-0000-4000-8000-000000000012','identity-review2@example.com','다른 합성 확인자','0e360000-0000-4000-8000-000000000013','0e360000-0000-4000-8000-000000000014',now());
INSERT INTO operator_sessions(operator_id,token_hash,created_at,expires_at) VALUES
('0e360000-0000-4000-8000-000000000002',repeat('c',64),now(),now()+interval '12 hours'),
('0e360000-0000-4000-8000-000000000012',repeat('d',64),now(),now()+interval '12 hours');
INSERT INTO shops(id,owner_id,name,contact_phone,contact_email,business_address,business_name,representative_name,business_reg_no,mail_order_exemption,food_license_no,food_business_type,license_photo_key,entrustment_terms_version,entrustment_consented_at)
VALUES ('0e360000-0000-4000-8000-000000000005','0e360000-0000-4000-8000-000000000001','합성 신원 가게','010-0000-0000','identity@example.com','서울 합성로1','이전 합성 상호','이전 합성 대표','1234567891','합성 면제','2026-0001','bakery','license/synthetic.jpg','test-v1',now());
INSERT INTO shop_identity_changes(id,shop_id,business_name,representative_name,business_reg_no,prev_business_name,prev_representative_name,prev_business_reg_no,evidence_photo_key)
VALUES ('0e360000-0000-4000-8000-000000000006','0e360000-0000-4000-8000-000000000005','새 합성 상호','새 합성 대표','1234567891','이전 합성 상호','이전 합성 대표','1234567891','license/new-synthetic.jpg');
CREATE FUNCTION pg_temp.identity_review_call(target uuid, decision text, reason text) RETURNS text LANGUAGE sql AS $identity_call$
SELECT review_shop_identity(i.shop_id,i.id,'0e360000-0000-4000-8000-000000000002',repeat('c',64),now(),i.xmin::text,p.id,p.xmin::text,$2,$3)
FROM shop_identity_changes i LEFT JOIN payment_accounts p ON p.shop_id=i.shop_id AND p.retired_at IS NULL WHERE i.id=$1
$identity_call$;
SELECT pg_temp.expect_left('사업자 전용 판정의 고정 검색 경로와 공개 실행 금지',$$SELECT prosecdef::text || '/' || (proconfig=ARRAY['search_path=pg_catalog'])::text || '/' || (NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))::text FROM pg_proc WHERE oid='review_shop_identity(uuid,uuid,uuid,text,timestamptz,text,uuid,text,text,text)'::regprocedure$$,'true/true/true');
SELECT pg_temp.expect_left('사업자 판정의 잘못된 세션 지문은 거절',$$SELECT review_shop_identity('0e360000-0000-4000-8000-000000000005','0e360000-0000-4000-8000-000000000006','0e360000-0000-4000-8000-000000000002',repeat('x',64),now(),'stale',NULL,NULL,'applied',NULL)$$,'unauthenticated');
SELECT pg_temp.expect_left('사업자 판정의 오래된 요청 버전은 거절',$$SELECT review_shop_identity('0e360000-0000-4000-8000-000000000005','0e360000-0000-4000-8000-000000000006','0e360000-0000-4000-8000-000000000002',repeat('c',64),now(),'stale',NULL,NULL,'applied',NULL)$$,'version_conflict');
UPDATE shops SET business_name='따로 바뀐 현재 상호' WHERE id='0e360000-0000-4000-8000-000000000005';
SELECT pg_temp.expect_left('사업자 판정은 요청 때 신원과 현재 값이 달라지면 거절',$$SELECT pg_temp.identity_review_call('0e360000-0000-4000-8000-000000000006','applied',NULL)$$,'version_conflict');
UPDATE shops SET business_name='이전 합성 상호' WHERE id='0e360000-0000-4000-8000-000000000005';
SELECT pg_temp.expect_fail('사업자 반영 뒤 오류는 신원과 요청을 함께 되돌림','shops_name_check',ARRAY[$$SELECT pg_temp.identity_review_call('0e360000-0000-4000-8000-000000000006','applied',NULL)$$,$$UPDATE shops SET name='' WHERE id='0e360000-0000-4000-8000-000000000005'$$]);
SELECT pg_temp.expect_left('사업자 실패 뒤 신원과 요청은 그대로',$$SELECT s.business_name || '/' || i.status FROM shops s JOIN shop_identity_changes i ON i.shop_id=s.id WHERE i.id='0e360000-0000-4000-8000-000000000006'$$,'이전 합성 상호/pending');
SELECT pg_temp.expect_left('사업자 계좌 없이 신원 반영은 허용',$$SELECT pg_temp.identity_review_call('0e360000-0000-4000-8000-000000000006','applied',NULL)$$,'done');
SELECT pg_temp.expect_left('사업자 신원 세 값과 판정자 시각을 함께 남김',$$SELECT ((s.business_name,s.representative_name,s.business_reg_no)=(i.business_name,i.representative_name,i.business_reg_no))::text || '/' || i.status || '/' || (i.reviewed_by='0e360000-0000-4000-8000-000000000002' AND i.reviewed_at=now())::text FROM shops s JOIN shop_identity_changes i ON i.shop_id=s.id WHERE i.id='0e360000-0000-4000-8000-000000000006'$$,'true/applied/true');
SELECT pg_temp.expect_left('같은 운영자의 끝난 사업자 판정은 그대로',$$SELECT pg_temp.identity_review_call('0e360000-0000-4000-8000-000000000006','applied',NULL)$$,'unchanged');
SELECT pg_temp.expect_left('다른 운영자는 끝난 사업자 판정을 바꾸지 못함',$$SELECT review_shop_identity('0e360000-0000-4000-8000-000000000005','0e360000-0000-4000-8000-000000000006','0e360000-0000-4000-8000-000000000012',repeat('d',64),now(),'stale',NULL,NULL,'on_hold','다른 판정')$$,'already_decided');
INSERT INTO shop_identity_changes(id,shop_id,business_name,representative_name,business_reg_no,prev_business_name,prev_representative_name,prev_business_reg_no,evidence_photo_key)
VALUES ('0e360000-0000-4000-8000-000000000007','0e360000-0000-4000-8000-000000000005','세 번째 합성 상호','새 합성 대표','1234567891','새 합성 상호','새 합성 대표','1234567891','license/third-synthetic.jpg');
CREATE FUNCTION pg_temp.reject_blank_identity_reason(reason text) RETURNS boolean LANGUAGE plpgsql AS $blank_identity$
BEGIN
  PERFORM pg_temp.identity_review_call('0e360000-0000-4000-8000-000000000007','on_hold',reason);
  RETURN false;
EXCEPTION WHEN invalid_parameter_value THEN RETURN true;
END
$blank_identity$;
SELECT pg_temp.expect_left('사업자 보류의 빈 이유는 전용 함수도 거절',$$SELECT bool_and(pg_temp.reject_blank_identity_reason(reason))::text FROM unnest(ARRAY[' ',E'\t\n',U&'\00A0',U&'\3000',U&'\FEFF']) AS reason$$,'true');
SELECT pg_temp.expect_left('사업자 보류는 이유를 남기고 신원은 유지',$$SELECT pg_temp.identity_review_call('0e360000-0000-4000-8000-000000000007','on_hold','증빙을 다시 확인해 주세요')$$,'done');
SELECT pg_temp.expect_left('사업자 보류 뒤 현재 신원과 이유/판정자/시각',$$SELECT s.business_name || '/' || (i.hold_reason='증빙을 다시 확인해 주세요' AND i.reviewed_by='0e360000-0000-4000-8000-000000000002' AND i.reviewed_at=now())::text FROM shops s JOIN shop_identity_changes i ON i.shop_id=s.id WHERE i.id='0e360000-0000-4000-8000-000000000007'$$,'새 합성 상호/true');
SELECT pg_temp.expect_left('사업자 같은 보류 재전송은 그대로',$$SELECT pg_temp.identity_review_call('0e360000-0000-4000-8000-000000000007','on_hold','증빙을 다시 확인해 주세요')$$,'unchanged');
SELECT pg_temp.expect_left('사업자 끝난 보류를 같은 운영자도 다른 결과로 바꾸지 못함',$$SELECT pg_temp.identity_review_call('0e360000-0000-4000-8000-000000000007','applied',NULL)$$,'version_conflict');
SELECT pg_temp.expect_left('사업자 같은 시각의 마지막 요청은 내부 순번으로 찾음',$$SELECT id::text FROM shop_identity_changes WHERE shop_id='0e360000-0000-4000-8000-000000000005' ORDER BY requested_order DESC LIMIT 1$$,'0e360000-0000-4000-8000-000000000007');
UPDATE operators SET disabled_at=now() WHERE id='0e360000-0000-4000-8000-000000000002';
SELECT pg_temp.expect_left('사업자 판정 직전에 막힌 운영자는 거절',$$SELECT pg_temp.identity_review_call('0e360000-0000-4000-8000-000000000007','on_hold','증빙을 다시 확인해 주세요')$$,'unauthenticated');

-- TASK-033: 자기 세션/보류/버전과 재업로드의 판정·할 일 정리.
INSERT INTO owner_sessions(owner_id,token_hash,created_at,last_seen_at,expires_at)
VALUES ('0e360000-0000-4000-8000-000000000001',repeat('3',64),now(),now(),now()+interval '2592000 seconds');
UPDATE shops SET license_status='on_hold',license_hold_reason='증빙을 다시 올려 주세요',license_reviewed_by='0e360000-0000-4000-8000-000000000002',license_reviewed_at=now() WHERE id='0e360000-0000-4000-8000-000000000005';
CREATE FUNCTION pg_temp.resubmit_license_call(expected text) RETURNS text LANGUAGE sql AS $resubmit_call$
SELECT resubmit_shop_license(s.id,s.owner_id,repeat('3',64),now(),coalesce($1,s.xmin::text),'2026-다시-001','bakery','shops/'||s.id::text||'/license_photo/upl_'||repeat('a',35)) FROM shops s WHERE s.id='0e360000-0000-4000-8000-000000000005'
$resubmit_call$;
SELECT pg_temp.expect_left('재업로드 전용 함수의 고정 검색 경로와 공개 실행 금지',$$SELECT prosecdef::text || '/' || (proconfig=ARRAY['search_path=pg_catalog'])::text || '/' || (NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))::text FROM pg_proc WHERE oid='resubmit_shop_license(uuid,uuid,text,timestamptz,text,text,text,text)'::regprocedure$$,'true/true/true');
SELECT pg_temp.expect_left('재업로드의 잘못된 세션 지문은 거절',$$SELECT resubmit_shop_license('0e360000-0000-4000-8000-000000000005','0e360000-0000-4000-8000-000000000001',repeat('4',64),now(),'stale','2026-다시','bakery','shops/0e360000-0000-4000-8000-000000000005/license_photo/synthetic')$$,'unauthenticated');
SELECT pg_temp.expect_left('재업로드는 다른 사장님의 가게를 찾지 못함',$$SELECT resubmit_shop_license('0e340000-0000-4000-8000-000000000003','0e360000-0000-4000-8000-000000000001',repeat('3',64),now(),'stale','2026-다시','bakery','shops/0e340000-0000-4000-8000-000000000003/license_photo/synthetic')$$,'not_found');
SELECT pg_temp.expect_left('재업로드의 오래된 가게 버전은 거절',$$SELECT pg_temp.resubmit_license_call('stale')$$,'version_conflict');
CREATE FUNCTION pg_temp.reject_resubmission_input(license_no text,business_type text,photo_key text) RETURNS boolean LANGUAGE plpgsql AS $reject_resubmit$
BEGIN
  PERFORM resubmit_shop_license(s.id,s.owner_id,repeat('3',64),now(),s.xmin::text,license_no,business_type,photo_key) FROM shops s WHERE s.id='0e360000-0000-4000-8000-000000000005';
  RETURN false;
EXCEPTION WHEN invalid_parameter_value THEN RETURN true;
END
$reject_resubmit$;
SELECT pg_temp.expect_left('재업로드의 빈 번호/지원하지 않는 종류/다른 사진 경로는 전용 함수도 거절',$$SELECT bool_and(pg_temp.reject_resubmission_input(n,t,k))::text FROM (VALUES ('','bakery','shops/0e360000-0000-4000-8000-000000000005/license_photo/synthetic'),(U&'\3000','bakery','shops/0e360000-0000-4000-8000-000000000005/license_photo/synthetic'),('2026-합성','restaurant','shops/0e360000-0000-4000-8000-000000000005/license_photo/synthetic'),('2026-합성','bakery','shops/0e340000-0000-4000-8000-000000000003/license_photo/synthetic')) v(n,t,k)$$,'true');
INSERT INTO owner_tasks(id,shop_id,kind,event_key,detail,opened_at) VALUES ('0e330000-0000-4000-8000-000000000001','0e360000-0000-4000-8000-000000000005','license_on_hold','task:license_on_hold:0e330000-0000-4000-8000-000000000001','{}',now());
INSERT INTO owner_alerts(shop_id,owner_task_id,kind,event_key,next_attempt_at) VALUES ('0e360000-0000-4000-8000-000000000005','0e330000-0000-4000-8000-000000000001','license_on_hold','alert:license_on_hold:0e330000-0000-4000-8000-000000000001',now());
SELECT pg_temp.expect_fail('재업로드 뒤 오류는 판정과 보류 할 일도 되돌림','shops_name_check',ARRAY[$$SELECT pg_temp.resubmit_license_call(NULL)$$,$$UPDATE shops SET name='' WHERE id='0e360000-0000-4000-8000-000000000005'$$]);
SELECT pg_temp.expect_left('재업로드 실패 뒤 보류/할 일/예약 보존',$$SELECT s.license_status || '/' || (t.closed_at IS NULL)::text || '/' || (a.next_attempt_at=now())::text FROM shops s JOIN owner_tasks t ON t.shop_id=s.id JOIN owner_alerts a ON a.shop_id=s.id AND a.owner_task_id=t.id WHERE t.id='0e330000-0000-4000-8000-000000000001'$$,'on_hold/true/true');
SELECT pg_temp.expect_left('재업로드 실패의 옛 사진 예약도 되돌림',$$SELECT count(*)::text FROM file_deletions WHERE shop_id='0e360000-0000-4000-8000-000000000005' AND source='license_photo'$$,'0');
SELECT pg_temp.expect_left('보류된 자기 가게의 재업로드 허용',$$SELECT pg_temp.resubmit_license_call(NULL)$$,'done');
SELECT pg_temp.expect_left('재업로드는 새 신고/판정 이력과 할 일/예약을 함께 정리',$$SELECT (s.food_license_no='2026-다시-001' AND s.food_business_type='bakery')::text || '/' || s.license_status || '/' || (s.license_hold_reason IS NULL AND s.license_reviewed_by IS NULL AND s.license_reviewed_at IS NULL)::text || '/' || (t.closed_at=now())::text || '/' || (a.next_attempt_at IS NULL)::text FROM shops s JOIN owner_tasks t ON t.shop_id=s.id JOIN owner_alerts a ON a.shop_id=s.id AND a.owner_task_id=t.id WHERE t.id='0e330000-0000-4000-8000-000000000001'$$,'true/pending/true/true/true');
SELECT pg_temp.expect_left('재업로드 성공은 옛 사진을 한 번 삭제 예약',$$SELECT count(*)::text FROM file_deletions WHERE shop_id='0e360000-0000-4000-8000-000000000005' AND source='license_photo'$$,'1');
SELECT pg_temp.expect_left('보류 아닌 가게의 새 재업로드는 거절',$$SELECT pg_temp.resubmit_license_call(NULL)$$,'invalid_state');
UPDATE owner_sessions SET ended_at=now() WHERE owner_id='0e360000-0000-4000-8000-000000000001' AND token_hash=repeat('3',64);
SELECT pg_temp.expect_left('직전에 끝난 자기 세션의 재업로드 거절',$$SELECT pg_temp.resubmit_license_call(NULL)$$,'unauthenticated');

-- TASK-102: 제한 함수의 공개 실행 차단과 필수 인자 확인.
SELECT pg_temp.expect_left('들어온 입금 함수의 고정 검색 경로와 공개 실행 금지',$$SELECT prosecdef::text || '/' || (proconfig=ARRAY['search_path=pg_catalog, pg_temp'])::text || '/' || (NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))::text FROM pg_proc WHERE oid='public.record_unmatched_payment(uuid,uuid,uuid,integer,timestamptz,integer,timestamptz)'::regprocedure$$,'true/true/true');
SELECT pg_temp.expect_left('들어온 입금 함수는 필수 인자 빠짐을 거절',$$SELECT public.record_unmatched_payment(NULL,NULL,NULL,NULL,NULL,NULL,NULL)::text$$,'false');

-- TASK-101: 제한 함수의 고정 검색 경로·필수 인자·공개 실행 금지.
SELECT pg_temp.expect_left('결제 확인 취소 함수의 고정 검색 경로와 공개 실행 금지',$$SELECT prosecdef::text || '/' || (proconfig=ARRAY['search_path=pg_catalog, pg_temp'])::text || '/' || (NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))::text FROM pg_proc WHERE oid='public.void_first_payment(uuid,uuid,uuid,integer,timestamptz,text)'::regprocedure$$,'true/true/true');
SELECT pg_temp.expect_left('결제 확인 취소 함수는 필수 인자 빠짐을 거절',$$SELECT (public.void_first_payment(NULL,NULL,NULL,NULL,NULL,NULL) IS NULL)::text$$,'true');

-- 항목 539: 확인 취소 뒤 재요청 제한 함수.
SELECT pg_temp.expect_left('재확인 요청 함수의 고정 검색 경로와 공개 실행 금지',$$SELECT prosecdef::text || '/' || (proconfig=ARRAY['search_path=pg_catalog, pg_temp'])::text || '/' || (NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))::text FROM pg_proc WHERE oid='public.reclaim_payment_claim(uuid,uuid,uuid,integer,uuid,uuid,timestamptz,text,boolean)'::regprocedure$$,'true/true/true');
SELECT pg_temp.expect_left('재확인 요청 함수는 필수 인자 빠짐을 거절',$$SELECT public.reclaim_payment_claim(NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)::text$$,'false');

-- TASK-124: 가게 사정 취소 제한 함수 및 삭제 시각 전환의 사유 제거.
SELECT pg_temp.expect_left('가게 사정 취소 함수의 고정 검색 경로와 공개 실행 금지',$$SELECT prosecdef::text || '/' || (proconfig=ARRAY['search_path=pg_catalog, pg_temp'])::text || '/' || (NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))::text FROM pg_proc WHERE oid='public.cancel_order_by_shop(uuid,uuid,integer,timestamptz,text,timestamptz)'::regprocedure$$,'true/true/true');
SELECT pg_temp.expect_left('가게 사정 취소 함수는 필수 인자 빠짐을 거절',$$SELECT public.cancel_order_by_shop(NULL,NULL,NULL,NULL,NULL,NULL)$$,'invalid_state');

-- TASK-122: 손님 취소의 제한 함수와 비공개 공통부.
SELECT pg_temp.expect_left('손님 취소 함수의 고정 검색 경로와 공개 실행 금지',$$SELECT prosecdef::text || '/' || (proconfig=ARRAY['search_path=pg_catalog, pg_temp'])::text || '/' || (NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))::text FROM pg_proc WHERE oid='public.cancel_order_by_customer(uuid,uuid,uuid,uuid,integer,text,timestamptz,timestamptz)'::regprocedure$$,'true/true/true');
SELECT pg_temp.expect_left('손님 취소 원본의 고정 검색 경로와 공개 실행 금지',$$SELECT prosecdef::text || '/' || (proconfig=ARRAY['search_path=pg_catalog, pg_temp'])::text || '/' || (NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))::text FROM pg_proc WHERE oid='public.lock_customer_cancel_source(uuid,uuid,uuid,uuid)'::regprocedure$$,'true/true/true');
SELECT pg_temp.expect_left('취소 공통부는 SECURITY INVOKER이고 공개 실행 금지',$$SELECT (NOT prosecdef)::text || '/' || (proconfig=ARRAY['search_path=pg_catalog, pg_temp'])::text || '/' || (NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))::text FROM pg_proc WHERE oid='public.cancel_order_core(uuid,uuid,integer,timestamptz,text,text,timestamptz)'::regprocedure$$,'true/true/true');
SELECT pg_temp.expect_left('손님 취소 함수는 카드 및 필수 인자 빠짐을 거절',$$SELECT public.cancel_order_by_customer(NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)$$,'invalid_state');

-- 결과
-- TASK-125 / SPEC-049: 시각은 nullable, 저장 함수만 공개 실행 금지 및 고정 검색 경로.
SELECT pg_temp.expect_left('환불 계좌 수신 시각은 nullable timestamptz',$$SELECT data_type || '/' || is_nullable FROM information_schema.columns WHERE table_schema='public' AND table_name='refunds' AND column_name='refund_account_received_at'$$,'timestamp with time zone/YES');
SELECT pg_temp.expect_left('환불 계좌 저장은 전용 제한 함수만 사용',$$SELECT prosecdef::text || '/' || (proconfig=ARRAY['search_path=pg_catalog, pg_temp'])::text || '/' || (NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))::text FROM pg_proc WHERE oid='save_customer_refund_account(uuid,uuid,uuid,uuid,uuid,text,text,text,text,text)'::regprocedure$$,'true/true/true');

-- TASK-116 / SPEC-041: 변경 요청 원본과 저장은 제한 함수에만 허용한다.
SELECT pg_temp.expect_left('변경 원본 함수의 고정 검색 경로와 공개 실행 금지',$$SELECT prosecdef::text || '/' || (proconfig=ARRAY['search_path=pg_catalog, pg_temp'])::text || '/' || (NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))::text FROM pg_proc WHERE oid='public.lock_customer_change_source(uuid,uuid,uuid,uuid,timestamptz)'::regprocedure$$,'true/true/true');
SELECT pg_temp.expect_left('변경 저장 함수의 고정 검색 경로와 공개 실행 금지',$$SELECT prosecdef::text || '/' || (proconfig=ARRAY['search_path=pg_catalog, pg_temp'])::text || '/' || (NOT EXISTS(SELECT 1 FROM aclexplode(coalesce(proacl,acldefault('f',proowner))) a WHERE a.grantee=0 AND a.privilege_type='EXECUTE'))::text FROM pg_proc WHERE oid='public.request_customer_change(uuid,uuid,uuid,uuid,integer,text,timestamptz,timestamptz)'::regprocedure$$,'true/true/true');
SELECT pg_temp.expect_left('변경 저장 함수는 필수 인자 빠짐을 거절',$$SELECT public.request_customer_change(NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL)$$,'invalid_state');
SELECT pg_temp.expect_left('변경 원본 함수는 확인되지 않은 대상을 읽지 않음',$$SELECT (public.lock_customer_change_source(NULL,NULL,NULL,NULL,NULL) IS NULL)::text$$,'true');

SELECT count(*) FILTER (WHERE ok) AS blocked, count(*) FILTER (WHERE NOT ok) AS not_blocked FROM rule_results \gset
SELECT name, detail FROM rule_results WHERE NOT ok ORDER BY name;
SELECT 'rule_tests: ' || :blocked || ' blocked, ' || :not_blocked || ' not blocked' AS summary;
SELECT (SELECT count(*) FROM orders) AS orders, (SELECT count(*) FROM order_details) AS order_details,
       (SELECT count(*) FROM payments) AS payments, (SELECT count(*) FROM slot_holds) AS slot_holds,
       (SELECT count(*) FROM refunds) AS refunds, (SELECT count(*) FROM portfolio_items) AS portfolio;
ROLLBACK;
