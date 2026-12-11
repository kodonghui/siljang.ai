-- TASK-173·032: 사장님 세션·카카오 수신/콜백·가게 등록/조회에 필요한 서버 역할 권한.
-- psql -v runtime_role=<기존 서버 역할> -f tools/staging-login-callback-grants.sql
-- 실제 역할은 새로 만들지 않는다. 각 작업에 필요한 열 권한만 더한다.
-- 예약 실행과 운영자 알림에 쓰는 운영 기록의 식별자·종류·가게·건수·시각만 읽는다.
GRANT SELECT (id,kind,shop_id,count,created_at) ON ops_events TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE ON owners, customers, consultations, messages TO :"runtime_role";
-- TASK-077: 공통 표시 순번의 기본값에 필요한 USAGE만 허용한다. setval 권한은 열지 않는다.
GRANT USAGE ON SEQUENCE consultation_timeline_seq TO :"runtime_role";
-- 로그인할 때 기한 지난 세션을 정리하므로 DELETE도 필요하다(owner-session.ts).
GRANT SELECT, INSERT, UPDATE, DELETE ON owner_sessions TO :"runtime_role";
GRANT SELECT ON shops, kakao_channels TO :"runtime_role";
-- TASK-076: 기존 스테이징의 refunds 전체 SELECT를 회수한다. 기존 열 권한은 보존하고
-- 아래 현재 필요한 열만 허용하여 환불 계좌 암호문을 상담 종료 경로에 열지 않는다.
REVOKE SELECT ON refunds FROM :"runtime_role";
-- TASK-072: 할 일의 연결 대상과 손님 ID를 같은 가게에서 찾는 관계 열만 읽는다.
GRANT SELECT (id, shop_id, order_id) ON change_requests, issue_reports, payment_requests, refunds TO :"runtime_role";
-- TASK-076: 상담이 다룬 주문과 아직 열린 처리만 판단한다. 신고 본문·환불 계좌와 쓰기 권한은 열지 않는다.
GRANT SELECT (id, shop_id, consultation_id, order_id) ON issue_details TO :"runtime_role";
GRANT SELECT (status) ON issue_reports TO :"runtime_role";
GRANT SELECT (amount, sent_at) ON refunds TO :"runtime_role";
-- API-040 접속기록은 응답과 같은 트랜잭션에 넣으며 조회·수정·삭제 권한은 주지 않는다.
GRANT INSERT (shop_id, actor_kind, owner_id, operator_id, action, api_id, request_path,
  subject_ids, target_kind, target_id, reason, client_ip) ON access_logs TO :"runtime_role";
-- TASK-066: 요청 시각은 AI 문맥 경계, kind/amount/version은 사장님 전용 출력에서 읽는다.
GRANT SELECT (shop_id, consultation_id, requested_at, kind, amount, version) ON orders TO :"runtime_role";
-- TASK-066: 공용 역할의 열 권한이다. 앱의 requireOwner가 상세/제작 자료와 장부의 사장님 범위를 확인한다.
-- 손님·일 실행기에는 order-output 함수를 허용하지 않는다. 역할 자체가 행위자를 구분하지는 않는다.
GRANT SELECT (shop_id, order_id, version, customer_name, customer_phone, allergy_answer)
  ON order_details TO :"runtime_role";
-- TASK-066: 모델 문맥 코드는 공개 계산값만 읽고 근거의 자유 입력은 읽지 않는다.
GRANT SELECT (id, shop_id, draft_id, draft_revision, price_list_id, amount, amount_max, display_kind, order_kind, valid_until, quoted_at)
  ON quotes TO :"runtime_role";
-- TASK-067: 견적과 요청 당시 운영규정의 계산에 필요한 열만 읽는다.
GRANT SELECT (draft_id, price_list_id, operating_rules_id) ON orders TO :"runtime_role";
GRANT SELECT (size_option_id, flavor_option_id, design_option_id, design_id) ON order_drafts TO :"runtime_role";
GRANT SELECT (shop_id, draft_id, price_list_id, option_id) ON order_draft_extras TO :"runtime_role";
GRANT SELECT (id, shop_id, draft_id) ON reference_photos TO :"runtime_role";
GRANT SELECT, INSERT ON quotes TO :"runtime_role";
GRANT SELECT (shop_id, order_id, version, pickup_at) ON order_details TO :"runtime_role";
GRANT SELECT (custom_material_ordered_at, production_started_at) ON productions TO :"runtime_role";
-- FOR SHARE에는 열 하나의 UPDATE 권한이 필요하다. 앱의 이 경로는 ID를 바꾸지 않는다.
GRANT UPDATE (id) ON shops, kakao_channels TO :"runtime_role";
-- TASK-028: AI 실패/콜백 만료의 질문 참조·할 일·발신 대기 알림.
-- 이 경로는 새 행만 넣는다. 기존 건의 수정·삭제나 운영 기록/접속기록 권한은 더하지 않는다.
GRANT SELECT, INSERT ON handoffs, handoff_questions, owner_tasks, owner_alerts TO :"runtime_role";
-- TASK-081: 확인 카드는 새로 만들고 처리 결과만 고친다. 키·받는 사람·묶인 버전·기한·삭제는 열지 않는다.
GRANT SELECT ON confirm_cards TO :"runtime_role";
GRANT INSERT (shop_id, consultation_id, customer_id, card_key, kind, order_id, order_version,
  draft_id, draft_revision, payload, created_at, expires_at) ON confirm_cards TO :"runtime_role";
GRANT UPDATE (used_at, outcome, payload) ON confirm_cards TO :"runtime_role";
-- TASK-072: 알림 임대·묶음·발송 상태의 열만 바꾼다. 가게·종류·이벤트·할 일 연결과 삭제는 열지 않는다.
GRANT UPDATE (status, batched_into_id, attempts, next_attempt_at, kakao_task_id,
  requested_at, delivery_checked_at, sent_at, fail_code) ON owner_alerts TO :"runtime_role";
-- TASK-068: 같은 날짜 건을 재사용한 수신 ID만 기존 할 일의 내부 기록에 묶는다.
GRANT UPDATE (detail) ON owner_tasks TO :"runtime_role";
-- 사장님 기다림을 가게의 답하는 시간 안에서 계산한다.
GRANT SELECT ON business_calendars TO :"runtime_role";
-- TASK-028: 누적 비용 확인과 모델 호출 기록. 서버 검증에 따른 미사용 사유만 고친다.
GRANT SELECT, INSERT, UPDATE (fallback_reason) ON ai_calls TO :"runtime_role";
-- 정상 모델의 검증된 자유 입력 항목만 초안에 남긴다. 알레르기 답/주문자 정보는 여기서 다루지 않는다.
GRANT SELECT (id, shop_id, consultation_id, status, revision, lettering, design_notes, colors, excluded_ingredients, courier_pickup, created_at),
  INSERT (shop_id, consultation_id, lettering, design_notes, colors, excluded_ingredients, courier_pickup, created_at, updated_at),
  UPDATE (lettering, design_notes, colors, excluded_ingredients, courier_pickup, revision, updated_at)
  ON order_drafts TO :"runtime_role";
-- TASK-069·071: 상담 초안의 픽업·옵션·서버 계산 주문 종류 및 읽기 도구 기록.
GRANT UPDATE (price_list_id, pickup_day, pickup_time, size_option_id, flavor_option_id, design_option_id, design_id, order_kind)
  ON order_drafts TO :"runtime_role";
-- 가격표가 바뀌거나 손님이 옵션을 바꾸면 같은 가게/초안의 옵션 연결을 교체한다.
GRANT INSERT (shop_id, draft_id, price_list_id, option_id), DELETE ON order_draft_extras TO :"runtime_role";
GRANT INSERT (shop_id, ai_call_id, consultation_id, tool_name, target_id, args_masked, result, called_at)
  ON ai_tool_calls TO :"runtime_role";
-- TASK-086: 같은 손님/상담의 준비된 주문 카드만 서버에서 표시한다. AI 문맥에는 이 값을 넣지 않는다.
-- 견적의 UPDATE 권한은 열지 않는다.
GRANT SELECT (price_list_id, pickup_day, pickup_time, customer_name, customer_phone,
  allergy_consent, allergy_answer, order_kind) ON order_drafts TO :"runtime_role";
-- TASK-079: 알레르기 전용 블록에서 동의와 답을 저장하고 동의 생략 시 먼저 기록한 시각을 보존한다.
GRANT SELECT (allergy_consent_at), UPDATE (allergy_consent, allergy_consent_version, allergy_consent_at, allergy_answer)
  ON order_drafts TO :"runtime_role";
-- TASK-080: 인증된 전용 입력 블록에서 검증한 주문자 정보만 저장한다.
GRANT UPDATE (customer_name, customer_phone) ON order_drafts TO :"runtime_role";
-- TASK-028: 번호를 가린 본문과 원본 최소 정보는 같은 수신 트랜잭션에서 새로 남긴다.
GRANT SELECT, INSERT ON masked_values TO :"runtime_role";
-- TASK-028: 미전달 일반 글은 다음 응답/콜백에 전한 뒤 상태와 시각만 고친다.
GRANT SELECT, UPDATE (status, sent_at) ON notifications TO :"runtime_role";
-- TASK-104: 자기 안내를 만들고 발신 시도/관측 결과만 남긴다. 본문·받는 사람 수정과 삭제는 열지 않는다.
GRANT INSERT (shop_id, event_key, customer_id, consultation_id, order_id, kind,
  template_key, body, status, next_attempt_at, scheduled_for, created_at) ON notifications TO :"runtime_role";
GRANT UPDATE (attempts, kakao_task_id, requested_at, delivery_checked_at, fail_code)
  ON notifications TO :"runtime_role";
-- 결제 안내는 당시 계좌와 금액을 읽고 실제 전달 때 전달 시각/기한만 고친다.
GRANT SELECT (amount, requested_amount, needs_amount_confirm, amount_confirmed_at,
  amount_card_id, delivered_at, issued_at, payment_account_id, card_payment_url),
  UPDATE (delivered_at, due_at) ON payment_requests TO :"runtime_role";
GRANT SELECT (shop_id, order_id, amount) ON payments TO :"runtime_role";
GRANT SELECT (accepted_version) ON orders TO :"runtime_role";
GRANT SELECT (quote_id, amount_change_reason) ON order_details TO :"runtime_role";
-- TASK-077: 안내는 위 TASK-028의 기존 전체 SELECT로 status·sent_at·표시 필드·전달 트랜잭션을 읽는다.
-- 중복 SELECT는 추가하지 않는다. 참고 사진의 연결·위치·저장 키만 추가하며 수정·삭제 권한은 늘리지 않는다.
GRANT SELECT (message_id, position, storage_key) ON reference_photos TO :"runtime_role";
-- API-072 자체는 자기 받은 주문의 식별자/상태만 읽는다. 위 사장님 출력의 추가 열 권한과는 별개다.
GRANT SELECT (id, shop_id, order_no, customer_id, consultation_id, status, personal_data_purged_at), UPDATE (id)
  ON orders TO :"runtime_role";
-- 글 후기의 버전만 읽고 새 글과 이전 버전의 교체 시각을 남긴다. 기존 본문 수정/삭제는 없다.
GRANT SELECT (id, shop_id, order_id, version, superseded_at),
  INSERT (shop_id, order_id, version, body, created_at), UPDATE (superseded_at) ON reviews TO :"runtime_role";
-- TASK-065: 사진이 늦게 붙어도 최근 후기의 현재 표시를 되돌리지 않는다. 글/삭제 권한은 넓히지 않는다.
GRANT SELECT (created_at), INSERT (superseded_at) ON reviews TO :"runtime_role";
GRANT SELECT (id, shop_id, draft_id, message_id, position, storage_key, content_type, byte_size, created_at),
  INSERT (shop_id, draft_id, message_id, position, storage_key, content_type, byte_size, created_at)
  ON reference_photos TO :"runtime_role";
GRANT SELECT (id, shop_id, review_id, position, storage_key, content_type, byte_size, created_at),
  INSERT (shop_id, review_id, position, storage_key, content_type, byte_size, created_at)
  ON review_photos TO :"runtime_role";
GRANT INSERT (shop_id, order_id, scope, review_photo_id, consented, decided_at, publishable)
  ON photo_consents TO :"runtime_role";
-- 중단된 올리기 회수만 다룬다. 사진 본문/연결 행의 수정·삭제 권한은 주지 않는다.
GRANT SELECT (id, shop_id, storage_key, source, queued_at, attempts, last_tried_at),
  INSERT (shop_id, storage_key, source, queued_at), UPDATE (attempts, last_tried_at), DELETE
  ON file_deletions TO :"runtime_role";
-- TASK-032: 새 가게의 등록 필드만 쓴다. 승인 상태·예약 링크·기존 가게 변경/삭제 권한은 더하지 않는다.
GRANT INSERT (id, owner_id, name, contact_phone, business_address, contact_email, business_name,
  representative_name, business_reg_no, mail_order_reg_no, mail_order_authority, mail_order_exemption,
  food_license_no, food_business_type, license_photo_key, entrustment_terms_version, entrustment_consented_at,
  created_at, updated_at) ON shops TO :"runtime_role";
-- API-009는 자기 가게 범위에서 가장 최근의 변경 요청을 보여 준다. 변경 요청 쓰기는 TASK-036이다.
GRANT SELECT ON shop_identity_changes TO :"runtime_role";
-- API-008의 선점·완료·오류 시 해제. 내용 대신 요청 지문과 결과 ID만 남긴다(DEC-04).
GRANT SELECT, INSERT, UPDATE, DELETE ON request_keys TO :"runtime_role";

-- TASK-041: 캘린더의 설정·날짜 잠금/저장. 기존 주문·자리는 조회만 한다.
GRANT INSERT, UPDATE ON business_calendars TO :"runtime_role";
GRANT SELECT, INSERT, UPDATE ON calendar_days TO :"runtime_role";
GRANT SELECT (id, shop_id, day, order_id, status, overbooked) ON slot_holds TO :"runtime_role";
-- 저장 전 주문 확인과 미발송 안내의 날짜 재계산에 필요한 열만 읽는다.
GRANT SELECT (pickup_day, pickup_at) ON orders TO :"runtime_role";
-- TASK-082: 자리 처리의 잠금 번호·수락·재제작 관계와 결제 기한만 읽는다.
-- 공용 역할의 열 권한은 상태 값별 전이를 제한하지 않는다. 앱의 잠금·현재 상태/잠금 번호 조건이 이를 지킨다.
-- 다른 SQL의 결함이 상태를 되돌릴 수 있는 위험은 남으며, 각 업무 API 연결 때 A6 회귀를 확인한다.
GRANT SELECT (accepted_at, lock_version, remake_of_order_id), UPDATE (status, lock_version) ON orders TO :"runtime_role";
GRANT SELECT (kind, status, due_at, due_cap_at, claimed_at, version, change_request_id),
  UPDATE (status, expired_at, version) ON payment_requests TO :"runtime_role";
GRANT SELECT (base_version, lock_version, new_pickup_at, amount_delta, status),
  UPDATE (status, closed_at, lock_version) ON change_requests TO :"runtime_role";
GRANT SELECT (payment_request_id, hold_key),
  INSERT (shop_id, day, order_id, payment_request_id, hold_key, status, overbooked, fixed_at, created_at),
  UPDATE (status, fixed_at, released_at, release_reason, done_at) ON slot_holds TO :"runtime_role";
-- 추가 수락을 쓴 주문 연결만 남긴다. 수락 판정·기한 변경·행 삭제는 열지 않는다.
GRANT UPDATE (day_used_order_id) ON handoffs TO :"runtime_role";
-- 주문 상태를 쓸 때 커밋의 기존 제약 트리거가 제작 시각과 확인된 결제를 읽는다.
GRANT SELECT (confirmed_payment_id) ON orders TO :"runtime_role";

-- TASK-106: 저장된 차액의 변경 내용과 버전·금액 차이만 표시용으로 읽는다.
GRANT SELECT (changes, base_version, amount_delta) ON change_requests TO :"runtime_role";
GRANT SELECT (no_pickup_at) ON productions TO :"runtime_role";
-- TASK-134: 확정된 시각만 전날 안내의 생성 기준으로 읽는다. 주문 쓰기 권한은 늘리지 않는다.
GRANT SELECT (confirmed_at) ON orders TO :"runtime_role";
-- TASK-134: 일반 본문 수정 권한을 없애고 미전달·미시도 전날 안내의 좁은 갱신만 실행한다.
REVOKE UPDATE (template_key, body) ON notifications FROM :"runtime_role";
GRANT EXECUTE ON FUNCTION refresh_pending_day_before_notice(uuid,uuid,timestamptz) TO :"runtime_role";
-- 콜백 기한 안의 임시 선점만 기록한다. 본문·수신자·종류의 직접 수정은 열지 않는다.
GRANT UPDATE (reply_claim_id, reply_claim_until) ON notifications TO :"runtime_role";
GRANT SELECT (id, voided_at) ON payments TO :"runtime_role";
GRANT SELECT (shop_id, order_id, handed_over_at) ON productions TO :"runtime_role";
-- 이미 보낸 안내·시도 횟수·본문은 바꾸지 않는다.
GRANT UPDATE (scheduled_for, next_attempt_at) ON notifications TO :"runtime_role";

-- TASK-038: 가격표의 새 버전·옵션·규칙·도안을 남기고 이전 내용은 읽기만 한다.
GRANT SELECT, INSERT, UPDATE (superseded_at) ON price_lists TO :"runtime_role";
GRANT SELECT, INSERT ON price_options, price_option_rules, designs TO :"runtime_role";

-- TASK-039: 새 규정·조문·환불 단계를 남기고 이전 내용은 읽기만 한다.
GRANT SELECT, INSERT, UPDATE (superseded_at) ON operating_rules TO :"runtime_role";
GRANT SELECT, INSERT ON rule_clauses, refund_tiers TO :"runtime_role";

-- TASK-040: 새 계좌/옛 계좌의 교체 시각만 쓴다. 예금주 확인 이력·일반 승인/삭제는 금지한다.
GRANT SELECT, UPDATE (retired_at) ON payment_accounts TO :"runtime_role";
GRANT INSERT (shop_id, bank_name, account_number_enc, account_last4, holder_name,
  holder_mismatch_confirmed, card_payment_url, created_at) ON payment_accounts TO :"runtime_role";

-- TASK-042: 연결별 설정/키 버전만 쓴다. 기존 봇 ID·가게 ID 변경과 삭제는 허용하지 않는다.
GRANT EXECUTE ON FUNCTION claim_kakao_bot(uuid,text,timestamptz) TO :"runtime_role";
GRANT INSERT (shop_id, bot_id, channel_public_id, card_block_id, orderer_block_id, allergy_block_id,
  depositor_block_id, review_block_id, claim_expires_at, skill_key_issued_at, created_at)
  ON kakao_channels TO :"runtime_role";
GRANT UPDATE (channel_public_id, card_block_id, orderer_block_id, allergy_block_id, depositor_block_id,
  review_block_id, status, claim_expires_at, check_started_at, linked_at, verified_blocks, test_user_key,
  event_status, event_task_id, event_checked_at, event_fail_reason, configuration_order, retired_at,
  skill_key_version, skill_key_issued_at, previous_key_until) ON kakao_channels TO :"runtime_role";

-- TASK-034: 운영자 세션·표시 이름 조회와 전용 확인 함수만 허용한다.
GRANT SELECT (id, display_name, disabled_at, mfa_enrolled_at) ON operators TO :"runtime_role";
GRANT SELECT (id, operator_id, token_hash, created_at, expires_at, ended_at) ON operator_sessions TO :"runtime_role";
GRANT EXECUTE ON FUNCTION review_shop_license(uuid,uuid,text,timestamptz,text,text,text) TO :"runtime_role";

-- TASK-021: 로그인 검증의 사용자/인증 수단 연결은 읽기만 한다.
-- FOR SHARE 잠금에는 열 하나의 UPDATE가 필요하다. 앱은 id를 변경하지 않으며 보안 열 수정 권한은 주지 않는다.
GRANT SELECT (email, auth_user_id, mfa_factor_id), UPDATE (id) ON operators TO :"runtime_role";
GRANT INSERT (operator_id, token_hash, created_at, expires_at), UPDATE (ended_at), DELETE
  ON operator_sessions TO :"runtime_role";
-- 실패 횟수의 예약·성공/시간 만료 정리만 허용한다. 기존 실패 기록의 UPDATE는 열지 않는다.
GRANT SELECT (id, email_hash, attempted_at), INSERT (email_hash, attempted_at), DELETE
  ON operator_login_failures TO :"runtime_role";

-- TASK-037: 연락처/공개 정보와 운영 설정만 바꾼다. 신원·영업 승인·소유자/삭제는 더하지 않는다.
GRANT UPDATE (name, contact_phone, business_address, contact_email, pickup_address,
  mail_order_reg_no, mail_order_authority, mail_order_exemption, completion_photo_enabled,
  idle_close_hours, owner_wait_minutes, daily_ai_cost_limit_krw, awaiting_payment_limit, updated_at)
  ON shops TO :"runtime_role";

-- TASK-036: 사장님 요청의 새 행만 허용하고 판정/기존 신원 수정은 전용 함수로 제한한다.
GRANT INSERT (id, shop_id, business_name, representative_name, business_reg_no,
  prev_business_name, prev_representative_name, prev_business_reg_no, evidence_photo_key, requested_at)
  ON shop_identity_changes TO :"runtime_role";
GRANT EXECUTE ON FUNCTION review_shop_identity(uuid,uuid,uuid,text,timestamptz,text,uuid,text,text,text) TO :"runtime_role";

-- TASK-033: 보류된 자기 가게의 신고 재업로드만 실행한다. 일반 신고/판정 UPDATE는 주지 않는다.
GRANT EXECUTE ON FUNCTION resubmit_shop_license(uuid,uuid,text,timestamptz,text,text,text,text) TO :"runtime_role";

-- TASK-044: 예약 주소/발급 시각과 새 처리방침만 남긴다. 영업 판정·기존 본문 수정/삭제는 허용하지 않는다.
GRANT UPDATE (booking_slug, booking_issued_at) ON shops TO :"runtime_role";
GRANT SELECT, INSERT ON privacy_policies TO :"runtime_role";

-- TASK-045: 게시/철회 여부와 공개 사진 위치만 읽는다. 동의·게시·사진의 쓰기/삭제는 열지 않는다.
GRANT SELECT (id, shop_id, photo_consent_id, completion_photo_id, review_photo_id, published_at, unpublished_at)
  ON portfolio_items TO :"runtime_role";
GRANT SELECT (id, shop_id, consented, withdrawn_at, publishable) ON photo_consents TO :"runtime_role";
GRANT SELECT (id, shop_id, storage_key) ON completion_photos, review_photos TO :"runtime_role";

-- TASK-047: 설정 카드의 연결 여부만 읽는다. 시트 ID/이름과 OAuth 참조는 열지 않는다.
GRANT SELECT (shop_id, status) ON ledger_links TO :"runtime_role";
REVOKE SELECT (unlinked_at) ON ledger_links FROM :"runtime_role";

-- TASK-109: 확정 시점의 주문 내용만 읽는다. 주문자·알레르기와 내용 수정/삭제 권한은 더하지 않는다.
GRANT SELECT (id, shop_id, order_id, version, price_list_id, size_option_id, flavor_option_id,
  design_option_id, design_id, design_notes, lettering, colors) ON order_details TO :"runtime_role";
GRANT SELECT (shop_id, order_detail_id, price_list_id, option_id) ON order_detail_extras TO :"runtime_role";

-- TASK-147: 원문 전체 읽기를 닫고 현재 손님·상담·주문이 일치하는 카드 자료만 함수로 읽는다.
REVOKE SELECT (description, health_concern, status, content_purged_at), UPDATE (updated_at) ON issue_details FROM :"runtime_role";
REVOKE SELECT (id, shop_id, issue_details_id, position) ON issue_photos FROM :"runtime_role";
GRANT EXECUTE ON FUNCTION read_prepared_issue_card(uuid,uuid,uuid,uuid) TO :"runtime_role";

-- TASK-149: 현재 손님의 철회 카드 자료만 읽는다. 동의·사진·게시의 쓰기 권한은 열지 않는다.
GRANT EXECUTE ON FUNCTION read_prepared_consent_withdrawal_card(uuid,uuid,uuid,uuid) TO :"runtime_role";

-- TASK-159: 운영자의 주문 조회는 가린 값만 함수로 읽는다. 원문 SELECT 권한은 더하지 않는다.
GRANT EXECUTE ON FUNCTION read_operator_order(uuid,uuid,uuid) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION read_operator_record_list(uuid,uuid,text,jsonb,integer,timestamptz) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION read_operator_consultation(uuid,uuid,uuid),read_operator_messages(uuid,uuid,uuid,jsonb,integer) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION read_operator_original(uuid,uuid,text,uuid,jsonb,timestamptz) TO :"runtime_role";
-- TASK-159 보안 리뷰: 기존 배포의 표/열 직접 쓰기와 삭제 함수 실행도 명시적으로 회수한다.
REVOKE INSERT ON masked_value_erasures FROM :"runtime_role";
REVOKE INSERT (shop_id,id,consultation_id,erased_at) ON masked_value_erasures FROM :"runtime_role";
REVOKE EXECUTE ON FUNCTION purge_closed_consultation(uuid,uuid,timestamptz) FROM :"runtime_role";
REVOKE EXECUTE ON FUNCTION purge_expired_masked_value_erasures(integer) FROM :"runtime_role";

-- TASK-156: 가게 소유 확인 함수만 장부 메타데이터에 접근한다.
REVOKE SELECT, UPDATE ON ledger_links FROM :"runtime_role";
REVOKE SELECT (id,spreadsheet_id,sheet_name,our_columns,linked_at,unlinked_at,xmin,credential_ref,provider,failure_alerted_at) ON ledger_links FROM :"runtime_role";
REVOKE UPDATE (status,unlinked_at) ON ledger_links FROM :"runtime_role";
GRANT SELECT (shop_id,status) ON ledger_links TO :"runtime_role";
REVOKE SELECT, UPDATE ON ledger_writes FROM :"runtime_role";
REVOKE SELECT (shop_id,status,first_failed_at,next_attempt_at), UPDATE (status,next_attempt_at) ON ledger_writes FROM :"runtime_role";
GRANT EXECUTE ON FUNCTION read_owner_ledger(uuid,uuid,uuid),unlink_owner_ledger(uuid,uuid,timestamptz) TO :"runtime_role";
GRANT USAGE ON SCHEMA siljang_ledger_private TO :"runtime_role";
GRANT EXECUTE ON FUNCTION siljang_ledger_private.store_ledger_credential(uuid,uuid,uuid,text) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION siljang_ledger_private.create_owner_ledger(uuid,uuid,uuid,text,text,jsonb,text,timestamptz) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION siljang_ledger_private.lock_owner_ledger(uuid,uuid,text) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION siljang_ledger_private.ledger_vault_ready() TO :"runtime_role";

GRANT EXECUTE ON FUNCTION siljang_ledger_private.consume_owner_ledger_code(uuid,uuid,text) TO :"runtime_role";

-- TASK-157: 대기 중 작업의 식별과 잠금만 직접 허용하고 Vault는 전용 함수로 접근한다.
GRANT SELECT (shop_id,id,status,next_attempt_at,audit_due_at), UPDATE (next_attempt_at) ON ledger_writes TO :"runtime_role";
GRANT EXECUTE ON FUNCTION siljang_ledger_private.read_leased_ledger_credential(uuid,uuid,uuid,timestamptz) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION siljang_ledger_private.claim_ledger_write(uuid,uuid,timestamptz),siljang_ledger_private.finish_ledger_write(uuid,uuid,timestamptz,text,timestamptz,jsonb) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION siljang_ledger_private.count_unwritten_orders(uuid) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION siljang_ledger_private.guard_ledger_write(uuid,uuid,uuid,timestamptz,text,text) TO :"runtime_role";

GRANT EXECUTE ON FUNCTION siljang_ledger_private.save_ledger_checkpoint(uuid,uuid,timestamptz,uuid,jsonb) TO :"runtime_role";

-- TASK-157: 같은 가게에서 이미 삭제된 주문만 사후 비교에서 제외한다.
GRANT EXECUTE ON FUNCTION siljang_ledger_private.ledger_purged_orders(uuid,uuid,uuid,timestamptz,uuid[]) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION siljang_ledger_private.lock_ledger_recovery_orders(uuid,uuid,uuid,timestamptz,text,text,text,jsonb) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION siljang_ledger_private.prepare_ledger_confirmation(uuid,uuid,uuid),siljang_ledger_private.confirm_ledger_order(uuid,uuid,uuid,uuid,text,text,text,text) TO :"runtime_role";

-- TASK-121: 환불 미리보기에 쓰는 입금·환불 근거 열만 읽는다. 계좌와 입금자 정보는 열지 않는다.
GRANT SELECT (cancelled_at) ON orders TO :"runtime_role";
GRANT SELECT (arrived_amount, arrived_at, mismatch_at, close_reason, closed_at, claim_rejected_at) ON payment_requests TO :"runtime_role";
GRANT SELECT (payment_request_id) ON payments TO :"runtime_role";
GRANT SELECT (payment_request_id, change_request_id, counted_arrived_amount) ON refunds TO :"runtime_role";

-- TASK-157: 되돌리기 검색·잠금과 알림 메타데이터만 직접 접근한다.
GRANT SELECT (id,shop_id,order_id,status,next_attempt_at,created_at,event_id,sheet_id,reason,check_state,retry_link_id), UPDATE (next_attempt_at) ON public.ledger_rollbacks TO :"runtime_role";
GRANT EXECUTE ON FUNCTION
  siljang_ledger_private.ledger_write_is_current(uuid,uuid,uuid,timestamptz,text,text),
  siljang_ledger_private.claim_ledger_write_with_target(uuid,uuid,timestamptz),
  siljang_ledger_private.create_owner_ledger_with_target(uuid,uuid,uuid,text,text,jsonb,text,timestamptz),
  siljang_ledger_private.begin_ledger_send(uuid,uuid,uuid,timestamptz,integer,text,text,text,jsonb,uuid,text),
  siljang_ledger_private.finish_ledger_send(uuid,uuid),
  siljang_ledger_private.reconcile_ledger_send(uuid,uuid,uuid,timestamptz,integer,text),
  siljang_ledger_private.ledger_rollback_link(uuid,uuid),
  siljang_ledger_private.ledger_rollback_retryable(uuid,uuid),
  siljang_ledger_private.lease_ledger_rollback(uuid,uuid,timestamptz),
  siljang_ledger_private.ledger_rollback_is_current(uuid,uuid,timestamptz,uuid),
  siljang_ledger_private.finish_ledger_rollback(uuid,uuid,timestamptz,uuid,text)
TO :"runtime_role";

-- TASK-073: 사장님 인계 상세에 필요한 신고 사진과 신고 요약 열만 읽는다.
GRANT SELECT (id, shop_id, issue_details_id, message_id, storage_key, position) ON issue_photos TO :"runtime_role";
GRANT SELECT (handoff_id, late, reported_at) ON issue_reports TO :"runtime_role";

-- TASK-074: 건의 답변·결정만 직접 쓰고, 할 일 종료는 제한 함수로 처리한다.
GRANT UPDATE (status, answer_text, answered_at, day_decision, day_accept_expires_at,
  limit_decision, limit_accept_expires_at) ON handoffs TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.close_answered_handoff_tasks(uuid,uuid) TO :"runtime_role";

-- TASK-075: 종료 대상의 상태와 지연 시각을 기록한다. 할 일의 닫힌 시각은 제한 함수만 쓴다.
GRANT UPDATE (wait_status, late_notice_at, realerted_at) ON owner_tasks TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.close_owner_wait_tasks(uuid,text,uuid,timestamptz) TO :"runtime_role";
-- 커밋 때 주문 종료 제약 트리거가 재제작 주문의 종료 여부를 읽는다.
GRANT SELECT (finished_at) ON orders TO :"runtime_role";
GRANT SELECT (created_at, decided_at) ON change_requests TO :"runtime_role";
GRANT SELECT (status, issue_details_id, reported_by) ON issue_reports TO :"runtime_role";

-- TASK-083/084: 새 주문/첫 내용/결제 대기, 제출·카드 연결·한도 예외 소비만 연다.
GRANT INSERT (shop_id,order_no,customer_id,consultation_id,draft_id,kind,status,price_list_id,
  operating_rules_id,details_confirmed_at,terms_consented_at,pickup_at,pickup_day,amount,requested_at,updated_at) ON orders TO :"runtime_role";
GRANT SELECT (id), INSERT (shop_id,order_id,version,source,quote_id,price_list_id,pickup_at,courier_pickup,
  size_option_id,flavor_option_id,design_option_id,design_id,design_notes,lettering,colors,allergy_consent,
  allergy_consent_version,allergy_consent_at,allergy_answer,excluded_ingredients,customer_name,customer_phone,amount,created_at)
  ON order_details TO :"runtime_role";
GRANT INSERT (shop_id,order_detail_id,price_list_id,option_id) ON order_detail_extras TO :"runtime_role";
GRANT INSERT (shop_id,order_id,kind,event_key,amount,payment_account_id,card_payment_url,issued_at,due_at,due_cap_at)
  ON payment_requests TO :"runtime_role";
GRANT SELECT (allergy_consent_version), UPDATE (status) ON order_drafts TO :"runtime_role";
GRANT UPDATE (order_id,order_version) ON confirm_cards TO :"runtime_role";
GRANT UPDATE (limit_used_order_id) ON handoffs TO :"runtime_role";
GRANT INSERT (shop_id,kind,count,created_at) ON ops_events TO :"runtime_role";

-- TASK-091: 사장님 주문 목록·상세에 필요한 읽기 열만 연다.
GRANT SELECT (rejected_at,reject_reason,cancel_kind,cancel_reason) ON orders TO :"runtime_role";
GRANT SELECT (source,created_at,courier_pickup,size_option_id,flavor_option_id,design_option_id,design_id,
  design_notes,lettering,colors,allergy_consent,excluded_ingredients,amount) ON order_details TO :"runtime_role";
GRANT SELECT (amount_declined_at,depositor_name,mismatch_amount,paid_at,expired_at) ON payment_requests TO :"runtime_role";
GRANT SELECT (resolution,confirmed_at,void_reason) ON payments TO :"runtime_role";
GRANT SELECT (cause,decision,decided_at) ON refunds TO :"runtime_role";
GRANT SELECT (id,needs_custom_material,completed_at,changed_after_start,handover_kind,discarded_at,xmin) ON productions TO :"runtime_role";
GRANT SELECT (production_id,position) ON completion_photos TO :"runtime_role";
GRANT SELECT (completion_photo_id) ON photo_consents TO :"runtime_role";

-- TASK-092: 맞춤 주문 수락·거절, 주문 내용 새 버전과 첫 결제 안내의 추가 열만 쓴다.
GRANT UPDATE (accepted_at,accepted_version,rejected_at,reject_reason,amount,version,updated_at) ON orders TO :"runtime_role";
GRANT SELECT (price_list_id,allergy_consent_version,allergy_consent_at), INSERT (amount_change_reason) ON order_details TO :"runtime_role";
GRANT INSERT (requested_amount,needs_amount_confirm) ON payment_requests TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.close_answered_custom_order_tasks(uuid,uuid,timestamptz) TO :"runtime_role";

-- TASK-094: 결제 확인 요청의 시각·카드·입금자 이름만 추가로 기록한다.
GRANT UPDATE (claimed_at,claim_card_id,depositor_name) ON payment_requests TO :"runtime_role";

-- TASK-098: 기한 지남 주문의 취소·할 일 종료·장부 대기만 제한 함수에 위임한다.
GRANT EXECUTE ON FUNCTION public.cancel_unpaid_overdue_order(uuid,uuid,timestamptz) TO :"runtime_role";

-- TASK-103: 새 금액 확인·거절 및 제한 취소 함수.
GRANT UPDATE (amount_card_id,amount_confirmed_at,amount_declined_at,close_reason,closed_at) ON payment_requests TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.finish_declined_amount(uuid,uuid,uuid,timestamptz) TO :"runtime_role";

-- TASK-099: 다시 낸 결제 안내의 이전 기한 지남 할 일 종료만 허용한다.
GRANT EXECUTE ON FUNCTION public.close_reissued_payment_overdue_task(uuid,uuid,uuid,uuid,timestamptz) TO :"runtime_role";

-- TASK-095·097: 일반 결제 확인·미입금의 좁은 업무 함수만 실행한다.
GRANT EXECUTE ON FUNCTION public.confirm_first_payment(uuid,uuid,uuid,integer,timestamptz) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.reject_payment_claim(uuid,uuid,uuid,integer,timestamptz) TO :"runtime_role";

-- TASK-096: 금액 불일치와 대조 완료만 추가로 연다. 내부 공통 잠금 함수는 열지 않는다.
GRANT EXECUTE ON FUNCTION public.mark_payment_mismatch(uuid,uuid,uuid,integer,timestamptz,integer) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.confirm_first_payment(uuid,uuid,uuid,integer,timestamptz,text) TO :"runtime_role";

-- TASK-158/A22 (0073): 보존 시각 복구는 정기 삭제 전용 연결에서만 수행한다.
REVOKE ALL ON FUNCTION public.settled_order_at(uuid,uuid),
  public.find_settled_orders(timestamptz,integer,uuid[]),
  public.finish_settled_order(uuid,uuid,timestamptz) FROM :"runtime_role";

-- TASK-102: 결제로 확인하지 않은 들어온 입금 및 대조 종료.
GRANT EXECUTE ON FUNCTION public.record_unmatched_payment(uuid,uuid,uuid,integer,timestamptz,integer,timestamptz) TO :"runtime_role";

-- TASK-101: 제작 전 결제 확인 취소 함수만 실행.
GRANT EXECUTE ON FUNCTION public.void_first_payment(uuid,uuid,uuid,integer,timestamptz,text) TO :"runtime_role";

-- TASK-123: 환불 결정/보냄의 제한 함수. 계좌 암호문은 API-060의 전용 조회만 사용한다.
GRANT SELECT (cancelled_order_id) ON refunds TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.decide_order_refund(uuid,uuid,uuid,uuid,uuid,uuid,text,text,integer,integer,jsonb,text,integer,integer,timestamptz),
  public.mark_order_refund_sent(uuid,uuid,text,text,text,text,text,text,timestamptz),
  public.read_order_refund(uuid,uuid), public.read_order_refund_account(uuid,uuid) TO :"runtime_role";

-- 항목 539: 확인 취소 뒤의 입금 확인 요청 제한 함수.
GRANT EXECUTE ON FUNCTION public.reclaim_payment_claim(uuid,uuid,uuid,integer,uuid,uuid,timestamptz,text,boolean) TO :"runtime_role";
GRANT SELECT (claim_card_id) ON payment_requests TO :"runtime_role";

-- TASK-124: 가게 사정 취소의 제한 함수만 실행.
GRANT EXECUTE ON FUNCTION public.cancel_order_by_shop(uuid,uuid,integer,timestamptz,text,timestamptz) TO :"runtime_role";

-- TASK-122: 손님 취소 계산 잠금 및 확인 카드의 제한 함수. 공통부는 실행 권한 없음.
GRANT EXECUTE ON FUNCTION public.lock_customer_cancel_source(uuid,uuid,uuid,uuid),
  public.cancel_order_by_customer(uuid,uuid,uuid,uuid,integer,text,timestamptz,timestamptz) TO :"runtime_role";

-- TASK-125: 손님 환불 계좌 쓰기만 제한 함수에 위임. 계좌/수신 시각 컬럼 직접 조회·수정 없음.
GRANT EXECUTE ON FUNCTION public.save_customer_refund_account(uuid,uuid,uuid,uuid,uuid,text,text,text,text,text) TO :"runtime_role";

-- TASK-116: 변경 요청의 읽기 및 제한된 쓰기. 직접 INSERT 권한은 주지 않는다.
GRANT SELECT (new_pickup_at,needs_owner_day,reject_reason,applied_version,applied_at,closed_at) ON change_requests TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.lock_customer_change_source(uuid,uuid,uuid,uuid,timestamptz),
  public.request_customer_change(uuid,uuid,uuid,uuid,integer,text,timestamptz,timestamptz) TO :"runtime_role";

-- TASK-117/120: 변경 요청의 제한 명령과 감소 환불 가용 금액 계산.
GRANT EXECUTE ON FUNCTION public.owner_change_wait_deadline(uuid,uuid),
  public.close_owner_change_no_answer(uuid,uuid,timestamptz),
  public.decide_owner_change(uuid,uuid,uuid,text,timestamptz,text,integer,text,text[],timestamptz),
  public.pending_change_refund_amount(uuid,uuid,uuid) TO :"runtime_role";

-- TASK-118/119/120: 차액 결제의 제한 명령. 내부 잠금·반영·닫힘은 열지 않는다.
GRANT EXECUTE ON FUNCTION public.expire_difference_payment(uuid,uuid,timestamptz),
  public.decline_difference_payment(uuid,uuid,uuid,uuid,timestamptz),
  public.reconcile_difference_payment(uuid,uuid,uuid,integer,timestamptz,text,integer,text) TO :"runtime_role";

-- TASK-133: 제작 revision 계산 및 제한 명령. 제작과 되돌림 이력에 직접 쓰기 권한은 주지 않는다.
GRANT EXECUTE ON FUNCTION public.production_revision(xid,integer),
  public.change_production_mark(uuid,uuid,uuid,text,text,boolean),
  public.clear_demo_with_production_undos(uuid,timestamptz) TO :"runtime_role";

-- TASK-136·137: 인도·미수령·폐기의 제한 명령.
GRANT EXECUTE ON FUNCTION public.record_order_disposition(uuid,uuid,uuid,text,text,text,boolean) TO :"runtime_role";

-- TASK-135: 완성 사진과 안내 스냅샷, 그 사진의 동의.
GRANT INSERT (shop_id,production_id,position,storage_key,content_type,byte_size,upload_digest),
  SELECT (upload_digest) ON completion_photos TO :"runtime_role";
GRANT INSERT (completion_photo_ids), SELECT (completion_photo_ids) ON notifications TO :"runtime_role";
GRANT INSERT (shop_id,order_id,scope,completion_photo_id,consented,decided_at,publishable)
  ON photo_consents TO :"runtime_role";

-- TASK-139·140 신고 수집과 접수
GRANT EXECUTE ON FUNCTION public.collect_customer_issue(uuid,uuid,uuid,uuid,uuid,text,boolean,timestamptz) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.read_collecting_issue(uuid,uuid,uuid) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.submit_customer_issue(uuid,uuid,uuid,uuid,uuid,uuid,timestamptz) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.attach_customer_issue_photo(uuid,uuid,uuid,uuid,uuid,integer,text,text,integer) TO :"runtime_role";

-- TASK-140 사장님 신고 상세와 에스컬레이션 건 전환
GRANT EXECUTE ON FUNCTION public.read_owner_issue_report(uuid,uuid,uuid) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.read_owner_reviews(uuid,uuid,timestamptz,uuid,integer) TO :"runtime_role";
GRANT EXECUTE ON FUNCTION public.report_issue_from_handoff(uuid,uuid,uuid,text,timestamptz) TO :"runtime_role";

-- TASK-141: 보상 결정과 접속기록 대상 조회만 허용한다.
GRANT EXECUTE ON FUNCTION public.issue_compensation_subjects(uuid,uuid,uuid),
  public.decide_owner_issue_compensation(uuid,uuid,uuid,text,text,text,integer,text,text,integer,boolean,timestamptz) TO :"runtime_role";

-- TASK-142: 신고 보상의 재제작 생성만 제한 함수로 실행한다.
GRANT EXECUTE ON FUNCTION public.decide_owner_issue_remake(uuid,uuid,uuid,text,text,timestamptz,text[],text,timestamptz)
  TO :"runtime_role";

-- TASK-146: 가게 범위 포트폴리오와 같은 손님의 카드 명령. 테이블 쓰기는 함수 안에서만 한다.
GRANT EXECUTE ON FUNCTION public.read_owner_portfolio(uuid,uuid,timestamptz,uuid),
  public.read_public_portfolio(uuid,timestamptz),
  public.publish_owner_portfolio_photo(uuid,uuid,text,uuid,timestamptz),
  public.unpublish_owner_portfolio_item(uuid,uuid,uuid,timestamptz),
  public.withdraw_customer_portfolio_consent(uuid,uuid,uuid,uuid,uuid,timestamptz) TO :"runtime_role";
