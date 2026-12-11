-- 수제케이크 주문제작: 데이터베이스 스키마 (CORTHEX 05단계 ERD)
--
-- 원본: 이 파일. 사람이 보는 곳: docs/05-erd/README.md(컨텍스트별 다이어그램과 테이블).
-- 입력: docs/04-functional-spec/spec.md(SPEC-001~079, 상태 머신 1-1~1-8, 공통 규칙 G1~G9, AI-1),
--       docs/01-domain/domain.md(CTX-001~009, TERM-001~086), docs/02-prd/requirements.md(REQ-001~266).
-- 데이터베이스: PostgreSQL. 16에서 검사함(research/cake-erd-2026-11/check_erd.py).
-- 바꾸는 법: 이 파일을 고치고 같은 변경을 db/migrations/에 새 번호로 더함. 적용한 마이그레이션은 고치지 않음.
--
-- 읽는 법
-- - 테이블마다 위에 "-- TBL-번호 이름 (컨텍스트) ← 그 테이블을 읽고 쓰는 SPEC | terms: 용어 ID" 한 줄이 있음.
--   테이블마다 COMMENT ON TABLE도 TBL 번호로 시작함. 테이블 순서는 만드는 순서(참조하는 테이블이 먼저)라 컨텍스트가 섞임.
--   컨텍스트별 목록과 테이블이 없는 용어는 맨 아래.
-- - 이름: 영어 snake_case, 테이블은 복수형. 용어집 코드 이름(TERM)에서 땀. 상태 값도 영어, 한국어 이름은 컬럼 설명에.
-- - 기본 키: 모두 uuid. 손님에게 보이는 번호는 주문번호(orders.order_no) 하나뿐(G6).
-- - 가게 나누기(G1, SPEC-068): 가게에 딸린 테이블은 모두 shop_id를 갖고, 다른 테이블을 (shop_id, 대상_id)로 참조함.
--   그래서 한 가게의 행이 다른 가게의 행을 참조할 수 없음. 참조되는 테이블은 UNIQUE (shop_id, id)를 둠. 가격표 버전에 딸린
--   옵션·도안은 (가격표 버전, 대상_id)로, 여러 값을 고르는 참조(더하는 옵션)는 연결 테이블의 행으로, 함께 맞아야 하는 쌍(상담과
--   손님)은 쌍으로 참조함(설계 재검토 M17).
-- - 시각: timestamptz(UTC로 저장, 계산은 가게 시간대, G8). 날짜만 쓰는 곳(자리·목록)은 가게 시간대의 date.
-- - 돈: 원 단위 정수(integer). 우리는 손님 돈을 받거나 보관하지 않음(REQ-079): 결제·환불 테이블은 가게 계좌에서 일어난 일의 기록.
-- - 외래 키를 지울 때: 모두 ON DELETE RESTRICT. 기록을 지우는 일은 보존 작업(SPEC-065)이 딸린 행부터 직접 함.
-- - 버전(TERM-005): 가격표·운영규정·주문 내용의 version. 이전 버전은 지우지 않음(REQ-027).
-- - 같은 요청 거르기(G2): 카카오 메시지 ID(messages), 카드 키(confirm_cards), 화면 키(request_keys: 요청 지문·처리 상태·
--   처음 결과, 06 DEC-04), 자동으로 하는 일의 이벤트 키(각 테이블의 event_key·hold_key, 형식은 docs/05-erd/README.md 4절 A33).
--   돈이 오가는 기록은 대상마다 하나를 UNIQUE로도 막음(환불의 취소한 주문·변경 요청·문제 신고·결제 안내, 결제 안내마다 확인된 결제
--   하나, 주문을 확정한 결제 orders.confirmed_payment_id, 설계 재검토 M7).
-- - 시크릿(토큰·키·비밀번호)은 어느 테이블에도 두지 않음(REQ-135). 시크릿 저장소의 이름만 둠.
-- - 앱이 지키는 규칙: 테이블 하나로 말할 수 없는 규칙(주문 확정은 결제 확인으로만(데이터베이스는 주문을 확정한 결제를 봄), 환불 합 ≤ 받은 금액,
--   하루 최대 개수 넘기지 않기 등)은 docs/05-erd/README.md 4절에 모아 두고 12단계 테스트로 봄.

CREATE EXTENSION IF NOT EXISTS btree_gist;  -- refund_tiers의 기간 중복 막기(EXCLUDE)에 씀

-- TBL-001 owners (CTX-007) ← SPEC-001, SPEC-067 | terms: TERM-044
CREATE TABLE owners (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 사장님 ID
  kakao_account_id      bigint NOT NULL,                    -- 카카오 로그인 사용자 번호. 사장님 알림을 보내는 Event API의 appUserId(SPEC-067, REQ-260). 카카오 토큰은 어디에도 두지 않음(SPEC-001, REQ-135)
  alert_channel_friend  boolean NOT NULL DEFAULT false,     -- 우리 서비스 채널 친구인지. 로그인 때의 채널 관계 조회와 알림 발송 결과로 고침. 아니면 알림은 '못 보냄'으로 할 일 목록에만(SPEC-067)
  alert_friend_checked_at timestamptz,                      -- 우리 채널 친구인지 마지막으로 본 시각(채널 관계 조회나 발송 결과, SPEC-001)
  last_login_at         timestamptz,                        -- 마지막 로그인 시각
  created_at            timestamptz NOT NULL DEFAULT now(), -- 처음 들어온 시각
  CONSTRAINT owners_kakao_account_uq UNIQUE (kakao_account_id) -- 카카오 계정 하나에 사장님 하나(R2)
);
COMMENT ON TABLE owners IS 'TBL-001 사장님(TERM-044): 카카오 로그인으로 들어오는 가게 주인';

-- TBL-002 operators (CTX-007) ← SPEC-001, SPEC-003, SPEC-078 | terms: TERM-074
CREATE TABLE operators (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 운영자 ID
  email            text NOT NULL CHECK (email ~ '^[^@[:space:]]+@[^@[:space:]]+$'), -- 운영자 계정 이메일. 비밀번호·2단계 인증 키는 인증 서비스나 시크릿 저장소에(REQ-135)
  display_name     text NOT NULL CHECK (char_length(display_name) BETWEEN 1 AND 40), -- 화면에 보일 이름
  mfa_enrolled_at  timestamptz,                        -- 2단계 인증을 켠 시각. 빈 동안 운영자 화면에 못 들어옴(R2). 인증 수단 ID와 함께 있거나 함께 비고, 바뀌면 열린 세션이 끝남(DEC-27)
  disabled_at      timestamptz,                        -- 계정을 막은 시각. 바뀌면 그 운영자의 열린 세션이 끝남(DEC-27)
  created_at       timestamptz NOT NULL DEFAULT now(), -- 만든 시각
  auth_user_id     uuid,                               -- Supabase Auth 사용자 ID(등록 도구가 씀). 비밀번호 로그인이 돌려준 사용자가 이것과 같아야 로그인됨. 바뀌면 열린 세션이 끝남
  mfa_factor_id    uuid,                               -- 등록 도구가 확인한 Supabase TOTP 인증 수단 ID. 로그인은 이 인증 수단으로만 확인하고, 바뀌면 열린 세션이 끝남(DEC-27)
  CONSTRAINT operators_auth_user_uq UNIQUE (auth_user_id), -- Supabase 사용자 하나에 운영자 하나
  CONSTRAINT operators_mfa_chk CHECK ((mfa_enrolled_at IS NULL) = (mfa_factor_id IS NULL) AND (mfa_factor_id IS NULL OR auth_user_id IS NOT NULL)) -- 2단계 인증을 켠 시각과 인증 수단은 함께, 인증 수단이 있으면 사용자도
);
CREATE UNIQUE INDEX operators_email_uq ON operators (lower(email)); -- 이메일 하나에 운영자 하나
COMMENT ON TABLE operators IS 'TBL-002 운영자(TERM-074): 우리 서비스 쪽 사람, 영업 신고를 눈으로 확인';

-- TBL-003 shops (CTX-007) ← SPEC-001, SPEC-002, SPEC-003, SPEC-006, SPEC-009, SPEC-010, SPEC-011, SPEC-017, SPEC-024, SPEC-025, SPEC-029, SPEC-030, SPEC-036, SPEC-052, SPEC-053, SPEC-068, SPEC-073, SPEC-077, SPEC-078 | terms: TERM-053
CREATE TABLE shops (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 가게 ID. 모든 기록이 이 값으로 나뉨(SPEC-068)
  owner_id                  uuid NOT NULL REFERENCES owners (id) ON DELETE RESTRICT, -- 가게 주인
  name                      text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40), -- 가게 이름
  contact_phone             text NOT NULL CHECK (contact_phone ~ '^[0-9-]{8,14}$'), -- 가게 연락처(전화번호). 예약 링크 페이지의 가게 신원 정보(REQ-239). 사장님이 가게 설정에서 바로 고침(REQ-244)
  contact_email             text NOT NULL CHECK (char_length(contact_email) BETWEEN 3 AND 100 AND contact_email ~ '^[^@[:space:]]+@[^@[:space:]]+$'), -- 전자우편주소. 예약 링크 페이지의 가게 신원 정보(REQ-239). 사장님이 가게 설정에서 바로 고침(REQ-244)
  business_address          text NOT NULL CHECK (char_length(business_address) BETWEEN 1 AND 200), -- 사업장 주소. 예약 링크 페이지와 확정 안내의 가게 신원 정보(REQ-239, REQ-242). 픽업 장소와 다를 수 있음. 사장님이 가게 설정에서 바로 고침(REQ-244)
  pickup_address            text CHECK (char_length(pickup_address) BETWEEN 1 AND 200), -- 픽업 장소(가게 위치). 전날 안내에 포함함(SPEC-052). 등록 필드(SPEC-002)에 없어 가게 설정에서 받음(SPEC-077)
  business_name             text NOT NULL CHECK (char_length(business_name) BETWEEN 1 AND 60), -- 상호. 등록 뒤에는 변경 요청을 운영자가 반영해야 바뀜(REQ-245, TBL-058)
  representative_name       text NOT NULL CHECK (char_length(representative_name) BETWEEN 1 AND 30), -- 대표자 성명. 등록 뒤에는 변경 요청을 운영자가 반영해야 바뀜(REQ-245, TBL-058)
  business_reg_no           text NOT NULL CHECK (business_reg_no ~ '^[0-9]{10}$'), -- 사업자등록번호(검증 숫자는 앱이 봄). 중복돼도 받고 운영자 화면에 중복 표시(SPEC-002). 등록 뒤에는 변경 요청을 운영자가 반영해야 바뀜(REQ-245)
  mail_order_reg_no         text CHECK (char_length(mail_order_reg_no) BETWEEN 1 AND 40), -- 통신판매업 신고번호
  mail_order_authority      text CHECK (char_length(mail_order_authority) BETWEEN 1 AND 40), -- 통신판매업 신고를 받은 기관(예: 서울특별시 마포구청). 신고번호와 함께 있음(REQ-239)
  mail_order_exemption      text CHECK (char_length(mail_order_exemption) BETWEEN 1 AND 200), -- 신고번호 대신 면제 사유
  food_license_no           text NOT NULL CHECK (char_length(food_license_no) BETWEEN 1 AND 30), -- 영업 신고 번호
  food_business_type        text NOT NULL CHECK (food_business_type IN ('instant_sale_manufacturing', 'bakery')), -- 영업 종류: 즉석판매제조·가공업, 제과점영업. 그 밖은 첫 버전에서 받지 않음
  license_photo_key         text NOT NULL,                     -- 신고증 사진 저장 위치. 그 가게 사장님과 운영자만 봄(G1, G6)
  license_status            text NOT NULL DEFAULT 'pending' CHECK (license_status IN ('pending', 'on_hold', 'verified')), -- 영업 신고: 확인 기다림·보류·확인됨(SPEC-003). 확인됨은 결제 계좌가 있고 그 예금주가 대표자·상호와 같은지 운영자가 본 뒤(REQ-197, 4절 A25)
  license_hold_reason       text CHECK (char_length(license_hold_reason) BETWEEN 1 AND 200), -- 보류 이유. 사장님은 자기 가게의 상태와 이 이유만 봄
  license_reviewed_by       uuid REFERENCES operators (id) ON DELETE RESTRICT, -- 마지막으로 확인·보류한 운영자
  license_reviewed_at       timestamptz,                       -- 마지막으로 확인·보류한 시각
  entrustment_terms_version text NOT NULL CHECK (char_length(entrustment_terms_version) BETWEEN 1 AND 20), -- 동의한 개인정보 처리 위탁·재위탁 조건의 버전(REQ-107). 동의 없이는 가게가 생기지 않음
  entrustment_consented_at  timestamptz NOT NULL,              -- 그 조건에 동의한 시각
  time_zone                 text NOT NULL DEFAULT 'Asia/Seoul', -- 가게 시간대. 시각 계산은 이 시간대로(G8)
  completion_photo_enabled  boolean NOT NULL DEFAULT false,    -- 완성 사진 보내기(SPEC-009, 기본 꺼짐)
  idle_close_hours          smallint NOT NULL DEFAULT 24 CHECK (idle_close_hours BETWEEN 1 AND 720), -- 문의 끊김까지 시간(REQ-211, 기본 24시간). 사장님이 바꾸면 저장한 때부터 씀(REQ-243)
  owner_wait_minutes        smallint NOT NULL DEFAULT 120 CHECK (owner_wait_minutes BETWEEN 10 AND 1440), -- 사장님 답 기다리는 시간(REQ-116, 기본 2시간). 바꾸면 그 뒤 시작된 기다림부터(owner_tasks.wait_due_at, REQ-243)
  daily_ai_cost_limit_krw   integer NOT NULL DEFAULT 5000 CHECK (daily_ai_cost_limit_krw BETWEEN 0 AND 1000000), -- 하루 AI 비용 한도(REQ-163, 기본 5,000원). 사장님이 정하고 바꾸면 저장한 때부터 그날 쓴 비용과 견줌(REQ-243)
  awaiting_payment_limit    smallint NOT NULL DEFAULT 2 CHECK (awaiting_payment_limit BETWEEN 0 AND 10), -- 한 손님의 결제 기다림 주문 한도(REQ-263, REQ-265, 기본 2건, 0이면 한도 없음). 기본 디자인 주문 요청 때 그 손님의 결제 기다림 주문 수와 견줌(4절 A40). 바꾸면 저장한 때부터 씀
  booking_slug              text CHECK (booking_slug ~ '^[a-z0-9][a-z0-9-]{2,39}$'), -- 예약 링크(TERM-042) 주소의 가게 몫. 낸 뒤 바뀌지 않음(SPEC-010)
  booking_issued_at         timestamptz,                       -- 예약 링크를 낸 시각
  created_at                timestamptz NOT NULL DEFAULT now(), -- 등록한 시각
  updated_at                timestamptz NOT NULL DEFAULT now(), -- 마지막으로 고친 시각
  ledger_write_enabled      boolean NOT NULL DEFAULT false, -- 관리자만 켜는 장부 쓰기 허용 여부
  CONSTRAINT shops_one_per_owner UNIQUE (owner_id),            -- 카카오 계정 하나에 가게 하나(R2, SPEC-002)
  CONSTRAINT shops_booking_slug_uq UNIQUE (booking_slug),      -- 가게마다 하나인 예약 링크
  CONSTRAINT shops_mail_order_chk CHECK (mail_order_reg_no IS NOT NULL OR mail_order_exemption IS NOT NULL), -- 통신판매업 신고번호나 면제 사유(REQ-239)
  CONSTRAINT shops_mail_order_authority_chk CHECK ((mail_order_reg_no IS NULL) = (mail_order_authority IS NULL)), -- 신고번호와 신고를 받은 기관은 함께(REQ-239)
  CONSTRAINT shops_hold_reason_chk CHECK ((license_status = 'on_hold') = (license_hold_reason IS NOT NULL)), -- 보류에는 이유가 있음(SPEC-003)
  CONSTRAINT shops_reviewed_chk CHECK (license_status = 'pending' OR (license_reviewed_by IS NOT NULL AND license_reviewed_at IS NOT NULL)), -- 확인·보류는 운영자와 시각을 남김
  CONSTRAINT shops_booking_needs_license CHECK (booking_slug IS NULL OR license_status = 'verified'), -- 영업 신고 확인 전에는 예약 링크 없음(REQ-103)
  CONSTRAINT shops_booking_issued_chk CHECK ((booking_slug IS NULL) = (booking_issued_at IS NULL))
);
CREATE INDEX shops_business_reg_no_idx ON shops (business_reg_no); -- 같은 사업자등록번호 중복 표시(SPEC-002)
CREATE INDEX shops_license_queue_idx ON shops (created_at) WHERE license_status = 'pending'; -- 운영자 확인 목록(SPEC-003)
COMMENT ON TABLE shops IS 'TBL-003 가게(TERM-053): 가게 신원 정보·영업 신고·처리 위탁 동의·예약 링크와 가게가 정하는 시간 값';

-- TBL-004 kakao_channels (CTX-007) ← SPEC-008, SPEC-010, SPEC-011, SPEC-017, SPEC-066, SPEC-068, SPEC-075 | terms: TERM-053
CREATE TABLE kakao_channels (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 채널 연결 ID
  shop_id            uuid NOT NULL REFERENCES shops (id) ON DELETE RESTRICT, -- 채널을 묶은 가게
  bot_id             text NOT NULL,                      -- 오픈빌더 설정의 기본 봇 ID. 수신 값의 끝 느낌표 하나를 제거한 뒤 가게를 찾음(SPEC-017, 06 DEC-28)
  channel_public_id  text,                               -- 채널 공개 ID. 예약 링크 페이지의 문의 버튼이 여는 채팅 주소(SPEC-011)
  status             text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'linked', 'failed', 'retired')), -- 연결 확인 중·연결됨·연결 안 됨·바꿔서 그만 받음(SPEC-008)
  check_started_at   timestamptz,                        -- '연결 확인'을 누른 시각(10분 안에 연결 문구와 버튼 블록 다섯이 와야 함)
  linked_at          timestamptz,                        -- 연결됨이 된 시각
  retired_at         timestamptz,                        -- 다른 채널로 바꿔 더 받지 않게 된 시각
  card_block_id      text CHECK (char_length(card_block_id) BETWEEN 1 AND 100), -- 가게 봇의 '확인 카드' 블록 ID. 확인 카드 버튼이 부름(SPEC-008, REQ-206)
  orderer_block_id   text CHECK (char_length(orderer_block_id) BETWEEN 1 AND 100), -- 가게 봇의 '주문자 정보' 블록 ID. 주문자 정보 카드 버튼이 부름(SPEC-072)
  allergy_block_id   text CHECK (char_length(allergy_block_id) BETWEEN 1 AND 100), -- 가게 봇의 '알레르기 답' 블록 ID. 알레르기 정보 동의 카드의 버튼이 부르고 AI를 거치지 않고 답을 받음(SPEC-075, REQ-202, REQ-206)
  depositor_block_id text CHECK (char_length(depositor_block_id) BETWEEN 1 AND 100), -- 가게 봇의 '입금자 이름' 블록 ID. 결제 확인 요청 카드 버튼이 부름(SPEC-033)
  review_block_id    text CHECK (char_length(review_block_id) BETWEEN 1 AND 100), -- 가게 봇의 '후기' 블록 ID. 후기 부탁 버튼이 부름(SPEC-061)
  verified_blocks    text[] NOT NULL DEFAULT '{}' CHECK (verified_blocks <@ ARRAY['card', 'orderer_info', 'allergy_answer', 'depositor_name', 'review']::text[]), -- 연결 확인 때 시험 버튼으로 우리 스킬에 닿은 블록(REQ-206)
  test_user_key      text CHECK (char_length(test_user_key) BETWEEN 1 AND 100), -- 연결 확인 때 연결 문구를 보낸 사용자 키. 시험 버튼과 시험 안내를 이 사용자로 함(SPEC-008, REQ-238)
  event_status       text NOT NULL DEFAULT 'unchecked' CHECK (event_status IN ('unchecked', 'checking', 'ready', 'unavailable')), -- 먼저 보내기(Event API): 아직 안 봄·시험 중·됨·안 됨. 안 되면 손님 안내는 다음 대화 때(REQ-180, REQ-181)
  event_task_id      text CHECK (char_length(event_task_id) BETWEEN 1 AND 100), -- 시험 안내의 카카오 taskId. 발송 결과 조회에 씀(REQ-182)
  event_checked_at   timestamptz,                        -- 시험 안내의 발송 결과를 받은 시각
  event_fail_reason  text CHECK (event_fail_reason IN ('app_not_linked', 'wallet_missing', 'event_block', 'event_skill', 'owner_not_friend', 'not_delivered', 'kakao_error')), -- 먼저 보내기가 안 되는 사유: 채널이 우리 앱에 연결 안 됨·월렛 없음·이벤트 이름이나 배포·안내 스킬·사장님이 가게 채널 친구 아님·닿지 않음·카카오 오류
  skill_key_version  smallint NOT NULL DEFAULT 1 CHECK (skill_key_version BETWEEN 1 AND 10000), -- 스킬 키 버전. 키는 서버 시크릿·연결 ID·버전으로 만들고 저장하지 않음(06단계 DEC-08). 사장님이 바꿀 때마다 1 늘림(REQ-237)
  skill_key_issued_at timestamptz NOT NULL DEFAULT now(), -- 지금 버전의 스킬 키를 만든 시각(REQ-237)
  previous_key_until timestamptz,                        -- 바로 앞 버전의 키도 받는 끝 시각: 바꾼 때부터 24시간까지. 바로 끊었거나 바꾼 적이 없으면 비움(REQ-237)
  claim_expires_at   timestamptz,                        -- '연결 확인 중' 선점이 풀리는 시각: 마지막 저장이나 연결 확인 시작에서 30분. 지난 뒤 다른 가게가 같은 봇을 넣으면 이 연결은 '연결 안 됨'(REQ-238)
  created_at         timestamptz NOT NULL DEFAULT now(), -- 만든 시각
  configuration_order bigint GENERATED ALWAYS AS IDENTITY NOT NULL, -- 마지막으로 고른 연결의 순번. 같은 생성 시각에도 현재 설정 하나를 찾고 스킬 키 교체만으로 선택은 바꾸지 않음(API-030/031)
  CONSTRAINT kakao_channels_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT kakao_channels_linked_chk CHECK (status <> 'linked' OR linked_at IS NOT NULL),
  CONSTRAINT kakao_channels_retired_chk CHECK ((status = 'retired') = (retired_at IS NOT NULL)),
  CONSTRAINT kakao_channels_blocks_chk CHECK (status <> 'linked' OR (card_block_id IS NOT NULL AND orderer_block_id IS NOT NULL AND allergy_block_id IS NOT NULL AND depositor_block_id IS NOT NULL AND review_block_id IS NOT NULL AND verified_blocks @> ARRAY['card', 'orderer_info', 'allergy_answer', 'depositor_name', 'review']::text[])), -- 연결됨이면 블록 ID 다섯이 있고 시험 버튼으로 모두 닿음(REQ-206)
  CONSTRAINT kakao_channels_event_chk CHECK ((event_status = 'unavailable') = (event_fail_reason IS NOT NULL) AND (event_status <> 'checking' OR event_task_id IS NOT NULL) AND (event_status NOT IN ('ready', 'unavailable') OR event_checked_at IS NOT NULL) AND (event_status = 'unchecked' OR status IN ('linked', 'retired'))), -- 시험 안내는 연결된 뒤. 안 됨에는 사유, 시험 중에는 taskId, 결과에는 받은 시각(REQ-180)
  CONSTRAINT kakao_channels_prev_key_chk CHECK (previous_key_until IS NULL OR (skill_key_version >= 2 AND previous_key_until <= skill_key_issued_at + interval '24 hours')), -- 앞 버전 키는 키를 바꾼 뒤 24시간까지만(REQ-237)
  CONSTRAINT kakao_channels_claim_chk CHECK ((status = 'pending') = (claim_expires_at IS NOT NULL)) -- 선점이 풀리는 시각은 연결 확인 중에만 있음(REQ-238)
);
CREATE UNIQUE INDEX kakao_channels_bot_active_uq ON kakao_channels (bot_id) WHERE status IN ('pending', 'linked'); -- 채널 하나는 가게 하나에만('이미 다른 가게', SPEC-008)
CREATE UNIQUE INDEX kakao_channels_one_linked_per_shop ON kakao_channels (shop_id) WHERE status = 'linked'; -- 가게마다 받는 채널 하나
CREATE INDEX kakao_channels_configuration_idx ON kakao_channels (shop_id, configuration_order DESC) WHERE status <> 'retired';

-- 다른 가게의 지난 선점을 풀 수 있는 좁은 기능. ID/내용은 반환하지 않는다.
-- 모든 채널 설정은 이 잠금 뒤 자기 가게 행을 잠근다. 봇을 맞바꿀 때 잠금 역전을 피한다.
CREATE FUNCTION claim_kakao_bot(requesting_shop uuid, requested_bot text, requested_at timestamptz) RETURNS boolean
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog AS $kakao_claim$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtextextended('siljang:kakao:channel-configuration:v1',0));
  UPDATE public.kakao_channels SET status='failed',claim_expires_at=NULL
    WHERE shop_id<>requesting_shop AND bot_id=requested_bot AND status='pending' AND claim_expires_at<=requested_at;
  RETURN NOT EXISTS (SELECT 1 FROM public.kakao_channels
    WHERE shop_id<>requesting_shop AND bot_id=requested_bot AND status IN ('pending','linked'));
END
$kakao_claim$;
REVOKE ALL ON FUNCTION claim_kakao_bot(uuid,text,timestamptz) FROM PUBLIC;

COMMENT ON TABLE kakao_channels IS 'TBL-004 카카오톡 채널 연결: 손님 메시지를 받는 가게 채널';

-- TBL-005 privacy_policies (CTX-007) ← SPEC-010, SPEC-011, SPEC-018 | terms: none
CREATE TABLE privacy_policies (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 처리방침 버전 ID
  shop_id             uuid NOT NULL REFERENCES shops (id) ON DELETE RESTRICT, -- 처리방침의 가게
  version             integer NOT NULL CHECK (version >= 1), -- 버전. 바뀌면 새 버전
  body                text NOT NULL CHECK (char_length(body) >= 1), -- 처리방침 글
  overseas_transfers  jsonb NOT NULL,                     -- 국외 이전 다섯 항목. 받는 자마다 옮기는 개인정보, 나라·시기·방법, 받는 자, 목적·보유 기간, 거부 방법·절차와 결과(REQ-141)
  published_at        timestamptz NOT NULL DEFAULT now(), -- 낸 시각. 가장 최근 버전을 예약 링크 페이지와 AI 상담 고지에 게시함(REQ-140)
  CONSTRAINT privacy_policies_version_uq UNIQUE (shop_id, version),
  CONSTRAINT privacy_policies_transfers_chk CHECK (CASE WHEN jsonb_typeof(overseas_transfers) = 'array' THEN jsonb_array_length(overseas_transfers) >= 1 ELSE false END) -- 항목이 비면 예약 링크를 내지 않음(SPEC-010)
);
COMMENT ON TABLE privacy_policies IS 'TBL-005 가게 개인정보 처리방침: 국외 이전 다섯 항목 포함, 버전으로 남김';

-- TBL-006 price_lists (CTX-002) ← SPEC-004, SPEC-010, SPEC-011, SPEC-013, SPEC-027 | terms: TERM-047
CREATE TABLE price_lists (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 가격표 버전 ID
  shop_id        uuid NOT NULL REFERENCES shops (id) ON DELETE RESTRICT, -- 가격표의 가게
  version        integer NOT NULL CHECK (version >= 1), -- 버전(TERM-005). 저장할 때마다 하나 오르고, 바꾼 것이 없으면 새 버전 없음(SPEC-004)
  created_at     timestamptz NOT NULL DEFAULT now(),    -- 이 버전을 저장한 시각
  superseded_at  timestamptz,                           -- 새 버전이 생겨 '이전 버전'이 된 시각. 빈 값이 현재 버전. 이전 버전은 읽기만(REQ-027)
  CONSTRAINT price_lists_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT price_lists_version_uq UNIQUE (shop_id, version)
);
CREATE UNIQUE INDEX price_lists_one_current ON price_lists (shop_id) WHERE superseded_at IS NULL; -- 가게마다 현재 버전 하나
COMMENT ON TABLE price_lists IS 'TBL-006 가격표(TERM-047) 버전: 옵션·옵션 규칙·도안을 버전으로 묶음';

-- TBL-007 price_options (CTX-002) ← SPEC-004, SPEC-011, SPEC-013 | terms: TERM-047
CREATE TABLE price_options (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 옵션 ID
  shop_id        uuid NOT NULL,                          -- 가게
  price_list_id  uuid NOT NULL,                          -- 가격표 버전
  option_group   text NOT NULL CHECK (option_group IN ('size', 'flavor', 'design', 'extra')), -- 크기·맛·디자인·더하는 옵션
  name           text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 30), -- 옵션 이름
  price_kind     text NOT NULL DEFAULT 'fixed' CHECK (price_kind IN ('fixed', 'from', 'range')), -- 값 표시: 확정·부터·범위
  amount         integer NOT NULL CHECK (amount BETWEEN 0 AND 10000000), -- 값(원). 범위면 아래 끝
  amount_max     integer CHECK (amount_max BETWEEN 0 AND 10000000), -- 범위의 위 끝
  in_standard    boolean NOT NULL DEFAULT true,          -- 기본 디자인 범위 안인지: 사장님이 옵션마다 고르고 가격표 버전에 함께 남음. 값이 '확정'인 옵션만 넣음(price_options_standard_fixed_chk). 범위 밖 옵션을 고르면 맞춤 주문(SPEC-004, SPEC-013, REQ-228, REQ-229)
  position       smallint NOT NULL DEFAULT 0,            -- 보이는 순서
  CONSTRAINT price_options_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT price_options_list_scope UNIQUE (price_list_id, id),
  CONSTRAINT price_options_group_key UNIQUE (price_list_id, id, option_group), -- 더하는 옵션 연결 테이블이 '더하는 옵션'만 참조하는 키(설계 재검토 M17)
  CONSTRAINT price_options_list_fk FOREIGN KEY (shop_id, price_list_id) REFERENCES price_lists (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT price_options_name_uq UNIQUE (price_list_id, option_group, name),
  CONSTRAINT price_options_range_chk CHECK ((price_kind = 'range') = (amount_max IS NOT NULL) AND (amount_max IS NULL OR amount_max >= amount)),
  CONSTRAINT price_options_standard_fixed_chk CHECK (NOT in_standard OR price_kind = 'fixed') -- '부터'·'범위' 값의 옵션은 기본 디자인 범위에 넣지 않음(SPEC-004, REQ-228)
);
COMMENT ON TABLE price_options IS 'TBL-007 가격표 옵션: 크기·맛·디자인 옵션별 값';

-- TBL-008 price_option_rules (CTX-002) ← SPEC-004, SPEC-013 | terms: TERM-047
CREATE TABLE price_option_rules (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 옵션 규칙 ID
  shop_id        uuid NOT NULL,                          -- 가게
  price_list_id  uuid NOT NULL,                          -- 가격표 버전
  rule_kind      text NOT NULL CHECK (rule_kind IN ('exclude', 'surcharge')), -- 함께 못 고름·함께 고르면 더하는 값
  option_a_id    uuid NOT NULL,                          -- 옵션 하나(같은 버전)
  option_b_id    uuid NOT NULL,                          -- 다른 옵션(같은 버전)
  amount         integer CHECK (amount BETWEEN 1 AND 10000000), -- 더하는 값(원)
  CONSTRAINT price_option_rules_list_fk FOREIGN KEY (shop_id, price_list_id) REFERENCES price_lists (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT price_option_rules_a_fk FOREIGN KEY (price_list_id, option_a_id) REFERENCES price_options (price_list_id, id) ON DELETE RESTRICT,
  CONSTRAINT price_option_rules_b_fk FOREIGN KEY (price_list_id, option_b_id) REFERENCES price_options (price_list_id, id) ON DELETE RESTRICT,
  CONSTRAINT price_option_rules_order_chk CHECK (option_a_id < option_b_id), -- 쌍은 한 순서로만 적음
  CONSTRAINT price_option_rules_pair_uq UNIQUE (price_list_id, option_a_id, option_b_id), -- 같은 조합이 허용이자 금지일 수 없음(SPEC-004)
  CONSTRAINT price_option_rules_amount_chk CHECK ((rule_kind = 'surcharge') = (amount IS NOT NULL))
);
COMMENT ON TABLE price_option_rules IS 'TBL-008 옵션 규칙: 함께 못 고르는 옵션과 더하는 값';

-- TBL-009 designs (CTX-002) ← SPEC-004, SPEC-011, SPEC-013 | terms: TERM-020
CREATE TABLE designs (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 도안 ID
  shop_id          uuid NOT NULL,                        -- 가게
  price_list_id    uuid NOT NULL,                        -- 이 도안을 담은 가격표 버전(REQ-026)
  price_option_id  uuid,                                 -- 이 도안의 값을 정하는 디자인 옵션(같은 버전)
  name             text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 30), -- 도안 이름
  image_key        text NOT NULL,                        -- 도안 그림 저장 위치(한 장 10MB, 버전마다 50장까지는 앱이 봄)
  in_standard      boolean NOT NULL DEFAULT true,        -- 기본 디자인 범위 안인지: 사장님이 도안마다 고르고 가격표 버전에 함께 남음. 값을 정하는 디자인 옵션이 범위 밖이면 넣지 않음(앱, SPEC-004, REQ-228)
  position         smallint NOT NULL DEFAULT 0,          -- 보이는 순서
  CONSTRAINT designs_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT designs_list_scope UNIQUE (price_list_id, id),
  CONSTRAINT designs_list_fk FOREIGN KEY (shop_id, price_list_id) REFERENCES price_lists (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT designs_option_fk FOREIGN KEY (price_list_id, price_option_id) REFERENCES price_options (price_list_id, id) ON DELETE RESTRICT,
  CONSTRAINT designs_name_uq UNIQUE (price_list_id, name)
);
COMMENT ON TABLE designs IS 'TBL-009 도안(TERM-020): 가게가 그릴 수 있게 정해 둔 그림, 가격표 버전에 담음';

-- TBL-010 operating_rules (CTX-002) ← SPEC-005, SPEC-010, SPEC-013, SPEC-016, SPEC-029, SPEC-032, SPEC-040, SPEC-041, SPEC-042, SPEC-043, SPEC-058, SPEC-079 | terms: TERM-017
CREATE TABLE operating_rules (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 운영규정 버전 ID
  shop_id                     uuid NOT NULL REFERENCES shops (id) ON DELETE RESTRICT, -- 가게
  version                     integer NOT NULL CHECK (version >= 1), -- 버전(TERM-005). 받은 주문은 그때 버전을 따름(REQ-030)
  quote_valid_hours           smallint NOT NULL DEFAULT 72 CHECK (quote_valid_hours BETWEEN 1 AND 720), -- 견적 유효 기한(REQ-034, 기본 안내 뒤 72시간)
  payment_due_hours           smallint NOT NULL DEFAULT 12 CHECK (payment_due_hours BETWEEN 1 AND 720), -- 결제 기한(TERM-030, REQ-218): 결제 안내가 손님에게 전해진 뒤 기본 12시간, 결제 기한 상한까지
  issue_report_hours          smallint NOT NULL DEFAULT 24 CHECK (issue_report_hours BETWEEN 1 AND 720), -- 문제 신고 기한(REQ-072, 기본 받은 뒤 24시간)
  change_deadline_hours       smallint NOT NULL CHECK (change_deadline_hours BETWEEN 1 AND 720), -- 변경 마감(TERM-076): 픽업 일시 몇 시간 전까지(SPEC-041). 기본값 없음, 가게가 넣음
  cancellation_fee_krw        integer NOT NULL DEFAULT 0 CHECK (cancellation_fee_krw BETWEEN 0 AND 10000000), -- 고정 취소 수수료(TERM-016), 0원~1,000만 원. 저장할 때는 주문 금액과 견주지 않고, 환불 계산에서 비율보다 먼저 빼며 바탕보다 크면 환불 0원(SPEC-016, 4절 A30)
  pre_production_refund_pct   smallint NOT NULL DEFAULT 100 CHECK (pre_production_refund_pct BETWEEN 0 AND 100), -- 제작 전 취소의 환불 비율: 수수료를 뺀 값에 곱하고 원 미만 버림, 기본 전액(REQ-031). 단계별 환불이 없는 버전은 맞춤 재료 주문·제작 시작 뒤 취소에도 씀(SPEC-016)
  pre_production_lowered_ack  boolean NOT NULL DEFAULT false, -- 전액보다 낮출 때 위험과 근거를 보고 '그래도 저장'을 누름(REQ-032)
  date_change_refund_basis    text NOT NULL CHECK (date_change_refund_basis IN ('original_pickup', 'new_pickup')), -- 날짜를 바꾼 주문의 환불 기준일: 처음 픽업일(주문 내용 첫 버전의 픽업 일시)·바꾼 픽업일. 단계별 환불의 남은 시간을 이 픽업 일시까지로 셈(SPEC-016). 기본값 없음, 가게가 정함
  created_at                  timestamptz NOT NULL DEFAULT now(), -- 이 버전을 확정한 시각
  superseded_at               timestamptz,               -- 새 버전이 생긴 시각. 빈 값이 현재 버전
  CONSTRAINT operating_rules_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT operating_rules_version_uq UNIQUE (shop_id, version),
  CONSTRAINT operating_rules_lowered_chk CHECK (pre_production_refund_pct = 100 OR pre_production_lowered_ack) -- 낮추면 확인한 기록이 있어야 저장(REQ-032)
);
CREATE UNIQUE INDEX operating_rules_one_current ON operating_rules (shop_id) WHERE superseded_at IS NULL; -- 가게마다 현재 버전 하나
COMMENT ON TABLE operating_rules IS 'TBL-010 운영규정(TERM-017) 버전: 계산에 쓰는 기한·수수료·비율';

-- TBL-011 rule_clauses (CTX-002) ← SPEC-005, SPEC-016, SPEC-026, SPEC-028, SPEC-041, SPEC-046, SPEC-047, SPEC-048 | terms: TERM-017
CREATE TABLE rule_clauses (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 조문 ID
  shop_id             uuid NOT NULL,                     -- 가게
  operating_rules_id  uuid NOT NULL,                     -- 운영규정 버전
  clause_key          text NOT NULL CHECK (clause_key IN ('pre_production_cancel', 'staged_refund', 'cancellation_fee', 'date_change_refund_basis', 'shop_cancel_compensation', 'other_shop_design', 'issue_report_window', 'quote_validity', 'payment_due', 'change_deadline', 'custom')), -- 템플릿의 조문 필드(REQ-031, REQ-258)나 가게가 더한 조문
  position            smallint NOT NULL CHECK (position >= 1), -- 조문 순서(제 몇 조)
  title               text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 60), -- 조문 제목
  condition_text      text NOT NULL CHECK (char_length(condition_text) BETWEEN 1 AND 1000), -- 조건
  effect_text         text NOT NULL CHECK (char_length(effect_text) BETWEEN 1 AND 1000), -- 효과. AI가 인용할 때는 이 글자 그대로(AI-1 서버 확인)
  CONSTRAINT rule_clauses_rules_fk FOREIGN KEY (shop_id, operating_rules_id) REFERENCES operating_rules (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT rule_clauses_position_uq UNIQUE (operating_rules_id, position)
);
CREATE UNIQUE INDEX rule_clauses_one_per_key ON rule_clauses (operating_rules_id, clause_key) WHERE clause_key <> 'custom'; -- 템플릿의 조문 필드는 버전마다 하나
COMMENT ON TABLE rule_clauses IS 'TBL-011 운영규정 조문: 조문마다 조건과 효과(REQ-029)';

-- TBL-012 refund_tiers (CTX-002) ← SPEC-005, SPEC-016, SPEC-040 | terms: TERM-017
CREATE TABLE refund_tiers (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 단계 ID
  shop_id             uuid NOT NULL,                     -- 가게
  operating_rules_id  uuid NOT NULL,                     -- 운영규정 버전
  hours_before_min    integer NOT NULL CHECK (hours_before_min BETWEEN 0 AND 8760), -- 취소가 기준 픽업 일시 몇 시간 전부터(이 값 포함). 남은 시간은 1시간 미만을 버림(SPEC-016)
  hours_before_max    integer CHECK (hours_before_max BETWEEN 1 AND 8760), -- 몇 시간 전까지(이 값 빼고). 빈 값은 그보다 이른 때 전부
  refund_pct          smallint NOT NULL CHECK (refund_pct BETWEEN 0 AND 100), -- 환불 비율
  CONSTRAINT refund_tiers_rules_fk FOREIGN KEY (shop_id, operating_rules_id) REFERENCES operating_rules (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT refund_tiers_span_chk CHECK (hours_before_max IS NULL OR hours_before_max > hours_before_min),
  CONSTRAINT refund_tiers_no_overlap EXCLUDE USING gist (operating_rules_id WITH =, int4range(hours_before_min, hours_before_max) WITH &&) -- 단계별 환불 기간이 중복되면 저장하지 않음(SPEC-005)
);
COMMENT ON TABLE refund_tiers IS 'TBL-012 단계별 환불: 기준 픽업 일시 몇 시간 전 취소면 몇 퍼센트. 버전마다 0시간부터 끝없음(빈 값)까지 빈 구간 없이 이어지고(앱, SPEC-005) 겹치지 않음(refund_tiers_no_overlap)';

-- TBL-013 business_calendars (CTX-002) ← SPEC-007, SPEC-010, SPEC-011, SPEC-012, SPEC-014, SPEC-024, SPEC-052, SPEC-061 | terms: TERM-048
CREATE TABLE business_calendars (
  shop_id                 uuid PRIMARY KEY REFERENCES shops (id) ON DELETE RESTRICT, -- 가게(가게마다 하나)
  closed_weekdays         smallint[] NOT NULL DEFAULT '{}' CHECK (closed_weekdays <@ ARRAY[1, 2, 3, 4, 5, 6, 7]::smallint[]), -- 요일별 휴무(1=월 … 7=일)
  daily_capacity          smallint NOT NULL CHECK (daily_capacity BETWEEN 0 AND 100), -- 하루 최대 개수(TERM-026). 바꾼 값은 그 뒤 잡는 자리에만(R4)
  order_cutoff_days       smallint NOT NULL CHECK (order_cutoff_days BETWEEN 0 AND 30), -- 주문 마감(TERM-027): 픽업일 며칠 전
  order_cutoff_time       time NOT NULL,                 -- 주문 마감: 그날 몇 시
  reply_start             time NOT NULL DEFAULT '09:00', -- 답하는 시간(TERM-080) 시작(REQ-259). 사장님 답 기다림은 이 안에서만 셈
  reply_end               time NOT NULL DEFAULT '21:00', -- 답하는 시간 끝
  day_before_notice_time  time NOT NULL DEFAULT '18:00' CHECK (day_before_notice_time BETWEEN '08:00' AND '20:50'), -- 전날 안내 시각(SPEC-052)
  review_request_time     time NOT NULL DEFAULT '11:00' CHECK (review_request_time BETWEEN '08:00' AND '20:50'), -- 후기 부탁 시각(SPEC-061, 인도한 다음 날). 바꾸면 아직 보내지 않은 후기 부탁부터 씀(REQ-243)
  updated_at              timestamptz NOT NULL DEFAULT now(), -- 마지막으로 바꾼 시각
  CONSTRAINT business_calendars_reply_chk CHECK (reply_start < reply_end) -- 시작이 끝보다 앞(SPEC-007)
);
COMMENT ON TABLE business_calendars IS 'TBL-013 영업 캘린더(TERM-048) 설정: 요일 휴무·하루 최대 개수·주문 마감·답하는 시간';

-- TBL-014 calendar_days (CTX-002) ← SPEC-007, SPEC-011, SPEC-012, SPEC-014, SPEC-015 | terms: TERM-048
CREATE TABLE calendar_days (
  shop_id             uuid NOT NULL REFERENCES shops (id) ON DELETE RESTRICT, -- 가게
  day                 date NOT NULL,                     -- 가게 시간대의 날짜
  closed              boolean NOT NULL DEFAULT false,    -- 날짜별 휴무(요일 휴무는 business_calendars)
  capacity            smallint CHECK (capacity BETWEEN 0 AND 100), -- 그날만 다른 하루 최대 개수. 빈 값은 가게 기준
  manually_closed_at  timestamptz,                       -- 사장님이 누른 그날 주문 마감(SPEC-012). 빈 값이면 열림. 다 찬 날의 마감은 잡힌 자리를 세어서 앎
  updated_at          timestamptz NOT NULL DEFAULT now(), -- 마지막으로 바꾼 시각
  PRIMARY KEY (shop_id, day)                             -- 자리를 잡을 때 이 행을 잠가 하루 최대 개수를 넘지 않게 함(G3)
);
COMMENT ON TABLE calendar_days IS 'TBL-014 영업 캘린더 날짜 행: 날짜별 휴무·마감과 가예약의 잠금 행';

-- TBL-015 payment_accounts (CTX-004) ← SPEC-003, SPEC-006, SPEC-010, SPEC-032, SPEC-078 | terms: none
CREATE TABLE payment_accounts (
  id                         uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 결제 수단 ID
  shop_id                    uuid NOT NULL REFERENCES shops (id) ON DELETE RESTRICT, -- 가게
  bank_name                  text NOT NULL CHECK (char_length(bank_name) BETWEEN 1 AND 30), -- 은행
  account_number_enc         text NOT NULL CHECK (account_number_enc ~ '^v[1-9][0-9]{0,2}:[A-Za-z0-9_-]{39,}$'), -- 가게 명의 계좌번호를 앱이 암호화한 값(키 버전:nonce·암호문·태그의 base64url, 5절 E20). 평문은 두지 않음(REQ-191). 숫자와 '-' 10~16자리 확인은 06단계 API가 함. 사장님 화면과 그 가게 손님의 결제 안내를 보일 때만 복호화하고, AI로는 마스킹함(SPEC-006)
  account_last4              text NOT NULL CHECK (account_last4 ~ '^[0-9]{4}$'), -- 계좌번호 끝 4자리. 운영자 화면은 이것만 보임(SPEC-003, SPEC-073)
  holder_name                text NOT NULL CHECK (char_length(holder_name) BETWEEN 1 AND 30), -- 예금주
  holder_mismatch_confirmed  boolean,                    -- 예금주가 상호·대표자와 다를 때 '가게 명의가 맞다'는 사장님 답. 같으면 빈 값
  holder_checked_by          uuid REFERENCES operators (id) ON DELETE RESTRICT, -- 영업 신고를 확인하며 예금주가 대표자·상호와 같은지 본 운영자(REQ-197, SPEC-003)
  holder_checked_at          timestamptz,                -- 예금주를 확인한 시각. 확인된 가게가 계좌를 바꾸면 새 예금주는 확인된 대표자·상호나 이 확인을 거친 예금주와 같아야 함(REQ-199, 4절 A25)
  card_payment_url           text CHECK (card_payment_url ~ '^https://'), -- 가게 명의 카드 결제 링크(있으면, REQ-078)
  created_at                 timestamptz NOT NULL DEFAULT now(), -- 등록한 시각
  retired_at                 timestamptz,                -- 바꿔서 그만 쓰게 된 시각. 이미 나간 결제 안내는 옛 행을 그대로 참조함
  CONSTRAINT payment_accounts_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT payment_accounts_holder_checked_chk CHECK ((holder_checked_by IS NULL) = (holder_checked_at IS NULL)) -- 예금주를 확인한 운영자와 시각은 함께
);
CREATE UNIQUE INDEX payment_accounts_one_current ON payment_accounts (shop_id) WHERE retired_at IS NULL; -- 가게마다 지금 쓰는 곳 하나
-- TASK-040/A25: 새 계좌가 등록되면 보류된 영업 신고만 다시 확인 기다림으로 바꾼다.
-- 서버 역할에 일반 승인 UPDATE 권한을 주지 않는다. 트리거 함수는 직접 호출할 수 없다.
CREATE FUNCTION payment_account_license_pending() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $payment_license$
BEGIN
  UPDATE public.shops
    SET license_status = 'pending', license_hold_reason = NULL,
        license_reviewed_by = NULL, license_reviewed_at = NULL, updated_at = NEW.created_at
    WHERE id = NEW.shop_id AND license_status = 'on_hold';
  IF FOUND THEN PERFORM public.close_license_on_hold_tasks(NEW.shop_id,NEW.created_at); END IF;
  RETURN NEW;
END
$payment_license$;
REVOKE ALL ON FUNCTION payment_account_license_pending() FROM PUBLIC;
CREATE TRIGGER payment_account_license_pending AFTER INSERT ON payment_accounts
  FOR EACH ROW EXECUTE FUNCTION payment_account_license_pending();

COMMENT ON TABLE payment_accounts IS 'TBL-015 결제 수단: 가게 명의 계좌(암호화)와 카드 결제 링크. 우리 회사 계좌는 어디에도 없음(REQ-079)';

-- TBL-016 customers (CTX-001) ← SPEC-017, SPEC-022, SPEC-029, SPEC-040, SPEC-065, SPEC-066, SPEC-068, SPEC-069 | terms: TERM-043
CREATE TABLE customers (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 손님 ID
  shop_id            uuid NOT NULL,                      -- 가게
  kakao_channel_id   uuid NOT NULL,                      -- 메시지를 보낸 가게 채널
  kakao_user_key     text,                               -- 그 채널의 카카오 사용자 키. 손님 명령은 이 키로 구분함(G1). 상담이 모두 지워지고 주문이 모두 보관 기록이 되면 지움(SPEC-065, REQ-190)
  channel_friend     boolean NOT NULL DEFAULT false,     -- 채널 친구(TERM-077)인지. 손님이 말을 걸 때마다 카카오가 알린 값으로 고치고 알리지 않았으면 친구 아님, 먼저 보낸 안내가 친구 아님으로 실패해도 친구 아님(REQ-219). 먼저 보내는 안내는 친구에게만(REQ-120)
  friend_checked_at  timestamptz,                        -- 친구 여부를 마지막으로 본 시각
  created_at         timestamptz NOT NULL DEFAULT now(), -- 처음 말을 건 시각
  purged_at          timestamptz,                        -- 카카오 사용자 키를 지운 시각(SPEC-065, REQ-190). 같은 사용자가 다시 말을 걸면 새 손님 행으로 받음
  CONSTRAINT customers_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT customers_channel_fk FOREIGN KEY (shop_id, kakao_channel_id) REFERENCES kakao_channels (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT customers_user_key_uq UNIQUE (kakao_channel_id, kakao_user_key), -- 채널의 사용자 키마다 손님 하나. 지운 키(빈 값)는 겹쳐도 됨
  CONSTRAINT customers_purged_chk CHECK ((kakao_user_key IS NULL) = (purged_at IS NOT NULL)) -- 키를 지운 손님에만 지운 시각(REQ-190)
);
COMMENT ON TABLE customers IS 'TBL-016 손님(TERM-043): 가게 채널의 카카오 사용자 하나. 이름·연락처는 주문 내용에만';

-- TBL-017 consultations (CTX-001) ← SPEC-017, SPEC-018, SPEC-022, SPEC-023, SPEC-025, SPEC-029, SPEC-065, SPEC-068, SPEC-073 | terms: TERM-046
CREATE TABLE consultations (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 상담 ID(AI 호출 기록의 대화 ID)
  shop_id                   uuid NOT NULL,               -- 가게. 채널로 찾은 가게 ID로만 읽고 씀(SPEC-068)
  customer_id               uuid NOT NULL,               -- 손님
  status                    text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'awaiting_owner', 'dropped', 'ordered', 'ended', 'deleted')), -- 열림·사장님 답 기다림·문의 끊김(TERM-075)·주문으로 전환됨·상담 끝남·지워짐(1-1). 상담 끝남과 지워짐은 다시 열지 않고 손님의 다음 말은 새 상담(REQ-189)
  ai_disclosed_at           timestamptz,                 -- AI 상담 고지(TERM-041)를 보낸 시각(REQ-002). 상담마다 한 번, 이어가는 상담에는 다시 보내지 않음(R5)
  ai_disclosed_policy_version integer,                  -- AI 상담 고지를 보낸 때 게시된 가장 최근 가게 처리방침(TBL-005)의 버전(REQ-140). 고지 시각과 함께 씀. 고지의 링크는 늘 가장 최근 버전을 보여 고지 때의 버전은 이 값으로 앎(4절 A39, 설계 재검토 RC-20)
  last_customer_message_at  timestamptz,                 -- 손님의 마지막 메시지 시각(문의 끊김 셈, REQ-211)
  dropped_at                timestamptz,                 -- 문의 끊김으로 닫은 시각(30일 지우기 셈, REQ-186)
  ended_at                  timestamptz,                 -- 상담 끝남으로 닫은 시각: 다룬 주문이 모두 끝나고 손님의 마지막 메시지 뒤 가게가 정한 시간이 지남(30일 지우기 셈, SPEC-025, REQ-189)
  turn_trace_id             text,                        -- AI 답을 만드는 중인 차례의 추적 ID. 빈 값이면 쉬는 중. 이어 온 메시지는 다음 차례에 모아 답함(3-3)
  turn_started_at           timestamptz,                 -- 그 차례를 시작한 시각
  opened_at                 timestamptz NOT NULL DEFAULT now(), -- 상담을 연 시각
  deleted_at                timestamptz,                 -- 대화·사진·주문이 되지 않은 초안을 지운 시각(SPEC-065, REQ-186). 이 행은 내용 없이 남기고 주문·AI 호출 기록(비용)이 참조함
  CONSTRAINT consultations_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT consultations_customer_key UNIQUE (shop_id, id, customer_id), -- 주문·확인 카드·손님 안내가 (상담, 손님) 쌍으로 참조하는 키: 그 상담의 손님만(설계 재검토 M17)
  CONSTRAINT consultations_customer_fk FOREIGN KEY (shop_id, customer_id) REFERENCES customers (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT consultations_disclosed_policy_fk FOREIGN KEY (shop_id, ai_disclosed_policy_version) REFERENCES privacy_policies (shop_id, version) ON DELETE RESTRICT, -- 고지한 처리방침은 그 가게의 버전(설계 재검토 RC-20)
  CONSTRAINT consultations_deleted_chk CHECK ((status = 'deleted') = (deleted_at IS NOT NULL)),
  CONSTRAINT consultations_disclosed_policy_chk CHECK ((ai_disclosed_at IS NULL) = (ai_disclosed_policy_version IS NULL)), -- 고지 시각과 고지한 처리방침 버전은 함께 있음(설계 재검토 RC-20)
  CONSTRAINT consultations_dropped_chk CHECK (status <> 'dropped' OR dropped_at IS NOT NULL),
  CONSTRAINT consultations_ended_chk CHECK (status <> 'ended' OR ended_at IS NOT NULL),
  CONSTRAINT consultations_turn_chk CHECK ((turn_trace_id IS NULL) = (turn_started_at IS NULL))
);
CREATE UNIQUE INDEX consultations_one_live_per_customer ON consultations (customer_id) WHERE status NOT IN ('ended', 'deleted'); -- 손님마다 끝나지도 지워지지도 않은 상담 하나(SPEC-017, REQ-189)
CREATE INDEX consultations_idle_idx ON consultations (last_customer_message_at) WHERE status = 'open'; -- 문의 끊김으로 닫을 상담 찾기(SPEC-025)
CREATE INDEX consultations_waiting_idle_idx ON consultations (last_customer_message_at) WHERE status = 'awaiting_owner'; -- 열린 건이 닫힌 답 기다림 상담의 문의 끊김(SPEC-025)
CREATE INDEX consultations_dropped_idx ON consultations (dropped_at) WHERE status = 'dropped'; -- 30일 지난 상담 찾기(SPEC-065)
CREATE INDEX consultations_ordered_idx ON consultations (last_customer_message_at) WHERE status = 'ordered'; -- 다룬 주문이 모두 끝나 상담 끝남으로 닫을 상담 찾기(SPEC-025)
CREATE INDEX consultations_ended_idx ON consultations (ended_at) WHERE status = 'ended'; -- 상담 끝남 뒤 30일 지난 상담 찾기(SPEC-065)
COMMENT ON TABLE consultations IS 'TBL-017 상담(TERM-046): 손님 한 사람과 가게의 대화 하나. 다룬 주문이 모두 끝나면 닫고 다음 말은 새 상담(REQ-189)';

-- API-043에서 같은 시각의 메시지와 손님 안내를 삽입 순서로 섞기 위한 공통 순번.
CREATE SEQUENCE consultation_timeline_seq AS bigint;
COMMENT ON SEQUENCE consultation_timeline_seq IS '상담 메시지·손님 안내의 공통 표시 순번';

-- TBL-018 messages (CTX-001) ← SPEC-017, SPEC-018, SPEC-019, SPEC-020, SPEC-021, SPEC-022, SPEC-065, SPEC-066, SPEC-073 | terms: TERM-046
CREATE TABLE messages (
  timeline_seq      bigint NOT NULL DEFAULT nextval('consultation_timeline_seq') CHECK (timeline_seq >= 1), -- 같은 시각의 메시지·손님 안내를 함께 정렬하는 삽입 순번(API-043, DEC-14)
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 메시지 ID
  shop_id           uuid NOT NULL,                       -- 가게
  consultation_id   uuid NOT NULL,                       -- 상담
  direction         text NOT NULL CHECK (direction IN ('inbound', 'outbound')), -- 수신·발신
  author            text NOT NULL CHECK (author IN ('customer', 'ai', 'system')), -- 손님·AI 상담·서버가 만든 글(고지·정해진 문장). 사장님 답과 먼저 보내는 안내는 notifications
  kind              text NOT NULL DEFAULT 'text' CHECK (kind IN ('text', 'photo', 'card', 'unsupported')), -- 글·사진·확인 카드·받지 않는 것(음성·파일·이모티콘)
  kakao_message_id  text,                                -- 수신 카카오 메시지의 HMAC-SHA256 중복 확인 키. 정규 봇 ID·사용자 키·블록 ID·발화·수신 2초 구간에서 만듦(REQ-132, 06 DEC-28)
  body_masked       text,                                -- 마스킹한 글: 전화·계좌·카드 번호는 플레이스홀더(SPEC-021). AI·로그는 이것만. 원래 값은 masked_values
  trace_id          text,                                -- 이 메시지를 다룬 차례의 추적 ID(ai_calls와 연결, REQ-131을 잼)
  delivery          text CHECK (delivery IN ('skill_response', 'callback', 'deferred', 'delivered_later', 'failed')), -- 나간 글이 간 길: 바로 답·콜백·다음 대화 때 전할 것·그렇게 전함·실패(SPEC-017)
  kakao_callback_enc text,                               -- 수신 메시지에 연결한 콜백 주소의 암호화 봉투(SPEC-017, DEC-29)
  kakao_callback_deadline_at timestamptz,                 -- 수신 뒤 최대 55초의 콜백 처리 기한
  kakao_callback_claim_until timestamptz,                 -- 같은 콜백을 중복 실행하지 않도록 잡은 끝 시각
  created_at        timestamptz NOT NULL DEFAULT now(),  -- 받은 시각이나 만든 시각
  sent_at           timestamptz,                         -- 나간 글을 보낸 시각
  CONSTRAINT messages_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT messages_consultation_fk FOREIGN KEY (shop_id, consultation_id) REFERENCES consultations (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT messages_kakao_id_uq UNIQUE (shop_id, kakao_message_id), -- 같은 카카오 요청은 한 번만(REQ-132)
  CONSTRAINT messages_author_chk CHECK ((direction = 'inbound') = (author = 'customer')),
  CONSTRAINT messages_kakao_id_chk CHECK ((direction = 'inbound') = (kakao_message_id IS NOT NULL)),
  CONSTRAINT messages_delivery_chk CHECK ((direction = 'outbound') = (delivery IS NOT NULL)),
  CONSTRAINT messages_kakao_callback_chk CHECK (
    (kakao_callback_enc IS NULL AND kakao_callback_deadline_at IS NULL AND kakao_callback_claim_until IS NULL)
    OR (direction = 'inbound'
        AND kakao_callback_enc IS NOT NULL
        AND kakao_callback_enc ~ '^v[1-9][0-9]{0,2}:[A-Za-z0-9_-]{39,}$'
        AND kakao_callback_deadline_at IS NOT NULL
        AND kakao_callback_deadline_at > created_at
        AND kakao_callback_deadline_at <= created_at + interval '55 seconds'
        AND (kakao_callback_claim_until IS NULL OR kakao_callback_claim_until <= kakao_callback_deadline_at))
  )
);
CREATE UNIQUE INDEX messages_timeline_seq_uq ON messages (timeline_seq); -- 공통 표시 순번의 중복 방지
CREATE INDEX messages_timeline_page_idx ON messages (shop_id, consultation_id, created_at, timeline_seq); -- 상담 대화의 시각·표시 순번 페이지(API-043)
CREATE INDEX messages_consultation_idx ON messages (consultation_id, created_at); -- 상담의 최근 대화(AI-1의 최근 20차례)
CREATE INDEX messages_deferred_idx ON messages (consultation_id) WHERE delivery = 'deferred'; -- 다음 대화 때 먼저 전할 답(SPEC-017)
CREATE INDEX messages_kakao_callback_deadline_idx ON messages (kakao_callback_deadline_at) WHERE kakao_callback_enc IS NOT NULL; -- 만료한 콜백 주소의 암호화 봉투를 지우는 데 씀
COMMENT ON TABLE messages IS 'TBL-018 상담 대화: 들어온 손님 말과 나간 답, 마스킹한 글만 둠';

-- TBL-019 masked_values (CTX-001) ← SPEC-021, SPEC-022, SPEC-049, SPEC-065, SPEC-068, SPEC-073 | terms: none
CREATE TABLE masked_values (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 마스킹한 값 ID
  shop_id          uuid NOT NULL,                        -- 가게
  consultation_id  uuid NOT NULL,                        -- 상담. 플레이스홀더 번호는 상담 안에서 바뀌지 않음
  kind             text NOT NULL CHECK (kind IN ('phone', 'account', 'card', 'long_number')), -- 전화번호·계좌번호·카드번호·8자리 넘는 긴 숫자(주민등록번호처럼 보이는 숫자 포함). 나누는 규칙은 SPEC-021
  placeholder      text NOT NULL CHECK (placeholder ~ '^\[(전화번호|계좌번호|카드번호|긴숫자)[0-9]{1,3}\]$'), -- 플레이스홀더, 예: [전화번호1]
  original_enc     text CHECK (original_enc ~ '^v[1-9][0-9]{0,2}:[A-Za-z0-9_-]{39,}$'), -- 원래 값을 앱이 암호화한 값(5절 E20). 전화번호·계좌번호만 둠(REQ-191). 그 가게 사장님 화면과 사유를 적고 연 운영자에게만(REQ-193, SPEC-073)
  value_hmac       text CHECK (value_hmac ~ '^[0-9a-f]{64}$'), -- 같은 값 찾기: 원래 값 대신 비밀 키로 만든 HMAC-SHA256(5절 E20). 전화번호·계좌번호만
  last4            text CHECK (last4 ~ '^[0-9]{4}$'), -- 끝 4자리(운영자 화면의 가린 값, SPEC-073). 카드번호는 이것만 둠. 긴 숫자는 두지 않음(REQ-192)
  created_at       timestamptz NOT NULL DEFAULT now(),   -- 처음 마스킹한 시각
  CONSTRAINT masked_values_consultation_fk FOREIGN KEY (shop_id, consultation_id) REFERENCES consultations (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT masked_values_placeholder_uq UNIQUE (consultation_id, placeholder),
  CONSTRAINT masked_values_value_uq UNIQUE (consultation_id, kind, value_hmac), -- 같은 전화번호·계좌번호는 같은 플레이스홀더(해시로 봄). 해시가 없는 카드번호·긴 숫자는 나올 때마다 새 번호
  CONSTRAINT masked_values_kept_chk CHECK ((kind IN ('phone', 'account')) = (original_enc IS NOT NULL)), -- 원래 값은 전화번호·계좌번호만. 카드번호와 긴 숫자는 원래 값을 두지 않음(REQ-192)
  CONSTRAINT masked_values_hmac_chk CHECK ((original_enc IS NULL) = (value_hmac IS NULL)), -- 원래 값이 있으면 해시도 있음
  CONSTRAINT masked_values_last4_chk CHECK ((kind = 'long_number') = (last4 IS NULL)) -- 긴 숫자만 끝 4자리도 두지 않음
);
COMMENT ON TABLE masked_values IS 'TBL-019 마스킹 원본 값: 플레이스홀더와 암호화한 원래 값(전화번호·계좌번호)과 끝 4자리, 그 가게 사장님 화면과 사유를 적고 연 운영자에게만';

-- TBL-020 order_drafts (CTX-001) ← SPEC-013, SPEC-019, SPEC-020, SPEC-025, SPEC-027, SPEC-028, SPEC-029, SPEC-065, SPEC-072, SPEC-075 | terms: TERM-003, TERM-057
CREATE TABLE order_drafts (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 초안 ID
  shop_id               uuid NOT NULL,                   -- 가게
  consultation_id       uuid NOT NULL,                   -- 상담
  status                text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'submitted')), -- 채우는 중·주문 요청됨
  revision              integer NOT NULL DEFAULT 1 CHECK (revision >= 1), -- 고칠 때마다 오르는 번호(버전이 아님, TERM-003). 주문 요청 카드가 이 값에 묶임(SPEC-028)
  price_list_id         uuid,                            -- 옵션을 고른 가격표 버전
  pickup_day            date,                            -- 원하는 픽업 날짜(가게 시간대). 날짜만 알아도 남김(SPEC-014, SPEC-020, 설계 재검토 M17)
  pickup_time           time,                            -- 원하는 픽업 시각(가게 시간대). 비어 있으면 아직 모름. 주문 요청 때 날짜와 합쳐 가게 시간대로 픽업 일시(orders.pickup_at)를 만듦(SPEC-029)
  courier_pickup        boolean NOT NULL DEFAULT false,  -- 손님이 부른 퀵(TERM-024)으로 받겠다고 함. 말이 없으면 매장 픽업
  size_option_id        uuid,                            -- 크기
  flavor_option_id      uuid,                            -- 맛
  design_option_id      uuid,                            -- 디자인 옵션
  design_id             uuid,                            -- 고른 도안
  design_notes          text CHECK (char_length(design_notes) <= 500), -- 손님이 말한 디자인 설명
  lettering             text CHECK (char_length(lettering) <= 50), -- 문구(TERM-021), 50자까지(AI-1)
  colors                text CHECK (char_length(colors) <= 100), -- 색
  allergy_answer        text CHECK (char_length(allergy_answer) BETWEEN 1 AND 200), -- 알레르기 답('없음'도 답, REQ-200). 알레르기 정보에 동의한 뒤 전용 블록으로 AI를 거치지 않고 받음(SPEC-075, REQ-202). AI로 보내지 않고(REQ-204) 이 주문 밖에서 쓰지 않음(REQ-236)
  allergy_consent       text CHECK (allergy_consent IN ('agreed', 'declined', 'not_required')), -- 알레르기 정보 동의: 동의함·동의 안 함·동의 필요 없음(배포 설정으로 동의 단계를 끔, REQ-205). 비어 있으면 아직 묻지 않음(SPEC-075). 잠정, 5-2 질문 4
  allergy_consent_version text CHECK (char_length(allergy_consent_version) BETWEEN 1 AND 20), -- 손님이 본 알레르기 정보 동의 글의 버전. 동의함·동의 안 함에만(REQ-201)
  allergy_consent_at    timestamptz,                     -- 동의함·동의 안 함을 누른 시각, 동의 필요 없음이면 알레르기 답 블록을 연 시각(REQ-201, REQ-205)
  excluded_ingredients  text CHECK (char_length(excluded_ingredients) <= 200), -- 빼야 할 재료
  customer_name         text CHECK (char_length(customer_name) BETWEEN 1 AND 30), -- 주문자 이름(SPEC-064·065가 말하는 주문의 이름). 주문 요청 확인 카드 전에 AI를 거치지 않는 입력으로 받음(SPEC-072, REQ-175). AI로 보내지 않음(REQ-178)
  customer_phone        text CHECK (customer_phone ~ '^[0-9-]{8,14}$'), -- 주문자 연락처(픽업·급한 연락). 주문 요청 확인 카드 전에 AI를 거치지 않는 입력으로 받음(SPEC-072, REQ-175). AI로 보내지 않음(REQ-178)
  order_kind            text CHECK (order_kind IN ('standard', 'custom')), -- 가게 규칙이 가른 주문 종류(견적과 같음, SPEC-013). 기본 디자인 범위 밖 옵션·도안, 참고 사진(SPEC-019), 빼야 할 재료, '부터'·'범위' 값이 하나라도 있으면 맞춤(REQ-229)
  created_at            timestamptz NOT NULL DEFAULT now(), -- 만든 시각
  updated_at            timestamptz NOT NULL DEFAULT now(), -- 마지막으로 고친 시각
  CONSTRAINT order_drafts_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT order_drafts_list_key UNIQUE (shop_id, id, price_list_id), -- 더하는 옵션(order_draft_extras)이 초안과 같은 가격표 버전을 참조하는 키(설계 재검토 M17)
  CONSTRAINT order_drafts_consultation_fk FOREIGN KEY (shop_id, consultation_id) REFERENCES consultations (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_drafts_list_fk FOREIGN KEY (shop_id, price_list_id) REFERENCES price_lists (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_drafts_size_fk FOREIGN KEY (price_list_id, size_option_id) REFERENCES price_options (price_list_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_drafts_flavor_fk FOREIGN KEY (price_list_id, flavor_option_id) REFERENCES price_options (price_list_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_drafts_design_option_fk FOREIGN KEY (price_list_id, design_option_id) REFERENCES price_options (price_list_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_drafts_design_fk FOREIGN KEY (price_list_id, design_id) REFERENCES designs (price_list_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_drafts_options_need_list_chk CHECK (price_list_id IS NOT NULL OR (size_option_id IS NULL AND flavor_option_id IS NULL AND design_option_id IS NULL AND design_id IS NULL)), -- 옵션은 버전과 함께. 더하는 옵션은 연결 테이블이 초안의 버전을 외래 키로 묶음(order_draft_extras_draft_fk)
  CONSTRAINT order_drafts_pickup_time_chk CHECK (pickup_time IS NULL OR pickup_day IS NOT NULL), -- 날짜 없이 시각만 있는 초안은 없음(설계 재검토 M17)
  CONSTRAINT order_drafts_allergy_consent_chk CHECK ((allergy_consent IS NULL) = (allergy_consent_at IS NULL) AND coalesce(allergy_consent IN ('agreed', 'declined'), false) = (allergy_consent_version IS NOT NULL)), -- 동의의 답에는 시각이, 동의함·동의 안 함에는 동의 글 버전이(REQ-201)
  CONSTRAINT order_drafts_allergy_answer_chk CHECK (allergy_answer IS NULL OR coalesce(allergy_consent IN ('agreed', 'not_required'), false)) -- 알레르기 답은 동의한 뒤나 동의 단계를 끈 배포에서만(REQ-200, REQ-203, REQ-205)
);
CREATE UNIQUE INDEX order_drafts_one_active ON order_drafts (consultation_id) WHERE status = 'active'; -- 상담마다 채우는 초안 하나
COMMENT ON TABLE order_drafts IS 'TBL-020 주문서 초안(TERM-003): 상담에서 AI가 대화로 채우는 주문 항목';

-- TBL-021 reference_photos (CTX-001) ← SPEC-013, SPEC-019, SPEC-031, SPEC-065 | terms: TERM-019
CREATE TABLE reference_photos (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 사진 ID
  shop_id       uuid NOT NULL,                           -- 가게
  draft_id      uuid NOT NULL,                           -- 붙인 주문서 초안(REQ-003). 주문이 되면 주문이 이 초안을 참조함
  message_id    uuid NOT NULL,                           -- 사진이 온 메시지
  position      smallint NOT NULL DEFAULT 1 CHECK (position BETWEEN 1 AND 10), -- 메시지 안 순서(상담마다 10장까지는 앱이 봄)
  storage_key   text NOT NULL,                           -- 저장 위치. 그 가게 사장님 화면과 그 상담에만 보이고 AI 모델로 보내지 않음(3-3)
  content_type  text NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/heic', 'image/webp')), -- 사진 종류
  byte_size     integer NOT NULL CHECK (byte_size BETWEEN 1 AND 20971520), -- 크기(20MB까지)
  created_at    timestamptz NOT NULL DEFAULT now(),      -- 받은 시각
  CONSTRAINT reference_photos_draft_fk FOREIGN KEY (shop_id, draft_id) REFERENCES order_drafts (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT reference_photos_message_fk FOREIGN KEY (shop_id, message_id) REFERENCES messages (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT reference_photos_message_uq UNIQUE (message_id, position) -- 같은 메시지의 사진은 한 번만(SPEC-019)
);
COMMENT ON TABLE reference_photos IS 'TBL-021 참고 사진(TERM-019): 손님이 원하는 디자인을 보여 준 사진';

-- TBL-022 quotes (CTX-001) ← SPEC-013, SPEC-020, SPEC-025, SPEC-027, SPEC-028, SPEC-031, SPEC-032, SPEC-065, SPEC-076 | terms: TERM-013, TERM-058
CREATE TABLE quotes (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 견적 ID
  shop_id             uuid NOT NULL,                     -- 가게
  draft_id            uuid NOT NULL,                     -- 계산한 주문서 초안
  draft_revision      integer NOT NULL CHECK (draft_revision >= 1), -- 계산할 때 초안의 고친 번호
  price_list_id       uuid NOT NULL,                     -- 계산한 가격표 버전(REQ-007)
  operating_rules_id  uuid NOT NULL,                     -- 유효 기한을 정한 운영규정 버전
  order_kind          text NOT NULL CHECK (order_kind IN ('standard', 'custom')), -- 기본 디자인·맞춤: 고른 옵션·도안이 모두 그 버전의 기본 디자인 범위 안이고 참고 사진·빼야 할 재료가 없고 표시 방식이 '확정'일 때만 기본 디자인(quotes_standard_fixed_chk, SPEC-013, REQ-229)
  display_kind        text NOT NULL CHECK (display_kind IN ('fixed', 'from', 'range')), -- 표시 방식: 확정·부터·범위(REQ-006). 고른 옵션에 '부터'가 있으면 부터, 아니고 '범위'가 있으면 범위(SPEC-013)
  amount              integer NOT NULL CHECK (amount BETWEEN 0 AND 10000000), -- 금액: 고른 옵션 값(범위면 아래 끝)과 더하는 값의 합. '부터'·'범위'면 아래 끝이고 맞춤 주문의 최종 금액은 이 값 이상(SPEC-031, REQ-230)
  amount_max          integer CHECK (amount_max BETWEEN 0 AND 10000000), -- 범위의 위 끝: 범위 옵션의 위 끝과 나머지 값의 합. 사장님이 정한 금액이 이보다 높으면 손님이 새 금액을 확인(SPEC-076)
  basis               jsonb NOT NULL,                    -- 근거: 쓴 옵션 행과 규칙. 사장님 화면에 전부, 손님에게는 금액·표시 방식·유효 기한만(SPEC-013)
  valid_until         timestamptz NOT NULL,              -- 유효 기한(기본 안내 뒤 72시간). 그 전에 가격표 버전이 바뀌면 만료됨(TERM-013)
  quoted_at           timestamptz NOT NULL DEFAULT now(), -- 안내한 시각
  CONSTRAINT quotes_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT quotes_draft_fk FOREIGN KEY (shop_id, draft_id) REFERENCES order_drafts (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT quotes_list_fk FOREIGN KEY (shop_id, price_list_id) REFERENCES price_lists (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT quotes_rules_fk FOREIGN KEY (shop_id, operating_rules_id) REFERENCES operating_rules (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT quotes_range_chk CHECK ((display_kind = 'range') = (amount_max IS NOT NULL) AND (amount_max IS NULL OR amount_max >= amount)),
  CONSTRAINT quotes_standard_fixed_chk CHECK (order_kind = 'custom' OR display_kind = 'fixed'), -- 기본 디자인 주문의 견적은 '확정'만(SPEC-013, REQ-229)
  CONSTRAINT quotes_validity_chk CHECK (valid_until > quoted_at)
);
CREATE INDEX quotes_draft_idx ON quotes (draft_id, quoted_at); -- 초안의 마지막 견적
COMMENT ON TABLE quotes IS 'TBL-022 견적(TERM-013): 가게 규칙이 계산한 금액과 근거, 버전과 유효 기한';

-- TBL-023 orders (CTX-003) ← SPEC-013, SPEC-016, SPEC-024, SPEC-025, SPEC-029, SPEC-030, SPEC-031, SPEC-034, SPEC-036, SPEC-037, SPEC-038, SPEC-039, SPEC-040, SPEC-041, SPEC-042, SPEC-045, SPEC-046, SPEC-047, SPEC-048, SPEC-050, SPEC-052, SPEC-054, SPEC-055, SPEC-056, SPEC-059, SPEC-060, SPEC-061, SPEC-062, SPEC-064, SPEC-065, SPEC-068, SPEC-070, SPEC-073, SPEC-076, SPEC-079 | terms: TERM-001
CREATE TABLE orders (
  id                       uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 주문 ID(손님에게 보이지 않음)
  shop_id                  uuid NOT NULL,                -- 가게
  order_no                 text NOT NULL CHECK (order_no ~ '^[0-9A-Z]{6,8}$'), -- 주문번호(TERM-081): 손님에게 보이는 유일한 번호. 영문 대문자·숫자 6~8자(SPEC-029). 차례 번호가 아닌 무작위라 주문 수가 드러나지 않음(G6)
  customer_id              uuid NOT NULL,                -- 요청한 카카오 사용자. 변경·취소·신고는 이 사용자만(REQ-062)
  consultation_id          uuid NOT NULL,                -- 요청한 상담
  draft_id                 uuid,                         -- 요청한 주문서 초안. 참고 사진은 이 초안에 붙어 있음. 재제작 주문은 빈 값
  kind                     text NOT NULL CHECK (kind IN ('standard', 'custom')), -- 기본 디자인 주문(TERM-039)·맞춤 주문(TERM-038). 가게 규칙이 가른 값
  status                   text NOT NULL CHECK (status IN ('requested', 'awaiting_payment', 'payment_overdue', 'confirmed', 'received', 'no_pickup', 'rejected', 'cancelled')), -- 주문 요청됨·결제 기다림·결제 기한 지남·확정·받음(픽업 완료됨·퀵으로 보냄)·미수령·거절됨·취소됨(1-2)
  version                  integer NOT NULL DEFAULT 1 CHECK (version >= 1), -- 주문 내용의 지금 버전(TERM-005). 카드·변경 요청이 이 값에 묶임(G3, G9). 상태만 바꾸는 쓰기에는 오르지 않아 동시 쓰기는 잠금 번호(lock_version)로 견줌(A6)
  price_list_id            uuid NOT NULL,                -- 금액을 계산한 가격표 버전(REQ-030)
  operating_rules_id       uuid NOT NULL,                -- 동의한 운영규정 버전. 환불·변경 마감은 이 버전으로(REQ-030, REQ-055)
  details_confirmed_at     timestamptz,                  -- 주문 내용 확인(TERM-009)한 시각
  terms_consented_at       timestamptz,                  -- 취소·환불 규정 동의(TERM-040)한 시각. 주문 요청과 같은 행에 함께 남겨 하나만 남을 수 없음(REQ-054)
  pickup_at                timestamptz NOT NULL,         -- 픽업 일시(TERM-023). 현재 버전의 주문 내용과 같음(orders_current_details_fk)
  pickup_day               date NOT NULL,                -- 가게 시간대의 픽업 날짜(자리·목록용, 픽업 일시에서 셈)
  amount                   integer NOT NULL CHECK (amount BETWEEN 0 AND 10000000), -- 현재 버전의 금액(원). 현재 버전의 주문 내용과 같음(orders_current_details_fk)
  requested_at             timestamptz NOT NULL DEFAULT now(), -- 주문 요청(TERM-010) 시각
  accepted_at              timestamptz,                  -- 사장님 수락(TERM-011) 시각. 1-2에 수락 상태가 없어 상태가 아닌 시각으로 둠
  accepted_version         integer,                      -- 수락한 버전. 결제 안내 금액의 기준(REQ-076)
  confirmed_at             timestamptz,                  -- 주문 확정(TERM-012) 시각. 결제 확인됨으로만(REQ-060). 받음·미수령의 시각은 productions에
  confirmed_payment_id     uuid,                         -- 주문을 확정한 확인된 결제(첫 결제나 다시 낸 결제, SPEC-034, SPEC-036). 주문 확정 뒤 상태면 꼭 있음(재제작 주문은 빼고). 그 결제 확인을 취소하면 비우고 결제 기다림으로 돌림(SPEC-070, 트리거 payments_confirmed_void, 설계 재검토 M7)
  rejected_at              timestamptz,                  -- 맞춤 주문을 거절한 시각
  reject_reason            text CHECK (char_length(reject_reason) <= 200), -- 거절 사유
  cancelled_at             timestamptz,                  -- 취소된 시각
  cancel_kind              text CHECK (cancel_kind IN ('customer', 'shop', 'no_payment', 'no_answer')), -- 손님이 취소함·가게 사정으로 취소됨·결제 없어 취소됨(사장님이 고르거나 픽업 일시까지 고르지 않음, REQ-217)·답 없어 닫힘(맞춤 주문 요청에 그 픽업 날짜의 주문 마감까지 사장님 답이 없음, REQ-213)
  cancel_reason            text CHECK (char_length(cancel_reason) BETWEEN 1 AND 200), -- 가게 사정 취소의 사유(SPEC-048)
  remake_of_order_id       uuid,                         -- 재제작(TERM-034) 주문이면 돈을 낸 원래 주문(R21). 재제작 주문을 가리키지 않음(트리거 orders_remake_root). 가격표·운영규정 버전은 원래 주문 것(SPEC-060, 4절 A31)
  finished_at              timestamptz,                  -- 주문이 끝난 시각: 받음·미수령·거절됨·취소됨이고 보내지 않은 환불·열린 신고·변경 요청·결제 안내·할 일이 없고, 원래 주문은 끝나지 않은 재제작 주문도 없음(SPEC-025, SPEC-060, SPEC-065, 트리거 orders_remake_finish). 그 뒤 늦은 신고나 들어온 입금 대조로 다시 열리면 개인정보를 지우기 전까지는 비움(A22)
  personal_data_purged_at  timestamptz,                  -- 끝나고 30일 뒤 개인정보를 지우고 보관 기록(kept_records)으로 나눈 시각(SPEC-065, REQ-185, REQ-187). 이 주문은 화면·API·AI가 읽지 않음(A22)
  updated_at               timestamptz NOT NULL DEFAULT now(), -- 마지막으로 바뀐 시각
  lock_version             integer NOT NULL DEFAULT 1 CHECK (lock_version >= 1), -- 잠금 번호: 이 행을 쓸 때마다(상태·시각·금액·버전) 하나 오름. 읽은 값과 같을 때만 씀(A6, E15, 설계 재검토 H12). 06단계 주문의 revision(DEC-05)
  CONSTRAINT orders_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT orders_no_uq UNIQUE (shop_id, order_no),
  CONSTRAINT orders_draft_uq UNIQUE (draft_id),         -- 초안 하나에 주문 하나
  CONSTRAINT orders_customer_fk FOREIGN KEY (shop_id, customer_id) REFERENCES customers (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT orders_consultation_fk FOREIGN KEY (shop_id, consultation_id, customer_id) REFERENCES consultations (shop_id, id, customer_id) ON DELETE RESTRICT, -- 요청한 상담과 그 상담의 손님(설계 재검토 M17)
  CONSTRAINT orders_draft_fk FOREIGN KEY (shop_id, draft_id) REFERENCES order_drafts (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT orders_list_fk FOREIGN KEY (shop_id, price_list_id) REFERENCES price_lists (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT orders_rules_fk FOREIGN KEY (shop_id, operating_rules_id) REFERENCES operating_rules (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT orders_remake_fk FOREIGN KEY (shop_id, remake_of_order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT orders_consent_chk CHECK (remake_of_order_id IS NOT NULL OR (draft_id IS NOT NULL AND details_confirmed_at IS NOT NULL AND terms_consented_at IS NOT NULL)), -- 내용 확인·규정 동의 없이는 주문 요청 없음(REQ-053, REQ-054)
  CONSTRAINT orders_remake_chk CHECK (remake_of_order_id IS NULL OR (draft_id IS NULL AND amount = 0)), -- 재제작은 결제 없는 주문(REQ-074)
  CONSTRAINT orders_amount_paid_chk CHECK (remake_of_order_id IS NOT NULL OR amount >= 1), -- 재제작이 아닌 주문은 1원부터: 결제 안내가 1원부터라 0원 견적은 주문 요청을 남기지 않고 에스컬레이션(SPEC-029, 설계 재검토 RC-19)
  CONSTRAINT orders_requested_custom_chk CHECK (status <> 'requested' OR kind = 'custom'), -- 사장님 답을 기다리는 요청은 맞춤 주문만. 기본 디자인은 바로 결제 기다림(1-2)
  CONSTRAINT orders_accept_custom_chk CHECK (kind = 'custom' OR accepted_at IS NULL), -- 수락은 맞춤 주문만(TERM-011)
  CONSTRAINT orders_accepted_before_payment_chk CHECK (kind <> 'custom' OR remake_of_order_id IS NOT NULL OR status IN ('requested', 'rejected', 'cancelled') OR accepted_at IS NOT NULL), -- 맞춤 주문은 수락 뒤에만 결제로(REQ-058)
  CONSTRAINT orders_accepted_version_chk CHECK ((accepted_at IS NULL) = (accepted_version IS NULL)),
  CONSTRAINT orders_confirmed_chk CHECK (status NOT IN ('confirmed', 'received', 'no_pickup') OR confirmed_at IS NOT NULL), -- 확정 시각 없이 주문 확정 뒤 상태 없음
  CONSTRAINT orders_confirmed_payment_chk CHECK ((status NOT IN ('confirmed', 'received', 'no_pickup') OR confirmed_payment_id IS NOT NULL OR remake_of_order_id IS NOT NULL) AND (confirmed_payment_id IS NULL OR confirmed_at IS NOT NULL)), -- 주문 확정 뒤 상태면 주문을 확정한 결제가 있음(재제작 주문은 빼고). 주문 확정은 결제 확인으로만(REQ-060, 설계 재검토 M7)
  CONSTRAINT orders_rejected_chk CHECK ((status = 'rejected') = (rejected_at IS NOT NULL)),
  CONSTRAINT orders_rejected_custom_chk CHECK (status <> 'rejected' OR kind = 'custom'),
  CONSTRAINT orders_cancel_chk CHECK ((status = 'cancelled') = (cancelled_at IS NOT NULL AND cancel_kind IS NOT NULL)),
  CONSTRAINT orders_shop_cancel_reason_chk CHECK ((cancel_kind IS NOT DISTINCT FROM 'shop') = (cancel_reason IS NOT NULL) OR (cancel_kind='shop' AND personal_data_purged_at IS NOT NULL AND cancel_reason IS NULL)), -- 가게 사정 취소에는 개인정보 삭제 전까지 사유(SPEC-048)
  CONSTRAINT orders_no_answer_chk CHECK (cancel_kind IS DISTINCT FROM 'no_answer' OR (kind = 'custom' AND accepted_at IS NULL AND remake_of_order_id IS NULL)), -- 답 없어 닫힘은 수락하지 않은 맞춤 주문 요청만(REQ-213)
  CONSTRAINT orders_finished_chk CHECK (finished_at IS NULL OR status IN ('received', 'no_pickup', 'rejected', 'cancelled')), -- 끝난 주문은 받음·미수령·거절됨·취소됨 가운데 하나(SPEC-025)
  CONSTRAINT orders_purged_chk CHECK (personal_data_purged_at IS NULL OR finished_at IS NOT NULL) -- 개인정보를 지운 주문은 끝난 주문이고 다시 열지 않음(SPEC-065, A22)
);
CREATE INDEX orders_customer_idx ON orders (customer_id, requested_at); -- 내 주문(SPEC-040)
CREATE INDEX orders_day_idx ON orders (shop_id, pickup_day, status); -- 날짜별 제작 목록·오늘·내일 픽업(SPEC-050, SPEC-052, SPEC-054)
CREATE INDEX orders_owner_queue_idx ON orders (shop_id, status) WHERE status IN ('requested', 'payment_overdue'); -- 사장님이 정할 주문(SPEC-031, SPEC-037)
CREATE INDEX orders_purge_due_idx ON orders (finished_at) WHERE finished_at IS NOT NULL AND personal_data_purged_at IS NULL; -- 끝나고 30일 지난 주문 찾기(SPEC-065)
CREATE INDEX orders_day_before_idx ON orders (confirmed_at) WHERE status = 'confirmed' AND personal_data_purged_at IS NULL; -- 픽업 전날 가게 시각의 안내 대상(SPEC-052)
COMMENT ON TABLE orders IS 'TBL-023 주문(TERM-001): 주문 요청부터 확정·변경·취소·받음까지의 상태와 버전';

-- TBL-024 confirm_cards (CTX-001) ← SPEC-028, SPEC-029, SPEC-033, SPEC-040, SPEC-041, SPEC-046, SPEC-053, SPEC-057, SPEC-058, SPEC-063, SPEC-065, SPEC-069, SPEC-072, SPEC-075, SPEC-076 | terms: none
CREATE TABLE confirm_cards (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 카드 ID
  shop_id          uuid NOT NULL,                        -- 가게
  consultation_id  uuid NOT NULL,                        -- 카드를 보낸 상담
  customer_id      uuid NOT NULL,                        -- 카드를 받은 사용자. 이 사용자만 누름(G9)
  card_key         text NOT NULL CHECK (char_length(card_key) BETWEEN 16 AND 64), -- 버튼에 포함한 카드 키(G2)
  kind             text NOT NULL CHECK (kind IN ('order_request', 'payment_claim', 'change_request', 'cancel', 'issue_report', 'consent_withdrawal', 'orderer_info', 'allergy_info', 'photo_consent', 'amount_confirm')), -- 주문 요청·입금 알리기(TERM-082)·변경 요청·취소·신고·동의 철회(SPEC-069)·주문자 정보(SPEC-072, 주문 요청 카드 앞에서 이름·연락처를 받음)·알레르기 정보(SPEC-075, 주문자 정보 카드 앞에서 따로 동의를 받음)·사진 게시 동의(SPEC-053, 완성 사진 안내의 버튼)·새 금액 확인(SPEC-076, 결제 안내를 전할 때 계좌 대신)
  draft_id         uuid,                                 -- 주문 요청·주문자 정보·알레르기 정보 카드의 초안
  draft_revision   integer,                              -- 묶인 초안 고친 번호(SPEC-028)
  order_id         uuid,                                 -- 대상 주문. 주문 요청 카드는 누른 뒤 생긴 주문
  order_version    integer,                              -- 묶인 주문 버전(G9)
  payload          jsonb NOT NULL,                       -- 서버가 저장된 값으로 만든 카드 내용(요약·금액·규정 버전·환불 계산값). AI가 쓰지 않음. 주문이 끝나고 30일 뒤 빈 객체({})로 비움(SPEC-065)
  expires_at       timestamptz NOT NULL,                 -- 보낸 뒤 30분(G9)
  used_at          timestamptz,                          -- 누른 시각. 한 카드는 한 번만 명령을 내림
  outcome          text CHECK (outcome IN ('done', 'stale', 'expired')), -- 명령함·버전이 바뀌어 거절(새 카드)·기한 지나 거절(새 카드)
  created_at       timestamptz NOT NULL DEFAULT now(),   -- 보낸 시각
  CONSTRAINT confirm_cards_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT confirm_cards_key_uq UNIQUE (shop_id, card_key), -- 같은 카드 키는 한 번만(G2)
  CONSTRAINT confirm_cards_consultation_fk FOREIGN KEY (shop_id, consultation_id, customer_id) REFERENCES consultations (shop_id, id, customer_id) ON DELETE RESTRICT, -- 카드를 보낸 상담과 그 상담의 손님(설계 재검토 M17)
  CONSTRAINT confirm_cards_customer_fk FOREIGN KEY (shop_id, customer_id) REFERENCES customers (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT confirm_cards_draft_fk FOREIGN KEY (shop_id, draft_id) REFERENCES order_drafts (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT confirm_cards_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT confirm_cards_draft_chk CHECK ((kind IN ('order_request', 'orderer_info', 'allergy_info')) = (draft_id IS NOT NULL AND draft_revision IS NOT NULL)),
  CONSTRAINT confirm_cards_order_chk CHECK (kind IN ('order_request', 'orderer_info', 'allergy_info') OR (order_id IS NOT NULL AND order_version IS NOT NULL)),
  CONSTRAINT confirm_cards_used_chk CHECK ((used_at IS NULL) = (outcome IS NULL)),
  CONSTRAINT confirm_cards_expiry_chk CHECK (expires_at > created_at AND expires_at <= created_at + interval '30 minutes') -- 30분 기한(G9)
);
COMMENT ON TABLE confirm_cards IS 'TBL-024 손님 확인 카드: 상담·사용자·버전·30분 기한에 묶인 명령 버튼(G9)';

-- 수신 참조의 재전달/권한 확인. 같은 수신의 중복 카드는 허용하고 읽는 쪽에서 거절한다.
CREATE INDEX confirm_cards_source_message_idx ON confirm_cards (shop_id, consultation_id, customer_id, (payload->>'sourceMessageId'));

-- TBL-025 change_requests (CTX-003) ← SPEC-024, SPEC-035, SPEC-041, SPEC-042, SPEC-043, SPEC-044, SPEC-045, SPEC-046, SPEC-048, SPEC-065, SPEC-070, SPEC-076 | terms: TERM-001
CREATE TABLE change_requests (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 변경 요청 ID
  shop_id          uuid NOT NULL,                        -- 가게
  order_id         uuid NOT NULL,                        -- 바꾸려는 주문(확정된 주문만, R16)
  card_id          uuid NOT NULL,                        -- 손님이 누른 변경 요청 카드
  base_version     integer NOT NULL CHECK (base_version >= 1), -- 카드에 묶인 주문 버전. 현재 버전과 다르면 받지 않음(REQ-133)
  changes          jsonb NOT NULL,                       -- 바꾸려는 내용(디자인·문구·날짜·시간). 주문이 끝나고 30일 뒤 빈 객체({})로 비움(SPEC-065)
  new_pickup_at    timestamptz,                          -- 날짜·시간을 바꾸면 새 픽업 일시
  needs_owner_day  boolean NOT NULL DEFAULT false,       -- 새 날이 휴무일이거나 마감된 날이라 사장님이 휴무일임이나 초과해 받는 것을 확인한 뒤에만 받음(SPEC-041, REQ-221, REQ-226)
  status           text NOT NULL DEFAULT 'requested' CHECK (status IN ('requested', 'awaiting_difference', 'applied', 'rejected', 'closed_no_difference', 'closed_by_cancel', 'closed_no_answer')), -- 요청됨·차액 결제 기다림(손님의 새 금액 확인과 차액 맞추는 중을 포함하고 차액 결제 안내의 상태로 가름)·반영됨·거절됨·차액 없어 닫힘(차액 결제 기한 지남·손님이 새 금액을 받지 않음·변경 닫기)·주문 취소로 닫힘·답 없어 닫힘(1-5). 답 없어 닫힘은 변경 마감까지 사장님 답이 없을 때(REQ-214)
  amount_delta     integer CHECK (amount_delta BETWEEN -10000000 AND 10000000), -- 수락할 때 금액 차이: 사장님이 고른 방향(그대로·올라감·내려감)과 양수 차이 금액으로 앱이 셈(올라감 +, 내려감 -, 그대로 0). 사장님이 부호를 넣지 않음(SPEC-042, 설계 재검토 M5)
  reject_reason    text CHECK (char_length(reject_reason) <= 200), -- 거절 사유
  decided_at       timestamptz,                          -- 사장님이 답한 시각
  applied_version  integer,                              -- 반영으로 생긴 주문 버전
  applied_at       timestamptz,                          -- 반영한 시각
  closed_at        timestamptz,                          -- 반영되지 않고 종료된 시각
  created_at       timestamptz NOT NULL DEFAULT now(),   -- 요청한 시각
  lock_version     integer NOT NULL DEFAULT 1 CHECK (lock_version >= 1), -- 잠금 번호: 이 행을 쓸 때마다(상태·답·반영·닫힘) 하나 오름. 읽은 값과 같을 때만 씀(A6, E15, 설계 재검토 H12). 06단계 변경 요청의 revision(DEC-05)
  CONSTRAINT change_requests_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT change_requests_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT change_requests_card_fk FOREIGN KEY (shop_id, card_id) REFERENCES confirm_cards (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT change_requests_card_uq UNIQUE (card_id),  -- 카드 하나에 변경 요청 하나(G2)
  CONSTRAINT change_requests_difference_chk CHECK (status <> 'awaiting_difference' OR coalesce(amount_delta, 0) > 0), -- 차액 결제는 금액이 오를 때만(REQ-067)
  CONSTRAINT change_requests_applied_chk CHECK ((status = 'applied') = (applied_at IS NOT NULL AND applied_version IS NOT NULL)),
  CONSTRAINT change_requests_applied_version_chk CHECK (applied_version IS NULL OR applied_version = base_version + 1), -- 버전이 같을 때만 반영하고 버전은 하나 오름(SPEC-045)
  CONSTRAINT change_requests_decided_chk CHECK (status NOT IN ('awaiting_difference', 'rejected') OR decided_at IS NOT NULL),
  CONSTRAINT change_requests_no_answer_chk CHECK (status <> 'closed_no_answer' OR (closed_at IS NOT NULL AND decided_at IS NULL)) -- 답 없어 닫힘은 사장님이 답하지 않은 채 변경 마감에 닫은 것(REQ-214)
);
CREATE UNIQUE INDEX change_requests_one_open_per_order ON change_requests (order_id) WHERE status IN ('requested', 'awaiting_difference'); -- 한 주문에 열린 변경 요청 하나(1-5)
COMMENT ON TABLE change_requests IS 'TBL-025 변경 요청: 확정된 주문을 바꾸자는 손님 요청과 사장님 답(1-5)';

-- TBL-026 order_details (CTX-003) ← SPEC-016, SPEC-029, SPEC-031, SPEC-033, SPEC-040, SPEC-045, SPEC-050, SPEC-054, SPEC-059, SPEC-060, SPEC-064, SPEC-065, SPEC-073, SPEC-076 | terms: TERM-004
CREATE TABLE order_details (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 주문 내용 버전 ID
  shop_id               uuid NOT NULL,                   -- 가게
  order_id              uuid NOT NULL,                   -- 주문
  version               integer NOT NULL CHECK (version >= 1), -- 버전(TERM-005): 요청 1, 금액 변경 수락·변경 반영마다 하나 오름
  source                text NOT NULL CHECK (source IN ('request', 'owner_amount_change', 'change_request', 'remake')), -- 이 버전이 생긴 이유: 주문 요청·금액 변경 수락·변경 반영·재제작
  change_request_id     uuid,                            -- 변경 반영으로 생긴 버전의 변경 요청
  quote_id              uuid,                            -- 요청 때 쓴 견적
  price_list_id         uuid NOT NULL,                   -- 옵션의 가격표 버전
  pickup_at             timestamptz NOT NULL,            -- 픽업 일시(TERM-023)
  courier_pickup        boolean NOT NULL DEFAULT false,  -- 손님이 부른 퀵(TERM-024)으로 받음. 오늘 픽업 목록의 퀵 여부(REQ-092)
  size_option_id        uuid,                            -- 크기
  flavor_option_id      uuid,                            -- 맛
  design_option_id      uuid,                            -- 디자인 옵션
  design_id             uuid,                            -- 도안
  design_notes          text CHECK (char_length(design_notes) <= 500), -- 디자인 설명. 주문이 끝나고 30일 뒤 비움(SPEC-065)
  lettering             text CHECK (char_length(lettering) <= 50), -- 문구(TERM-021). 철자는 손님이 쓴 그대로(SPEC-028). 주문이 끝나고 30일 뒤 비움(SPEC-065)
  colors                text CHECK (char_length(colors) <= 100), -- 색
  allergy_answer        text CHECK (char_length(allergy_answer) BETWEEN 1 AND 200), -- 알레르기 답. 알레르기 정보에 동의한 주문에만(REQ-200, REQ-203). 이 주문 밖에서 쓰지 않고 장부에 적지 않고 AI로 보내지 않음(REQ-236, REQ-204, SPEC-064). 주문이 끝나고 30일 뒤 지움(SPEC-065)
  allergy_consent       text NOT NULL CHECK (allergy_consent IN ('agreed', 'declined', 'not_required')), -- 초안에서 옮긴 알레르기 정보 동의: 동의함·동의 안 함('알레르기 정보 동의 안 함'으로 보임, SPEC-050)·동의 필요 없음(REQ-201, REQ-205). 지우기는 이 동의 기록을 남김(SPEC-065)
  allergy_consent_version text CHECK (char_length(allergy_consent_version) BETWEEN 1 AND 20), -- 손님이 본 알레르기 정보 동의 글의 버전. 동의함·동의 안 함에만(REQ-201)
  allergy_consent_at    timestamptz NOT NULL,            -- 알레르기 정보 동의의 답을 남긴 시각(초안에서 옮김)
  excluded_ingredients  text CHECK (char_length(excluded_ingredients) <= 200), -- 빼야 할 재료. 주문이 끝나고 30일 뒤 비움(SPEC-065)
  customer_name         text CHECK (char_length(customer_name) BETWEEN 1 AND 30), -- 주문자 이름. 주문이 끝나고 30일 뒤 비우고 보관 기록으로 옮김(SPEC-065, REQ-185)
  customer_phone        text CHECK (customer_phone ~ '^[0-9-]{8,14}$'), -- 주문자 연락처. 주문이 끝나고 30일 뒤 지움(SPEC-065)
  amount                integer NOT NULL CHECK (amount BETWEEN 0 AND 10000000), -- 이 버전의 금액(원)
  amount_change_reason  text CHECK (char_length(amount_change_reason) BETWEEN 1 AND 200), -- 금액 변경 수락의 사유(SPEC-031)
  created_at            timestamptz NOT NULL DEFAULT now(), -- 이 버전이 생긴 시각
  CONSTRAINT order_details_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_details_change_fk FOREIGN KEY (shop_id, change_request_id) REFERENCES change_requests (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_details_quote_fk FOREIGN KEY (shop_id, quote_id) REFERENCES quotes (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_details_list_fk FOREIGN KEY (shop_id, price_list_id) REFERENCES price_lists (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_details_size_fk FOREIGN KEY (price_list_id, size_option_id) REFERENCES price_options (price_list_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_details_flavor_fk FOREIGN KEY (price_list_id, flavor_option_id) REFERENCES price_options (price_list_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_details_design_option_fk FOREIGN KEY (price_list_id, design_option_id) REFERENCES price_options (price_list_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_details_design_fk FOREIGN KEY (price_list_id, design_id) REFERENCES designs (price_list_id, id) ON DELETE RESTRICT,
  CONSTRAINT order_details_version_uq UNIQUE (order_id, version), -- 버전마다 한 행, 이전 버전은 지우지 않음
  CONSTRAINT order_details_change_uq UNIQUE (change_request_id), -- 같은 변경을 두 번 반영하지 않음(SPEC-045)
  CONSTRAINT order_details_current_key UNIQUE (order_id, version, price_list_id, amount, pickup_at), -- orders가 현재 버전을 참조하는 키
  CONSTRAINT order_details_list_key UNIQUE (shop_id, id, price_list_id), -- 더하는 옵션(order_detail_extras)이 그 버전과 같은 가격표 버전을 참조하는 키(설계 재검토 M17)
  CONSTRAINT order_details_source_chk CHECK ((source = 'change_request') = (change_request_id IS NOT NULL)),
  CONSTRAINT order_details_first_chk CHECK ((version = 1) = (source IN ('request', 'remake'))), -- 첫 버전은 요청이나 재제작
  CONSTRAINT order_details_amount_reason_chk CHECK ((source = 'owner_amount_change') = (amount_change_reason IS NOT NULL)),
  CONSTRAINT order_details_allergy_consent_chk CHECK ((allergy_consent IN ('agreed', 'declined')) = (allergy_consent_version IS NOT NULL)), -- 동의함·동의 안 함에는 동의 글 버전이(REQ-201)
  CONSTRAINT order_details_allergy_answer_chk CHECK (allergy_answer IS NULL OR allergy_consent IN ('agreed', 'not_required')) -- 동의하지 않은 주문에는 알레르기 답이 없음(REQ-203)
);
COMMENT ON TABLE order_details IS 'TBL-026 주문 내용(TERM-004): 주문에 붙은 항목과 금액을 버전마다 한 행씩';

-- 주문 행의 버전·가격표 버전·금액·픽업 일시는 그 버전의 주문 내용 행과 늘 같음. 주문과 첫 버전을 한 트랜잭션에서 쓰므로 확인은 트랜잭션 끝에 함
ALTER TABLE orders ADD CONSTRAINT orders_current_details_fk FOREIGN KEY (id, version, price_list_id, amount, pickup_at)
  REFERENCES order_details (order_id, version, price_list_id, amount, pickup_at) ON DELETE RESTRICT DEFERRABLE INITIALLY DEFERRED;

-- TBL-027 handoffs (CTX-001) ← SPEC-014, SPEC-015, SPEC-017, SPEC-020, SPEC-021, SPEC-022, SPEC-023, SPEC-024, SPEC-025, SPEC-026, SPEC-029, SPEC-030, SPEC-040, SPEC-053, SPEC-056, SPEC-065, SPEC-079 | terms: TERM-008, TERM-018
CREATE TABLE handoffs (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 에스컬레이션 건 ID
  shop_id                uuid NOT NULL,                  -- 가게
  consultation_id        uuid NOT NULL,                  -- 상담
  source_message_id      uuid NOT NULL,                  -- 에스컬레이션한 손님 말. 같은 메시지는 한 번만 에스컬레이션함(SPEC-022). 열린 동안 온 새 질문은 덧붙은 질문(handoff_questions)으로 남음
  order_id               uuid,                           -- 관련 주문(있으면)
  reason                 text NOT NULL CHECK (reason IN ('edibility', 'cannot_answer', 'closed_day', 'legal_medical', 'customer_request', 'other_user', 'pre_receipt_issue', 'ai_failure', 'ai_cost_limit', 'callback_timeout', 'masking_failed', 'empty_answer', 'clause_missing', 'order_limit')), -- 에스컬레이션한 사유: 먹어도 되는지·답할 수 없음·마감된 날·법·의료·손님 요청·다른 사용자·받기 전 문제·AI 실패·AI 비용 한도·콜백 시간 초과·마스킹 실패·빈 답·조문 없음·결제 기다림 주문 한도(REQ-263)
  requested_day          date,                           -- 마감된 날에 추가로 받을지 묻는 질문의 날짜(SPEC-014). 마감된 날 질문에만 있고, 다른 열린 건이 있어도 날짜마다 따로 건(handoffs_one_open_day_per_consultation, 설계 재검토 M17)
  status                 text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'closed_no_answer')), -- 열림·답함·답 없어 닫힘(남긴 지 7일, REQ-216)
  answer_text            text CHECK (char_length(answer_text) BETWEEN 1 AND 1000), -- 사장님 답. AI가 고치지 않고 그대로 전함(SPEC-023)
  day_decision           text CHECK (day_decision IN ('accepted', 'declined')), -- 마감된 날: 추가 수락·받지 않음
  day_accept_expires_at  timestamptz,                    -- 추가 수락한 날에 주문 요청으로 자리를 잡을 수 있는 기한(24시간, SPEC-023)
  day_used_order_id      uuid,                           -- 추가 수락을 쓴 주문 요청: 그 날짜에 마감 후 추가 수락(slot_holds.overbooked)으로 자리를 잡은 주문. 추가 수락 하나는 주문 요청 하나에만(SPEC-023, SPEC-029, 4절 A34)
  limit_decision         text CHECK (limit_decision IN ('accepted', 'declined')), -- 결제 기다림 주문 한도: 한도를 넘겨 받기·받지 않음(SPEC-023, REQ-264)
  limit_accept_expires_at timestamptz,                   -- 한도를 넘겨 받은 상담의 주문 요청이 한도를 넘을 수 있는 기한(24시간, SPEC-023, REQ-264)
  limit_used_order_id    uuid,                           -- 한도 넘겨 받기를 쓴 주문 요청. 넘겨 받기 하나는 주문 요청 하나에만(SPEC-023, SPEC-029, 4절 A40)
  appended_alerted_at    timestamptz,                    -- '새 질문 덧붙음' 알림을 마지막으로 보낸 시각(하루 한 번까지, SPEC-022)
  answered_at            timestamptz,                    -- 답한 시각
  closed_at              timestamptz,                    -- 답 없어 닫힌 시각(남긴 지 7일, REQ-216). 그 뒤 상담은 문의 끊김으로 닫히고 지워질 수 있음(1-1)
  created_at             timestamptz NOT NULL DEFAULT now(), -- 에스컬레이션한 시각
  CONSTRAINT handoffs_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT handoffs_order_scope UNIQUE (shop_id, id, order_id), -- 그 건에서 남긴 문제 신고가 같은 주문인지 보는 외래 키의 대상(issue_reports_handoff_fk, 설계 재검토 M12)
  CONSTRAINT handoffs_consultation_fk FOREIGN KEY (shop_id, consultation_id) REFERENCES consultations (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT handoffs_message_fk FOREIGN KEY (shop_id, source_message_id) REFERENCES messages (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT handoffs_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT handoffs_day_used_fk FOREIGN KEY (shop_id, day_used_order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT handoffs_limit_used_fk FOREIGN KEY (shop_id, limit_used_order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT handoffs_source_uq UNIQUE (source_message_id),
  CONSTRAINT handoffs_day_used_uq UNIQUE (day_used_order_id), -- 추가 수락 하나는 주문 요청 하나에만(SPEC-023, 설계 재검토 M17)
  CONSTRAINT handoffs_limit_used_uq UNIQUE (limit_used_order_id), -- 한도 넘겨 받기 하나는 주문 요청 하나에만(SPEC-023, REQ-264)
  CONSTRAINT handoffs_answered_chk CHECK ((status = 'answered') = (answered_at IS NOT NULL)),
  CONSTRAINT handoffs_answer_chk CHECK (status <> 'answered' OR answer_text IS NOT NULL OR day_decision IS NOT NULL OR limit_decision IS NOT NULL),
  CONSTRAINT handoffs_day_chk CHECK ((reason = 'closed_day') = (requested_day IS NOT NULL) AND (day_decision IS NULL OR requested_day IS NOT NULL)), -- 날짜는 마감된 날 질문에만, 추가 수락·받지 않음은 날짜가 있는 건에만
  CONSTRAINT handoffs_day_used_chk CHECK (day_used_order_id IS NULL OR day_decision IS NOT DISTINCT FROM 'accepted'), -- 추가 수락한 건만 주문 요청이 씀(설계 재검토 M17)
  CONSTRAINT handoffs_day_accept_chk CHECK ((day_decision IS NOT DISTINCT FROM 'accepted') = (day_accept_expires_at IS NOT NULL)),
  CONSTRAINT handoffs_limit_chk CHECK (limit_decision IS NULL OR reason = 'order_limit'), -- 한도를 넘겨 받기·받지 않음은 결제 기다림 주문 한도 건에만(REQ-263)
  CONSTRAINT handoffs_limit_used_chk CHECK (limit_used_order_id IS NULL OR limit_decision IS NOT DISTINCT FROM 'accepted'), -- 한도를 넘겨 받은 건만 주문 요청이 씀(REQ-264)
  CONSTRAINT handoffs_limit_accept_chk CHECK ((limit_decision IS NOT DISTINCT FROM 'accepted') = (limit_accept_expires_at IS NOT NULL)),
  CONSTRAINT handoffs_closed_chk CHECK ((status = 'closed_no_answer') = (closed_at IS NOT NULL)) -- 답 없어 닫힘에만 닫힌 시각
);
CREATE UNIQUE INDEX handoffs_one_open_per_consultation ON handoffs (consultation_id) WHERE status = 'open' AND reason NOT IN ('closed_day', 'order_limit') AND (reason <> 'other_user' OR order_id IS NULL); -- 열린 에스컬레이션 건이 있으면 새 질문은 그 건의 덧붙은 질문(SPEC-022). 마감된 날 질문 건, 결제 기다림 주문 한도 건과 관련 주문이 있는 다른 카카오 사용자 건은 빼고 셈
CREATE UNIQUE INDEX handoffs_one_open_day_per_consultation ON handoffs (consultation_id, requested_day) WHERE status = 'open' AND reason = 'closed_day'; -- 마감된 날 질문은 상담과 날짜마다 열린 건 하나(SPEC-014, 설계 재검토 M17)
CREATE UNIQUE INDEX handoffs_one_open_limit_per_consultation ON handoffs (consultation_id) WHERE status = 'open' AND reason = 'order_limit'; -- 결제 기다림 주문 한도 건은 덧붙이지 않고 상담마다 열린 건 하나(SPEC-022, REQ-263)
CREATE UNIQUE INDEX handoffs_one_open_other_user_per_order ON handoffs (consultation_id, order_id) WHERE status = 'open' AND reason = 'other_user' AND order_id IS NOT NULL; -- 다른 카카오 사용자의 사정은 관련 주문이 있으면 덧붙이지 않고 상담과 주문마다 열린 건 하나. 사장님이 그 건에서 그 주문의 문제 신고로 남김(SPEC-022, SPEC-079, 설계 재검토 M12)
CREATE INDEX handoffs_open_age_idx ON handoffs (created_at) WHERE status = 'open'; -- 남긴 지 7일 지난 열린 에스컬레이션 건 찾기(SPEC-024, REQ-216)
COMMENT ON TABLE handoffs IS 'TBL-027 에스컬레이션 건(TERM-008): AI가 답하지 않고 사장님께 에스컬레이션한 손님 질문';

-- TBL-028 issue_details (CTX-001) ← SPEC-057, SPEC-058, SPEC-059, SPEC-065, SPEC-079 | terms: TERM-032
CREATE TABLE issue_details (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 신고 내용 ID
  shop_id          uuid NOT NULL,                        -- 가게
  consultation_id  uuid NOT NULL,                        -- 상담
  order_id         uuid,                                 -- 받은 주문(픽업 완료됨·퀵으로 보냄). 모으는 동안은 비어 있을 수 있고 신고 때는 있어야 함
  description      text CHECK (char_length(description) BETWEEN 1 AND 1000), -- 설명. 사진 없이도 신고할 수 있음. 신고된 것은 주문이 끝난 날부터 3년 뒤 비움(SPEC-065, REQ-188)
  health_concern   boolean NOT NULL DEFAULT false,       -- 먹고 아프다는 말: 정해진 문장을 덧붙이고 사장님께 바로 알림(SPEC-057)
  status           text NOT NULL DEFAULT 'collecting' CHECK (status IN ('collecting', 'reported', 'abandoned')), -- 모으는 중·신고됨·그만둠
  created_at       timestamptz NOT NULL DEFAULT now(),   -- 모으기 시작한 시각
  updated_at       timestamptz NOT NULL DEFAULT now(),   -- 마지막으로 더한 시각
  content_purged_at timestamptz,                         -- 신고된 설명과 사진을 지운 시각(주문이 끝난 날부터 3년, SPEC-065, REQ-188)
  CONSTRAINT issue_details_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT issue_details_consultation_fk FOREIGN KEY (shop_id, consultation_id) REFERENCES consultations (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT issue_details_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT issue_details_order_chk CHECK (status <> 'reported' OR order_id IS NOT NULL), -- 신고에는 주문번호가 있음(SPEC-057)
  CONSTRAINT issue_details_purged_chk CHECK (content_purged_at IS NULL OR (status = 'reported' AND description IS NULL)) -- 지운 것은 신고된 것이고 설명이 없음(REQ-188)
);
CREATE UNIQUE INDEX issue_details_one_collecting ON issue_details (consultation_id) WHERE status = 'collecting'; -- 상담마다 모으는 신고 내용 하나
COMMENT ON TABLE issue_details IS 'TBL-028 신고 내용(TERM-032): 신고 전에 AI가 모은 사진·설명·주문번호';

-- TBL-029 issue_photos (CTX-001) ← SPEC-057, SPEC-059, SPEC-065 | terms: TERM-032
CREATE TABLE issue_photos (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 신고 사진 ID
  shop_id           uuid NOT NULL,                       -- 가게
  issue_details_id  uuid NOT NULL,                       -- 신고 내용
  message_id        uuid,                                -- 사진이 온 메시지. 상담을 지울 때 신고된 사진은 메시지 연결만 비우고 주문이 끝난 날부터 3년 남김(SPEC-065, REQ-187)
  position          smallint NOT NULL CHECK (position BETWEEN 1 AND 5), -- 순서(5장까지, SPEC-057)
  storage_key       text NOT NULL,                       -- 저장 위치. AI 모델로 보내지 않음(3-3)
  content_type      text NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/heic', 'image/webp')), -- 사진 종류
  byte_size         integer NOT NULL CHECK (byte_size BETWEEN 1 AND 20971520), -- 크기(20MB까지)
  created_at        timestamptz NOT NULL DEFAULT now(),  -- 받은 시각
  CONSTRAINT issue_photos_details_fk FOREIGN KEY (shop_id, issue_details_id) REFERENCES issue_details (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT issue_photos_message_fk FOREIGN KEY (shop_id, message_id) REFERENCES messages (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT issue_photos_position_uq UNIQUE (issue_details_id, position)
);
COMMENT ON TABLE issue_photos IS 'TBL-029 신고 사진: 신고 내용에 붙은 사진(5장까지)';

-- TBL-030 issue_reports (CTX-003) ← SPEC-058, SPEC-059, SPEC-060, SPEC-061, SPEC-065, SPEC-079 | terms: TERM-031
CREATE TABLE issue_reports (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 문제 신고 ID
  shop_id            uuid NOT NULL,                      -- 가게
  order_id           uuid NOT NULL,                      -- 받은 주문
  issue_details_id   uuid NOT NULL,                      -- 모은 신고 내용(TERM-032)
  card_id            uuid,                               -- 손님이 누른 신고 카드. 주문자의 신고에만 있고 사장님이 에스컬레이션 건에서 남긴 신고에는 없음(issue_reports_reporter_chk)
  follows_report_id  uuid,                               -- 같은 주문의 두 번째 신고면 첫 신고(연결, SPEC-058)
  late               boolean NOT NULL,                   -- 운영규정의 신고 기한 뒤에 옴(REQ-072)
  status             text NOT NULL DEFAULT 'reported' CHECK (status IN ('reported', 'decided', 'closed')), -- 신고됨·보상 정해짐·닫힘(1-6)
  compensation       text CHECK (compensation IN ('remake', 'partial_refund', 'full_refund', 'other_compensation', 'none')), -- 보상(TERM-033): 재제작·일부 환불·전액 환불·그 밖의 보상(사장님이 직접 처리, 환불·장부 없음)·보상 없음. 사장님만 정함(REQ-246)
  decided_at         timestamptz,                        -- 보상을 정한 시각
  remake_order_id    uuid,                               -- 재제작 주문(TERM-034). 보상 하나에 하나(SPEC-060)
  closed_at          timestamptz,                        -- 보상 안내를 보내고 닫은 시각
  reported_at        timestamptz NOT NULL DEFAULT now(), -- 신고한 시각
  problem_kind       text CHECK (problem_kind IN ('spoiled', 'foreign_matter', 'other')), -- 문제 종류: 상함·변질·이물·그 밖. 사장님이 보상을 정할 때 꼭 고름(REQ-247). 손님과 AI 상담은 고르지 않음
  no_compensation_reason text CHECK (char_length(no_compensation_reason) BETWEEN 1 AND 200), -- 상함·변질·이물에 보상 없음을 고른 사유(REQ-248, 소비자분쟁해결기준을 보인 뒤). 사장님 화면에만. 주문이 끝난 날부터 3년 뒤 비움(SPEC-065)
  other_compensation_note text CHECK (char_length(other_compensation_note) BETWEEN 1 AND 200), -- 그 밖의 보상에서 사장님이 한 일(REQ-249). 사장님 화면에만. 주문이 끝난 날부터 3년 뒤 비움(SPEC-065)
  other_compensation_amount integer CHECK (other_compensation_amount BETWEEN 0 AND 100000000), -- 그 밖의 보상의 금액(선택, 0원~1억 원). 환불·장부 행은 만들지 않음(REQ-249)
  reported_by        text NOT NULL DEFAULT 'orderer' CHECK (reported_by IN ('orderer', 'owner_from_handoff')), -- 신고한 사람: 주문자(신고 카드)·사장님이 에스컬레이션 건에서 남김(주문자가 아닌 사람의 말, SPEC-079)
  handoff_id         uuid,                               -- 사장님이 남긴 신고의 에스컬레이션 건(사유 다른 사용자, 같은 주문, 건마다 하나, 4절 A38). 상담을 지울 때 그 건을 지우기 전에 비움(SPEC-065, 5절 E32)
  notes_purged_at    timestamptz,                        -- 보상 없음 사유와 그 밖의 보상의 한 일을 비운 시각(주문이 끝난 날부터 3년, SPEC-065)
  resolved_with_report_id uuid,                          -- 첫 신고와 함께 처리. 환불, 재제작과 안내는 참조한 신고에만 기록합니다.
  CONSTRAINT issue_reports_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT issue_reports_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT issue_reports_details_fk FOREIGN KEY (shop_id, issue_details_id) REFERENCES issue_details (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT issue_reports_card_fk FOREIGN KEY (shop_id, card_id) REFERENCES confirm_cards (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT issue_reports_follows_fk FOREIGN KEY (shop_id, follows_report_id) REFERENCES issue_reports (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT issue_reports_remake_fk FOREIGN KEY (shop_id, remake_order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT issue_reports_handoff_fk FOREIGN KEY (shop_id, handoff_id, order_id) REFERENCES handoffs (shop_id, id, order_id) ON DELETE RESTRICT, -- 그 건의 주문과 같은 주문(설계 재검토 M12)
  CONSTRAINT issue_reports_details_uq UNIQUE (issue_details_id),
  CONSTRAINT issue_reports_card_uq UNIQUE (card_id),     -- 버튼 두 번에 신고 하나(G2)
  CONSTRAINT issue_reports_remake_uq UNIQUE (remake_order_id),
  CONSTRAINT issue_reports_handoff_uq UNIQUE (handoff_id),   -- 에스컬레이션 건 하나에 신고 하나(SPEC-079)
  CONSTRAINT issue_reports_decided_chk CHECK ((status IN ('decided', 'closed')) = (compensation IS NOT NULL AND decided_at IS NOT NULL)),
  CONSTRAINT issue_reports_closed_chk CHECK ((status = 'closed') = (closed_at IS NOT NULL)),
  CONSTRAINT issue_reports_remake_chk CHECK (remake_order_id IS NULL OR compensation IS NOT DISTINCT FROM 'remake'),
  CONSTRAINT issue_reports_problem_kind_chk CHECK ((problem_kind IS NULL) = (compensation IS NULL)), -- 보상을 정하면 문제 종류도(REQ-247)
  CONSTRAINT issue_reports_none_reason_chk CHECK (no_compensation_reason IS NULL OR (compensation = 'none' AND problem_kind IN ('spoiled', 'foreign_matter'))), -- 사유는 상함·변질·이물의 보상 없음에만
  CONSTRAINT issue_reports_none_reason_needed_chk CHECK (compensation IS DISTINCT FROM 'none' OR problem_kind NOT IN ('spoiled', 'foreign_matter') OR no_compensation_reason IS NOT NULL OR notes_purged_at IS NOT NULL), -- 상함·변질·이물의 보상 없음에는 사유(REQ-248)
  CONSTRAINT issue_reports_other_note_chk CHECK (other_compensation_note IS NULL OR compensation = 'other_compensation'),
  CONSTRAINT issue_reports_other_note_needed_chk CHECK (compensation IS DISTINCT FROM 'other_compensation' OR other_compensation_note IS NOT NULL OR notes_purged_at IS NOT NULL), -- 그 밖의 보상에는 한 일(REQ-249)
  CONSTRAINT issue_reports_other_amount_chk CHECK (other_compensation_amount IS NULL OR compensation = 'other_compensation'),
  CONSTRAINT issue_reports_notes_purged_chk CHECK (notes_purged_at IS NULL OR (no_compensation_reason IS NULL AND other_compensation_note IS NULL)), -- 비운 뒤 다시 쓰지 않음
  CONSTRAINT issue_reports_reporter_chk CHECK ((reported_by = 'orderer') = (card_id IS NOT NULL)), -- 신고 카드는 주문자의 신고에만(RB-15)
  CONSTRAINT issue_reports_handoff_chk CHECK (handoff_id IS NULL OR reported_by = 'owner_from_handoff'), -- 에스컬레이션 건은 사장님이 남긴 신고에만
  CONSTRAINT issue_reports_resolved_with_fk FOREIGN KEY (shop_id,resolved_with_report_id) REFERENCES issue_reports (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT issue_reports_resolved_with_chk CHECK (resolved_with_report_id IS NULL OR (
    status='closed' AND resolved_with_report_id IS NOT DISTINCT FROM follows_report_id AND resolved_with_report_id<>id))
);
COMMENT ON TABLE issue_reports IS 'TBL-030 문제 신고(TERM-031): 받은 주문의 신고와 사장님이 정한 보상(1-6)';

-- TBL-031 payment_requests (CTX-004) ← SPEC-006, SPEC-015, SPEC-016, SPEC-024, SPEC-029, SPEC-030, SPEC-031, SPEC-032, SPEC-033, SPEC-034, SPEC-035, SPEC-036, SPEC-037, SPEC-038, SPEC-039, SPEC-042, SPEC-043, SPEC-044, SPEC-046, SPEC-047, SPEC-048, SPEC-059, SPEC-065, SPEC-066, SPEC-068, SPEC-070, SPEC-071, SPEC-076 | terms: TERM-049
CREATE TABLE payment_requests (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 결제 안내 ID
  shop_id             uuid NOT NULL,                     -- 가게
  order_id            uuid NOT NULL,                     -- 주문. 재제작 주문에는 없음(트리거 payment_requests_remake, SPEC-060)
  kind                text NOT NULL CHECK (kind IN ('first', 'reissue', 'difference')), -- 첫 결제·다시 낸 결제(결제 기한 연장, TERM-037·TERM-086)·차액 결제(R13, TERM-079). 날짜 변경·재제작에는 없음
  change_request_id   uuid,                              -- 차액 결제의 변경 요청
  event_key           text NOT NULL,                     -- 같은 이벤트의 결제 안내는 한 번(REQ-154). 형식 pay:{대상 ID}:{결제 종류}. 대상은 첫 결제면 주문, 다시 낸 결제면 기한이 지난 결제 안내, 차액 결제면 변경 요청(4절 A33)
  status              text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'claimed', 'mismatch', 'paid', 'expired', 'closed')), -- 나감·확인 요청됨(TERM-083)·맞추는 중(TERM-084)·확인됨·기한 지남·닫힘(1-3)
  version             integer NOT NULL DEFAULT 1 CHECK (version >= 1), -- 비교해 쓰는 번호(G3)
  amount              integer NOT NULL CHECK (amount BETWEEN 1 AND 10000000), -- 안내 금액: 수락한 버전(기본 디자인은 요청한 버전)의 금액(REQ-076). 차액 결제는 사장님이 고른 방향과 차이 금액으로 셈한 오른 금액(SPEC-042)
  requested_amount    integer CHECK (requested_amount BETWEEN 0 AND 10000000), -- 금액을 정하거나 바꿔 수락한 맞춤 주문에서 손님이 요청한 견적 금액('부터'·'범위'면 아래 끝). 표시 방식과 위 끝은 그 주문 첫 버전의 견적(order_details.quote_id)에서 읽어 함께 보임(REQ-231). 다시 낸 결제도 같은 값
  needs_amount_confirm boolean NOT NULL DEFAULT false, -- 새 금액 확인이 필요한 결제 안내: 손님이 본 금액(견적이 금액 하나면 그 금액, '부터'면 아래 끝, '범위'면 위 끝)보다 높게 정한 맞춤 주문의 첫 결제와 확인 전에 다시 낸 결제, 금액이 오르는 변경의 차액 결제. 손님이 확인하기 전에는 계좌를 보이지 않고 결제 기한은 상한(SPEC-076, REQ-232)
  amount_confirmed_at timestamptz,                    -- 손님이 새 금액을 확인한 시각. 이때가 전해진 시각(payment_requests_amount_delivered_chk). 확인 전에 들어온 돈을 사장님이 결제로 확인('입금됨'·'대조 완료')하면 그 시각(SPEC-034)
  amount_declined_at  timestamptz,                    -- 손님이 새 금액을 받지 않은 시각. 결제 안내를 닫음: 맞춤 주문은 손님 취소(주문 취소), 변경은 변경 요청이 차액 없어 닫힘(REQ-233)
  amount_card_id      uuid,                           -- 손님이 누른 새 금액 확인 카드(SPEC-076). 사장님의 결제 확인으로 남긴 확인이면 빈 값
  payment_account_id  uuid NOT NULL,                     -- 이 안내에 포함한 가게 계좌. 계좌를 바꿔도 나간 안내는 그대로
  card_payment_url    text CHECK (card_payment_url ~ '^https://'), -- 이 안내에 포함한 카드 결제 링크(있으면)
  issued_at           timestamptz NOT NULL DEFAULT now(), -- 낸 시각. 결제 기한은 이때가 아니라 손님에게 전해진 시각부터 셈(REQ-218)
  delivered_at        timestamptz,                       -- 결제 안내가 손님에게 전해진 시각: 대화 중 답으로 보임·먼저 보낸 안내가 닿음·다음 대화 때 전함(SPEC-032). 새 금액 확인이 필요하면 손님이 확인한 시각(SPEC-076). 빈 값이면 '아직 못 전함'(SPEC-037)
  due_at              timestamptz NOT NULL,              -- 결제 기한(TERM-030): 전해진 시각에 운영규정의 결제 기한을 더한 때와 결제 기한 상한 가운데 이른 쪽. 전해지기 전에는 상한(REQ-218)
  due_cap_at          timestamptz NOT NULL,              -- 결제 기한 상한: 첫 결제·다시 낸 결제는 그 픽업 날짜의 주문 마감(이미 지났으면 픽업 일시), 차액 결제는 변경 마감(REQ-218, R18). 낼 때 정함. 확인 요청됨도 이때 기한 지남(REQ-223)
  claimed_at          timestamptz,                       -- 손님이 입금했다고 알려 마지막 결제 확인을 요청한 시각(REQ-224). 확인 취소 뒤 새 요청이면 교체함(DEC-34). 기한 전이면 결제 기한 상한까지 자리를 지킴(R14, REQ-223)
  claim_card_id       uuid,                              -- 손님이 누른 입금 알리기 카드
  claim_rejected_at   timestamptz,                       -- 사장님이 현재 요청에 '미입금'을 고른 시각. 나중의 결제 확인 취소 뒤 새 요청에서 비우고 닫힌 업무에 이전 거절 결과를 보존함(SPEC-033, DEC-34)
  depositor_name      text CHECK (char_length(depositor_name) BETWEEN 1 AND 30), -- 입금자 이름(입금 대조, TERM-063). 손님이 결제 확인을 요청할 때 AI를 거치지 않는 입력으로 받고, 따로 넣지 않으면 주문자 이름(SPEC-033, REQ-176). AI로 보내지 않음(REQ-178). 주문이 끝나고 30일 뒤 지움(SPEC-065)
  mismatch_amount     integer CHECK (mismatch_amount BETWEEN 1 AND 100000000), -- 다르게 들어온 금액(R15). 안내 금액의 10배까지(SPEC-035)
  mismatch_at         timestamptz,                       -- '금액 불일치'를 남긴 시각. 맞추는 중에는 결제 기한을 멈춤(REQ-161)
  arrived_amount      integer CHECK (arrived_amount BETWEEN 1 AND 100000000), -- 들어온 금액(받은 금액의 몫, REQ-165). 입금됨은 안내 금액, 맞추는 중은 다르게 들어온 금액(모자란 금액이 마저 들어오면 안내 금액, 더 들어온 채 대조 완료면 그대로), 결제로 확인하지 않은 들어온 입금은 사장님이 남긴 금액. 같은 결제 안내에 또 들어오면 더함(확인됨에 더 들어온 입금도, SPEC-071)
  arrived_at          timestamptz,                       -- 들어온 금액을 마지막으로 남긴 시각. 결제 확인 취소(SPEC-070)면 지움
  paid_at             timestamptz,                       -- 확인됨이 된 시각
  expired_at          timestamptz,                       -- 기한 지남이 된 시각
  closed_at           timestamptz,                       -- 닫힌 시각
  close_reason        text CHECK (close_reason IN ('superseded', 'order_cancelled', 'change_closed')), -- 새 결제 안내·주문 취소(맞춤 주문의 새 금액을 받지 않음 포함)·변경 요청이 닫힘(차액의 새 금액을 받지 않음·변경 닫기 포함)
  CONSTRAINT payment_requests_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT payment_requests_match_key UNIQUE (id, order_id, amount), -- payments가 같은 주문·같은 금액으로만 참조하게 함
  CONSTRAINT payment_requests_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT payment_requests_change_fk FOREIGN KEY (shop_id, change_request_id) REFERENCES change_requests (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT payment_requests_account_fk FOREIGN KEY (shop_id, payment_account_id) REFERENCES payment_accounts (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT payment_requests_claim_card_fk FOREIGN KEY (shop_id, claim_card_id) REFERENCES confirm_cards (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT payment_requests_amount_card_fk FOREIGN KEY (shop_id, amount_card_id) REFERENCES confirm_cards (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT payment_requests_event_uq UNIQUE (shop_id, event_key),
  CONSTRAINT payment_requests_difference_chk CHECK ((kind = 'difference') = (change_request_id IS NOT NULL)),
  CONSTRAINT payment_requests_requested_amount_chk CHECK (requested_amount IS NULL OR kind IN ('first', 'reissue')), -- 다시 낸 결제도 같은 요청 금액을 보임(REQ-231)
  CONSTRAINT payment_requests_needs_confirm_chk CHECK (CASE WHEN kind = 'difference' THEN needs_amount_confirm ELSE NOT needs_amount_confirm OR amount > coalesce(requested_amount, amount) END), -- 차액 결제는 늘 새 금액 확인(금액이 오를 때만 있음), 첫 결제·다시 낸 결제는 정한 금액이 요청한 금액보다 높을 때만(SPEC-076, REQ-232)
  CONSTRAINT payment_requests_amount_answer_chk CHECK ((amount_confirmed_at IS NULL OR amount_declined_at IS NULL) AND (needs_amount_confirm OR (amount_confirmed_at IS NULL AND amount_declined_at IS NULL AND amount_card_id IS NULL))), -- 확인과 받지 않음은 하나만, 새 금액 확인이 필요한 결제 안내에만
  CONSTRAINT payment_requests_amount_delivered_chk CHECK (NOT needs_amount_confirm OR delivered_at IS NOT DISTINCT FROM amount_confirmed_at), -- 새 금액 확인이 필요하면 손님이 확인한 때가 전해진 때(REQ-232)
  CONSTRAINT payment_requests_amount_claim_chk CHECK (NOT needs_amount_confirm OR claimed_at IS NULL OR amount_confirmed_at IS NOT NULL), -- 새 금액을 확인하기 전에는 결제 확인 요청 없음(SPEC-033)
  CONSTRAINT payment_requests_amount_paid_chk CHECK (status <> 'paid' OR NOT needs_amount_confirm OR amount_confirmed_at IS NOT NULL), -- 확인 전 들어온 돈을 결제로 확인하면 그 시각을 손님의 확인으로 남김(SPEC-034)
  CONSTRAINT payment_requests_amount_declined_chk CHECK (amount_declined_at IS NULL OR status = 'closed'), -- 새 금액을 받지 않으면 결제 안내를 닫음(REQ-233)
  CONSTRAINT payment_requests_due_chk CHECK (due_at > issued_at),
  CONSTRAINT payment_requests_due_cap_chk CHECK (due_at <= due_cap_at), -- 결제 기한은 상한을 넘지 않음(REQ-218)
  CONSTRAINT payment_requests_delivered_chk CHECK ((delivered_at IS NOT NULL OR due_at = due_cap_at) AND (delivered_at IS NULL OR delivered_at >= issued_at)), -- 전해지기 전에는 상한이 결제 기한(SPEC-032)
  CONSTRAINT payment_requests_claimed_chk CHECK (status <> 'claimed' OR (claimed_at IS NOT NULL AND claim_rejected_at IS NULL)),
  CONSTRAINT payment_requests_claim_rejected_chk CHECK (claim_rejected_at IS NULL OR claimed_at IS NOT NULL),
  CONSTRAINT payment_requests_mismatch_chk CHECK (status <> 'mismatch' OR (mismatch_amount IS NOT NULL AND mismatch_at IS NOT NULL)),
  CONSTRAINT payment_requests_mismatch_amount_chk CHECK (mismatch_amount IS NULL OR mismatch_amount <= amount * 10),
  CONSTRAINT payment_requests_arrived_chk CHECK ((arrived_amount IS NULL) = (arrived_at IS NULL)),
  CONSTRAINT payment_requests_arrived_amount_chk CHECK (arrived_amount IS NULL OR arrived_amount <= amount * 10), -- 들어온 금액(더한 합)은 안내 금액의 10배까지(SPEC-035, SPEC-071)
  CONSTRAINT payment_requests_arrived_status_chk CHECK (status NOT IN ('open', 'claimed') OR arrived_amount IS NULL), -- 나감·확인 요청됨에는 들어온 금액이 없음
  CONSTRAINT payment_requests_arrived_paid_chk CHECK (status <> 'paid' OR (arrived_amount IS NOT NULL AND arrived_amount >= amount)), -- 확인됨은 안내 금액 이상이 들어옴
  CONSTRAINT payment_requests_arrived_mismatch_chk CHECK (status <> 'mismatch' OR arrived_amount IS NOT DISTINCT FROM mismatch_amount), -- 맞추는 중의 들어온 금액은 다르게 들어온 금액
  CONSTRAINT payment_requests_paid_chk CHECK ((status = 'paid') = (paid_at IS NOT NULL)),
  CONSTRAINT payment_requests_expired_chk CHECK (status <> 'expired' OR expired_at IS NOT NULL),
  CONSTRAINT payment_requests_closed_chk CHECK ((status = 'closed') = (closed_at IS NOT NULL AND close_reason IS NOT NULL))
);
CREATE UNIQUE INDEX payment_requests_one_open_per_order ON payment_requests (order_id) WHERE status IN ('open', 'claimed', 'mismatch'); -- 한 주문에 열린 결제 안내 하나(1-3)
CREATE INDEX payment_requests_due_idx ON payment_requests (due_at) WHERE status = 'open'; -- 기한 지남 찾기. 확인 요청됨·맞추는 중은 빠짐(R14, R15)
CREATE INDEX payment_requests_claim_cap_idx ON payment_requests (due_cap_at) WHERE status = 'claimed'; -- 결제 기한 상한이 지난 확인 요청 찾기(SPEC-037, REQ-223)
CREATE INDEX payment_requests_shop_status_idx ON payment_requests (shop_id, status); -- 입금 대조 화면(TERM-063)
COMMENT ON TABLE payment_requests IS 'TBL-031 결제 안내(TERM-078): 금액·결제 방법·결제 기한을 담은 안내와 그 상태(1-3)';

-- TBL-032 payments (CTX-004) ← SPEC-016, SPEC-034, SPEC-035, SPEC-036, SPEC-040, SPEC-043, SPEC-046, SPEC-047, SPEC-059, SPEC-070 | terms: TERM-049, TERM-014
CREATE TABLE payments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 확인된 결제 ID
  shop_id             uuid NOT NULL,                     -- 가게
  order_id            uuid NOT NULL,                     -- 주문
  payment_request_id  uuid NOT NULL,                     -- 확인한 결제 안내
  amount              integer NOT NULL CHECK (amount BETWEEN 1 AND 10000000), -- 확인된 금액 = 안내 금액. 받은 금액은 결제 안내의 들어온 금액으로 셈(REQ-165). 선결제(TERM-014)는 가게 계좌로 감
  resolution          text NOT NULL DEFAULT 'exact' CHECK (resolution IN ('exact', 'shortfall_paid', 'excess_returned')), -- 입금됨·대조 완료(TERM-085, 모자란 금액이 입금됨)·대조 완료(더 들어온 금액은 환불로 돌려줌, SPEC-047)(R15)
  confirmed_at        timestamptz NOT NULL DEFAULT now(), -- 사장님이 확인한 시각
  voided_at           timestamptz,                       -- 사장님이 잘못 누른 결제 확인을 취소한 시각(SPEC-070). 취소한 결제는 받은 금액에 들지 않음
  void_reason         text CHECK (char_length(void_reason) BETWEEN 1 AND 200), -- 결제 확인을 취소한 사유(REQ-169). 손님 안내에는 적지 않음
  CONSTRAINT payments_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT payments_request_fk FOREIGN KEY (shop_id, payment_request_id) REFERENCES payment_requests (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT payments_match_fk FOREIGN KEY (payment_request_id, order_id, amount) REFERENCES payment_requests (id, order_id, amount) ON DELETE RESTRICT, -- 확인된 결제는 그 안내의 주문·금액과 같음(REQ-081)
  CONSTRAINT payments_order_key UNIQUE (shop_id, order_id, id), -- 주문을 확정한 결제를 참조하는 키(orders_confirmed_payment_fk, 설계 재검토 M7)
  CONSTRAINT payments_void_chk CHECK ((voided_at IS NULL) = (void_reason IS NULL)) -- 결제 확인 취소에는 사유(REQ-169)
);
CREATE UNIQUE INDEX payments_one_live_per_request ON payments (payment_request_id) WHERE voided_at IS NULL; -- 결제 안내 하나에 확인된 결제 하나(REQ-153, 결제 확인을 취소한 것은 빼고). '입금됨'을 두 번 눌러도 하나(REQ-132)
CREATE INDEX payments_order_idx ON payments (order_id); -- 확인된 결제 합(SPEC-016)
COMMENT ON TABLE payments IS 'TBL-032 확인된 결제(TERM-049): 결제 안내마다 하나(결제 확인을 취소한 것은 빼고), 사장님이 입금 대조로 확인';

-- 주문을 확정한 결제는 그 주문의 확인된 결제(설계 재검토 M7). payments가 orders 뒤에 만들어지므로 여기서 더함
ALTER TABLE orders ADD CONSTRAINT orders_confirmed_payment_fk FOREIGN KEY (shop_id, id, confirmed_payment_id)
  REFERENCES payments (shop_id, order_id, id) ON DELETE RESTRICT;

-- TBL-033 refunds (CTX-004) ← SPEC-016, SPEC-035, SPEC-036, SPEC-040, SPEC-045, SPEC-046, SPEC-047, SPEC-048, SPEC-049, SPEC-059, SPEC-065, SPEC-070, SPEC-071, SPEC-073 | terms: TERM-049
CREATE TABLE refunds (
  id                     uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 환불 ID
  shop_id                uuid NOT NULL,                  -- 가게
  order_id               uuid NOT NULL,                  -- 주문. 재제작 주문의 취소·보상 환불은 원래 주문에 남김(트리거 refunds_remake, SPEC-060, 4절 A31)
  cause                  text NOT NULL CHECK (cause IN ('customer_cancel', 'shop_cancel', 'change_reduced', 'compensation', 'paid_after_cancel', 'over_received')), -- 손님 취소·가게 사정 취소·금액이 내려간 변경·보상·취소 뒤 들어온 입금·더 들어온 금액(안내 금액을 넘은 몫, 기한 뒤 차액, SPEC-071)
  change_request_id      uuid,                           -- 금액이 내려간 변경
  issue_report_id        uuid,                           -- 보상의 문제 신고
  payment_request_id     uuid,                           -- 돌려줄 들어온 입금의 결제 안내(취소 뒤 들어온 입금·더 들어온 금액, SPEC-071). 결제 확인 요청 중이거나 맞추는 중에 취소한 주문의 취소 환불도 그 결제 안내의 들어온 금액을 셈했으면 가짐
  counted_arrived_amount integer CHECK (counted_arrived_amount BETWEEN 1 AND 100000000), -- 이 환불이 셈한 그 결제 안내의 들어온 금액(합). 비어 있으면 트리거 refunds_unconfirmed가 지금 값으로 채움. 같은 결제 안내에 다시 들어온 입금의 환불은 앞 환불보다 크게 셈하고 계산값은 새로 들어온 몫까지(4절 A29, 설계 재검토 남은 빈 곳)
  cancelled_order_id     uuid,                           -- 취소 환불(손님 취소·가게 사정 취소)이면 취소한 주문: 그 주문이나 그 재제작 주문(트리거 refunds_cancelled). 취소한 주문마다 환불 하나(refunds_cancelled_uq, 4절 A33, 설계 재검토 M7)
  event_key              text NOT NULL,                  -- 같은 환불을 두 번 정하지 않음(G2). 형식 refund:{대상 ID}:{사유}, 들어온 입금의 환불은 refund:{결제 안내 ID}:{사유}:{셈한 들어온 금액}. 대상은 취소한 주문·변경 요청·문제 신고·결제 안내이고 대상마다 하나(결제 안내는 셈한 들어온 금액마다 하나)는 UNIQUE로도 막음(4절 A33)
  decision               text NOT NULL CHECK (decision IN ('full', 'partial', 'none')), -- 전액 환불·일부 환불·환불 없이 취소(REQ-085). 금액이 내려간 변경은 차액 돌려주기라 전액 환불이 없음(refunds_change_decision_chk, SPEC-047)
  amount                 integer NOT NULL CHECK (amount BETWEEN 0 AND 100000000), -- 정한 환불 금액. 주문의 환불 합은 받은 금액(결제 안내의 들어온 금액 합)을 넘지 않음(REQ-165, 앱이 주문 행을 잠그고 셈). 보상이 아니면 계산값 이상(REQ-170). 상한은 들어온 금액의 상한과 같은 1억 원
  calculated_amount      integer NOT NULL CHECK (calculated_amount BETWEEN 0 AND 100000000), -- 가게 규칙의 계산값(SPEC-016, 4절 A30). 손님 취소는 바탕(받은 금액 - 이미 정한 환불 - 따로 정할 환불)에서 취소 수수료(TERM-016)를 먼저 빼고(바탕보다 크면 0) 비율을 곱해 원 미만 버림. 가게 사정 취소는 바탕 전액, 금액이 내려간 변경은 내려간 금액, 보상은 고른 금액. 취소 뒤 들어온 입금·더 들어온 금액은 그 결제 안내에서 결제로 확인하지 않은 몫(들어온 금액 - 취소하지 않은 확인된 결제)을 넘지 않음(트리거 refunds_unconfirmed, 4절 A29)
  calc_basis             jsonb NOT NULL,                 -- 근거: 운영규정 버전·조문·취소 시각·맞춤 재료 주문 시각·제작 시작 시각·받은 금액의 몫(확인된 결제와 결제로 확인하지 않은 들어온 금액, REQ-084, REQ-165)
  override_reason        text CHECK (char_length(override_reason) BETWEEN 1 AND 200), -- 계산값과 다른 금액을 고른 사유 1~200자(SPEC-047, REQ-084). 다르면 꼭(refunds_override_chk), 보상이 아니면 높을 때만 다를 수 있음(refunds_floor_chk). 보상은 고른 금액이 계산값이라 비움
  method                 text CHECK (method IN ('bank_transfer', 'card_cancel')), -- 가게 계좌에서 반환·카드 결제 취소
  refund_bank_name       text CHECK (char_length(refund_bank_name) BETWEEN 1 AND 30), -- 환불받을 손님 은행(SPEC-049). 주문이 끝나고 30일 뒤 지움(SPEC-065)
  refund_account_enc     text CHECK (refund_account_enc ~ '^v[1-9][0-9]{0,2}:[A-Za-z0-9_-]{39,}$'), -- 환불받을 손님 계좌번호를 앱이 암호화한 값(5절 E20, REQ-191). 숫자와 '-' 형식은 06단계 API가 봄. 그 가게 사장님 화면의 이 환불과 사유를 적고 연 운영자에게만, AI·로그 0번(R19, REQ-193). 주문이 끝나고 30일 뒤 지움(SPEC-065)
  refund_account_last4   text CHECK (refund_account_last4 ~ '^[0-9]{4}$'), -- 환불받을 계좌번호 끝 4자리(운영자 화면의 가린 값, SPEC-073). 주문이 끝나고 30일 뒤 지움(SPEC-065)
  refund_holder_name     text CHECK (char_length(refund_holder_name) BETWEEN 1 AND 30), -- 환불받을 계좌의 예금주. 주문이 끝나고 30일 뒤 지움(SPEC-065)
  refund_account_received_at timestamptz,                 -- 손님이 환불 계좌를 말한 메시지의 수신 시각. 같은 시각 또는 이전 메시지는 계좌를 덮어쓰지 않음(SPEC-049).
  decided_at             timestamptz NOT NULL DEFAULT now(), -- 정한 시각
  sent_at                timestamptz,                    -- 사장님이 '보냄'을 표시한 시각(REQ-172). 우리는 돈을 옮기지 않음(REQ-079). 그 전까지 환불 보내기 할 일이 남음(REQ-173)
  CONSTRAINT refunds_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT refunds_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT refunds_change_fk FOREIGN KEY (shop_id, change_request_id) REFERENCES change_requests (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT refunds_issue_fk FOREIGN KEY (shop_id, issue_report_id) REFERENCES issue_reports (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT refunds_request_fk FOREIGN KEY (shop_id, payment_request_id) REFERENCES payment_requests (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT refunds_cancelled_fk FOREIGN KEY (shop_id, cancelled_order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT refunds_event_uq UNIQUE (shop_id, event_key),
  CONSTRAINT refunds_cancelled_uq UNIQUE (cancelled_order_id), -- 취소한 주문마다 취소 환불 하나(4절 A33, 설계 재검토 M7)
  CONSTRAINT refunds_change_uq UNIQUE (change_request_id), -- 금액이 내려간 변경 요청마다 환불 하나
  CONSTRAINT refunds_issue_uq UNIQUE (issue_report_id), -- 문제 신고마다 보상 환불 하나(보상은 신고마다 하나, SPEC-059)
  CONSTRAINT refunds_request_uq UNIQUE (payment_request_id, counted_arrived_amount), -- 결제 안내의 들어온 금액(합)마다 환불 하나. 같은 결제 안내에 다시 들어온 입금은 새 환불(SPEC-071, 설계 재검토 남은 빈 곳)
  CONSTRAINT refunds_decision_chk CHECK ((decision = 'none') = (amount = 0)),
  CONSTRAINT refunds_override_chk CHECK (amount = calculated_amount OR override_reason IS NOT NULL),
  CONSTRAINT refunds_floor_chk CHECK (cause = 'compensation' OR amount >= calculated_amount), -- 보상이 아닌 환불은 계산값보다 낮게 정하지 못함(REQ-170). 환불 없이 취소는 계산값 0원일 때만
  CONSTRAINT refunds_change_chk CHECK ((cause = 'change_reduced') = (change_request_id IS NOT NULL)),
  CONSTRAINT refunds_change_decision_chk CHECK (cause <> 'change_reduced' OR decision <> 'full'), -- 금액이 내려간 변경은 차액 돌려주기(일부 환불, 계산값 0원이면 환불 없음)만(SPEC-047)
  CONSTRAINT refunds_issue_chk CHECK ((cause = 'compensation') = (issue_report_id IS NOT NULL)),
  CONSTRAINT refunds_request_chk CHECK ((cause NOT IN ('paid_after_cancel', 'over_received') OR payment_request_id IS NOT NULL) AND (cause IN ('paid_after_cancel', 'over_received', 'customer_cancel', 'shop_cancel') OR payment_request_id IS NULL)), -- 들어온 입금의 환불은 결제 안내가 꼭, 취소 환불은 결제 확인 요청 중이거나 맞추는 중이던 결제 안내의 들어온 금액을 셈했으면 가짐(SPEC-071)
  CONSTRAINT refunds_counted_chk CHECK (counted_arrived_amount IS NULL OR payment_request_id IS NOT NULL), -- 셈한 들어온 금액은 결제 안내가 있을 때만(있으면 트리거가 채움)
  CONSTRAINT refunds_cancelled_chk CHECK ((cause IN ('customer_cancel', 'shop_cancel')) = (cancelled_order_id IS NOT NULL)), -- 취소 환불에만 취소한 주문
  CONSTRAINT refunds_sent_chk CHECK (sent_at IS NULL OR (decision <> 'none' AND method IS NOT NULL)),
  CONSTRAINT refunds_account_pair_chk CHECK ((refund_account_enc IS NULL) = (refund_account_last4 IS NULL)) -- 암호화한 계좌번호와 끝 4자리는 함께
);
CREATE INDEX refunds_order_idx ON refunds (order_id); -- 환불 합(REQ-165)
COMMENT ON TABLE refunds IS 'TBL-033 환불: 사장님이 계산값을 보고 정한 환불과 보낸 표시';

-- TBL-034 slot_holds (CTX-002) ← SPEC-011, SPEC-012, SPEC-014, SPEC-015, SPEC-029, SPEC-030, SPEC-031, SPEC-033, SPEC-035, SPEC-036, SPEC-037, SPEC-038, SPEC-042, SPEC-043, SPEC-044, SPEC-045, SPEC-046, SPEC-048, SPEC-060, SPEC-070, SPEC-076 | terms: TERM-007
CREATE TABLE slot_holds (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 자리 ID
  shop_id             uuid NOT NULL,                     -- 가게
  day                 date NOT NULL,                     -- 자리의 날짜(가게 시간대)
  order_id            uuid NOT NULL,                     -- 자리를 가진 주문
  payment_request_id  uuid,                              -- 잡힘이면 그 결제 안내. 그 결제 기한까지 잡고, 확인 요청됨이면 결제 기한 상한까지(R13, REQ-223). 금액이 오르는 날짜 변경의 새 날 자리는 차액 결제 안내(REQ-234)
  hold_key            text NOT NULL,                     -- 같은 주문의 같은 가예약은 한 번(SPEC-015). 형식 hold:{주문 ID}:{결제 안내 ID}, 날짜 변경은 hold:{주문 ID}:{변경 요청 ID}, 재제작은 hold:{주문 ID}:remake(4절 A33)
  status              text NOT NULL CHECK (status IN ('held', 'fixed', 'released', 'done')), -- 가예약됨·확정됨·해제됨·종료됨(1-4). 한 주문에 잡힌 자리와 확정된 자리는 각각 하나까지이고, 둘이 함께 있는 것은 차액을 기다리는 날짜 변경뿐(트리거 slot_holds_pair, REQ-234)
  overbooked          boolean NOT NULL DEFAULT false,    -- 마감 후 추가 수락: 다 찬 날이나 휴무일에 사장님이 확인하고 받은 자리(R10, REQ-221, REQ-226). 그날은 다른 손님에게 계속 마감(REQ-045)
  fixed_at            timestamptz,                       -- 확정 자리가 된 시각(결제 확인됨, 날짜 변경의 새 날(차액을 기다린 새 날 자리는 변경 반영 때), 재제작)
  released_at         timestamptz,                       -- 풀린 시각
  release_reason      text CHECK (release_reason IN ('payment_overdue', 'order_cancelled', 'date_changed', 'change_closed')), -- 결제 기한 지남·주문 취소·날짜 변경의 옛 날·변경 요청이 반영되지 않고 닫혀 차액을 기다린 새 날을 풂(REQ-234)
  done_at             timestamptz,                       -- 픽업 일시가 지나 종료된 시각
  created_at          timestamptz NOT NULL DEFAULT now(), -- 잡은 시각
  CONSTRAINT slot_holds_day_fk FOREIGN KEY (shop_id, day) REFERENCES calendar_days (shop_id, day) ON DELETE RESTRICT,
  CONSTRAINT slot_holds_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT slot_holds_request_fk FOREIGN KEY (shop_id, payment_request_id) REFERENCES payment_requests (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT slot_holds_key_uq UNIQUE (shop_id, hold_key),
  CONSTRAINT slot_holds_held_chk CHECK (status <> 'held' OR payment_request_id IS NOT NULL), -- 잡힘은 결제 안내의 기한까지
  CONSTRAINT slot_holds_fixed_chk CHECK (status NOT IN ('fixed', 'done') OR fixed_at IS NOT NULL),
  CONSTRAINT slot_holds_released_chk CHECK ((status = 'released') = (released_at IS NOT NULL AND release_reason IS NOT NULL)),
  CONSTRAINT slot_holds_done_chk CHECK ((status = 'done') = (done_at IS NOT NULL))
);
CREATE UNIQUE INDEX slot_holds_one_held_per_order ON slot_holds (order_id) WHERE status = 'held'; -- 주문 하나에 잡힌 자리 하나
CREATE UNIQUE INDEX slot_holds_one_fixed_per_order ON slot_holds (order_id) WHERE status = 'fixed'; -- 주문 하나에 확정된 자리 하나. 잡힌 자리와 함께 있는 것은 차액을 기다리는 날짜 변경뿐(트리거 slot_holds_pair, REQ-234)
CREATE INDEX slot_holds_day_live_idx ON slot_holds (shop_id, day) WHERE status IN ('held', 'fixed', 'done'); -- 날짜별 그날 자리 세기(잡힘 + 확정된 자리 + 종료됨, 1-4)
COMMENT ON TABLE slot_holds IS 'TBL-034 그날 자리(TERM-007): 하루 최대 개수 가운데 한 주문에 묶은 자리(1-4)';

-- TBL-035 productions (CTX-005) ← SPEC-016, SPEC-036, SPEC-045, SPEC-050, SPEC-051, SPEC-053, SPEC-054, SPEC-055, SPEC-058, SPEC-060, SPEC-061, SPEC-070 | terms: TERM-050
CREATE TABLE productions (
  id                          uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 제작 ID
  shop_id                     uuid NOT NULL,             -- 가게
  order_id                    uuid NOT NULL,             -- 확정된 주문(재제작 주문 포함)
  needs_custom_material       boolean NOT NULL DEFAULT false, -- 맞춤 재료(TERM-022)가 필요한지. 제작 목록에 보임
  custom_material_ordered_at  timestamptz,               -- 맞춤 재료 주문 시각(환불 근거, REQ-089)
  production_started_at       timestamptz,               -- 제작 시작 시각(환불 근거, REQ-090)
  completed_at                timestamptz,               -- 완성 표시 시각
  changed_after_start         boolean NOT NULL DEFAULT false, -- 재료 주문·제작 시작 뒤 변경이 반영됨. 제작 목록의 '변경됨'(SPEC-045)
  handed_over_at              timestamptz,               -- 인도 시각(REQ-091). 있으면 주문은 받음(4절 A27)
  handover_kind               text CHECK (handover_kind IN ('pickup', 'courier')), -- 픽업 완료됨·퀵(TERM-024)으로 보냄
  no_pickup_at                timestamptz,               -- 미수령(TERM-025) 표시 시각. 인도 시각 없이 있으면 주문은 미수령(4절 A27)
  discarded_at                timestamptz,               -- 미수령 케이크 폐기 시각(REQ-094)
  created_at                  timestamptz NOT NULL DEFAULT now(), -- 제작 목록에 오른 시각(주문 확정)
  CONSTRAINT productions_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT productions_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT productions_order_uq UNIQUE (order_id),     -- 확정된 주문 하나에 제작 하나
  CONSTRAINT productions_handover_chk CHECK ((handed_over_at IS NULL) = (handover_kind IS NULL)),
  CONSTRAINT productions_discard_chk CHECK (discarded_at IS NULL OR (no_pickup_at IS NOT NULL AND handed_over_at IS NULL)) -- 폐기는 미수령 뒤, 폐기한 케이크는 인도할 수 없음(SPEC-055)
);
COMMENT ON TABLE productions IS 'TBL-035 제작(TERM-050): 확정된 주문 하나의 제작부터 인도까지의 시각';

-- TBL-036 production_undos (CTX-005) ← SPEC-051 | terms: TERM-050
CREATE TABLE production_undos (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 되돌림 ID
  shop_id        uuid NOT NULL,                          -- 가게
  production_id  uuid NOT NULL,                          -- 되돌릴 때의 제작 ID. 결제 확인 취소로 제작 행이 지워져도 보존
  mark           text NOT NULL CHECK (mark IN ('custom_material_ordered', 'production_started', 'completed')), -- 되돌린 표시
  marked_at      timestamptz NOT NULL,                   -- 되돌린 원래 시각
  undone_at      timestamptz NOT NULL DEFAULT now(),     -- 되돌린 시각
  order_id       uuid NOT NULL,                          -- 같은 가게의 주문
  CONSTRAINT production_undos_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT production_undos_window_chk CHECK (undone_at >= marked_at AND undone_at <= marked_at + interval '5 minutes') -- 되돌리기는 5분 안에만(SPEC-051)
);
CREATE INDEX production_undos_order_idx ON production_undos (shop_id,order_id);
COMMENT ON TABLE production_undos IS 'TBL-036 제작 표시 되돌린 기록: 잘못 누른 시각을 5분 안에 되돌린 것';

-- TBL-037 completion_photos (CTX-005) ← SPEC-011, SPEC-053, SPEC-063 | terms: TERM-050
CREATE TABLE completion_photos (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 완성 사진 ID
  shop_id        uuid NOT NULL,                          -- 가게
  production_id  uuid NOT NULL,                          -- 제작
  position       smallint NOT NULL CHECK (position BETWEEN 1 AND 5), -- 순서(5장까지, SPEC-053)
  storage_key    text NOT NULL,                          -- 저장 위치
  content_type   text NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/heic', 'image/webp')), -- 사진 종류
  byte_size      integer NOT NULL CHECK (byte_size BETWEEN 1 AND 20971520), -- 크기(20MB까지)
  created_at     timestamptz NOT NULL DEFAULT now(),     -- 올린 시각
  upload_digest text UNIQUE CHECK (upload_digest ~ '^[0-9a-f]{64}$'), -- 같은 임시 완성 사진을 두 명령에서 쓰지 않게 하는 SHA-256
  CONSTRAINT completion_photos_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT completion_photos_production_fk FOREIGN KEY (shop_id, production_id) REFERENCES productions (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT completion_photos_position_uq UNIQUE (production_id, position)
);
COMMENT ON TABLE completion_photos IS 'TBL-037 완성 사진: 사장님이 완성 표시 때 올린 사진';

-- TBL-038 reviews (CTX-006) ← SPEC-062 | terms: TERM-051
CREATE TABLE reviews (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 후기 버전 ID
  shop_id        uuid NOT NULL,                          -- 가게
  order_id       uuid NOT NULL,                          -- 받은 주문(REQ-095)
  version        integer NOT NULL CHECK (version >= 1),  -- 고치면 새 버전(SPEC-062)
  body           text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 1000), -- 후기 글
  created_at     timestamptz NOT NULL DEFAULT now(),     -- 남긴 시각
  superseded_at  timestamptz,                            -- 새 버전이 생긴 시각
  CONSTRAINT reviews_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT reviews_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT reviews_version_uq UNIQUE (order_id, version)
);
CREATE UNIQUE INDEX reviews_one_current_per_order ON reviews (order_id) WHERE superseded_at IS NULL; -- 주문마다 후기 하나(SPEC-062)
COMMENT ON TABLE reviews IS 'TBL-038 후기(TERM-051): 받은 주문에 손님이 남긴 글';

-- TBL-039 review_photos (CTX-006) ← SPEC-011, SPEC-062, SPEC-063 | terms: TERM-051
CREATE TABLE review_photos (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 후기 사진 ID
  shop_id       uuid NOT NULL,                           -- 가게
  review_id     uuid NOT NULL,                           -- 후기 버전
  position      smallint NOT NULL CHECK (position BETWEEN 1 AND 5), -- 순서(5장까지)
  storage_key   text NOT NULL,                           -- 저장 위치
  content_type  text NOT NULL CHECK (content_type IN ('image/jpeg', 'image/png', 'image/heic', 'image/webp')), -- 사진 종류
  byte_size     integer NOT NULL CHECK (byte_size BETWEEN 1 AND 20971520), -- 크기(20MB까지)
  created_at    timestamptz NOT NULL DEFAULT now(),      -- 올린 시각
  CONSTRAINT review_photos_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT review_photos_review_fk FOREIGN KEY (shop_id, review_id) REFERENCES reviews (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT review_photos_position_uq UNIQUE (review_id, position)
);
COMMENT ON TABLE review_photos IS 'TBL-039 후기 사진: 후기에 붙은 사진(5장까지)';

-- TBL-040 photo_consents (CTX-006) ← SPEC-053, SPEC-062, SPEC-063 | terms: TERM-051
CREATE TABLE photo_consents (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 게시 동의 ID
  shop_id              uuid NOT NULL,                    -- 가게
  order_id             uuid NOT NULL,                    -- 주문
  scope                text NOT NULL CHECK (scope IN ('completion_photo', 'review_photo')), -- 완성 사진 한 장의 동의(완성 사진 안내의 버튼, SPEC-053)·후기 사진 한 장의 동의(SPEC-062)
  completion_photo_id  uuid,                             -- 완성 사진의 동의면 그 사진. 안내 하나의 답을 그 안내에 붙인 사진마다 남김(REQ-207)
  review_photo_id      uuid,                             -- 후기 사진의 동의면 그 사진(REQ-208)
  consented            boolean NOT NULL DEFAULT false,   -- 동의 여부. 기본 '동의 안 함'(REQ-207, REQ-208)
  decided_at           timestamptz NOT NULL DEFAULT now(), -- 답한 시각
  withdrawn_at         timestamptz,                      -- 손님이 동의를 철회한 시각. 그 사진을 포트폴리오에서 먼저 내린 뒤 씀(REQ-098, SPEC-063)
  publishable          boolean NOT NULL DEFAULT false,   -- 포트폴리오에 올릴 수 있음: 동의했고 철회하지 않은 것과 늘 같음. 올라 있는 항목이 이 값을 참조해 올린 채로는 철회를 쓰지 못함(REQ-209, 4절 A26). 잠정, 5-2 질문 6
  CONSTRAINT photo_consents_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT photo_consents_live_key UNIQUE (shop_id, id, publishable), -- 포트폴리오 항목이 '게시 가능'인 동의를 참조하는 키
  CONSTRAINT photo_consents_review_photo_key UNIQUE (shop_id, id, review_photo_id), -- 포트폴리오 항목의 후기 사진이 이 동의의 사진인지 보는 키
  CONSTRAINT photo_consents_completion_photo_key UNIQUE (shop_id, id, completion_photo_id), -- 포트폴리오 항목의 완성 사진이 이 동의의 사진인지 보는 키
  CONSTRAINT photo_consents_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT photo_consents_photo_fk FOREIGN KEY (shop_id, review_photo_id) REFERENCES review_photos (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT photo_consents_completion_photo_fk FOREIGN KEY (shop_id, completion_photo_id) REFERENCES completion_photos (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT photo_consents_scope_chk CHECK ((scope = 'review_photo') = (review_photo_id IS NOT NULL) AND (scope = 'completion_photo') = (completion_photo_id IS NOT NULL)), -- 동의마다 사진 한 장
  CONSTRAINT photo_consents_withdraw_chk CHECK (withdrawn_at IS NULL OR consented),
  CONSTRAINT photo_consents_publishable_chk CHECK (publishable = (consented AND withdrawn_at IS NULL)) -- 게시 가능은 동의함·철회 안 함
);
CREATE UNIQUE INDEX photo_consents_completion_photo_uq ON photo_consents (completion_photo_id) WHERE scope = 'completion_photo'; -- 완성 사진마다 동의 하나(REQ-207)
CREATE UNIQUE INDEX photo_consents_review_photo_uq ON photo_consents (review_photo_id) WHERE scope = 'review_photo'; -- 사진마다 동의 하나(SPEC-062)
COMMENT ON TABLE photo_consents IS 'TBL-040 사진 게시 동의: 완성 사진과 후기 사진 한 장마다 받은 동의와 철회';

-- TBL-041 portfolio_items (CTX-006) ← SPEC-011, SPEC-063 | terms: TERM-052
CREATE TABLE portfolio_items (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 포트폴리오 항목 ID
  shop_id              uuid NOT NULL,                    -- 가게
  photo_consent_id     uuid NOT NULL,                    -- 근거가 되는 게시 동의. 그 사진의 동의이고 동의함·철회 안 함이어야 올림(REQ-209)
  review_photo_id      uuid,                             -- 올린 후기 사진
  completion_photo_id  uuid,                             -- 올린 완성 사진(완성 사진 안내에서 받은 동의, REQ-207)
  published_at         timestamptz NOT NULL DEFAULT now(), -- 올린 시각
  unpublished_at       timestamptz,                      -- 내린 시각. 예약 링크 페이지에서 5분 안에 사라짐(SPEC-063)
  unpublish_reason     text CHECK (unpublish_reason IN ('consent_withdrawn', 'owner_removed')), -- 동의 철회·사장님이 내림
  consent_live         boolean DEFAULT true CHECK (consent_live), -- 올라 있는 동안 참, 내리면 비움. 근거 동의의 게시 가능을 참조해 동의하고 철회하지 않은 사진만 올라 있게 함(REQ-209, 5절 E22)
  CONSTRAINT portfolio_items_consent_fk FOREIGN KEY (shop_id, photo_consent_id) REFERENCES photo_consents (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT portfolio_items_review_photo_fk FOREIGN KEY (shop_id, review_photo_id) REFERENCES review_photos (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT portfolio_items_completion_photo_fk FOREIGN KEY (shop_id, completion_photo_id) REFERENCES completion_photos (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT portfolio_items_consent_live_fk FOREIGN KEY (shop_id, photo_consent_id, consent_live) REFERENCES photo_consents (shop_id, id, publishable) ON DELETE RESTRICT, -- 올라 있으면 동의가 게시 가능. 철회는 먼저 내린 뒤(4절 A26)
  CONSTRAINT portfolio_items_consent_review_photo_fk FOREIGN KEY (shop_id, photo_consent_id, review_photo_id) REFERENCES photo_consents (shop_id, id, review_photo_id) ON DELETE RESTRICT, -- 후기 사진은 그 사진의 동의로만
  CONSTRAINT portfolio_items_consent_completion_photo_fk FOREIGN KEY (shop_id, photo_consent_id, completion_photo_id) REFERENCES photo_consents (shop_id, id, completion_photo_id) ON DELETE RESTRICT, -- 완성 사진은 그 사진의 동의로만
  CONSTRAINT portfolio_items_one_photo_chk CHECK ((review_photo_id IS NULL) <> (completion_photo_id IS NULL)), -- 사진 하나
  CONSTRAINT portfolio_items_unpublish_chk CHECK ((unpublished_at IS NULL) = (unpublish_reason IS NULL)),
  CONSTRAINT portfolio_items_live_chk CHECK ((unpublished_at IS NULL) = (consent_live IS NOT NULL)) -- 올라 있는 항목만 동의가 살아 있음을 봄
);
CREATE UNIQUE INDEX portfolio_items_review_photo_live ON portfolio_items (review_photo_id) WHERE unpublished_at IS NULL; -- 같은 사진은 한 번만 올림
CREATE UNIQUE INDEX portfolio_items_completion_photo_live ON portfolio_items (completion_photo_id) WHERE unpublished_at IS NULL;
CREATE INDEX portfolio_items_consent_idx ON portfolio_items (photo_consent_id) WHERE unpublished_at IS NULL; -- 동의를 철회하면 먼저 내릴 행 찾기
COMMENT ON TABLE portfolio_items IS 'TBL-041 포트폴리오(TERM-052): 손님이 게시에 동의한 사진만 올린 목록';

-- TBL-042 owner_tasks (CTX-008) ← SPEC-003, SPEC-007, SPEC-022, SPEC-023, SPEC-024, SPEC-029, SPEC-031, SPEC-033, SPEC-034, SPEC-035, SPEC-036, SPEC-037, SPEC-041, SPEC-042, SPEC-045, SPEC-046, SPEC-047, SPEC-048, SPEC-049, SPEC-058, SPEC-059, SPEC-064, SPEC-065, SPEC-067, SPEC-071, SPEC-077, SPEC-079 | terms: TERM-059
CREATE TABLE owner_tasks (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 할 일 ID
  shop_id             uuid NOT NULL,                     -- 가게
  kind                text NOT NULL CHECK (kind IN ('handoff', 'custom_order', 'change_request', 'issue_report', 'payment_claim', 'payment_mismatch', 'payment_overdue', 'refund_decision', 'paid_after_cancel', 'ledger_relink', 'license_on_hold', 'calendar_conflict', 'refund_send', 'arrival_check')), -- 에스컬레이션 건·맞춤 주문·변경 요청·문제 신고·결제 확인 요청·맞추는 중·결제 기한 지남·환불 결정·취소 뒤 들어온 입금·장부 다시 연결·영업 신고 보류·영업 캘린더 기준을 넘는 날·환불 보내기(REQ-173)·들어온 입금 대조(REQ-167)
  event_key           text NOT NULL,                     -- 할 일을 만든 이벤트 키. 할 일마다 한 번(G2). 형식 task:{만든 이벤트}:{대상 ID}(4절 A33)
  order_id            uuid,                              -- 관련 주문
  handoff_id          uuid,                              -- 에스컬레이션 건
  change_request_id   uuid,                              -- 변경 요청
  issue_report_id     uuid,                              -- 문제 신고
  payment_request_id  uuid,                              -- 결제 안내
  refund_id           uuid,                              -- 보낼 환불(환불 보내기, REQ-173)
  wait_status         text CHECK (wait_status IN ('waiting', 'late', 'answered', 'closed_no_answer')), -- 사장님 답 기다림(1-7): 기다림·지연(지연 안내와 다시 알림 뒤 할 일 목록에 남음)·답함·답 없어 닫힘. 에스컬레이션 건·맞춤 주문·변경 요청·문제 신고·결제 확인 요청·맞추는 중·환불 결정만(REQ-215)
  wait_due_at         timestamptz,                       -- 지연 안내를 보낼 시각: 기다리는 시간을 답하는 시간 안에서만 셈(REQ-259). 답 없어 닫는 때(1-7)와 다름
  late_notice_at      timestamptz,                       -- 손님에게 지연 안내(TERM-036)를 낸 시각(한 번, REQ-116, REQ-156, REQ-215)
  realerted_at        timestamptz,                       -- 사장님께 다시 알린 시각(한 번): 지연 뒤(REQ-117, REQ-215), 환불 보내기는 환불을 정하고 24시간 뒤(REQ-173)
  detail              jsonb,                             -- 할 일 자료(보류 이유, 기준을 넘는 날과 주문 수 등). 내부 키 closedDaySourceIds·closedDayAvailability는 화면과 API에서 제외하고 허용한 필드만 고름. 손님 연락처·계좌·알레르기 없음. 주문이 끝나고 30일 뒤 비움(SPEC-065)
  opened_at           timestamptz NOT NULL DEFAULT now(), -- 생긴 시각
  closed_at           timestamptz,                       -- 사장님이 처리해 닫히거나 답 없어 닫힌 시각(SPEC-067, 1-7)
  CONSTRAINT owner_tasks_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT owner_tasks_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT owner_tasks_handoff_fk FOREIGN KEY (shop_id, handoff_id) REFERENCES handoffs (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT owner_tasks_change_fk FOREIGN KEY (shop_id, change_request_id) REFERENCES change_requests (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT owner_tasks_issue_fk FOREIGN KEY (shop_id, issue_report_id) REFERENCES issue_reports (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT owner_tasks_request_fk FOREIGN KEY (shop_id, payment_request_id) REFERENCES payment_requests (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT owner_tasks_refund_fk FOREIGN KEY (shop_id, refund_id) REFERENCES refunds (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT owner_tasks_event_uq UNIQUE (shop_id, event_key),
  CONSTRAINT owner_tasks_wait_kind_chk CHECK ((kind IN ('handoff', 'custom_order', 'change_request', 'issue_report', 'payment_claim', 'payment_mismatch', 'refund_decision')) = (wait_status IS NOT NULL AND wait_due_at IS NOT NULL)), -- 지연 안내는 이 일곱에만(REQ-116, REQ-156, REQ-215)
  CONSTRAINT owner_tasks_subject_chk CHECK (
    (kind <> 'handoff' OR handoff_id IS NOT NULL)
    AND (kind <> 'change_request' OR change_request_id IS NOT NULL)
    AND (kind <> 'issue_report' OR issue_report_id IS NOT NULL)
    AND (kind NOT IN ('payment_claim', 'payment_mismatch', 'arrival_check') OR payment_request_id IS NOT NULL)
    AND (kind <> 'refund_send' OR refund_id IS NOT NULL)
    AND (kind NOT IN ('custom_order', 'payment_overdue', 'refund_decision', 'paid_after_cancel', 'refund_send', 'arrival_check') OR order_id IS NOT NULL)), -- 할 일마다 참조할 대상이 있음
  CONSTRAINT owner_tasks_late_chk CHECK (wait_status IS DISTINCT FROM 'late' OR late_notice_at IS NOT NULL), -- 지연은 지연 안내 뒤. 지연 안내 전에 닫는 때가 오면 지연 안내 없이 닫힘(1-7)
  CONSTRAINT owner_tasks_answered_chk CHECK (wait_status IS NULL OR (wait_status IN ('answered', 'closed_no_answer')) = (closed_at IS NOT NULL)), -- 기다림은 답함·답 없어 닫힘일 때 닫힘
  CONSTRAINT owner_tasks_no_answer_chk CHECK (wait_status IS DISTINCT FROM 'closed_no_answer' OR kind IN ('handoff', 'custom_order', 'change_request', 'payment_claim')) -- 답 없어 닫힘은 닫는 때가 있는 넷만. 맞추는 중·환불 결정·문제 신고는 사장님만 끝냄(1-7)
);
CREATE INDEX owner_tasks_open_idx ON owner_tasks (shop_id, opened_at) WHERE closed_at IS NULL; -- 할 일 목록(TERM-059)
CREATE INDEX owner_tasks_refund_send_due_idx ON owner_tasks (opened_at) WHERE closed_at IS NULL AND kind = 'refund_send' AND realerted_at IS NULL; -- 환불 보내기 다시 알림(SPEC-047)
CREATE INDEX owner_tasks_wait_due_idx ON owner_tasks (wait_due_at) WHERE wait_status = 'waiting'; -- 지연 안내 보낼 것 찾기(SPEC-024)
CREATE INDEX owner_tasks_handoff_idx ON owner_tasks (shop_id, handoff_id) WHERE handoff_id IS NOT NULL; -- 수신 글과 사장님 확인 건 연결
COMMENT ON TABLE owner_tasks IS 'TBL-042 사장님 할 일: 사장님이 정할 일과 사장님 답 기다림(1-7)';

-- TBL-043 owner_alerts (CTX-008) ← SPEC-003, SPEC-006, SPEC-022, SPEC-024, SPEC-044, SPEC-046, SPEC-048, SPEC-050, SPEC-057, SPEC-058, SPEC-064, SPEC-065, SPEC-066, SPEC-067, SPEC-076, SPEC-078 | terms: TERM-035
CREATE TABLE owner_alerts (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 사장님 알림 ID
  shop_id          uuid NOT NULL,                        -- 가게
  owner_task_id    uuid,                                 -- 알린 할 일. 상담을 지울 때 그 상담의 에스컬레이션 할 일은 지우고 이 연결만 비움(SPEC-065, 설계 재검토 H3)
  kind             text NOT NULL CHECK (kind IN ('new_task', 'task_realert', 'handoff_appended', 'health_concern', 'ledger_failing', 'license_on_hold', 'order_cancelled', 'change_not_applied', 'payment_account_changed', 'identity_change_applied', 'identity_change_on_hold', 'channel_event_unavailable')), -- 새 할 일·지연 뒤 다시 알림·새 질문 덧붙음·먹고 아프다는 신고·장부 적기 실패·영업 신고 보류·주문 취소됨(SPEC-050)·변경 반영 안 됨(SPEC-044)·결제 받을 계좌 바뀜(할 일 없이 알림만, 계좌번호 없음, SPEC-067, REQ-198)·사업자 정보 변경 반영됨·보류됨(할 일 없이 알림만, SPEC-078, REQ-245)·손님 안내 먼저 보내기 설정 오류(SPEC-066, REQ-181)
  event_key        text NOT NULL,                        -- 알림마다 한 번(SPEC-067). 형식 alert:{알린 일}:{할 일 ID나 대상 ID}, 하루 한 번까지인 다시 알림은 뒤에 :{가게 날짜}(4절 A33)
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'confirming', 'sent', 'not_friend', 'failed', 'batched')), -- 보낼 것·발송 결과 확인 중·보냄(닿음 확인)·우리 채널 친구가 아님·실패(할 일 목록에만)·다른 알림에 묶임
  batched_into_id  uuid,                                 -- 1분 안 같은 종류는 하나로 묶어 보냄(SPEC-067)
  attempts         smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 4), -- 보낸 횟수(처음과 1분·5분·30분 뒤, G4)
  next_attempt_at  timestamptz,                          -- 다음에 보낼 시각
  sent_at          timestamptz,                          -- 보낸 시각
  kakao_task_id    text CHECK (char_length(kakao_task_id) BETWEEN 1 AND 100), -- 카카오가 받은 Event API 요청의 taskId. 발송 결과 조회에 씀(SPEC-067, REQ-182)
  requested_at     timestamptz,                          -- 카카오가 Event API 요청을 받은 시각
  delivery_checked_at timestamptz,                       -- 발송 결과를 마지막으로 조회한 시각(1분·5분·30분 뒤)
  fail_code        text CHECK (fail_code IN ('not_friend', 'cannot_send', 'skill_error', 'event_setup', 'wallet', 'limit', 'kakao_error', 'unknown')), -- 카카오가 받지 않거나 전하지 못한 사유. unknown은 30분 뒤에도 결과를 모름(SPEC-067)
  created_at       timestamptz NOT NULL DEFAULT now(),   -- 만든 시각
  CONSTRAINT owner_alerts_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT owner_alerts_task_fk FOREIGN KEY (shop_id, owner_task_id) REFERENCES owner_tasks (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT owner_alerts_batch_fk FOREIGN KEY (shop_id, batched_into_id) REFERENCES owner_alerts (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT owner_alerts_event_uq UNIQUE (shop_id, event_key),
  CONSTRAINT owner_alerts_batched_chk CHECK ((status = 'batched') = (batched_into_id IS NOT NULL)),
  CONSTRAINT owner_alerts_sent_chk CHECK ((status = 'sent') = (sent_at IS NOT NULL)),
  CONSTRAINT owner_alerts_kakao_task_chk CHECK (status NOT IN ('confirming', 'sent') OR (kakao_task_id IS NOT NULL AND requested_at IS NOT NULL)) -- 확인 중·보냄은 카카오가 받은 요청이 있음(REQ-182)
);
CREATE INDEX owner_alerts_due_idx ON owner_alerts (next_attempt_at) WHERE status = 'pending'; -- 보낼 알림
CREATE INDEX owner_alerts_confirming_idx ON owner_alerts (requested_at) WHERE status = 'confirming'; -- 발송 결과를 조회할 알림(REQ-182)
COMMENT ON TABLE owner_alerts IS 'TBL-043 사장님 알림(TERM-035): 우리 서비스 채널 봇이 사장님의 카카오 로그인 사용자 번호로 보내는 할 일 종류와 목록 주소';

-- TBL-044 notifications (CTX-008) ← SPEC-021, SPEC-022, SPEC-023, SPEC-024, SPEC-029, SPEC-031, SPEC-032, SPEC-035, SPEC-036, SPEC-039, SPEC-042, SPEC-044, SPEC-045, SPEC-047, SPEC-048, SPEC-052, SPEC-053, SPEC-059, SPEC-061, SPEC-065, SPEC-066, SPEC-070 | terms: TERM-054
CREATE TABLE notifications (
  timeline_seq      bigint NOT NULL DEFAULT nextval('consultation_timeline_seq') CHECK (timeline_seq >= 1), -- 같은 시각의 메시지·손님 안내를 함께 정렬하는 삽입 순번(API-043, DEC-14)
  delivery_txid   bigint NOT NULL DEFAULT txid_current(), -- 전달 성공 시각을 정한 최상위 트랜잭션 ID. 성공 전에는 마지막 상태 변경 ID이며 API-043 첫 조회 가시성에 쓴다
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 알림 ID
  shop_id          uuid NOT NULL,                        -- 가게
  customer_id      uuid NOT NULL,                        -- 받을 손님
  consultation_id  uuid NOT NULL,                        -- 그 손님의 상담. 상담이 문의 끊김이어도 이 안내는 보내고, 못 보내면 다음 대화 때(새 상담이면 고지 뒤) 먼저 전함(REQ-122, REQ-212)
  order_id         uuid,                                 -- 관련 주문
  kind             text NOT NULL CHECK (kind IN ('owner_reply', 'delay_notice', 'channel_add', 'custom_rejected', 'payment_request', 'payment_mismatch', 'order_confirmed', 'cancelled', 'change_result', 'change_not_applied', 'refund', 'compensation', 'day_before', 'completion_photo', 'review_request', 'refund_sent', 'payment_corrected', 'no_answer_closed')), -- 사장님 답·지연 안내(TERM-036)·채널 추가 권함·맞춤 거절·결제 안내·금액 불일치·확정 안내·취소·변경 결과(반영·거절)·변경 안 됨·환불·보상·전날 안내·완성 사진·후기 부탁·환불 보냄(REQ-172)·결제 확인 정정(REQ-169)·답 없어 닫힘(맞춤 주문 요청·변경 요청·에스컬레이션 건, REQ-213, REQ-214, REQ-216)
  event_key        text NOT NULL,                        -- 같은 주문의 같은 이벤트는 한 번(REQ-154). 형식 notice:{대상 ID}:{안내 종류}(4절 A33)
  template_key     text NOT NULL,                        -- 서버의 정해진 템플릿. AI가 쓰지 않고 광고를 넣지 않음(REQ-111)
  body             text NOT NULL CHECK (char_length(body) BETWEEN 1 AND 2000), -- 보낼 글. 다른 손님 정보·내부 ID 없음(G6). 결제 안내의 가게 계좌번호는 넣지 않고 자리만 두어 안내를 보일 때 채움(SPEC-032, REQ-191). 주문이 끝나고 30일 뒤나 상담을 지울 때 행째 지움(SPEC-065)
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'retrying', 'confirming', 'sent', 'deferred', 'delivered_on_reply', 'dropped')), -- 보낼 것·다시 보낼 것·발송 결과 확인 중·보냄(닿음 확인)·못 보냄(다음 대화 때 먼저)·다음 대화 때 전함·무의미해져 안 보냄
  scheduled_for    timestamptz,                          -- 정해진 시각 안내(전날·후기)의 보낼 시각. 가게 시간 08:00~20:50 안(REQ-123)
  attempts         smallint NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 4), -- 보낸 횟수(처음과 1분·5분·30분 뒤, G4)
  next_attempt_at  timestamptz,                          -- 다음에 보낼 시각
  sent_at          timestamptz,                          -- 보낸(전한) 시각
  kakao_task_id    text CHECK (char_length(kakao_task_id) BETWEEN 1 AND 100), -- 카카오가 받은 Event API 요청의 taskId. 발송 결과 조회에 씀(SPEC-066, REQ-182)
  requested_at     timestamptz,                          -- 카카오가 Event API 요청을 받은 시각
  delivery_checked_at timestamptz,                       -- 발송 결과를 마지막으로 조회한 시각(1분·5분·30분 뒤)
  fail_code        text CHECK (fail_code IN ('not_friend', 'cannot_send', 'skill_error', 'event_setup', 'wallet', 'limit', 'kakao_error', 'unknown')), -- 카카오가 받지 않거나 전하지 못한 사유. unknown은 30분 뒤에도 결과를 모름(SPEC-066)
  created_at       timestamptz NOT NULL DEFAULT now(),   -- 만든 시각
  reply_claim_id   uuid,                                 -- 콜백으로 전송 중인 안내의 임시 선점 표지. 업무 ID가 아니며 전달/해제 때 비움
  reply_claim_until timestamptz,                         -- 콜백 선점 기한. 이 동안 전날 안내 본문 갱신과 다른 전달은 기다림
  completion_photo_ids uuid[] CHECK (completion_photo_ids IS NULL OR (kind='completion_photo' AND cardinality(completion_photo_ids) BETWEEN 1 AND 5 AND array_position(completion_photo_ids,NULL) IS NULL)), -- 완성 사진 안내를 만들 때 첨부한 사진 ID와 순서
  CONSTRAINT notifications_reply_claim_chk CHECK ((reply_claim_id IS NULL) = (reply_claim_until IS NULL) AND (reply_claim_until IS NULL OR isfinite(reply_claim_until))),
  CONSTRAINT notifications_customer_fk FOREIGN KEY (shop_id, customer_id) REFERENCES customers (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT notifications_consultation_fk FOREIGN KEY (shop_id, consultation_id, customer_id) REFERENCES consultations (shop_id, id, customer_id) ON DELETE RESTRICT, -- 안내할 상담과 그 상담의 손님(설계 재검토 M17)
  CONSTRAINT notifications_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT notifications_event_uq UNIQUE (shop_id, event_key),
  CONSTRAINT notifications_sent_chk CHECK ((status IN ('sent', 'delivered_on_reply')) = (sent_at IS NOT NULL)),
  CONSTRAINT notifications_kakao_task_chk CHECK (status NOT IN ('confirming', 'sent') OR (kakao_task_id IS NOT NULL AND requested_at IS NOT NULL)) -- 확인 중·보냄은 카카오가 받은 요청이 있음(REQ-182)
);
CREATE UNIQUE INDEX notifications_timeline_seq_uq ON notifications (timeline_seq); -- 공통 표시 순번의 중복 방지
CREATE INDEX notifications_timeline_page_idx ON notifications (shop_id, consultation_id, created_at, timeline_seq); -- 상담 대화의 시각·표시 순번 페이지(API-043)
CREATE FUNCTION notification_delivery_revision() RETURNS trigger LANGUAGE plpgsql AS $notification_delivery$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF OLD.sent_at IS NOT NULL AND NEW.sent_at IS DISTINCT FROM OLD.sent_at THEN
      RAISE EXCEPTION 'notification delivery time is immutable' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.sent_at IS NOT NULL OR (NEW.status IS NOT DISTINCT FROM OLD.status AND NEW.sent_at IS NOT DISTINCT FROM OLD.sent_at) THEN
      NEW.delivery_txid := OLD.delivery_txid;
      RETURN NEW;
    END IF;
  END IF;
  NEW.delivery_txid := txid_current();
  RETURN NEW;
END
$notification_delivery$;
CREATE TRIGGER notification_delivery_revision BEFORE INSERT OR UPDATE OF status,sent_at,delivery_txid ON notifications FOR EACH ROW EXECUTE FUNCTION notification_delivery_revision();
CREATE INDEX notifications_due_idx ON notifications (next_attempt_at) WHERE status IN ('pending', 'retrying'); -- 보낼 것
CREATE INDEX notifications_deferred_idx ON notifications (customer_id, created_at) WHERE status = 'deferred'; -- 그 손님이 말을 걸면 먼저 전함(REQ-122)
CREATE INDEX notifications_confirming_idx ON notifications (requested_at) WHERE status = 'confirming'; -- 발송 결과를 조회할 안내(REQ-182)
COMMENT ON TABLE notifications IS 'TBL-044 알림(TERM-054): 손님에게 먼저 보내는 안내 하나';

-- TBL-045 ledger_links (CTX-009) ← SPEC-009, SPEC-064 | terms: TERM-028
CREATE TABLE ledger_links (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 장부 연결 ID
  shop_id             uuid NOT NULL REFERENCES shops (id) ON DELETE RESTRICT, -- 가게
  provider            text NOT NULL DEFAULT 'google_sheets' CHECK (provider IN ('google_sheets')), -- 장부 종류(첫 버전은 구글 시트)
  spreadsheet_id      text NOT NULL,                     -- 고른 시트 파일
  sheet_name          text NOT NULL,                     -- 고른 시트 탭
  connected_sheet_id  integer CHECK (connected_sheet_id >= 0), -- 연결할 때 확인한 구글 탭 ID. 같은 파일의 다른 탭은 되돌리기를 재개하지 않음
  our_columns         jsonb NOT NULL,                    -- 우리가 쓰는 열의 헤더와 자리. 같은 이름의 사장님 열이 있으면 오른쪽 빈 열(SPEC-009)
  credential_ref      text NOT NULL,                     -- 구글 OAuth 토큰이 있는 시크릿 저장소의 이름. 토큰 자체는 두지 않음(REQ-135)
  status              text NOT NULL DEFAULT 'linked' CHECK (status IN ('linked', 'auth_lost', 'unlinked')), -- 연결됨·권한 해제됨·사장님이 끊음
  failure_alerted_at  timestamptz,                       -- 24시간 실패·권한 해제됨을 사장님께 알린 시각(한 번, REQ-159)
  linked_at           timestamptz NOT NULL DEFAULT now(), -- 연결한 시각
  unlinked_at         timestamptz,                       -- 끊은 시각
  write_lease_id      uuid,                              -- 장부 파일을 선점한 쓰기
  write_lease_until   timestamptz,                       -- 파일 선점 만료 시각
  CONSTRAINT ledger_links_unlinked_chk CHECK ((status = 'unlinked') = (unlinked_at IS NOT NULL)),
  CONSTRAINT ledger_links_write_lease_chk CHECK ((write_lease_id IS NULL) = (write_lease_until IS NULL))
);
CREATE UNIQUE INDEX ledger_links_one_live_per_shop ON ledger_links (shop_id) WHERE status <> 'unlinked'; -- 가게마다 연결된 장부 하나
COMMENT ON TABLE ledger_links IS 'TBL-045 장부(TERM-028) 연결: 사장님 구글 시트와의 연결';

-- TBL-046 ledger_rows (CTX-009) ← SPEC-060, SPEC-064 | terms: TERM-055
CREATE TABLE ledger_rows (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 장부 행 ID
  shop_id           uuid NOT NULL,                       -- 가게
  order_id          uuid NOT NULL,                       -- 주문. 재제작 주문의 행은 두지 않고 그 이벤트를 원래 주문 행에 적음(트리거 ledger_rows_remake, R21, SPEC-064)
  confirmed_target_key text,                            -- 사장님이 확인한 장부 대상의 서명
  sheet_key_version text,                                -- 장부 서명의 HMAC 키 버전
  sheet_hash        text,                                -- 마지막 장부 행의 앱 서명
  sheet_hashes      jsonb NOT NULL DEFAULT '{}'::jsonb, -- 대상과 기록 ID별 장부 행의 앱 서명
  first_written_at  timestamptz,                         -- 처음 적은 시각
  last_written_at   timestamptz,                         -- 마지막으로 고친 시각
  CONSTRAINT ledger_rows_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT ledger_rows_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT ledger_rows_order_uq UNIQUE (order_id)     -- 주문 하나에 장부 한 행(REQ-126). 시트에서는 주문번호로 그 행을 찾음
);
COMMENT ON TABLE ledger_rows IS 'TBL-046 장부 행(TERM-055): 장부에 옮겨 적는 주문 한 행의 우리 쪽 기록';

-- TBL-047 ledger_writes (CTX-009) ← SPEC-009, SPEC-036, SPEC-039, SPEC-045, SPEC-046, SPEC-047, SPEC-048, SPEC-054, SPEC-055, SPEC-060, SPEC-064, SPEC-070, SPEC-076 | terms: TERM-055
CREATE TABLE ledger_writes (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 장부 쓰기 ID
  shop_id          uuid NOT NULL,                        -- 가게
  ledger_row_id    uuid NOT NULL,                        -- 장부 행
  event_key        text NOT NULL,                        -- 이벤트마다 한 번(REQ-132). 형식 ledger:{대상 ID}:{이벤트 종류}, 재제작은 ledger:{대상 ID}:remake:{재제작 주문의 일}. 대상은 그 일을 만든 기록(주문 확정은 주문을 확정한 결제, 변경은 변경 요청, 환불은 환불, 4절 A33)
  event_kind       text NOT NULL CHECK (event_kind IN ('confirmed', 'changed', 'cancelled', 'refund', 'handed_over', 'no_pickup', 'remake', 'refund_sent', 'payment_voided')), -- 확정·변경·취소·환불·인도·미수령·재제작(원래 주문 행에 재제작 주문의 만듦·변경·인도·미수령·취소, SPEC-060)·환불 보냄(REQ-172)·결제 확인 취소(REQ-169)
  status           text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'retrying', 'written', 'alerted', 'unlinked')), -- 기다림·다시 적기·적힘·사장님께 알림·연결 끊김(1-8)
  attempts         smallint NOT NULL DEFAULT 0 CHECK (attempts >= 0), -- 적기를 해 본 횟수
  next_attempt_at  timestamptz,                          -- 다음 시도(1분·5분·30분·2시간·6시간, 그 뒤 하루 한 번)
  first_failed_at  timestamptz,                          -- 처음 실패한 시각(24시간 실패 셈, R3)
  last_error_kind  text,                                 -- 마지막 실패 종류(내용·시크릿 없음)
  written_at       timestamptz,                          -- 적힌 시각. 적을 때는 그 주문의 지금 값으로(옛 값이 새 값을 덮지 않음)
  created_at       timestamptz NOT NULL DEFAULT now(),   -- 남긴 시각
  write_uncertain  boolean NOT NULL DEFAULT false,       -- 외부 쓰기 결과 불확실 여부
  resume_needs_audit boolean NOT NULL DEFAULT false,    -- 재개 뒤 중복 확인 필요
  write_in_flight  boolean NOT NULL DEFAULT false,       -- 결과 기록 전 외부 쓰기 시도
  audit_due_at     timestamptz,                          -- 중복 정리 다음 확인 시각
  audit_deadline   timestamptz,                          -- 중복 정리 확인 기한
  audit_checks     smallint NOT NULL DEFAULT 0 CHECK (audit_checks BETWEEN 0 AND 48), -- 중복 정리 확인 횟수
  checkpoint_hashes jsonb,                                -- 쓰기 전 장부 행의 HMAC 비교 기준
  audit_repair_link_id uuid,                              -- 사후 확인에서 재기록할 원래 연결
  CONSTRAINT ledger_writes_row_fk FOREIGN KEY (shop_id, ledger_row_id) REFERENCES ledger_rows (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT ledger_writes_event_uq UNIQUE (shop_id, event_key),
  CONSTRAINT ledger_writes_written_chk CHECK ((status = 'written') = (written_at IS NOT NULL))
);
CREATE INDEX ledger_writes_due_idx ON ledger_writes (next_attempt_at) WHERE status IN ('pending', 'retrying', 'alerted'); -- 적을 것
CREATE INDEX ledger_writes_audit_due_idx ON ledger_writes (audit_due_at) WHERE status = 'written' AND audit_due_at IS NOT NULL; -- 중복 정리 확인
COMMENT ON TABLE ledger_writes IS 'TBL-047 장부 쓰기: 이벤트마다 한 번 남기고 실패하면 다시 적음(1-8)';

-- TBL-048 ai_calls (CTX-001) ← SPEC-017, SPEC-020, SPEC-021, SPEC-068, SPEC-077 | terms: TERM-045
CREATE TABLE ai_calls (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- AI 호출 ID
  shop_id             uuid NOT NULL,                     -- 가게
  consultation_id     uuid NOT NULL,                     -- 대화 ID. 상담마다 비용 합(REQ-150)
  trace_id            text NOT NULL,                     -- 요청 추적 ID: 손님 메시지 한 차례의 그래프 실행(AI-1)
  attempt             smallint NOT NULL DEFAULT 1 CHECK (attempt >= 1), -- 차례 안 호출 순번(1부터, 위 끝 없음). 차례마다 호출 상한(8번)은 AI-1이 호출 전에 막음
  call_kind           text NOT NULL DEFAULT 'first' CHECK (call_kind IN ('first', 'after_tool', 'retry', 'regenerate')), -- 다시 한 종류: 처음·도구 뒤 이어 하기·다시 하기(시간 초과·429·5xx)·다시 쓰기(서버 확인을 지나지 못한 답·빈 답). 처음은 순번 1에만
  provider            text NOT NULL,                     -- 모델 회사(고르는 날 정함, AI-1)
  model               text NOT NULL,                     -- 모델
  prompt_version      text NOT NULL,                     -- 프롬프트 버전
  reasoning           jsonb,                             -- 추론 설정(effort·thinking 등)
  sent_at             timestamptz NOT NULL,              -- 보낸 시각
  first_token_ms      integer CHECK (first_token_ms >= 0), -- 보낸 뒤 첫 토큰까지(밀리초)
  total_ms            integer CHECK (total_ms >= 0),     -- 끝까지(밀리초)
  input_tokens        integer CHECK (input_tokens >= 0), -- 입력 토큰
  output_tokens       integer CHECK (output_tokens >= 0), -- 출력 토큰
  cache_read_tokens   integer CHECK (cache_read_tokens >= 0), -- 캐시에서 읽은 토큰
  cache_write_tokens  integer CHECK (cache_write_tokens >= 0), -- 캐시에 쓴 토큰
  cost_usd            numeric(12, 6) CHECK (cost_usd >= 0), -- 비용(달러, 모델 회사 요금표)
  cost_krw            numeric(12, 2) CHECK (cost_krw >= 0), -- 비용(원). 가게 하루 AI 비용 한도의 셈(REQ-163)
  cost_basis          text,                              -- 요금표 버전과 환율 기준
  result              text NOT NULL CHECK (result IN ('success', 'failure', 'timeout', 'limit_reached')), -- 결과: 성공·실패·시간 초과·한도(가게 하루 한도나 모델 사용 한도)
  stop_reason         text,                              -- 모델 회사가 준 멈춘 사유
  error_kind          text,                              -- 실패 종류(내용 없이)
  fallback_reason     text CHECK (fallback_reason IN ('schema_invalid', 'amount_mismatch', 'forbidden_phrase', 'clause_mismatch', 'placeholder_or_ad', 'card_not_allowed', 'empty_answer', 'model_error', 'timeout', 'cost_limit', 'call_limit')), -- 정해진 문장이나 에스컬레이션을 쓴 이유(AI-1의 서버 확인·실패·차례마다 호출 상한)
  created_at          timestamptz NOT NULL DEFAULT now(), -- 남긴 시각
  CONSTRAINT ai_calls_shop_scope UNIQUE (shop_id, id),
  CONSTRAINT ai_calls_consultation_fk FOREIGN KEY (shop_id, consultation_id) REFERENCES consultations (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT ai_calls_attempt_uq UNIQUE (trace_id, attempt),
  CONSTRAINT ai_calls_kind_chk CHECK ((call_kind = 'first') = (attempt = 1)), -- 처음은 순번 1에만(설계 재검토 RC-07)
  CONSTRAINT ai_calls_success_chk CHECK (result <> 'success' OR (input_tokens IS NOT NULL AND output_tokens IS NOT NULL AND cost_krw IS NOT NULL)) -- 성공한 호출은 토큰과 비용을 남김(REQ-150)
);
CREATE INDEX ai_calls_shop_time_idx ON ai_calls (shop_id, sent_at); -- 가게 하루 비용 합(REQ-163)
CREATE INDEX ai_calls_consultation_idx ON ai_calls (consultation_id); -- 상담별 비용(REQ-150)
COMMENT ON TABLE ai_calls IS 'TBL-048 AI 호출 기록: 호출마다 모델·프롬프트 버전·토큰·시간·비용·결과. 대화 글·개인정보·시크릿 없음';

-- TBL-049 ai_tool_calls (CTX-001) ← SPEC-013, SPEC-014, SPEC-020, SPEC-021, SPEC-026, SPEC-040, SPEC-065 | terms: none
CREATE TABLE ai_tool_calls (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 도구 호출 ID
  shop_id          uuid NOT NULL,                        -- 가게
  ai_call_id       uuid NOT NULL,                        -- 도구를 호출한 AI 호출
  consultation_id  uuid NOT NULL,                        -- 대화 ID
  tool_name        text NOT NULL CHECK (tool_name IN ('quote', 'check_day', 'read_clause', 'read_my_orders')), -- 읽기 도구만: 견적 계산·날짜 판정·조문 읽기·내 주문 읽기(AI-1)
  target_id        uuid,                                 -- 대상 ID(초안·조문·주문)
  args_masked      jsonb NOT NULL,                       -- 개인정보를 마스킹한 인자
  result           text NOT NULL CHECK (result IN ('ok', 'error', 'denied')), -- 됨·오류·거절(다른 사용자·다른 가게)
  duration_ms      integer CHECK (duration_ms >= 0),     -- 걸린 시간(밀리초)
  called_at        timestamptz NOT NULL DEFAULT now(),   -- 호출한 시각
  CONSTRAINT ai_tool_calls_call_fk FOREIGN KEY (shop_id, ai_call_id) REFERENCES ai_calls (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT ai_tool_calls_consultation_fk FOREIGN KEY (shop_id, consultation_id) REFERENCES consultations (shop_id, id) ON DELETE RESTRICT
);
CREATE INDEX ai_tool_calls_call_idx ON ai_tool_calls (ai_call_id); -- 호출마다 도구 목록
CREATE INDEX ai_tool_calls_called_idx ON ai_tool_calls (called_at); -- 30일 지난 도구 호출 기록 찾기(README 6절 8, E11)
COMMENT ON TABLE ai_tool_calls IS 'TBL-049 AI 도구 호출 기록: 이름·결과·대화 ID·대상 ID·마스킹한 인자';

-- TBL-050 request_keys (공통) ← SPEC-002, SPEC-003, SPEC-004, SPEC-005, SPEC-007, SPEC-031, SPEC-034, SPEC-038, SPEC-039, SPEC-042, SPEC-047, SPEC-048, SPEC-051, SPEC-054, SPEC-059, SPEC-065, SPEC-070, SPEC-071, SPEC-077, SPEC-078, SPEC-079 | terms: none
CREATE TABLE request_keys (
  actor_kind       text NOT NULL CHECK (actor_kind IN ('owner', 'operator')), -- 누른 쪽: 사장님·운영자
  actor_id         uuid NOT NULL,                        -- 그 사람의 ID(owners.id나 operators.id)
  request_key      text NOT NULL CHECK (char_length(request_key) BETWEEN 16 AND 64), -- 화면이 만든 요청 키(G2)
  command          text NOT NULL,                        -- 명령 이름
  request_hash     text NOT NULL CHECK (request_hash ~ '^[0-9a-f]{64}$'), -- 요청 지문: 명령·경로의 ID·본문을 정한 차례로 이어 시크릿 저장소의 키로 만든 HMAC-SHA256(16진수 64자). 같은 키에 지문이 다르면 422 idempotency_key_reused(06 DEC-04). 본문의 값은 지문으로만 남음
  state            text NOT NULL DEFAULT 'processing' CHECK (state IN ('processing', 'done')), -- 처리 중·끝남. 처리 중에 같은 키가 오면 409 request_in_progress(06 DEC-04)
  processing_expires_at timestamptz,                     -- 처리 중의 기한(받은 시각 + 60초). 끝나지 않고 지나면(서버가 멈춤) 같은 키·같은 지문의 다음 요청이 이 행을 이어받아 처음부터 처리함(5절 E27)
  response_status  smallint CHECK (response_status BETWEEN 200 AND 499), -- 끝남: 처음 결과의 HTTP 상태 코드. 같은 키가 다시 오면 같은 코드로 돌려줌. 입력 검사 실패(422)·서버 오류(5xx)는 남기지 않고 처리 중 행을 지워 다시 보낼 수 있게 함(06 DEC-04)
  response_code    text CHECK (char_length(response_code) BETWEEN 1 AND 60), -- 끝남: 처음 결과의 종류(G7의 결과나 오류 코드)
  response_ref     jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(response_ref) = 'object'), -- 처음 결과가 가리킨 기록의 ID(예: 결제 안내·주문). 같은 키가 다시 오면 그 기록의 지금 상태를 다시 읽어 본문을 만듦(06 DEC-04). ID만 두고 개인정보·시크릿은 두지 않음
  created_at       timestamptz NOT NULL DEFAULT now(),   -- 처음 받은 시각. 24시간이 지나면 지우기(SPEC-065)가 지움(06 DEC-04)
  done_at          timestamptz,                          -- 끝난 시각
  PRIMARY KEY (actor_kind, actor_id, request_key),
  CONSTRAINT request_keys_state_chk CHECK ((state = 'processing') = (processing_expires_at IS NOT NULL) AND (state = 'done') = (done_at IS NOT NULL) AND (state = 'done') = (response_status IS NOT NULL) AND (response_status IS NULL) = (response_code IS NULL)) -- 처리 중에는 기한만, 끝남에는 처음 결과와 끝난 시각(5절 E27)
);
COMMENT ON TABLE request_keys IS 'TBL-050 요청 키: 사장님·운영자 화면 명령의 요청 지문·처리 상태·처음 결과(같은 키는 한 번만, G2, 06 DEC-04)';

-- TBL-051 ops_events (공통) ← SPEC-008, SPEC-010, SPEC-017, SPEC-029, SPEC-065 | terms: none
CREATE TABLE ops_events (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 운영 기록 ID
  shop_id     uuid REFERENCES shops (id) ON DELETE RESTRICT, -- 가게. 가게와 무관하면 빈 값
  kind        text NOT NULL CHECK (kind IN ('purge_run', 'order_request_dropped_full', 'ai_failure_burst', 'message_rate_limited', 'channel_already_linked', 'privacy_transfer_missing')), -- 지난 기록 지우기·다 찬 날이라 남기지 않은 주문 요청(R11)·5분에 5번 AI 실패(운영자 알림)·손님 메시지 한도·이미 다른 가게에 묶인 채널(운영자 알림, SPEC-008)·처리방침 국외 이전 항목 빔(운영자 알림, SPEC-010)
  count       integer NOT NULL DEFAULT 1 CHECK (count >= 0), -- 건수
  detail      jsonb,                                     -- 종류별 건수 같은 숫자만(내용·개인정보·시크릿 없음)
  created_at  timestamptz NOT NULL DEFAULT now()         -- 남긴 시각
);
CREATE INDEX ops_events_kind_time_idx ON ops_events (kind, created_at); -- 종류별로 보기
COMMENT ON TABLE ops_events IS 'TBL-051 운영 기록: 내용 없이 건수만 남기는 운영 이벤트와 운영자 화면의 알림';

-- TBL-052 kept_records (CTX-003) ← SPEC-065, SPEC-073 | terms: none
CREATE TABLE kept_records (
  id                   uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 보관 기록 ID
  shop_id              uuid NOT NULL,                  -- 가게
  order_id             uuid NOT NULL,                  -- 보관 기록이 된 주문. 주문 내용 버전·결제·환불·문제 신고 행은 그 주문에 그대로 남음
  customer_name        text CHECK (char_length(customer_name) BETWEEN 1 AND 30), -- 주문자 이름: 계약 기록에서 손님을 알아볼 정보로 주문 내용에서 옮겨 둠(REQ-185). 주문자 정보가 없는 재제작 주문은 빈 값(원래 주문의 보관 기록에 있음)
  finished_at          timestamptz NOT NULL,           -- 주문이 끝난 시각(보관 기간의 셈)
  contract_keep_until  timestamptz NOT NULL,           -- 계약·결제 기록을 둘 때까지: 끝난 날부터 5년(REQ-187, 잠정). 지나면 이 행을 지움(REQ-188)
  issue_keep_until     timestamptz,                    -- 문제 신고 기록을 둘 때까지: 끝난 날부터 3년(REQ-187, 잠정). 그 주문에 신고가 없으면 빈 값
  issue_purged_at      timestamptz,                    -- 문제 신고의 설명·사진을 지운 시각(REQ-188)
  created_at           timestamptz NOT NULL DEFAULT now(), -- 보관 기록으로 나눈 시각(끝나고 30일 뒤)
  CONSTRAINT kept_records_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT kept_records_order_uq UNIQUE (order_id),   -- 주문 하나에 보관 기록 하나
  CONSTRAINT kept_records_keep_chk CHECK (contract_keep_until > finished_at AND (issue_keep_until IS NULL OR (issue_keep_until > finished_at AND issue_keep_until <= contract_keep_until))), -- 보관 기간은 끝난 뒤이고 신고 기록이 계약 기록보다 길지 않음
  CONSTRAINT kept_records_issue_purged_chk CHECK (issue_purged_at IS NULL OR issue_keep_until IS NOT NULL) -- 신고 기록을 지운 표시는 신고가 있는 주문에만
);
CREATE INDEX kept_records_contract_due_idx ON kept_records (contract_keep_until); -- 5년 지난 보관 기록 찾기(SPEC-065)
CREATE INDEX kept_records_issue_due_idx ON kept_records (issue_keep_until) WHERE issue_keep_until IS NOT NULL AND issue_purged_at IS NULL; -- 3년 지난 문제 신고 찾기(SPEC-065)
COMMENT ON TABLE kept_records IS 'TBL-052 보관 기록: 끝나고 30일이 지난 주문을 지금 데이터와 나눈 표시와 주문자 이름. 계약·결제 기록은 5년, 문제 신고 기록은 3년(잠정, 5-2 질문 7)';

-- TBL-053 access_logs (공통) ← SPEC-065, SPEC-073, SPEC-074 | terms: none
CREATE TABLE access_logs (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 접속기록 ID
  shop_id       uuid NOT NULL REFERENCES shops (id) ON DELETE RESTRICT, -- 어느 가게의 손님 기록인지
  actor_kind    text NOT NULL CHECK (actor_kind IN ('owner', 'operator')), -- 접속한 사람: 사장님·운영자. 손님(정보주체)·카카오 스킬·서버 작업은 남기지 않음(SPEC-074)
  owner_id      uuid REFERENCES owners (id) ON DELETE RESTRICT, -- 접속한 사장님
  operator_id   uuid REFERENCES operators (id) ON DELETE RESTRICT, -- 접속한 운영자
  action        text NOT NULL CHECK (action IN ('read', 'change', 'open_original', 'open_kept')), -- 수행업무: 읽음·바꿈·원래 값 열기·보관 기록 열기(SPEC-073, SPEC-074)
  api_id        text NOT NULL CHECK (api_id ~ '^API-[0-9]{3}$'), -- 부른 06단계 API 번호
  request_path  text NOT NULL CHECK (char_length(request_path) BETWEEN 1 AND 300 AND strpos(request_path, '?') = 0), -- 요청 경로. ID만 담기고 쿼리 문자열은 넣지 않음(SPEC-074)
  subject_ids   jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(subject_ids) = 'array'), -- 처리한 정보주체: 손님 ID 목록(값 없이 ID만). 손님 행은 지우지 않아 2년 동안 가리킬 수 있음
  target_kind   text CHECK (target_kind IN ('masked_value', 'order_contact', 'refund_account', 'kept_record', 'consultation_text')), -- 연 대상: 대화 속 원래 값·주문자 이름과 연락처·환불 계좌·보관 기록·상담의 대화 글(SPEC-073, REQ-227)
  target_id     uuid,                                     -- 연 대상의 ID(상담의 대화 글은 상담 ID). 대상 행이 지워져도 이 기록은 2년 남으므로 외래 키를 두지 않음
  reason        text CHECK (char_length(reason) BETWEEN 5 AND 200), -- 운영자가 적은 사유(원래 값·보관 기록 열기, REQ-195)
  client_ip     text NOT NULL CHECK (client_ip ~ '^[0-9A-Fa-f:.]{2,45}$'), -- 접속지: 요청한 IP
  accessed_at   timestamptz NOT NULL DEFAULT now(),       -- 접속 일시. 2년이 지나면 지우기가 지움(SPEC-065, REQ-196)
  CONSTRAINT access_logs_actor_chk CHECK ((actor_kind = 'owner') = (owner_id IS NOT NULL) AND (actor_kind = 'operator') = (operator_id IS NOT NULL)), -- 사장님이나 운영자 한쪽만
  CONSTRAINT access_logs_open_chk CHECK ((action IN ('open_original', 'open_kept')) = (reason IS NOT NULL AND target_kind IS NOT NULL AND target_id IS NOT NULL)), -- 열기에는 사유와 대상이 있고 읽음·바꿈에는 없음
  CONSTRAINT access_logs_open_operator_chk CHECK (action IN ('read', 'change') OR actor_kind = 'operator'), -- 원래 값·보관 기록 열기는 운영자만(REQ-195)
  CONSTRAINT access_logs_target_chk CHECK (target_kind IS NULL OR (action = 'open_kept') = (target_kind = 'kept_record')) -- 보관 기록은 보관 기록 열기로만
);
CREATE INDEX access_logs_accessed_idx ON access_logs (accessed_at); -- 2년 지난 행 찾기(SPEC-065)
CREATE INDEX access_logs_shop_time_idx ON access_logs (shop_id, accessed_at); -- 가게별 점검(내부 관리계획, 「개인정보의 안전성 확보조치 기준」 제8조②)
COMMENT ON TABLE access_logs IS 'TBL-053 접속기록: 사장님·운영자가 손님 개인정보를 읽거나 바꾸거나 연 요청마다 한 행. 고치지 않고 2년 보관(REQ-196, 「개인정보의 안전성 확보조치 기준」 제8조①③)';

-- 접속기록은 고치거나 비우지 못하고, 2년이 지난 행만 지울 수 있음(SPEC-074, 4절 A24). 지금 시각(now())으로 2년을 봄
CREATE FUNCTION access_logs_guard() RETURNS trigger
LANGUAGE plpgsql AS $guard$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.accessed_at <= now() - interval '2 years' THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'access_logs_guard: 접속기록은 고치지 않고 2년이 지나야 지움(%)', TG_OP USING ERRCODE = 'restrict_violation';
END
$guard$;
CREATE TRIGGER access_logs_guard BEFORE UPDATE OR DELETE ON access_logs FOR EACH ROW EXECUTE FUNCTION access_logs_guard();
CREATE TRIGGER access_logs_guard_truncate BEFORE TRUNCATE ON access_logs FOR EACH STATEMENT EXECUTE FUNCTION access_logs_guard();

-- 받음·미수령인 주문은 제작 행의 인도·미수령 시각과 짝이 맞아야 커밋됨(설계 재검토 M9, 4절 A27, 5절 E3). 주문 상태와 제작 행을
-- 한 트랜잭션에서 쓰므로 트랜잭션 끝에 봄(지연 제약 트리거). 받음이면 인도 시각이 있고, 미수령이면 인도 시각 없이 미수령 시각이 있음
CREATE FUNCTION orders_production_sync_check() RETURNS trigger
LANGUAGE plpgsql AS $sync$
DECLARE
  target uuid;
  order_status text;
  handed timestamptz;
  missed timestamptz;
BEGIN
  IF TG_TABLE_NAME = 'orders' THEN
    target := NEW.id;
  ELSIF TG_OP = 'DELETE' THEN
    target := OLD.order_id;
  ELSE
    target := NEW.order_id;
  END IF;
  SELECT o.status INTO order_status FROM orders o WHERE o.id = target;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;
  SELECT p.handed_over_at, p.no_pickup_at INTO handed, missed FROM productions p WHERE p.order_id = target;
  IF (order_status = 'received') <> (handed IS NOT NULL)
     OR (order_status = 'no_pickup') <> (missed IS NOT NULL AND handed IS NULL) THEN
    RAISE EXCEPTION 'orders_production_sync: 주문 상태(%)와 제작 행의 인도·미수령 시각이 맞지 않음', order_status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$sync$;
CREATE CONSTRAINT TRIGGER orders_production_sync AFTER INSERT OR UPDATE OF status ON orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION orders_production_sync_check();
CREATE CONSTRAINT TRIGGER productions_order_sync AFTER INSERT OR UPDATE OF handed_over_at, no_pickup_at OR DELETE ON productions DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION orders_production_sync_check();

-- 결제 안내의 들어온 금액을 셈한 환불: 취소 뒤 들어온 입금·더 들어온 금액의 환불과, 결제 확인 요청 중이거나 맞추는 중에 취소한 주문의 취소 환불(SPEC-016,
-- SPEC-071, 4절 A29, Codex 후속, 설계 재검토 남은 빈 곳). 셈한 들어온 금액이 비어 있으면 그 결제 안내의 지금 들어온 금액으로 채우고,
-- 그 결제 안내 행을 잠가 같은 결제 안내의 환불을 차례로 셈함. 셈한 금액은 그 결제 안내의 들어온 금액 이하이고 앞 환불이 셈한 금액보다
-- 작지 않음(같으면 refunds_request_uq). 들어온 입금의 환불 계산값은 셈한 금액 - (결제 확인을 취소하지 않은 확인된 결제와, 앞 환불이 셈한
-- 금액 가운데 큰 값)을 넘지 않아 앞 환불이 셈한 몫을 다시 돌려주지 않음. 결제 안내가 없거나 다른 가게의 것이면 CHECK(refunds_request_chk)와
-- 외래 키(refunds_request_fk)가 막으므로 넘김
CREATE FUNCTION refunds_unconfirmed_check() RETURNS trigger
LANGUAGE plpgsql AS $unconfirmed$
DECLARE
  arrived integer;
  confirmed bigint;
  latest integer;
  prior integer;
BEGIN
  IF NEW.payment_request_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT r.arrived_amount INTO arrived FROM payment_requests r WHERE r.id = NEW.payment_request_id AND r.shop_id = NEW.shop_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF arrived IS NULL THEN
    RAISE EXCEPTION 'refunds_unconfirmed: 그 결제 안내에 들어온 금액이 없음' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.counted_arrived_amount IS NULL THEN
    NEW.counted_arrived_amount := arrived;
  END IF;
  IF NEW.counted_arrived_amount > arrived THEN
    RAISE EXCEPTION 'refunds_unconfirmed: 셈한 들어온 금액(%원)이 그 결제 안내의 들어온 금액(%원)을 넘음', NEW.counted_arrived_amount, arrived
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' OR NEW.payment_request_id IS DISTINCT FROM OLD.payment_request_id
     OR NEW.counted_arrived_amount IS DISTINCT FROM OLD.counted_arrived_amount THEN
    SELECT max(f.counted_arrived_amount) INTO latest FROM refunds f WHERE f.payment_request_id = NEW.payment_request_id AND f.id <> NEW.id;
    IF NEW.counted_arrived_amount < latest THEN
      RAISE EXCEPTION 'refunds_unconfirmed: 앞 환불이 그 결제 안내의 들어온 금액을 %원까지 셈함(새 환불은 그보다 적게 셈하지 못함)', latest
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.cause NOT IN ('paid_after_cancel', 'over_received') THEN
    RETURN NEW;
  END IF;
  SELECT max(f.counted_arrived_amount) INTO prior FROM refunds f
   WHERE f.payment_request_id = NEW.payment_request_id AND f.id <> NEW.id AND f.counted_arrived_amount < NEW.counted_arrived_amount;
  SELECT coalesce(sum(p.amount), 0) INTO confirmed FROM payments p WHERE p.payment_request_id = NEW.payment_request_id AND p.voided_at IS NULL;
  IF NEW.calculated_amount > NEW.counted_arrived_amount - greatest(confirmed, coalesce(prior, 0)) THEN
    RAISE EXCEPTION 'refunds_unconfirmed: 환불 계산값(%원)이 그 결제 안내에서 결제로 확인하지 않았고 앞 환불이 셈하지 않은 몫(%원)을 넘음',
      NEW.calculated_amount, NEW.counted_arrived_amount - greatest(confirmed, coalesce(prior, 0)) USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$unconfirmed$;
CREATE TRIGGER refunds_unconfirmed BEFORE INSERT OR UPDATE OF cause, payment_request_id, calculated_amount, counted_arrived_amount ON refunds FOR EACH ROW EXECUTE FUNCTION refunds_unconfirmed_check();

-- 재제작 주문(TERM-034)은 결제 없는 주문이라 돈과 장부를 원래 주문에 남김(SPEC-060, SPEC-016, R21, 4절 A31, 설계 재검토 M13).
-- 재제작 주문은 돈을 낸 원래 주문을 가리키고(재제작의 재제작도 그 원래 주문), 재제작 주문에는 결제 안내·환불·장부 행을 두지 않음.
-- 가리킨 주문이 없거나 다른 가게의 것이면 외래 키(orders_remake_fk, 각 테이블의 주문 외래 키)가 막으므로 넘김
CREATE FUNCTION public.orders_remake_root_check() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $remake_root$
BEGIN
  IF NEW.remake_of_order_id IS NOT NULL AND EXISTS (
       SELECT 1 FROM public.orders o WHERE o.id = NEW.remake_of_order_id AND o.shop_id = NEW.shop_id AND o.remake_of_order_id IS NOT NULL) THEN
    RAISE EXCEPTION 'orders_remake_root: 재제작 주문(%)을 가리키는 재제작은 돈을 낸 원래 주문에 이어야 함', NEW.remake_of_order_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$remake_root$;
CREATE TRIGGER orders_remake_root BEFORE INSERT OR UPDATE OF remake_of_order_id ON orders FOR EACH ROW EXECUTE FUNCTION orders_remake_root_check();
CREATE FUNCTION remake_money_check() RETURNS trigger
LANGUAGE plpgsql AS $remake_money$
BEGIN
  IF EXISTS (SELECT 1 FROM public.orders o WHERE o.id = NEW.order_id AND o.shop_id = NEW.shop_id AND o.remake_of_order_id IS NOT NULL) THEN
    RAISE EXCEPTION '%: 재제작 주문(%)에는 결제 안내·환불·장부 행을 두지 않고 원래 주문에 남김', TG_NAME, NEW.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$remake_money$;
CREATE TRIGGER payment_requests_remake BEFORE INSERT OR UPDATE OF order_id ON payment_requests FOR EACH ROW EXECUTE FUNCTION remake_money_check();
CREATE TRIGGER refunds_remake BEFORE INSERT OR UPDATE OF order_id ON refunds FOR EACH ROW EXECUTE FUNCTION remake_money_check();
CREATE TRIGGER ledger_rows_remake BEFORE INSERT OR UPDATE OF order_id ON ledger_rows FOR EACH ROW EXECUTE FUNCTION remake_money_check();

-- 원래 주문은 그 재제작 주문(TERM-034)이 모두 끝날 때까지 끝나지 않음(SPEC-060, SPEC-065, 4절 A22·A31, 설계 재검토 M13의 Codex 자동 검토 의견).
-- 재제작 주문의 취소·다시 신고의 환불을 원래 주문에 남기므로, 원래 주문이 먼저 끝나 지워지면 그 환불을 남길 곳이 없음. 끝난 시각을
-- 원래 주문과 재제작 주문에 한 트랜잭션에서 쓰므로 트랜잭션 끝에 봄(지연 제약 트리거). 끝난 재제작 주문을 다시 열면 원래 주문도 다시 엶
CREATE FUNCTION public.orders_remake_finish_check() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $remake_finish$
BEGIN
  IF EXISTS (SELECT 1 FROM public.orders o JOIN public.orders r ON r.remake_of_order_id = o.id
              WHERE o.id IN (NEW.id, NEW.remake_of_order_id) AND o.finished_at IS NOT NULL AND r.finished_at IS NULL) THEN
    RAISE EXCEPTION 'orders_remake_finish: 끝나지 않은 재제작 주문이 있는 원래 주문(%)은 끝나지 않음', coalesce(NEW.remake_of_order_id, NEW.id)
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$remake_finish$;
CREATE CONSTRAINT TRIGGER orders_remake_finish AFTER INSERT OR UPDATE OF finished_at, remake_of_order_id ON orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION orders_remake_finish_check();

-- 한 주문의 잡힌 자리와 확정된 자리는 각각 하나까지(slot_holds_one_held_per_order, slot_holds_one_fixed_per_order)이고, 둘이 함께 있는 것은
-- 금액이 오르는 날짜 변경이 차액을 기다리는 동안뿐: 옛 날의 확정된 자리를 두고 새 날 자리를 차액 결제 안내의 기한까지 잡음(SPEC-015, SPEC-043,
-- REQ-234, 설계 재검토 M5). 반영 때는 옛 날 자리를 먼저 풀고 새 날 자리를 확정된 자리로 바꿈
-- 제한 함수 안에서도 기존 자리 쌍 트리거가 같은 테이블을 읽도록 이름을 고정한다(0011 규칙 유지).
CREATE FUNCTION public.slot_holds_pair_check() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $pair$
DECLARE
  held_request uuid;
BEGIN
  IF NEW.status = 'held' THEN
    IF NOT EXISTS (SELECT 1 FROM public.slot_holds s WHERE s.order_id = NEW.order_id AND s.id <> NEW.id AND s.status = 'fixed') THEN
      RETURN NEW;
    END IF;
    held_request := NEW.payment_request_id;
  ELSIF NEW.status = 'fixed' THEN
    SELECT s.payment_request_id INTO held_request FROM public.slot_holds s WHERE s.order_id = NEW.order_id AND s.id <> NEW.id AND s.status = 'held';
    IF NOT FOUND THEN
      RETURN NEW;
    END IF;
  ELSE
    RETURN NEW;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.payment_requests r WHERE r.id = held_request AND r.kind = 'difference') THEN
    RAISE EXCEPTION 'slot_holds_pair: 주문(%)의 잡힌 자리와 확정된 자리가 함께 있는 것은 차액을 기다리는 날짜 변경뿐', NEW.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$pair$;
CREATE TRIGGER slot_holds_pair BEFORE INSERT OR UPDATE OF status, payment_request_id ON slot_holds FOR EACH ROW EXECUTE FUNCTION slot_holds_pair_check();

-- 취소 환불(손님 취소·가게 사정 취소)은 취소한 주문마다 하나(refunds_cancelled_uq)이고, 그 취소한 주문은 환불을 남기는 주문이나 그 재제작
-- 주문뿐(재제작 주문의 취소 환불은 원래 주문에 남김, 트리거 refunds_remake, 4절 A31·A33, 설계 재검토 M7). 취소한 주문이 없거나 다른 가게의
-- 것이면 외래 키(refunds_cancelled_fk)가 막으므로 넘김
CREATE FUNCTION refunds_cancelled_check() RETURNS trigger
LANGUAGE plpgsql AS $cancelled$
BEGIN
  IF NEW.cancelled_order_id IS NOT NULL AND NEW.cancelled_order_id <> NEW.order_id AND EXISTS (
       SELECT 1 FROM orders o WHERE o.id = NEW.cancelled_order_id AND o.shop_id = NEW.shop_id
          AND o.remake_of_order_id IS DISTINCT FROM NEW.order_id) THEN
    RAISE EXCEPTION 'refunds_cancelled: 취소 환불의 취소한 주문(%)은 환불을 남기는 주문(%)이나 그 재제작 주문이어야 함', NEW.cancelled_order_id, NEW.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$cancelled$;
CREATE TRIGGER refunds_cancelled BEFORE INSERT OR UPDATE OF order_id, cancelled_order_id ON refunds FOR EACH ROW EXECUTE FUNCTION refunds_cancelled_check();

-- 주문 확정 뒤 상태(확정·받음·미수령)인 주문을 확정한 결제는 결제 확인을 취소한 것이 아님(REQ-060, SPEC-070, 설계 재검토 M7). 결제 확인을
-- 취소하는 트랜잭션이 주문을 결제 기다림으로 돌리고 주문을 확정한 결제를 비우므로 트랜잭션 끝에 지금 행을 다시 읽어 봄(지연 제약 트리거)
CREATE FUNCTION confirmed_payment_live_check() RETURNS trigger
LANGUAGE plpgsql AS $confirmed_live$
BEGIN
  IF EXISTS (SELECT 1 FROM orders o JOIN payments p ON p.id = o.confirmed_payment_id
              WHERE CASE TG_TABLE_NAME WHEN 'orders' THEN o.id = NEW.id ELSE p.id = NEW.id END
                AND o.status IN ('confirmed', 'received', 'no_pickup') AND p.voided_at IS NOT NULL) THEN
    RAISE EXCEPTION '%: 주문 확정 뒤 상태인 주문을 확정한 결제는 결제 확인을 취소하지 않은 것이어야 함(결제 확인을 취소하면 주문을 결제 기다림으로 돌림)', TG_NAME
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$confirmed_live$;
CREATE CONSTRAINT TRIGGER orders_confirmed_payment_live AFTER INSERT OR UPDATE OF status, confirmed_payment_id ON orders DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION confirmed_payment_live_check();
CREATE CONSTRAINT TRIGGER payments_confirmed_void AFTER UPDATE OF voided_at ON payments DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION confirmed_payment_live_check();

-- TBL-054 file_deletions (공통) ← SPEC-003, SPEC-065 | terms: none
CREATE TABLE file_deletions (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 지울 파일 ID
  shop_id        uuid NOT NULL REFERENCES shops (id) ON DELETE RESTRICT, -- 어느 가게의 사진 파일인지
  storage_key    text NOT NULL,                            -- 저장소에서 지울 사진 파일의 저장 위치. 지운 참고 사진·신고 사진 또는 바꾼 옛 영업 신고증 사진. 사진의 내용·손님 정보는 두지 않음
  source         text NOT NULL CONSTRAINT file_deletions_source_check CHECK (source IN ('reference_photo', 'issue_photo', 'license_photo', 'review_photo') OR (source='completion_photo' AND shop_id='de000000-0000-4000-8000-000000000001')), -- 지운 참고·신고 사진, 옛 신고증, 중단된 후기 사진 또는 초기화한 시연 완성 사진
  queued_at      timestamptz NOT NULL DEFAULT now(),       -- 사진 행을 지우거나 신고증 사진을 바꾼 트랜잭션의 시각. 그 트랜잭션에서 이 행을 넣음(5절 E24)
  attempts       integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 10000), -- 저장소에서 지우려다 실패한 횟수. 지우면 이 행을 지움
  last_tried_at  timestamptz,                              -- 마지막으로 지우려다 실패한 시각. 다음 날 지우기가 다시 지움
  CONSTRAINT file_deletions_key_uq UNIQUE (storage_key), -- 같은 파일은 한 행
  CONSTRAINT file_deletions_tried_chk CHECK ((attempts = 0) = (last_tried_at IS NULL)) -- 실패한 적이 있으면 그 시각
);
COMMENT ON TABLE file_deletions IS 'TBL-054 지울 파일: 지운 참고 사진·신고 사진 또는 바꾼 옛 영업 신고증 사진의 저장 위치. 저장소에서 파일을 지운 뒤에만 행을 지우고, 실패하면 남아 다음 날 다시 지움';

-- TBL-055 handoff_questions (CTX-001) ← SPEC-022, SPEC-023, SPEC-065 | terms: TERM-008
CREATE TABLE handoff_questions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 덧붙은 질문 ID
  shop_id     uuid NOT NULL,                              -- 가게
  handoff_id  uuid NOT NULL,                              -- 덧붙은 열린 에스컬레이션 건(마감된 날 질문 건은 아님)
  message_id  uuid NOT NULL,                              -- 덧붙은 손님 말: 그 건과 같은 상담의 메시지(앱이 지킴, 4절 A34). 같은 메시지는 한 번만
  reason      text NOT NULL CHECK (reason IN ('edibility', 'cannot_answer', 'legal_medical', 'customer_request', 'other_user', 'pre_receipt_issue', 'ai_failure', 'ai_cost_limit', 'callback_timeout', 'masking_failed', 'empty_answer', 'clause_missing')), -- 덧붙은 사유(에스컬레이션 건의 사유와 같은 값). 마감된 날 질문은 덧붙이지 않고 날짜마다 따로 건을 둠(SPEC-014)
  order_id    uuid,                                       -- 관련 주문(있으면)
  created_at  timestamptz NOT NULL DEFAULT now(),         -- 덧붙은 시각. 상담을 지울 때 함께 지움(SPEC-065)
  CONSTRAINT handoff_questions_handoff_fk FOREIGN KEY (shop_id, handoff_id) REFERENCES handoffs (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT handoff_questions_message_fk FOREIGN KEY (shop_id, message_id) REFERENCES messages (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT handoff_questions_order_fk FOREIGN KEY (shop_id, order_id) REFERENCES orders (shop_id, id) ON DELETE RESTRICT,
  CONSTRAINT handoff_questions_message_uq UNIQUE (message_id) -- 같은 손님 말은 한 번만 덧붙음(SPEC-022)
);
CREATE INDEX handoff_questions_handoff_idx ON handoff_questions (handoff_id, created_at); -- 건마다 덧붙은 질문(SPEC-023)
COMMENT ON TABLE handoff_questions IS 'TBL-055 덧붙은 질문(TERM-008): 열린 에스컬레이션 건에 덧붙은 손님 질문마다 한 행(사유·관련 주문). 마감된 날 질문은 날짜마다 따로 건을 둠(설계 재검토 M17)';

-- TBL-056 order_draft_extras (CTX-001) ← SPEC-013, SPEC-065 | terms: TERM-003
CREATE TABLE order_draft_extras (
  shop_id        uuid NOT NULL,                           -- 가게
  draft_id       uuid NOT NULL,                           -- 주문서 초안
  price_list_id  uuid NOT NULL,                           -- 초안의 가격표 버전. 초안과 같음(order_draft_extras_draft_fk)
  option_id      uuid NOT NULL,                           -- 더한 옵션: 같은 가격표 버전의 '더하는 옵션'만(order_draft_extras_option_fk)
  option_group   text NOT NULL DEFAULT 'extra' CHECK (option_group = 'extra'), -- 늘 '더하는 옵션'. 옵션의 무리를 외래 키로 맞추려고 둔 값
  PRIMARY KEY (draft_id, option_id),
  CONSTRAINT order_draft_extras_draft_fk FOREIGN KEY (shop_id, draft_id, price_list_id) REFERENCES order_drafts (shop_id, id, price_list_id) ON DELETE RESTRICT,
  CONSTRAINT order_draft_extras_option_fk FOREIGN KEY (price_list_id, option_id, option_group) REFERENCES price_options (price_list_id, id, option_group) ON DELETE RESTRICT
);
COMMENT ON TABLE order_draft_extras IS 'TBL-056 초안의 더하는 옵션: 주문서 초안에 더한 옵션마다 한 행. 초안과 같은 가격표 버전의 더하는 옵션만(설계 재검토 M17)';

-- TBL-057 order_detail_extras (CTX-003) ← SPEC-029, SPEC-050 | terms: TERM-004
CREATE TABLE order_detail_extras (
  shop_id          uuid NOT NULL,                         -- 가게
  order_detail_id  uuid NOT NULL,                         -- 주문 내용 버전
  price_list_id    uuid NOT NULL,                         -- 그 버전의 가격표 버전. 주문 내용과 같음(order_detail_extras_detail_fk)
  option_id        uuid NOT NULL,                         -- 더한 옵션: 같은 가격표 버전의 '더하는 옵션'만(order_detail_extras_option_fk). 이전 버전의 행도 지우지 않음(REQ-027)
  option_group     text NOT NULL DEFAULT 'extra' CHECK (option_group = 'extra'), -- 늘 '더하는 옵션'. 옵션의 무리를 외래 키로 맞추려고 둔 값
  PRIMARY KEY (order_detail_id, option_id),
  CONSTRAINT order_detail_extras_detail_fk FOREIGN KEY (shop_id, order_detail_id, price_list_id) REFERENCES order_details (shop_id, id, price_list_id) ON DELETE RESTRICT,
  CONSTRAINT order_detail_extras_option_fk FOREIGN KEY (price_list_id, option_id, option_group) REFERENCES price_options (price_list_id, id, option_group) ON DELETE RESTRICT
);
COMMENT ON TABLE order_detail_extras IS 'TBL-057 주문 내용의 더하는 옵션: 주문 내용 버전마다 더한 옵션마다 한 행. 그 버전과 같은 가격표 버전의 더하는 옵션만(설계 재검토 M17)';

-- TBL-058 shop_identity_changes (CTX-007) ← SPEC-078 | terms: TERM-053
CREATE TABLE shop_identity_changes (
  id                        uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 변경 요청 ID
  shop_id                   uuid NOT NULL REFERENCES shops (id) ON DELETE RESTRICT, -- 바꿀 가게
  business_name             text NOT NULL CHECK (char_length(business_name) BETWEEN 1 AND 60), -- 새 상호(바꾸지 않으면 요청할 때의 값)
  representative_name       text NOT NULL CHECK (char_length(representative_name) BETWEEN 1 AND 30), -- 새 대표자 성명(바꾸지 않으면 요청할 때의 값)
  business_reg_no           text NOT NULL CHECK (business_reg_no ~ '^[0-9]{10}$'), -- 새 사업자등록번호(검증 숫자는 앱이 봄)
  prev_business_name        text NOT NULL CHECK (char_length(prev_business_name) BETWEEN 1 AND 60), -- 요청할 때 확인된 상호. 반영한 뒤에도 무엇을 바꿨는지 남음
  prev_representative_name  text NOT NULL CHECK (char_length(prev_representative_name) BETWEEN 1 AND 30), -- 요청할 때 확인된 대표자 성명
  prev_business_reg_no      text NOT NULL CHECK (prev_business_reg_no ~ '^[0-9]{10}$'), -- 요청할 때 확인된 사업자등록번호
  evidence_photo_key        text NOT NULL,                     -- 증빙 사진(영업 신고증이나 사업자등록증 한 장) 저장 위치. 그 가게 사장님과 운영자만 봄(G1, G6)
  status                    text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'applied', 'on_hold')), -- 확인 기다림·반영함·보류(SPEC-078). 반영·보류한 요청은 고치지 않음
  hold_reason               text CHECK (char_length(hold_reason) BETWEEN 1 AND 200), -- 보류 이유. 사장님께 한 번 알림(owner_alerts identity_change_on_hold)
  reviewed_by               uuid REFERENCES operators (id) ON DELETE RESTRICT, -- 반영·보류한 운영자
  reviewed_at               timestamptz,                       -- 반영·보류한 시각
  requested_at              timestamptz NOT NULL DEFAULT now(), -- 요청한 시각
  requested_order           bigint GENERATED ALWAYS AS IDENTITY NOT NULL, -- 같은 요청 시각에도 마지막 요청 하나를 찾는 내부 순번. 가게 잠금 뒤 새 요청마다 정함(API-009/080)
  CONSTRAINT shop_identity_changes_differs_chk CHECK ((business_name, representative_name, business_reg_no) IS DISTINCT FROM (prev_business_name, prev_representative_name, prev_business_reg_no)), -- 세 값이 모두 그대로인 요청은 남기지 않음(SPEC-078)
  CONSTRAINT shop_identity_changes_hold_chk CHECK ((status = 'on_hold') = (hold_reason IS NOT NULL)), -- 보류에는 이유가 있음
  CONSTRAINT shop_identity_changes_reviewed_chk CHECK ((status = 'pending') = (reviewed_by IS NULL) AND (status = 'pending') = (reviewed_at IS NULL)) -- 반영·보류는 운영자와 시각을 남김
);
CREATE UNIQUE INDEX shop_identity_changes_one_pending ON shop_identity_changes (shop_id) WHERE status = 'pending'; -- 가게마다 확인을 기다리는 변경 요청은 하나(SPEC-078)
CREATE INDEX shop_identity_changes_queue_idx ON shop_identity_changes (requested_at) WHERE status = 'pending'; -- 운영자 확인 목록(SPEC-078)
CREATE INDEX shop_identity_changes_latest_idx ON shop_identity_changes (shop_id,requested_order DESC); -- 내 가게의 마지막 요청
COMMENT ON TABLE shop_identity_changes IS 'TBL-058 사업자 정보 변경 요청: 상호·대표자·사업자등록번호의 새 값과 증빙 사진. 운영자가 반영해야 가게 정보가 바뀜(REQ-245, 설계 재검토 M14)';

-- TBL-059 operator_sessions (CTX-007) ← SPEC-001 | terms: none
CREATE TABLE operator_sessions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 세션 ID
  operator_id  uuid NOT NULL REFERENCES operators (id) ON DELETE RESTRICT, -- 로그인한 운영자
  token_hash   text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'), -- 세션 쿠키 siljang_operator 값(무작위 32바이트)의 SHA-256 소문자 16진수. 쿠키 값은 남기지 않음(REQ-135)
  created_at   timestamptz NOT NULL,                  -- 로그인한 시각
  expires_at   timestamptz NOT NULL,                  -- 끝나는 시각. 로그인한 때부터 12시간이고 쓴다고 늘지 않음(06 DEC-26)
  ended_at     timestamptz,                           -- 끝낸 시각: 로그아웃, 또는 운영자를 막거나 2단계 인증·Supabase 사용자를 바꿈(트리거 operators_end_sessions)
  CONSTRAINT operator_sessions_token_uq UNIQUE (token_hash), -- 쿠키 하나에 세션 하나
  CONSTRAINT operator_sessions_fixed_chk CHECK (expires_at = created_at + interval '12 hours'), -- 늘리지 않음(06 DEC-26)
  CONSTRAINT operator_sessions_ended_chk CHECK (ended_at IS NULL OR ended_at >= created_at) -- 로그인 뒤에만 끝냄
);
CREATE INDEX operator_sessions_operator_idx ON operator_sessions (operator_id); -- 운영자마다 세션
CREATE INDEX operator_sessions_expires_idx ON operator_sessions (expires_at); -- 지난 세션 지우기(로그인 때)
COMMENT ON TABLE operator_sessions IS 'TBL-059 운영자 세션: 운영자 로그인(API-004)이 만들고 로그아웃(API-006)이 끝냄. 로그인한 때부터 12시간(06 DEC-26, DEC-27)';

-- 막기·2단계 인증 바꾸기가 그 운영자의 열린 세션을 끝냄(06 DEC-27 '로그아웃·계정 막기로 끝냄', TASK-021 보안 검토 후속 1). 막은 시각·2단계
-- 인증을 켠 시각·인증 수단 ID·Supabase 사용자 ID 가운데 하나가 바뀌면 같은 트랜잭션에서 끝냄. 앱 밖(대시보드·SQL)에서 막아도 듣고, 막기
-- 전에 새어 나간 쿠키가 풀린 뒤 다시 살아나지 않음. 끝낸 시각은 지금과 로그인한 시각 가운데 늦은 쪽(operator_sessions_ended_chk).
-- 같은 값을 다시 쓰면 끝내지 않음
CREATE FUNCTION operators_end_sessions() RETURNS trigger
LANGUAGE plpgsql AS $end_sessions$
BEGIN
  IF NEW.disabled_at IS DISTINCT FROM OLD.disabled_at
     OR NEW.mfa_enrolled_at IS DISTINCT FROM OLD.mfa_enrolled_at
     OR NEW.mfa_factor_id IS DISTINCT FROM OLD.mfa_factor_id
     OR NEW.auth_user_id IS DISTINCT FROM OLD.auth_user_id THEN
    UPDATE operator_sessions SET ended_at = greatest(now(), created_at)
     WHERE operator_id = NEW.id AND ended_at IS NULL;
  END IF;
  RETURN NULL;
END
$end_sessions$;
CREATE TRIGGER operators_end_sessions AFTER UPDATE OF disabled_at, mfa_enrolled_at, mfa_factor_id, auth_user_id ON operators FOR EACH ROW EXECUTE FUNCTION operators_end_sessions();

-- TBL-060 operator_login_failures (CTX-007) ← SPEC-001 | terms: none
CREATE TABLE operator_login_failures (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 시도 한 번
  email_hash    text NOT NULL CHECK (email_hash ~ '^[0-9a-f]{64}$'), -- 넣은 이메일(앞뒤 공백을 빼고 소문자)의 HMAC-SHA256 소문자 16진수. 이메일 글은 남기지 않음
  attempted_at  timestamptz NOT NULL                   -- 시도를 시작한 시각. 성공하면 그 이메일의 행을 모두 지우고, 인증 서비스가 답하지 않으면 그 행을 지움. 남은 행이 실패(06 DEC-16)
);
CREATE INDEX operator_login_failures_email_idx ON operator_login_failures (email_hash, attempted_at); -- 이메일마다 15분 안의 실패 세기
CREATE INDEX operator_login_failures_attempted_idx ON operator_login_failures (attempted_at); -- 15분 지난 행 지우기(로그인 시도 때)
COMMENT ON TABLE operator_login_failures IS 'TBL-060 운영자 로그인 실패: 이메일마다 15분에 5번을 넘으면 429(06 DEC-16). 15분 지난 행은 로그인 시도 때 지움(DEC-27)';

-- TBL-061 owner_sessions (CTX-007) ← SPEC-001 | terms: none
CREATE TABLE owner_sessions (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 세션 ID
  owner_id      uuid NOT NULL REFERENCES owners (id) ON DELETE RESTRICT, -- 로그인한 사장님
  token_hash    text NOT NULL CHECK (token_hash ~ '^[0-9a-f]{64}$'), -- 세션 쿠키 값의 SHA-256. 원래 쿠키 값은 남기지 않음(REQ-135)
  created_at    timestamptz NOT NULL, -- 로그인한 시각
  last_seen_at  timestamptz NOT NULL, -- 마지막으로 쓴 시각. 동시에 온 요청에서 뒤로 가지 않음
  expires_at    timestamptz NOT NULL, -- 마지막으로 쓴 때부터 30일(2592000초, DEC-26)
  ended_at      timestamptz, -- 로그아웃한 시각. 끝난 세션은 다시 늘리지 않음
  CONSTRAINT owner_sessions_token_uq UNIQUE (token_hash),
  CONSTRAINT owner_sessions_seen_chk CHECK (last_seen_at >= created_at),
  CONSTRAINT owner_sessions_sliding_chk CHECK (expires_at = last_seen_at + interval '2592000 seconds'),
  CONSTRAINT owner_sessions_ended_chk CHECK (ended_at IS NULL OR ended_at >= created_at)
);
CREATE INDEX owner_sessions_owner_idx ON owner_sessions (owner_id);
CREATE INDEX owner_sessions_expires_idx ON owner_sessions (expires_at);
COMMENT ON TABLE owner_sessions IS 'TBL-061 사장님 세션: 마지막 사용부터 30일로 연장하고 로그아웃 때 끝냄(DEC-26)';

-- TBL-062 masked_value_erasures (CTX-001) ← SPEC-065, SPEC-073 | terms: none
CREATE TABLE masked_value_erasures (
  id              uuid PRIMARY KEY, -- 삭제한 마스킹 값의 ID. 원문·끝4자리·HMAC은 두지 않음
  shop_id         uuid NOT NULL, -- 삭제한 값이 속했던 가게
  consultation_id uuid NOT NULL, -- 지운 상담. 삭제 상태와 가게 범위만 확인함
  erased_at       timestamptz NOT NULL, -- 원문 행을 삭제한 시각
  CONSTRAINT masked_value_erasures_shop_scope UNIQUE (shop_id,id),
  CONSTRAINT masked_value_erasures_consultation_fk FOREIGN KEY (shop_id,consultation_id) REFERENCES consultations(shop_id,id) ON DELETE CASCADE
);
CREATE INDEX masked_value_erasures_consultation_idx ON masked_value_erasures(consultation_id);
COMMENT ON TABLE masked_value_erasures IS 'TBL-062 삭제한 마스킹 값의 식별 정보: 같은 가게의 삭제 안내만 판단하고 원문/끝4자리/번호 해시는 남기지 않음';
REVOKE ALL ON TABLE masked_value_erasures FROM PUBLIC;

-- ─────────────────────────────────────────────────────────────────────────
-- 컨텍스트별 테이블
-- CTX-001 상담: TBL-016, TBL-017, TBL-018, TBL-019, TBL-020, TBL-021, TBL-022, TBL-024, TBL-027, TBL-028, TBL-029, TBL-048, TBL-049, TBL-055, TBL-056
-- CTX-002 가게 규칙: TBL-006, TBL-007, TBL-008, TBL-009, TBL-010, TBL-011, TBL-012, TBL-013, TBL-014, TBL-034
-- CTX-003 주문: TBL-023, TBL-025, TBL-026, TBL-030, TBL-052, TBL-057
-- CTX-004 결제·환불: TBL-015, TBL-031, TBL-032, TBL-033
-- CTX-005 제작·전달: TBL-035, TBL-036, TBL-037
-- CTX-006 후기·포트폴리오: TBL-038, TBL-039, TBL-040, TBL-041
-- CTX-007 가게 등록·연결: TBL-001, TBL-002, TBL-003, TBL-004, TBL-005, TBL-058, TBL-059, TBL-060, TBL-061
-- CTX-008 알림: TBL-042, TBL-043, TBL-044
-- CTX-009 장부 연결: TBL-045, TBL-046, TBL-047
-- 공통: TBL-050, TBL-051, TBL-053, TBL-054
--
-- 테이블이 없는 용어. 한 행에 하나, 괄호 안은 컨텍스트와 사유. 컬럼으로만 있는 용어는 그 컬럼 설명에 TERM 번호가 있음.
-- without a table: TERM-002 (CTX-001·CTX-003, 일상 말: 초안 TERM-003과 주문 내용 TERM-004로 나눠 씀)
-- without a table: TERM-006 (CTX-003, 트랜잭션 경계 후보: 테이블이 아닌 저장 단위. 주문 요청은 한 트랜잭션으로 orders·order_details·photo_consents·slot_holds·payment_requests를 씀)
-- without a table: TERM-015 (CTX-004, 예약금: 케이크 주문에서는 쓰지 않음, 01단계 1차 체크포인트)
-- without a table: TERM-029 (전체, 정책: 이벤트에 따라 명령을 내리는 코드의 규칙)
-- without a table: TERM-056 (CTX-001, 읽기 모델: TBL-003·005·006·007·009·013·014·034·041에서 읽음)
-- without a table: TERM-060 (CTX-002, 읽기 모델: TBL-013·014·034에서 셈)
-- without a table: TERM-061 (CTX-003, 읽기 모델: TBL-020·022·010·011에서 만들어 확인 카드 TBL-024의 payload에 찍어 둠)
-- without a table: TERM-062 (CTX-003, 읽기 모델: TBL-021·022·023·014·034)
-- without a table: TERM-063 (CTX-004, 읽기 모델: TBL-031·023)
-- without a table: TERM-064 (CTX-003, 읽기 모델: TBL-023·031·014·034)
-- without a table: TERM-065 (CTX-003, 읽기 모델: TBL-023·026·010·012·032·033·035)
-- without a table: TERM-066 (CTX-003, 읽기 모델: TBL-025·010)
-- without a table: TERM-067 (CTX-004, 읽기 모델: TBL-010·011·012·023·032·033·035에서 계산, 정한 값은 TBL-033)
-- without a table: TERM-068 (CTX-005, 읽기 모델: TBL-023·026·035)
-- without a table: TERM-069 (CTX-005, 읽기 모델: TBL-023·026·035)
-- without a table: TERM-070 (CTX-008, 읽기 모델: TBL-023·013·016)
-- without a table: TERM-071 (CTX-006, 읽기 모델: TBL-039·040)
-- without a table: TERM-072 (CTX-003, 읽기 모델: TBL-023·035)
-- without a table: TERM-073 (CTX-003, 읽기 모델: TBL-030·028·029·026·032)

-- TASK-034 리뷰: 끝난 보류 할 일과 발신 대기만 정리한다. 직접 실행은 서버 역할에 주지 않는다.
CREATE FUNCTION close_license_on_hold_tasks(requested_shop uuid, requested_at timestamptz) RETURNS void
LANGUAGE sql STRICT SECURITY INVOKER SET search_path = pg_catalog AS $close_license_tasks$
  UPDATE public.owner_alerts a SET next_attempt_at=NULL
    WHERE a.shop_id=$1 AND a.kind='license_on_hold' AND a.status='pending'
      AND EXISTS(SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=$1 AND t.id=a.owner_task_id AND t.kind='license_on_hold');
  UPDATE public.owner_tasks SET closed_at=$2
    WHERE shop_id=$1 AND kind='license_on_hold' AND closed_at IS NULL;
$close_license_tasks$;
REVOKE ALL ON FUNCTION close_license_on_hold_tasks(uuid,timestamptz) FROM PUBLIC;

-- TASK-034: 영업 신고와 지금 계좌의 확인만 한 번에 바꾼다. 일반 승인 권한은 주지 않는다.
CREATE FUNCTION review_shop_license(
  requested_shop uuid, requested_operator uuid, session_hash text, requested_at timestamptz,
  expected_state text, decision text, hold_reason text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $license_review$
DECLARE
  current_status text;
  current_reason text;
  current_state text;
  account_id uuid;
  identity_id uuid;
BEGIN
  PERFORM 1 FROM public.operators o WHERE o.id=requested_operator
    AND o.disabled_at IS NULL AND o.mfa_enrolled_at IS NOT NULL FOR SHARE;
  IF NOT FOUND THEN RETURN 'unauthenticated'; END IF;
  PERFORM 1 FROM public.operator_sessions s WHERE s.operator_id=requested_operator
    AND s.token_hash=session_hash AND s.ended_at IS NULL
    AND s.created_at<=requested_at AND s.expires_at>requested_at FOR SHARE;
  IF NOT FOUND THEN RETURN 'unauthenticated'; END IF;
  IF decision IS NULL OR decision NOT IN ('verified','on_hold')
     OR (decision='on_hold' AND (hold_reason IS NULL OR char_length(hold_reason) NOT BETWEEN 1 AND 200 OR btrim(hold_reason, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')=''))
     OR requested_at IS NULL OR expected_state IS NULL THEN
    RAISE EXCEPTION 'invalid license review' USING ERRCODE='22023';
  END IF;
  SELECT s.license_status,s.license_hold_reason INTO current_status,current_reason FROM public.shops s WHERE s.id=requested_shop FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  SELECT concat(s.id,':',s.xmin::text,':',coalesce((SELECT concat(p.id,':',p.xmin::text) FROM public.payment_accounts p WHERE p.shop_id=s.id AND p.retired_at IS NULL),'-'),':',coalesce((SELECT concat(i.id,':',i.xmin::text) FROM public.shop_identity_changes i WHERE i.shop_id=s.id AND i.status='pending'),'-'))
    INTO current_state FROM public.shops s WHERE s.id=requested_shop;
  IF current_state<>expected_state THEN RETURN 'version_conflict'; END IF;
  IF current_status='verified' THEN
    IF decision='verified' THEN RETURN 'unchanged'; END IF;
    RETURN 'invalid_state';
  END IF;
  IF current_status='on_hold' AND decision='on_hold' AND current_reason=hold_reason THEN RETURN 'unchanged'; END IF;
  SELECT p.id INTO account_id FROM public.payment_accounts p WHERE p.shop_id=requested_shop AND p.retired_at IS NULL FOR UPDATE;
  SELECT i.id INTO identity_id FROM public.shop_identity_changes i WHERE i.shop_id=requested_shop AND i.status='pending' FOR UPDATE;
  IF decision='verified' AND identity_id IS NOT NULL THEN RETURN 'identity_change_pending'; END IF;
  IF decision='verified' AND account_id IS NULL THEN RETURN 'payment_account_missing'; END IF;
  PERFORM public.close_license_on_hold_tasks(requested_shop,requested_at);
  UPDATE public.shops SET license_status=decision,
    license_hold_reason=CASE WHEN decision='on_hold' THEN hold_reason ELSE NULL END,
    license_reviewed_by=requested_operator,license_reviewed_at=requested_at,updated_at=requested_at
    WHERE id=requested_shop;
  IF decision='verified' THEN
    UPDATE public.payment_accounts SET holder_checked_by=requested_operator,holder_checked_at=requested_at
      WHERE shop_id=requested_shop AND id=account_id AND retired_at IS NULL;
  END IF;
  RETURN 'done';
END
$license_review$;
REVOKE ALL ON FUNCTION review_shop_license(uuid,uuid,text,timestamptz,text,text,text) FROM PUBLIC;

-- TASK-036: 살아 있는 운영자 세션으로 요청 하나의 신원 정보만 반영·보류한다.
CREATE FUNCTION review_shop_identity(
  requested_shop uuid, requested_change uuid, requested_operator uuid, session_hash text,
  requested_at timestamptz, expected_request text, expected_account uuid, expected_account_version text,
  decision text, hold_reason text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $identity_review$
DECLARE
  shop_row public.shops%ROWTYPE;
  change_row public.shop_identity_changes%ROWTYPE;
  request_version text;
  account_id uuid;
  account_version text;
BEGIN
  PERFORM 1 FROM public.operators o WHERE o.id=requested_operator
    AND o.disabled_at IS NULL AND o.mfa_enrolled_at IS NOT NULL FOR SHARE;
  IF NOT FOUND THEN RETURN 'unauthenticated'; END IF;
  PERFORM 1 FROM public.operator_sessions s WHERE s.operator_id=requested_operator
    AND s.token_hash=session_hash AND s.ended_at IS NULL
    AND s.created_at<=requested_at AND s.expires_at>requested_at FOR SHARE;
  IF NOT FOUND THEN RETURN 'unauthenticated'; END IF;
  IF decision IS NULL OR decision NOT IN ('applied','on_hold')
     OR (decision='on_hold' AND (hold_reason IS NULL OR char_length(hold_reason) NOT BETWEEN 1 AND 200 OR btrim(hold_reason, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')=''))
     OR requested_at IS NULL OR expected_request IS NULL
     OR (expected_account IS NULL)<>(expected_account_version IS NULL) THEN
    RAISE EXCEPTION 'invalid identity review' USING ERRCODE='22023';
  END IF;
  SELECT * INTO shop_row FROM public.shops s WHERE s.id=requested_shop FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  SELECT i.* INTO change_row FROM public.shop_identity_changes i
    WHERE i.shop_id=requested_shop AND i.id=requested_change FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF change_row.status<>'pending' THEN
    IF change_row.reviewed_by IS DISTINCT FROM requested_operator THEN RETURN 'already_decided'; END IF;
    IF change_row.status=decision AND (decision='applied' OR change_row.hold_reason=hold_reason) THEN RETURN 'unchanged'; END IF;
    RETURN 'version_conflict';
  END IF;
  SELECT i.xmin::text INTO request_version FROM public.shop_identity_changes i
    WHERE i.shop_id=requested_shop AND i.id=requested_change;
  SELECT p.id,p.xmin::text INTO account_id,account_version FROM public.payment_accounts p
    WHERE p.shop_id=requested_shop AND p.retired_at IS NULL FOR SHARE;
  IF request_version<>expected_request
     OR account_id IS DISTINCT FROM expected_account OR account_version IS DISTINCT FROM expected_account_version
     OR (shop_row.business_name,shop_row.representative_name,shop_row.business_reg_no)
        IS DISTINCT FROM (change_row.prev_business_name,change_row.prev_representative_name,change_row.prev_business_reg_no) THEN
    RETURN 'version_conflict';
  END IF;
  IF decision='applied' THEN
    UPDATE public.shops SET business_name=change_row.business_name,
      representative_name=change_row.representative_name,business_reg_no=change_row.business_reg_no,updated_at=review_shop_identity.requested_at
      WHERE id=requested_shop;
  END IF;
  UPDATE public.shop_identity_changes SET status=decision,
    hold_reason=CASE WHEN decision='on_hold' THEN review_shop_identity.hold_reason ELSE NULL END,
    reviewed_by=requested_operator,reviewed_at=review_shop_identity.requested_at
    WHERE shop_id=requested_shop AND id=requested_change;
  RETURN 'done';
END
$identity_review$;
REVOKE ALL ON FUNCTION review_shop_identity(uuid,uuid,uuid,text,timestamptz,text,uuid,text,text,text) FROM PUBLIC;


-- TASK-033: 사장님의 살아 있는 세션과 자기 가게 보류/버전을 다시 확인한다.
-- TASK-033: 사장님의 살아 있는 세션과 자기 가게 보류/버전을 다시 확인한다.
CREATE FUNCTION resubmit_shop_license(
  requested_shop uuid, requested_owner uuid, session_hash text, requested_time timestamptz,
  expected_version text, new_license_no text, new_business_type text, new_photo_key text
) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $license_resubmission$
DECLARE
  current_status text;
  current_version text;
  current_photo_key text;
BEGIN
  PERFORM 1 FROM public.owners o WHERE o.id=requested_owner FOR SHARE;
  IF NOT FOUND THEN RETURN 'unauthenticated'; END IF;
  PERFORM 1 FROM public.owner_sessions ss WHERE ss.owner_id=requested_owner
    AND ss.token_hash=session_hash AND ss.ended_at IS NULL
    AND ss.created_at<=requested_time AND ss.expires_at>requested_time FOR SHARE;
  IF NOT FOUND THEN RETURN 'unauthenticated'; END IF;
  IF expected_version IS NULL OR requested_time IS NULL
     OR new_license_no IS NULL OR char_length(new_license_no) NOT BETWEEN 1 AND 30
     OR btrim(new_license_no, U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')=''
     OR new_business_type IS NULL OR new_business_type NOT IN ('instant_sale_manufacturing','bakery')
     OR new_photo_key IS NULL OR NOT starts_with(new_photo_key,'shops/' || requested_shop::text || '/license_photo/') THEN
    RAISE EXCEPTION 'invalid license resubmission' USING ERRCODE='22023';
  END IF;
  SELECT s.license_status,s.xmin::text,s.license_photo_key INTO current_status,current_version,current_photo_key
    FROM public.shops s WHERE s.id=requested_shop AND s.owner_id=requested_owner FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF current_version<>expected_version THEN RETURN 'version_conflict'; END IF;
  IF current_status<>'on_hold' THEN RETURN 'invalid_state'; END IF;
  IF current_photo_key<>new_photo_key THEN
    INSERT INTO public.file_deletions(shop_id,storage_key,source,queued_at)
      VALUES(requested_shop,current_photo_key,'license_photo',requested_time)
      ON CONFLICT (storage_key) DO NOTHING;
  END IF;
  PERFORM public.close_license_on_hold_tasks(requested_shop,requested_time);
  UPDATE public.shops SET food_license_no=new_license_no,food_business_type=new_business_type,
    license_photo_key=new_photo_key,license_status='pending',license_hold_reason=NULL,
    license_reviewed_by=NULL,license_reviewed_at=NULL,updated_at=requested_time WHERE id=requested_shop;
  RETURN 'done';
END
$license_resubmission$;
REVOKE ALL ON FUNCTION resubmit_shop_license(uuid,uuid,text,timestamptz,text,text,text,text) FROM PUBLIC;

-- 일반 역할에는 본문 UPDATE를 주지 않는다. 현재 주문의 공개 정보만 다시 만들고
-- 같은 수신자의 미전달·미시도 전날 안내 한 건만 갱신한다. 호출자가 본문을 정하지 못한다.
CREATE FUNCTION refresh_pending_day_before_notice(requesting_shop uuid, requested_order uuid, requested_time timestamptz)
RETURNS boolean LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog AS $day_before_refresh$
BEGIN
  IF NOT isfinite(requested_time) THEN RETURN false; END IF;
  WITH source AS MATERIALIZED (
    SELECT t.customer_id,t.consultation_id,t.id AS order_id,t.order_no,t.pickup_at,s.time_zone,s.contact_phone,
      btrim(replace(replace(coalesce(s.pickup_address,''),E'\r\n',E'\n'),E'\r',E'\n'),
        E' \t\n\u000b\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff') AS address,
      'day_before:v1:'||md5(jsonb_build_array(t.version,extract(epoch FROM t.pickup_at),s.time_zone,s.pickup_address,s.contact_phone)::text) AS template_key,
      (((t.pickup_at AT TIME ZONE s.time_zone)::date-1)+coalesce(b.day_before_notice_time,'18:00'::time)) AT TIME ZONE s.time_zone AS scheduled_for
    FROM public.orders t JOIN public.shops s ON s.id=requesting_shop
    JOIN public.consultations c ON c.shop_id=requesting_shop AND c.id=t.consultation_id
      AND c.customer_id=t.customer_id AND c.deleted_at IS NULL
    JOIN public.customers recipient ON recipient.shop_id=requesting_shop AND recipient.id=t.customer_id
      AND recipient.purged_at IS NULL AND recipient.kakao_user_key IS NOT NULL
    LEFT JOIN public.business_calendars b ON b.shop_id=requesting_shop
    WHERE t.shop_id=requesting_shop AND t.id=requested_order AND t.status='confirmed'
      AND t.confirmed_at<=requested_time AND t.personal_data_purged_at IS NULL AND isfinite(t.pickup_at)
      AND nullif(btrim(s.contact_phone),'') IS NOT NULL
      AND (t.pickup_at AT TIME ZONE s.time_zone)::date=(requested_time AT TIME ZONE s.time_zone)::date+1
      AND (requested_time AT TIME ZONE s.time_zone)::time>=coalesce(b.day_before_notice_time,'18:00'::time)
      AND to_char(requested_time AT TIME ZONE s.time_zone,'HH24:MI') BETWEEN '08:00' AND '20:50'
      AND NOT EXISTS(SELECT 1 FROM public.notifications sent_notice WHERE sent_notice.shop_id=requesting_shop
        AND sent_notice.order_id=t.id AND sent_notice.kind='day_before' AND sent_notice.sent_at IS NOT NULL)
    FOR UPDATE OF t
  ), content AS (
    SELECT source.*,'주문번호 '||order_no||E'\n픽업: '||to_char(pickup_at AT TIME ZONE time_zone,'YYYY-MM-DD HH24:MI')
      ||CASE WHEN address<>'' THEN E'\n픽업 장소: '||address ELSE '' END
      ||E'\n가게 연락처: '||contact_phone AS body FROM source
  )
  UPDATE public.notifications n SET template_key=content.template_key,body=content.body,
    scheduled_for=content.scheduled_for,status='deferred',next_attempt_at=NULL,reply_claim_id=NULL,reply_claim_until=NULL
  FROM content WHERE n.shop_id=requesting_shop AND n.order_id=content.order_id
    AND n.event_key='notice:'||requested_order::text||':day_before' AND n.kind='day_before'
    AND n.customer_id=content.customer_id AND n.consultation_id=content.consultation_id
    AND n.sent_at IS NULL AND n.attempts=0 AND n.status IN ('pending','retrying','deferred','dropped')
    AND (n.reply_claim_until IS NULL OR n.reply_claim_until<=requested_time)
    AND char_length(content.body) BETWEEN 1 AND 1000 AND isfinite(content.scheduled_for)
    AND ((n.template_key,n.body,n.scheduled_for) IS DISTINCT FROM (content.template_key,content.body,content.scheduled_for)
      OR n.status='dropped');
  RETURN FOUND;
END
$day_before_refresh$;
REVOKE ALL ON FUNCTION refresh_pending_day_before_notice(uuid,uuid,timestamptz) FROM PUBLIC;

-- TASK-147: 현재 손님·상담·주문의 모으는 신고 자료만 표시한다. 원문 전체 읽기와 쓰기는 열지 않는다.
CREATE FUNCTION read_prepared_issue_card(requesting_shop uuid, requested_customer uuid,
  requested_consultation uuid, requested_order uuid)
RETURNS TABLE(order_no text, status text, time_zone text, handed_over_at timestamptz,
  details_id uuid, description text, health_concern boolean, photos jsonb)
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog AS $issue_card_source$
DECLARE
  order_source record;
  current_details uuid;
  current_description text;
  current_health boolean;
  photo_metadata jsonb := '[]'::jsonb;
BEGIN
  SELECT o.order_no,o.status,s.time_zone,p.handed_over_at INTO order_source
  FROM public.orders o JOIN public.shops s ON s.id=requesting_shop
  JOIN public.consultations c ON c.shop_id=requesting_shop AND c.id=requested_consultation
    AND c.customer_id=requested_customer AND c.status NOT IN ('ended','deleted','dropped')
  LEFT JOIN public.productions p ON p.shop_id=requesting_shop AND p.order_id=o.id
  WHERE o.shop_id=requesting_shop AND o.id=requested_order AND o.customer_id=requested_customer
    AND o.personal_data_purged_at IS NULL FOR UPDATE OF o;
  IF NOT FOUND THEN RETURN; END IF;
  IF order_source.status='received' AND order_source.handed_over_at IS NOT NULL
    AND isfinite(order_source.handed_over_at) THEN
    -- 먼저 부모를 잠가 사진을 더하는 외래 키 쓰기도 기다리게 한다.
    SELECT i.id,i.description,i.health_concern INTO current_details,current_description,current_health
    FROM public.issue_details i WHERE i.shop_id=requesting_shop AND i.order_id=requested_order
      AND i.consultation_id=requested_consultation AND i.status='collecting' AND i.content_purged_at IS NULL
    FOR UPDATE OF i;
    IF FOUND THEN
      SELECT coalesce(jsonb_agg(jsonb_build_object('id',p.id,'position',p.position) ORDER BY p.position,p.id),'[]'::jsonb)
      INTO photo_metadata FROM public.issue_photos p
      WHERE p.shop_id=requesting_shop AND p.issue_details_id=current_details;
    END IF;
  END IF;
  RETURN QUERY SELECT order_source.order_no::text,order_source.status::text,order_source.time_zone::text,
    order_source.handed_over_at,current_details,current_description,current_health,photo_metadata;
END
$issue_card_source$;
REVOKE ALL ON FUNCTION read_prepared_issue_card(uuid,uuid,uuid,uuid) FROM PUBLIC;

-- TASK-149: 같은 손님·상담·주문의 철회 가능한 사진 수와 게시 여부만 표시한다.
CREATE FUNCTION read_prepared_consent_withdrawal_card(requesting_shop uuid, requested_customer uuid,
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
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',p.id,'scope',p.scope,'published',EXISTS (
    SELECT 1 FROM public.portfolio_items i WHERE i.shop_id=requesting_shop AND i.photo_consent_id=p.id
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
REVOKE ALL ON FUNCTION read_prepared_consent_withdrawal_card(uuid,uuid,uuid,uuid) FROM PUBLIC;

CREATE FUNCTION read_operator_order(p_shop uuid,p_operator uuid,p_order uuid)
RETURNS TABLE(body jsonb,customer_id uuid)
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object(
    'orderId',o.id,'orderNo',o.order_no,'kind',o.kind,'status',o.status,
    'pickupAt',o.pickup_at,'amount',o.amount,
    'customerNameMasked',CASE WHEN left(btrim(d.customer_name),1) ~ '^[^*[:space:]]$' THEN left(btrim(d.customer_name),1)||repeat('*',greatest(char_length(btrim(d.customer_name))-1,0)) END,
    'customerPhoneMasked',CASE WHEN char_length(regexp_replace(d.customer_phone,'[^0-9]','','g'))>=4 THEN '***-****-'||right(regexp_replace(d.customer_phone,'[^0-9]','','g'),4) END,
    'allergyAnswered',nullif(d.allergy_answer,'') IS NOT NULL,
    'excludedIngredientsAnswered',nullif(d.excluded_ingredients,'') IS NOT NULL,
    'referencePhotoCount',(SELECT count(*)::int FROM public.reference_photos rp WHERE rp.shop_id=p_shop AND rp.draft_id=o.draft_id),
    'consultationId',o.consultation_id,
    'paymentRequests',coalesce((SELECT jsonb_agg(p.value ORDER BY p.issued_at,p.id) FROM (
      SELECT pr.id,pr.issued_at,jsonb_build_object('paymentRequestId',pr.id,'kind',pr.kind,'status',pr.status,'amount',pr.amount,'issuedAt',pr.issued_at,'paidAt',pr.paid_at) AS value
      FROM public.payment_requests pr WHERE pr.shop_id=p_shop AND pr.order_id=o.id ORDER BY pr.issued_at DESC,pr.id DESC LIMIT 20
    ) p),'[]'::jsonb),
    'refunds',coalesce((SELECT jsonb_agg(f.value ORDER BY f.decided_at,f.id) FROM (
      SELECT rf.id,rf.decided_at,jsonb_build_object('refundId',rf.id,'cause',rf.cause,'decision',rf.decision,'amount',rf.amount,'decidedAt',rf.decided_at,'sentAt',rf.sent_at,
        'refundAccount',CASE WHEN rf.refund_account_last4 IS NULL THEN NULL ELSE jsonb_build_object('bankName',rf.refund_bank_name,'accountMasked','***-****-'||rf.refund_account_last4,
          'holderNameMasked',CASE WHEN left(btrim(rf.refund_holder_name),1) ~ '^[^*[:space:]]$' THEN left(btrim(rf.refund_holder_name),1)||repeat('*',greatest(char_length(btrim(rf.refund_holder_name))-1,0)) END) END) AS value
      FROM public.refunds rf WHERE rf.shop_id=p_shop AND rf.order_id=o.id ORDER BY rf.decided_at DESC,rf.id DESC LIMIT 20
    ) f),'[]'::jsonb),
    'createdAt',o.requested_at
  ),o.customer_id
  FROM public.orders o JOIN public.order_details d ON d.shop_id=p_shop AND d.order_id=o.id AND d.version=o.version
  WHERE o.shop_id=p_shop AND o.id=p_order AND o.personal_data_purged_at IS NULL
    AND EXISTS(SELECT 1 FROM public.operators op WHERE op.id=p_operator AND op.disabled_at IS NULL AND op.mfa_enrolled_at IS NOT NULL AND op.mfa_factor_id IS NOT NULL);
$$;
COMMENT ON FUNCTION read_operator_order(uuid,uuid,uuid) IS 'TASK-159 운영자 주문 조회: 현재 이름·연락처·환불 계좌는 가린 값, 건강 답은 유무만. 원문·사진 경로는 반환하지 않음';
REVOKE ALL ON FUNCTION read_operator_order(uuid,uuid,uuid) FROM PUBLIC;

CREATE FUNCTION read_operator_record_list(p_shop uuid,p_operator uuid,p_kind text,p_after jsonb,p_limit integer,p_now timestamptz)
RETURNS TABLE(item jsonb,customer_id uuid,cursor_at text,cursor_key text)
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $$
  WITH authorized AS (
    SELECT 1 FROM public.operators op WHERE op.id=p_operator AND op.disabled_at IS NULL AND op.mfa_enrolled_at IS NOT NULL AND op.mfa_factor_id IS NOT NULL
  ), records AS (
    SELECT jsonb_build_object(
      'orderId',o.id,'orderNo',o.order_no,'kept',k.id IS NOT NULL,'keptRecordId',k.id,
      'status',CASE WHEN k.id IS NULL THEN o.status END,
      'pickupAt',CASE WHEN k.id IS NULL THEN o.pickup_at END,
      'amount',CASE WHEN k.id IS NULL THEN o.amount END,
      'customerNameMasked',CASE WHEN k.id IS NULL AND left(btrim(d.customer_name),1) ~ '^[^*[:space:]]$' THEN left(btrim(d.customer_name),1)||repeat('*',greatest(char_length(btrim(d.customer_name))-1,0)) END,
      'customerPhoneMasked',CASE WHEN k.id IS NULL AND char_length(regexp_replace(d.customer_phone,'[^0-9]','','g'))>=4 THEN '***-****-'||right(regexp_replace(d.customer_phone,'[^0-9]','','g'),4) END,
      'finishedAt',coalesce(k.finished_at,o.finished_at),'contractKeepUntil',k.contract_keep_until,'createdAt',o.requested_at
    ) AS item,o.customer_id,o.requested_at AS at,o.id
    FROM public.orders o
    LEFT JOIN public.order_details d ON d.shop_id=p_shop AND d.order_id=o.id AND d.version=o.version AND o.personal_data_purged_at IS NULL
    LEFT JOIN public.kept_records k ON k.shop_id=p_shop AND k.order_id=o.id AND k.contract_keep_until>p_now
    WHERE o.shop_id=p_shop AND p_kind='orders' AND EXISTS(SELECT 1 FROM authorized)
      AND (o.personal_data_purged_at IS NULL OR k.id IS NOT NULL)
    UNION ALL
    SELECT jsonb_build_object(
      'consultationId',c.id,'status',c.status,'startedAt',c.opened_at,
      'lastMessageAt',(SELECT max(m.created_at) FROM public.messages m WHERE m.shop_id=p_shop AND m.consultation_id=c.id),
      'orderNos',coalesce((SELECT jsonb_agg(q.order_no ORDER BY q.requested_at DESC,q.id DESC) FROM (
        SELECT ro.id,ro.order_no,ro.requested_at FROM public.orders ro WHERE ro.shop_id=p_shop AND ro.consultation_id=c.id
        ORDER BY ro.requested_at DESC,ro.id DESC LIMIT 20
      ) q),'[]'::jsonb),
      'maskedValueCount',(SELECT least(count(*),1000)::int FROM public.masked_values mv WHERE mv.shop_id=p_shop AND mv.consultation_id=c.id)
    ),c.customer_id,c.opened_at,c.id
    FROM public.consultations c WHERE c.shop_id=p_shop AND p_kind='consultations' AND EXISTS(SELECT 1 FROM authorized)
  )
  SELECT r.item,r.customer_id,to_char(r.at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),r.id::text
  FROM records r
  WHERE p_limit BETWEEN 1 AND 101 AND (p_after->>'at' IS NULL OR (r.at,r.id)<((p_after->>'at')::timestamptz,(p_after->>'key')::uuid))
  ORDER BY r.at DESC,r.id DESC LIMIT greatest(0,least(p_limit,101));
$$;
COMMENT ON FUNCTION read_operator_record_list(uuid,uuid,text,jsonb,integer,timestamptz) IS 'TASK-159 운영자 주문/상담 목록: 원문·사진 경로 없이 가린 값과 페이지 위치만. 보관 기록은 식별/기간만';
REVOKE ALL ON FUNCTION read_operator_record_list(uuid,uuid,text,jsonb,integer,timestamptz) FROM PUBLIC;

CREATE FUNCTION read_operator_consultation(p_shop uuid,p_operator uuid,p_consultation uuid)
RETURNS TABLE(body jsonb,customer_id uuid)
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object('consultationId',c.id,'status',c.status,
    'maskedValues',CASE WHEN c.status='deleted' THEN '[]'::jsonb ELSE coalesce((
      SELECT jsonb_agg(v.item ORDER BY v.kind,v.number,v.id) FROM (
        SELECT mv.id,mv.kind,regexp_replace(mv.placeholder,'[^0-9]','','g')::integer AS number,
          jsonb_build_object('maskedValueId',mv.id,'kind',mv.kind,'placeholder',mv.placeholder,'last4',mv.last4,
            'originalKept',mv.kind IN ('phone','account') AND mv.original_enc IS NOT NULL) AS item
        FROM public.masked_values mv WHERE mv.shop_id=p_shop AND mv.consultation_id=c.id
        ORDER BY mv.kind,regexp_replace(mv.placeholder,'[^0-9]','','g')::integer,mv.id LIMIT 200
      ) v
    ),'[]'::jsonb) END
  ),c.customer_id
  FROM public.consultations c WHERE c.shop_id=p_shop AND c.id=p_consultation
    AND EXISTS(SELECT 1 FROM public.operators op WHERE op.id=p_operator AND op.disabled_at IS NULL AND op.mfa_enrolled_at IS NOT NULL AND op.mfa_factor_id IS NOT NULL);
$$;
COMMENT ON FUNCTION read_operator_consultation(uuid,uuid,uuid) IS 'TASK-159 운영자 상담: 상태와 플레이스홀더/끝4자리만, 지운 상담은 빈 목록';
REVOKE ALL ON FUNCTION read_operator_consultation(uuid,uuid,uuid) FROM PUBLIC;

CREATE FUNCTION read_operator_messages(p_shop uuid,p_operator uuid,p_consultation uuid,p_after jsonb,p_limit integer)
RETURNS TABLE(item jsonb,cursor_at text,cursor_key text)
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT jsonb_build_object('messageId',m.id,'at',m.created_at,'direction',m.direction,'author',m.author,'kind',m.kind,
    'textLength',CASE WHEN m.direction='inbound' AND m.kind IN ('photo','unsupported') THEN 0 ELSE least(coalesce(char_length(m.body_masked),0),4000) END,
    'photoCount',(
      (SELECT count(*) FROM public.reference_photos rp WHERE rp.shop_id=p_shop AND rp.message_id=m.id)+
      (SELECT count(*) FROM public.issue_photos ip WHERE ip.shop_id=p_shop AND ip.message_id=m.id)+
      (SELECT count(*) FROM public.review_photos rv WHERE rv.shop_id=p_shop AND rv.storage_key LIKE ('shops/'||p_shop::text||'/review/'||m.id::text||'/%'))
    )::integer
  ),to_char(m.created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),m.timeline_seq::text
  FROM public.messages m JOIN public.consultations c ON c.shop_id=p_shop AND c.id=m.consultation_id
  WHERE m.shop_id=p_shop AND m.consultation_id=p_consultation AND c.status<>'deleted' AND p_limit BETWEEN 1 AND 101
    AND (p_after->>'at' IS NULL OR (m.created_at,m.timeline_seq)>((p_after->>'at')::timestamptz,(p_after->>'key')::bigint))
    AND EXISTS(SELECT 1 FROM public.operators op WHERE op.id=p_operator AND op.disabled_at IS NULL AND op.mfa_enrolled_at IS NOT NULL AND op.mfa_factor_id IS NOT NULL)
  ORDER BY m.created_at,m.timeline_seq LIMIT greatest(0,least(p_limit,101));
$$;
COMMENT ON FUNCTION read_operator_messages(uuid,uuid,uuid,jsonb,integer) IS 'TASK-159 운영자 메시지 메타데이터: 글자 수·저장된 사진 수만, 글과 사진 경로는 반환하지 않음';
REVOKE ALL ON FUNCTION read_operator_messages(uuid,uuid,uuid,jsonb,integer) FROM PUBLIC;

CREATE FUNCTION read_operator_original(p_shop uuid,p_operator uuid,p_kind text,p_target uuid,p_after jsonb,p_now timestamptz)
RETURNS TABLE(source jsonb,customer_id uuid)
LANGUAGE plpgsql VOLATILE STRICT SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE
  v_parent record;
  v_row record;
  v_value jsonb;
BEGIN
  IF NOT EXISTS(SELECT 1 FROM public.operators op WHERE op.id=p_operator AND op.disabled_at IS NULL AND op.mfa_enrolled_at IS NOT NULL AND op.mfa_factor_id IS NOT NULL) THEN RETURN; END IF;
  IF p_kind='masked_value' THEN
    -- 상담 지우기와 같은 순서: 상담을 먼저 잠그고, 그 안의 값만 읽는다.
    SELECT c.id,c.customer_id,c.status INTO v_parent FROM public.consultations c
      JOIN public.masked_values mv ON mv.shop_id=p_shop AND mv.consultation_id=c.id AND mv.id=p_target
      WHERE c.shop_id=p_shop FOR SHARE OF c;
    IF NOT FOUND THEN
      SELECT c.customer_id INTO v_row FROM public.masked_value_erasures e
        JOIN public.consultations c ON c.shop_id=p_shop AND c.id=e.consultation_id
        WHERE e.shop_id=p_shop AND e.id=p_target AND c.status='deleted';
      IF FOUND THEN RETURN QUERY SELECT jsonb_build_object('state','erased'),v_row.customer_id; END IF;
      RETURN;
    END IF;
    IF v_parent.status='deleted' THEN
      RETURN QUERY SELECT jsonb_build_object('state','erased'),v_parent.customer_id; RETURN;
    END IF;
    SELECT mv.* INTO v_row FROM public.masked_values mv WHERE mv.shop_id=p_shop AND mv.id=p_target AND mv.consultation_id=v_parent.id FOR SHARE OF mv;
    IF NOT FOUND THEN RETURN; END IF;
    IF v_row.kind NOT IN ('phone','account') OR v_row.original_enc IS NULL THEN
      RETURN QUERY SELECT jsonb_build_object('state','not_kept'),v_parent.customer_id; RETURN;
    END IF;
    v_value:=jsonb_build_object('kind',v_row.kind,'original_enc',v_row.original_enc,'last4',v_row.last4,'placeholder',v_row.placeholder,'consultationId',v_parent.id,'valueHmac',v_row.value_hmac);
  ELSIF p_kind='order_contact' THEN
    SELECT o.id,o.customer_id,o.version,o.personal_data_purged_at INTO v_parent FROM public.orders o
      WHERE o.shop_id=p_shop AND o.id=p_target FOR SHARE OF o;
    IF NOT FOUND THEN RETURN; END IF;
    IF v_parent.personal_data_purged_at IS NOT NULL THEN
      RETURN QUERY SELECT jsonb_build_object('state','erased'),v_parent.customer_id; RETURN;
    END IF;
    SELECT jsonb_build_object('customerName',d.customer_name,'customerPhone',d.customer_phone) INTO v_value
      FROM public.order_details d WHERE d.shop_id=p_shop AND d.order_id=v_parent.id AND d.version=v_parent.version;
    IF NOT FOUND THEN RETURN; END IF;
  ELSIF p_kind='refund_account' THEN
    -- 주문 지우기는 주문을 먼저 잠근다. 환불 행부터 잠그면 지우기와 교착할 수 있다.
    SELECT o.id,o.customer_id,o.personal_data_purged_at INTO v_parent FROM public.orders o
      JOIN public.refunds rf ON rf.shop_id=p_shop AND rf.order_id=o.id AND rf.id=p_target
      WHERE o.shop_id=p_shop FOR SHARE OF o;
    IF NOT FOUND THEN RETURN; END IF;
    IF v_parent.personal_data_purged_at IS NOT NULL THEN
      RETURN QUERY SELECT jsonb_build_object('state','erased'),v_parent.customer_id; RETURN;
    END IF;
    SELECT rf.* INTO v_row FROM public.refunds rf WHERE rf.shop_id=p_shop AND rf.id=p_target AND rf.order_id=v_parent.id FOR SHARE OF rf;
    IF NOT FOUND THEN RETURN; END IF;
    IF v_row.refund_account_enc IS NULL THEN
      RETURN QUERY SELECT jsonb_build_object('state','not_kept'),v_parent.customer_id; RETURN;
    END IF;
    v_value:=jsonb_build_object('enc',v_row.refund_account_enc,'last4',v_row.refund_account_last4,'bankName',v_row.refund_bank_name,'holderName',v_row.refund_holder_name);
  ELSIF p_kind='consultation_text' THEN
    SELECT c.id,c.customer_id,c.status INTO v_parent FROM public.consultations c
      WHERE c.shop_id=p_shop AND c.id=p_target FOR SHARE OF c;
    IF NOT FOUND THEN RETURN; END IF;
    IF v_parent.status='deleted' THEN
      RETURN QUERY SELECT jsonb_build_object('state','erased'),v_parent.customer_id; RETURN;
    END IF;
    SELECT jsonb_build_object('consultationId',v_parent.id,'items',coalesce(jsonb_agg(q.item ORDER BY q.created_at,q.timeline_seq),'[]'::jsonb)) INTO v_value FROM (
      SELECT m.created_at,m.timeline_seq,jsonb_build_object('messageId',m.id,'at',m.created_at,'author',m.author,
        'textMasked',CASE WHEN m.direction='inbound' AND m.kind IN ('photo','unsupported') THEN NULL ELSE left(m.body_masked,4000) END) AS item
      FROM public.messages m WHERE m.shop_id=p_shop AND m.consultation_id=v_parent.id
        AND jsonb_typeof(p_after->'first')='object' AND jsonb_typeof(p_after->'last')='object'
        AND (m.created_at,m.timeline_seq)>=((p_after->'first'->>'at')::timestamptz,(p_after->'first'->>'key')::bigint)
        AND (m.created_at,m.timeline_seq)<=((p_after->'last'->>'at')::timestamptz,(p_after->'last'->>'key')::bigint)
      ORDER BY m.created_at,m.timeline_seq LIMIT 20
    ) q;
  ELSIF p_kind='kept_record' THEN
    SELECT k.*,o.order_no,o.customer_id INTO v_parent FROM public.kept_records k
      JOIN public.orders o ON o.shop_id=p_shop AND o.id=k.order_id
      WHERE k.shop_id=p_shop AND k.id=p_target AND k.contract_keep_until>p_now FOR SHARE OF k;
    IF NOT FOUND THEN RETURN; END IF;
    SELECT jsonb_build_object('keptRecordId',v_parent.id,'orderNo',v_parent.order_no,'customerName',v_parent.customer_name,
      'finishedAt',v_parent.finished_at,'contractKeepUntil',v_parent.contract_keep_until,'issueKeepUntil',v_parent.issue_keep_until,'issuePurgedAt',v_parent.issue_purged_at,
      'details',coalesce((SELECT jsonb_agg(q.item ORDER BY q.version) FROM (
        SELECT d.version,jsonb_build_object('version',d.version,'createdAt',d.created_at,'pickupAt',d.pickup_at,'amount',d.amount,
          'summary',left(concat_ws(' · ','계약 버전 '||d.version::text,
            (SELECT string_agg(po.name,' · ' ORDER BY po.option_group,po.position,po.id) FROM public.price_options po
              WHERE po.shop_id=p_shop AND po.price_list_id=d.price_list_id AND (po.id IN (d.size_option_id,d.flavor_option_id,d.design_option_id)
                OR po.id IN (SELECT x.option_id FROM public.order_detail_extras x WHERE x.shop_id=p_shop AND x.order_detail_id=d.id))),
            CASE WHEN d.courier_pickup THEN '퀵 픽업' END),300)) AS item
        FROM public.order_details d WHERE d.shop_id=p_shop AND d.order_id=v_parent.order_id ORDER BY d.version LIMIT 50
      ) q),'[]'::jsonb),
      'payments',coalesce((SELECT jsonb_agg(q.item ORDER BY q.issued_at,q.id) FROM (
        SELECT pr.id,pr.issued_at,jsonb_build_object('kind',pr.kind,'status',pr.status,'amount',pr.amount,'issuedAt',pr.issued_at,'paidAt',pr.paid_at) AS item
        FROM public.payment_requests pr WHERE pr.shop_id=p_shop AND pr.order_id=v_parent.order_id ORDER BY pr.issued_at DESC,pr.id DESC LIMIT 20
      ) q),'[]'::jsonb),
      'refunds',coalesce((SELECT jsonb_agg(q.item ORDER BY q.decided_at,q.id) FROM (
        SELECT rf.id,rf.decided_at,jsonb_build_object('cause',rf.cause,'decision',rf.decision,'amount',rf.amount,'decidedAt',rf.decided_at,'sentAt',rf.sent_at) AS item
        FROM public.refunds rf WHERE rf.shop_id=p_shop AND rf.order_id=v_parent.order_id ORDER BY rf.decided_at DESC,rf.id DESC LIMIT 20
      ) q),'[]'::jsonb)
    ) INTO v_value;
  ELSE RETURN;
  END IF;
  RETURN QUERY SELECT jsonb_build_object('state','ready','value',v_value),v_parent.customer_id;
END;
$$;
COMMENT ON FUNCTION read_operator_original(uuid,uuid,text,uuid,jsonb,timestamptz) IS 'TASK-159 사유 있는 원문 열기 자료: 가게·운영자·대상 한 개만, 지우기와 같은 부모 잠금 순서. 호출자는 응답과 접속기록을 같은 트랜잭션에 둠';
REVOKE ALL ON FUNCTION read_operator_original(uuid,uuid,text,uuid,jsonb,timestamptz) FROM PUBLIC;

-- TASK-159: 배포용 역할은 닫힌 상담 한 건의 내용 지우기 함수만 실행한다.
CREATE OR REPLACE FUNCTION purge_closed_consultation(p_shop uuid,p_consultation uuid,p_now timestamptz)
RETURNS integer LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE purged integer;
BEGIN
  IF NOT pg_catalog.isfinite(p_now) THEN
    RAISE EXCEPTION 'invalid purge cutoff' USING ERRCODE='22008';
  END IF;
  p_now := least(p_now, pg_catalog.statement_timestamp());
  IF NOT EXISTS (
    SELECT c.id FROM public.consultations c WHERE c.shop_id = p_shop AND c.id = p_consultation
           AND ((c.status = 'dropped' AND c.dropped_at <= p_now::timestamptz - interval '30 days')
             OR (c.status = 'ended' AND c.ended_at <= p_now::timestamptz - interval '30 days'))
           AND NOT EXISTS (SELECT 1 FROM public.handoffs ho WHERE ho.shop_id = p_shop AND ho.consultation_id = p_consultation AND ho.status = 'open')
           AND NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.shop_id = p_shop AND o.personal_data_purged_at IS NULL
             AND (o.consultation_id = p_consultation
               OR o.id IN (SELECT cc.order_id FROM public.confirm_cards cc WHERE cc.shop_id = p_shop AND cc.consultation_id = p_consultation)
               OR o.id IN (SELECT ide.order_id FROM public.issue_details ide WHERE ide.shop_id = p_shop AND ide.consultation_id = p_consultation)
               OR o.id IN (SELECT hr.order_id FROM public.handoffs hr WHERE hr.shop_id = p_shop AND hr.consultation_id = p_consultation)
               OR o.id IN (SELECT hd.day_used_order_id FROM public.handoffs hd WHERE hd.shop_id = p_shop AND hd.consultation_id = p_consultation)
               OR o.id IN (SELECT hl.limit_used_order_id FROM public.handoffs hl WHERE hl.shop_id = p_shop AND hl.consultation_id = p_consultation)
               OR o.id IN (SELECT hq.order_id FROM public.handoff_questions hq JOIN public.handoffs hj
                            ON hj.shop_id = p_shop AND hj.id = hq.handoff_id WHERE hq.shop_id = p_shop AND hj.consultation_id = p_consultation)
               OR o.id IN (SELECT no.order_id FROM public.notifications no WHERE no.shop_id = p_shop AND no.consultation_id = p_consultation)))
         FOR UPDATE SKIP LOCKED
  ) THEN RETURN 0; END IF;

  UPDATE public.owner_alerts SET owner_task_id = NULL WHERE shop_id = p_shop AND owner_task_id IN (
         SELECT t.id FROM public.owner_tasks t JOIN public.handoffs h ON h.shop_id = p_shop AND h.id = t.handoff_id
         WHERE t.shop_id = p_shop AND h.consultation_id = p_consultation);

  DELETE FROM public.owner_tasks WHERE shop_id = p_shop AND handoff_id IN (
         SELECT h.id FROM public.handoffs h WHERE h.shop_id = p_shop AND h.consultation_id = p_consultation);

  DELETE FROM public.handoff_questions WHERE shop_id = p_shop AND handoff_id IN (
         SELECT h.id FROM public.handoffs h WHERE h.shop_id = p_shop AND h.consultation_id = p_consultation);

  UPDATE public.issue_reports SET handoff_id = NULL WHERE shop_id = p_shop AND handoff_id IN (
         SELECT h.id FROM public.handoffs h WHERE h.shop_id = p_shop AND h.consultation_id = p_consultation);

  DELETE FROM public.handoffs WHERE shop_id = p_shop AND consultation_id = p_consultation;

  DELETE FROM public.confirm_cards WHERE shop_id = p_shop AND draft_id IN (
         SELECT d.id FROM public.order_drafts d WHERE d.shop_id = p_shop AND d.consultation_id = p_consultation
           AND NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.shop_id = p_shop AND o.draft_id = d.id));

  DELETE FROM public.quotes WHERE shop_id = p_shop AND draft_id IN (
         SELECT d.id FROM public.order_drafts d WHERE d.shop_id = p_shop AND d.consultation_id = p_consultation
           AND NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.shop_id = p_shop AND o.draft_id = d.id));

  WITH gone AS (DELETE FROM public.reference_photos WHERE shop_id = p_shop AND draft_id IN (
         SELECT d.id FROM public.order_drafts d WHERE d.shop_id = p_shop AND d.consultation_id = p_consultation) RETURNING storage_key)
       INSERT INTO public.file_deletions (shop_id, storage_key, source, queued_at)
       SELECT p_shop, storage_key, 'reference_photo', p_now FROM gone ON CONFLICT (storage_key) DO NOTHING;

  WITH gone AS (DELETE FROM public.issue_photos WHERE shop_id = p_shop AND issue_details_id IN (
         SELECT i.id FROM public.issue_details i WHERE i.shop_id = p_shop AND i.consultation_id = p_consultation AND i.status <> 'reported')
         RETURNING storage_key)
       INSERT INTO public.file_deletions (shop_id, storage_key, source, queued_at)
       SELECT p_shop, storage_key, 'issue_photo', p_now FROM gone ON CONFLICT (storage_key) DO NOTHING;

  DELETE FROM public.issue_details WHERE shop_id = p_shop AND consultation_id = p_consultation AND status <> 'reported';

  UPDATE public.issue_photos SET message_id = NULL WHERE shop_id = p_shop AND message_id IN (
         SELECT m.id FROM public.messages m WHERE m.shop_id = p_shop AND m.consultation_id = p_consultation);

  DELETE FROM public.order_draft_extras WHERE shop_id = p_shop AND draft_id IN (
         SELECT d.id FROM public.order_drafts d WHERE d.shop_id = p_shop AND d.consultation_id = p_consultation
           AND NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.shop_id = p_shop AND o.draft_id = d.id));

  DELETE FROM public.order_drafts d WHERE d.shop_id = p_shop AND d.consultation_id = p_consultation
         AND NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.shop_id = p_shop AND o.draft_id = d.id);

  INSERT INTO public.masked_value_erasures (shop_id,id,consultation_id,erased_at)
         SELECT p_shop,mv.id,p_consultation,pg_catalog.statement_timestamp() FROM public.masked_values mv WHERE mv.shop_id=p_shop AND mv.consultation_id=p_consultation
         ON CONFLICT DO NOTHING;

  DELETE FROM public.masked_values WHERE shop_id = p_shop AND consultation_id = p_consultation;

  DELETE FROM public.notifications WHERE shop_id = p_shop AND consultation_id = p_consultation;

  DELETE FROM public.ai_tool_calls WHERE shop_id = p_shop AND consultation_id = p_consultation;

  DELETE FROM public.messages WHERE shop_id = p_shop AND consultation_id = p_consultation;

  UPDATE public.consultations SET status = 'deleted', deleted_at = p_now, turn_trace_id = NULL, turn_started_at = NULL
       WHERE shop_id = p_shop AND id = p_consultation;
  GET DIAGNOSTICS purged=ROW_COUNT;
  RETURN purged;
END $fn$;
COMMENT ON FUNCTION purge_closed_consultation(uuid,uuid,timestamptz) IS '닫힌 지30일·열린 건 없음·주문 보관을 같은 가게와 상담에서 확인하고 내용/삭제ID/파일 삭제 대기를 한 트랜잭션으로 처리';
REVOKE ALL ON FUNCTION purge_closed_consultation(uuid,uuid,timestamptz) FROM PUBLIC;

-- TASK-159: DB 시계의 가장 최근 서울 03:00을 기준으로 24시간이 지난 식별 정보만 지운다.
CREATE FUNCTION purge_expired_masked_value_erasures(p_limit integer)
RETURNS integer LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE slot timestamptz; removed integer;
BEGIN
  IF p_limit < 1 OR p_limit > 1000 THEN
    RAISE EXCEPTION 'invalid batch size' USING ERRCODE='22023';
  END IF;
  slot := (date_trunc('day', statement_timestamp() AT TIME ZONE 'Asia/Seoul') + interval '3 hours') AT TIME ZONE 'Asia/Seoul';
  IF slot > statement_timestamp() THEN slot := slot - interval '24 hours'; END IF;
  WITH expired AS (
    SELECT e.shop_id, e.id FROM public.masked_value_erasures e
     WHERE e.erased_at < slot - interval '24 hours'
     ORDER BY e.erased_at, e.shop_id, e.id LIMIT p_limit FOR UPDATE SKIP LOCKED
  )
  DELETE FROM public.masked_value_erasures e USING expired x
   WHERE e.shop_id=x.shop_id AND e.id=x.id;
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END $fn$;
REVOKE ALL ON FUNCTION purge_expired_masked_value_erasures(integer) FROM PUBLIC;

-- Supabase 기본 권한이 새 함수에 직접 부여한 실행 권한도 회수한다.
DO $roles$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon', 'authenticated', 'service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = role_name) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.purge_expired_masked_value_erasures(integer) FROM %I', role_name);
    END IF;
  END LOOP;
END $roles$;

-- TASK-156: 가게 소유를 확인한 장부 메타데이터 조회/연결 해제만 허용한다.
CREATE FUNCTION read_owner_ledger(p_shop uuid,p_owner uuid,p_link uuid)
RETURNS TABLE(id uuid,status text,spreadsheet_id text,sheet_name text,our_columns jsonb,
  linked_at timestamptz,unlinked_at timestamptz,revision text,failing_since timestamptz,unwritten_count integer)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT l.id,l.status,l.spreadsheet_id,l.sheet_name,
    jsonb_build_object('columns',COALESCE((
      SELECT jsonb_agg(jsonb_build_object('header',c.value->'header','column',c.value->'column') ORDER BY c.position)
      FROM jsonb_array_elements(CASE
        WHEN jsonb_typeof(l.our_columns)='array' THEN l.our_columns
        WHEN jsonb_typeof(l.our_columns->'columns')='array' THEN l.our_columns->'columns'
        ELSE '[]'::jsonb END) WITH ORDINALITY AS c(value,position)
    ),'[]'::jsonb),'movedRight',COALESCE(l.our_columns->'movedRight','false'::jsonb)),
    l.linked_at,l.unlinked_at,l.xmin::text,
    (SELECT min(w.first_failed_at) FROM public.ledger_writes w WHERE w.shop_id=p_shop AND w.status<>'written'),
    (SELECT least(count(*),100000)::int FROM public.ledger_writes wc WHERE wc.shop_id=p_shop AND wc.status<>'written')
  FROM public.ledger_links l WHERE l.shop_id=p_shop AND (p_link IS NULL OR l.id=p_link)
    AND EXISTS(SELECT 1 FROM public.shops s WHERE s.id=p_shop AND s.owner_id=p_owner)
  ORDER BY (l.status<>'unlinked') DESC,l.linked_at DESC,l.id DESC LIMIT 1
$fn$;
REVOKE ALL ON FUNCTION read_owner_ledger(uuid,uuid,uuid) FROM PUBLIC;

CREATE FUNCTION unlink_owner_ledger(p_shop uuid,p_owner uuid,p_now timestamptz)
RETURNS TABLE(outcome text,link_id uuid,kept_writes integer)
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE v_id uuid; v_status text;
BEGIN
  IF NOT pg_catalog.isfinite(p_now) THEN RAISE EXCEPTION 'invalid unlink time' USING ERRCODE='22008'; END IF;
  p_now := least(p_now,pg_catalog.statement_timestamp());
  PERFORM s.id FROM public.shops s WHERE s.id=p_shop AND s.owner_id=p_owner FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT l.id,l.status INTO v_id,v_status FROM public.ledger_links l WHERE l.shop_id=p_shop
    ORDER BY (l.status<>'unlinked') DESC,l.linked_at DESC,l.id DESC LIMIT 1 FOR UPDATE OF l;
  IF NOT FOUND THEN RETURN; END IF;
  IF v_status<>'unlinked' THEN
    UPDATE public.ledger_links l SET status='unlinked',unlinked_at=p_now WHERE l.shop_id=p_shop AND l.id=v_id;
  END IF;
  UPDATE public.ledger_writes w SET status='unlinked',next_attempt_at=NULL
    WHERE w.shop_id=p_shop AND w.status<>'written' AND (w.status<>'unlinked' OR w.next_attempt_at IS NOT NULL);
  RETURN QUERY SELECT CASE WHEN v_status='unlinked' THEN 'unchanged' ELSE 'done' END,v_id,least(count(*),100000)::int
    FROM public.ledger_writes w WHERE w.shop_id=p_shop AND w.status<>'written';
END
$fn$;
REVOKE ALL ON FUNCTION unlink_owner_ledger(uuid,uuid,timestamptz) FROM PUBLIC;

-- Vault에 비밀 행이 없으면 복구 뒤 재연결이 필요한 상태로 표시한다.
CREATE SCHEMA siljang_ledger_private;
REVOKE ALL ON SCHEMA siljang_ledger_private FROM PUBLIC;
CREATE FUNCTION siljang_ledger_private.ledger_vault_present(p_ref text,p_shop uuid,p_link uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE present boolean;
BEGIN
  IF pg_catalog.to_regclass('vault.secrets') IS NULL THEN RETURN false; END IF;
  EXECUTE 'SELECT EXISTS (SELECT 1 FROM vault.secrets WHERE id::text = $1 AND name = $2)' INTO present USING p_ref, 'siljang-ledger:'||p_shop::text||':'||p_link::text;
  RETURN present;
END
$fn$;
REVOKE ALL ON FUNCTION siljang_ledger_private.ledger_vault_present(text,uuid,uuid) FROM PUBLIC;

-- TASK-156: 가게 소유를 확인한 장부 메타데이터 조회/연결 해제만 허용한다.
CREATE OR REPLACE FUNCTION read_owner_ledger(p_shop uuid,p_owner uuid,p_link uuid)
RETURNS TABLE(id uuid,status text,spreadsheet_id text,sheet_name text,our_columns jsonb,
  linked_at timestamptz,unlinked_at timestamptz,revision text,failing_since timestamptz,unwritten_count integer)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT l.id,CASE WHEN l.status='linked' AND NOT siljang_ledger_private.ledger_vault_present(l.credential_ref,l.shop_id,l.id) THEN 'auth_lost' ELSE l.status END,l.spreadsheet_id,l.sheet_name,
    jsonb_build_object('columns',COALESCE((
      SELECT jsonb_agg(jsonb_build_object('header',c.value->'header','column',c.value->'column') ORDER BY c.position)
      FROM jsonb_array_elements(CASE
        WHEN jsonb_typeof(l.our_columns)='array' THEN l.our_columns
        WHEN jsonb_typeof(l.our_columns->'columns')='array' THEN l.our_columns->'columns'
        ELSE '[]'::jsonb END) WITH ORDINALITY AS c(value,position)
    ),'[]'::jsonb),'movedRight',COALESCE(l.our_columns->'movedRight','false'::jsonb)),
    l.linked_at,l.unlinked_at,l.xmin::text,
    (SELECT min(w.first_failed_at) FROM public.ledger_writes w WHERE w.shop_id=p_shop AND w.status<>'written'),
    (SELECT least(count(*),100000)::int FROM public.ledger_writes wc WHERE wc.shop_id=p_shop AND wc.status<>'written')
  FROM public.ledger_links l WHERE l.shop_id=p_shop AND (p_link IS NULL OR l.id=p_link)
    AND EXISTS(SELECT 1 FROM public.shops s WHERE s.id=p_shop AND s.owner_id=p_owner)
  ORDER BY (l.status<>'unlinked') DESC,l.linked_at DESC,l.id DESC LIMIT 1
$fn$;
REVOKE ALL ON FUNCTION read_owner_ledger(uuid,uuid,uuid) FROM PUBLIC;


-- 연결 해제와 이 연결의 Vault 암호문 삭제는 같은 트랜잭션에서 처리한다.
CREATE OR REPLACE FUNCTION unlink_owner_ledger(p_shop uuid,p_owner uuid,p_now timestamptz)
RETURNS TABLE(outcome text,link_id uuid,kept_writes integer)
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE v_id uuid; v_status text; v_ref text;
BEGIN
  IF NOT pg_catalog.isfinite(p_now) THEN RAISE EXCEPTION 'invalid unlink time' USING ERRCODE='22008'; END IF;
  p_now := least(p_now,pg_catalog.statement_timestamp());
  PERFORM s.id FROM public.shops s WHERE s.id=p_shop AND s.owner_id=p_owner FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT l.id,l.status,l.credential_ref INTO v_id,v_status,v_ref FROM public.ledger_links l WHERE l.shop_id=p_shop
    ORDER BY (l.status<>'unlinked') DESC,l.linked_at DESC,l.id DESC LIMIT 1 FOR UPDATE OF l;
  IF NOT FOUND THEN RETURN; END IF;
  IF v_status<>'unlinked' THEN
    IF pg_catalog.to_regclass('vault.secrets') IS NOT NULL THEN
      EXECUTE 'DELETE FROM vault.secrets WHERE id::text = $1 AND name = $2' USING v_ref, 'siljang-ledger:'||p_shop::text||':'||v_id::text;
    END IF;
    UPDATE public.ledger_links l SET status='unlinked',unlinked_at=p_now WHERE l.shop_id=p_shop AND l.id=v_id;
  END IF;
  UPDATE public.ledger_writes w SET status='unlinked',next_attempt_at=NULL
    WHERE w.shop_id=p_shop AND w.status<>'written' AND (w.status<>'unlinked' OR w.next_attempt_at IS NOT NULL);
  RETURN QUERY SELECT CASE WHEN v_status='unlinked' THEN 'unchanged' ELSE 'done' END,v_id,least(count(*),100000)::int
    FROM public.ledger_writes w WHERE w.shop_id=p_shop AND w.status<>'written';
END
$fn$;
REVOKE ALL ON FUNCTION unlink_owner_ledger(uuid,uuid,timestamptz) FROM PUBLIC;

-- 가게 소유와 연결을 잠근 뒤 앱이 만든 암호문만 Vault에 저장한다.
CREATE FUNCTION siljang_ledger_private.store_ledger_credential(p_shop uuid,p_owner uuid,p_link uuid,p_envelope text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE old_ref text; new_ref uuid;
BEGIN
  IF p_envelope IS NULL OR length(p_envelope) > 12000 OR p_envelope !~ '^v[1-9][0-9]{0,2}:[A-Za-z0-9_-]{39,}$' THEN
    RAISE EXCEPTION 'invalid ledger envelope' USING ERRCODE='22023';
  END IF;
  PERFORM s.id FROM public.shops s WHERE s.id=p_shop AND s.owner_id=p_owner FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT l.credential_ref INTO old_ref FROM public.ledger_links l
    WHERE l.shop_id=p_shop AND l.id=p_link AND l.status<>'unlinked' FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  EXECUTE 'DELETE FROM vault.secrets WHERE id::text=$1 AND name=$2' USING old_ref, 'siljang-ledger:'||p_shop::text||':'||p_link::text;
  EXECUTE 'SELECT vault.create_secret($1,$2)' INTO new_ref USING p_envelope, 'siljang-ledger:'||p_shop::text||':'||p_link::text;
  UPDATE public.ledger_links SET credential_ref=new_ref::text WHERE shop_id=p_shop AND id=p_link;
  RETURN true;
END
$fn$;
REVOKE ALL ON FUNCTION siljang_ledger_private.store_ledger_credential(uuid,uuid,uuid,text) FROM PUBLIC;

-- 생성과 교체는 가게 행으로 직렬화하며, 토큰 저장은 같은 트랜잭션에서 이어진다.
CREATE FUNCTION siljang_ledger_private.create_owner_ledger(p_shop uuid,p_owner uuid,p_link uuid,p_spreadsheet text,p_sheet text,p_columns jsonb,p_revision text,p_now timestamptz)
RETURNS TABLE(outcome text) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE old_id uuid; old_status text; old_ref text; old_revision text;
BEGIN
  IF p_link IS NULL OR p_spreadsheet IS NULL OR p_sheet IS NULL OR p_columns IS NULL OR p_now IS NULL OR NOT pg_catalog.isfinite(p_now) THEN
    RAISE EXCEPTION 'invalid ledger input' USING ERRCODE='22023';
  END IF;
  PERFORM s.id FROM public.shops s WHERE s.id=p_shop AND s.owner_id=p_owner FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT l.id,l.status,l.credential_ref,l.xmin::text INTO old_id,old_status,old_ref,old_revision
    FROM public.ledger_links l WHERE l.shop_id=p_shop
    ORDER BY (l.status<>'unlinked') DESC,l.linked_at DESC,l.id DESC LIMIT 1 FOR UPDATE;
  IF (old_id IS NULL AND p_revision IS NOT NULL) OR (old_id IS NOT NULL AND p_revision IS DISTINCT FROM old_revision) THEN
    RETURN QUERY SELECT 'conflict'::text; RETURN;
  END IF;
  IF old_id IS NOT NULL AND old_status<>'unlinked' THEN
    UPDATE public.ledger_links SET status='unlinked', unlinked_at=least(p_now,pg_catalog.statement_timestamp()) WHERE shop_id=p_shop AND id=old_id;
    IF pg_catalog.to_regclass('vault.secrets') IS NOT NULL THEN
      EXECUTE 'DELETE FROM vault.secrets WHERE id::text=$1 AND name=$2' USING old_ref, 'siljang-ledger:'||p_shop::text||':'||p_link::text;
    END IF;
  END IF;
  INSERT INTO public.ledger_links(id,shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref,linked_at)
    VALUES(p_link,p_shop,p_spreadsheet,p_sheet,p_columns,pg_catalog.gen_random_uuid()::text,least(p_now,pg_catalog.statement_timestamp()));
  UPDATE public.ledger_writes SET status='pending',next_attempt_at=pg_catalog.statement_timestamp()
    WHERE shop_id=p_shop AND status='unlinked';
  RETURN QUERY SELECT CASE WHEN old_id IS NULL THEN 'created' ELSE 'relinked' END;
END
$fn$;
REVOKE ALL ON FUNCTION siljang_ledger_private.create_owner_ledger(uuid,uuid,uuid,text,text,jsonb,text,timestamptz) FROM PUBLIC;

-- 외부 시트를 바꾸기 전에 가게를 잠그고 화면 버전을 검사한다.
CREATE FUNCTION siljang_ledger_private.lock_owner_ledger(p_shop uuid,p_owner uuid,p_revision text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE old_id uuid; old_revision text;
BEGIN
  PERFORM s.id FROM public.shops s WHERE s.id=p_shop AND s.owner_id=p_owner FOR UPDATE;
  IF NOT FOUND THEN RETURN 'missing'; END IF;
  SELECT l.id,l.xmin::text INTO old_id,old_revision FROM public.ledger_links l WHERE l.shop_id=p_shop
    ORDER BY (l.status<>'unlinked') DESC,l.linked_at DESC,l.id DESC LIMIT 1 FOR UPDATE;
  IF (old_id IS NULL AND p_revision IS NOT NULL) OR (old_id IS NOT NULL AND p_revision IS DISTINCT FROM old_revision) THEN
    RETURN 'conflict';
  END IF;
  RETURN 'ok';
END
$fn$;
REVOKE ALL ON FUNCTION siljang_ledger_private.lock_owner_ledger(uuid,uuid,text) FROM PUBLIC;

-- 토큰 교환이나 외부 시트 쓰기 전에 Vault 설치와 이행 역할의 권한을 검사한다.
CREATE FUNCTION siljang_ledger_private.ledger_vault_ready() RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT CASE WHEN pg_catalog.to_regclass('vault.secrets') IS NULL THEN false ELSE
    pg_catalog.has_schema_privilege('vault', 'USAGE')
    AND pg_catalog.has_table_privilege(pg_catalog.to_regclass('vault.secrets'), 'SELECT')
    AND pg_catalog.has_table_privilege(pg_catalog.to_regclass('vault.secrets'), 'DELETE') AND EXISTS (
      SELECT 1 FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
      WHERE n.nspname='vault' AND p.proname='create_secret' AND p.pronargs>=2
        AND p.pronargs-p.pronargdefaults<=1 AND p.proargtypes[0]='text'::pg_catalog.regtype
        AND p.proargtypes[1]='text'::pg_catalog.regtype
        AND pg_catalog.has_function_privilege(p.oid,'EXECUTE')
    ) END
$fn$;
REVOKE ALL ON FUNCTION siljang_ledger_private.ledger_vault_ready() FROM PUBLIC;

-- Supabase 기본 역할에 의도치 않은 기본 권한이 있어도 전용 함수에 접근하지 못하게 한다.
DO $revoke$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=role_name) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON ALL FUNCTIONS IN SCHEMA siljang_ledger_private FROM %I', role_name);
      EXECUTE pg_catalog.format('REVOKE ALL ON SCHEMA siljang_ledger_private FROM %I', role_name);
    END IF;
  END LOOP;
END
$revoke$;

-- 구글 인가 코드는 교환 시도 전에 HMAC 지문만 24시간 보관해 재교환을 막는다.
CREATE FUNCTION siljang_ledger_private.consume_owner_ledger_code(p_shop uuid,p_owner uuid,p_hash text)
RETURNS boolean LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE inserted boolean;
BEGIN
  IF p_hash !~ '^[0-9a-f]{64}$' THEN RAISE EXCEPTION 'invalid code fingerprint' USING ERRCODE='22023'; END IF;
  IF NOT EXISTS (SELECT 1 FROM public.shops s WHERE s.id=p_shop AND s.owner_id=p_owner) THEN RETURN false; END IF;
  INSERT INTO public.request_keys(actor_kind,actor_id,request_key,command,request_hash,state,done_at,response_status,response_code)
  VALUES ('owner',p_owner,'lc-' || left(p_hash,61),'LEDGER-OAUTH-CODE',p_hash,'done',clock_timestamp(),422,'google_authorization_failed')
  ON CONFLICT DO NOTHING RETURNING true INTO inserted;
  RETURN COALESCE(inserted,false);
END
$fn$;
REVOKE ALL ON FUNCTION siljang_ledger_private.consume_owner_ledger_code(uuid,uuid,text) FROM PUBLIC;
DO $revoke$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=role_name) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION siljang_ledger_private.consume_owner_ledger_code(uuid,uuid,text) FROM %I',role_name);
    END IF;
  END LOOP;
END
$revoke$;

-- 임대한 장부 쓰기에만 Vault의 앱 암호문을 반환한다. 평문 토큰은 DB에 없다.
CREATE FUNCTION siljang_ledger_private.read_leased_ledger_credential(p_shop uuid, p_link uuid, p_write uuid, p_lease timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $fn$
DECLARE v_ref text; v_envelope text;
BEGIN
  IF p_shop IS NULL OR p_link IS NULL OR p_write IS NULL OR p_lease IS NULL OR NOT pg_catalog.isfinite(p_lease) OR p_lease <= pg_catalog.statement_timestamp() THEN RETURN NULL; END IF;
  SELECT l.credential_ref INTO v_ref FROM public.ledger_links l
    JOIN public.ledger_writes w ON w.shop_id=l.shop_id
    WHERE l.shop_id=p_shop AND l.id=p_link AND l.status IN ('linked','auth_lost')
      AND EXISTS (SELECT 1 FROM public.shops s WHERE s.id=p_shop AND s.ledger_write_enabled)
      AND l.write_lease_id=p_write AND l.write_lease_until=p_lease
      AND w.id=p_write AND ((w.status IN ('pending','retrying','alerted') AND w.next_attempt_at=p_lease) OR (w.status='written' AND w.audit_due_at=p_lease));
  IF NOT FOUND OR pg_catalog.to_regclass('vault.decrypted_secrets') IS NULL THEN RETURN NULL; END IF;
  EXECUTE 'SELECT decrypted_secret FROM vault.decrypted_secrets WHERE id::text=$1 AND name=$2'
    INTO v_envelope USING v_ref, 'siljang-ledger:'||p_shop::text||':'||p_link::text;
  IF v_envelope !~ '^v[1-9][0-9]{0,2}:[A-Za-z0-9_-]{39,}$' OR length(v_envelope)>12000 THEN RETURN NULL; END IF;
  RETURN v_envelope;
END
$fn$;
REVOKE ALL ON FUNCTION siljang_ledger_private.read_leased_ledger_credential(uuid,uuid,uuid,timestamptz) FROM PUBLIC;
DO $block$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=role_name) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION siljang_ledger_private.read_leased_ledger_credential(uuid,uuid,uuid,timestamptz) FROM %I',role_name);
    END IF;
  END LOOP;
END
$block$;

-- 가게 설정 쓰기 권한이 넓어져도 장부 쓰기 스위치는 관리자만 바꾼다.
CREATE FUNCTION public.guard_ledger_write_switch() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog AS $switch$
BEGIN
  IF ((TG_OP='INSERT' AND NEW.ledger_write_enabled) OR (TG_OP='UPDATE' AND NEW.ledger_write_enabled IS DISTINCT FROM OLD.ledger_write_enabled))
     AND current_user <> 'postgres' AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname=current_user AND r.rolsuper) THEN
    RAISE EXCEPTION 'ledger write switch requires database administrator' USING ERRCODE='42501';
  END IF;
  RETURN NEW;
END
$switch$;
REVOKE ALL ON FUNCTION public.guard_ledger_write_switch() FROM PUBLIC;
CREATE TRIGGER shops_guard_ledger_write_switch BEFORE INSERT OR UPDATE OF ledger_write_enabled ON public.shops
  FOR EACH ROW EXECUTE FUNCTION public.guard_ledger_write_switch();

-- 구글 계정 식별자를 저장하지 않고도 사용자별 한도를 넘지 않게 모든 가게에 보수적인 공통 상한을 둔다.
CREATE TABLE siljang_ledger_private.ledger_call_slots (started_at timestamptz NOT NULL);
REVOKE ALL ON TABLE siljang_ledger_private.ledger_call_slots FROM PUBLIC;

-- 전송 중 연결 해제·교체가 완료되지 않도록 호출이 끝날 때까지 연결 행을 잠근다.
CREATE FUNCTION siljang_ledger_private.guard_ledger_write(p_shop uuid,p_link uuid,p_write uuid,p_lease timestamptz,p_file text,p_tab text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='3s' AS $fn$
BEGIN
  PERFORM 1 FROM public.shops s WHERE s.id=p_shop AND s.ledger_write_enabled FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_lease IS NULL OR p_lease<=pg_catalog.statement_timestamp() THEN RETURN false; END IF;
  -- 개인정보 삭제와 전송은 주문 잠금으로 직렬화한다. 삭제가 먼저 끝났으면 전송하지 않는다.
  PERFORM o.id FROM public.ledger_writes w JOIN public.ledger_rows r ON r.shop_id=w.shop_id AND r.id=w.ledger_row_id
    JOIN public.orders o ON o.shop_id=r.shop_id AND o.id=r.order_id
    WHERE w.shop_id=p_shop AND w.id=p_write AND o.personal_data_purged_at IS NULL FOR SHARE OF o;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.id=p_link AND l.spreadsheet_id=p_file AND l.sheet_name=p_tab
    AND l.status IN ('linked','auth_lost') AND l.write_lease_id=p_write AND l.write_lease_until=p_lease FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  RETURN EXISTS (SELECT 1 FROM public.ledger_writes w WHERE w.shop_id=p_shop AND w.id=p_write
    AND ((w.status IN ('pending','retrying','alerted') AND w.next_attempt_at=p_lease) OR (w.status='written' AND w.audit_due_at=p_lease)));
END
$fn$;
REVOKE ALL ON FUNCTION siljang_ledger_private.guard_ledger_write(uuid,uuid,uuid,timestamptz,text,text) FROM PUBLIC;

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

-- 쓰기 전 비교 기준은 주문 ID와 HMAC만 별도 트랜잭션에 저장한다.
CREATE FUNCTION siljang_ledger_private.save_ledger_checkpoint(p_shop uuid,p_write uuid,p_lease timestamptz,p_link uuid,p_checkpoint jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='3s' AS $fn$
DECLARE saved uuid; r jsonb;
BEGIN
  PERFORM 1 FROM public.shops s WHERE s.id=p_shop AND s.ledger_write_enabled FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_checkpoint IS NULL OR pg_catalog.jsonb_typeof(p_checkpoint)<>'object' OR pg_catalog.octet_length(p_checkpoint::text)>1500000 THEN RETURN false; END IF;
  IF p_checkpoint-ARRAY['scope','keyVersion','sentDigest','rows','unidentifiedRows','conflicted','affectedOrderIds'] <> '{}'::jsonb
     OR coalesce(p_checkpoint->>'keyVersion','') !~ '^[A-Za-z0-9_-]{43}$' OR coalesce(p_checkpoint->>'scope','') !~ '^[A-Za-z0-9_-]{43}$' OR coalesce(p_checkpoint->>'sentDigest','') !~ '^[A-Za-z0-9_-]{43}$'
     OR pg_catalog.jsonb_typeof(p_checkpoint->'unidentifiedRows') IS DISTINCT FROM 'boolean'
     OR pg_catalog.jsonb_typeof(p_checkpoint->'conflicted') IS DISTINCT FROM 'boolean'
     OR pg_catalog.jsonb_typeof(p_checkpoint->'rows') IS DISTINCT FROM 'array'
     OR pg_catalog.jsonb_typeof(p_checkpoint->'affectedOrderIds') IS DISTINCT FROM 'array' THEN RETURN false; END IF;
  IF pg_catalog.jsonb_array_length(p_checkpoint->'rows')>5000 OR pg_catalog.jsonb_array_length(p_checkpoint->'affectedOrderIds')>5000 THEN RETURN false; END IF;
  FOR r IN SELECT value FROM pg_catalog.jsonb_array_elements(p_checkpoint->'rows') LOOP
    IF pg_catalog.jsonb_typeof(r)<>'object' OR r-ARRAY['key','digest','orderId'] <> '{}'::jsonb
       OR coalesce(r->>'key','') !~ '^[A-Za-z0-9_-]{43}$' OR coalesce(r->>'digest','') !~ '^[A-Za-z0-9_-]{43}$'
       OR coalesce(r->>'orderId','') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' THEN RETURN false; END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.jsonb_array_elements_text(p_checkpoint->'affectedOrderIds') x WHERE x.value !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$') THEN RETURN false; END IF;
  -- 삭제와 기준 저장을 주문 행으로 직렬화하고, 이미 삭제된 주문의 HMAC은 저장하지 않는다.
  PERFORM o.id FROM public.orders o WHERE o.shop_id=p_shop AND (o.id::text IN
    (SELECT x.value->>'orderId' FROM pg_catalog.jsonb_array_elements(p_checkpoint->'rows') x) OR o.id::text IN
    (SELECT x.value FROM pg_catalog.jsonb_array_elements_text(p_checkpoint->'affectedOrderIds') x) OR o.id IN
    (SELECT r.order_id FROM public.ledger_rows r JOIN public.ledger_writes w ON w.shop_id=r.shop_id AND w.ledger_row_id=r.id WHERE w.shop_id=p_shop AND w.id=p_write)) FOR SHARE;
  p_checkpoint:=pg_catalog.jsonb_set(p_checkpoint,'{affectedOrderIds}',coalesce((SELECT pg_catalog.jsonb_agg(x.value) FROM pg_catalog.jsonb_array_elements(p_checkpoint->'affectedOrderIds') x WHERE NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id::text=x.value#>>'{}' AND o.personal_data_purged_at IS NOT NULL)),'[]'::jsonb));
  p_checkpoint:=pg_catalog.jsonb_set(p_checkpoint,'{rows}',coalesce((
    SELECT pg_catalog.jsonb_agg(x.value) FROM pg_catalog.jsonb_array_elements(p_checkpoint->'rows') x
    WHERE NOT EXISTS (SELECT 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id::text=x.value->>'orderId' AND o.personal_data_purged_at IS NOT NULL)
  ),'[]'::jsonb));
  UPDATE public.ledger_writes w SET checkpoint_hashes=p_checkpoint
   WHERE w.shop_id=p_shop AND w.id=p_write AND w.next_attempt_at=p_lease AND w.status IN ('pending','retrying','alerted') AND w.write_in_flight
     AND EXISTS (SELECT 1 FROM public.ledger_rows r JOIN public.orders o ON o.shop_id=r.shop_id AND o.id=r.order_id WHERE r.shop_id=p_shop AND r.id=w.ledger_row_id AND o.personal_data_purged_at IS NULL)
     AND EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.id=p_link AND l.status IN ('linked','auth_lost')
       AND l.write_lease_id=p_write AND l.write_lease_until=p_lease AND l.write_lease_until>pg_catalog.statement_timestamp())
   RETURNING w.id INTO saved;
  RETURN saved IS NOT NULL;
END
$fn$;
REVOKE ALL ON FUNCTION siljang_ledger_private.save_ledger_checkpoint(uuid,uuid,timestamptz,uuid,jsonb) FROM PUBLIC;

-- 사후 비교에서 삭제된 주문은 저장 기준과 똑같이 제외한다. 주문 ID만 돌려준다.
CREATE FUNCTION siljang_ledger_private.ledger_purged_orders(p_shop uuid,p_link uuid,p_write uuid,p_lease timestamptz,p_ids uuid[])
RETURNS SETOF uuid LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT o.id FROM public.orders o WHERE o.shop_id=p_shop AND o.id=ANY(p_ids) AND o.personal_data_purged_at IS NOT NULL
    AND pg_catalog.cardinality(p_ids)<=10000 AND EXISTS (SELECT 1 FROM public.ledger_links l JOIN public.ledger_writes w ON w.shop_id=l.shop_id
      WHERE l.shop_id=p_shop AND l.id=p_link AND l.status IN ('linked','auth_lost') AND l.write_lease_id=p_write
        AND l.write_lease_until=p_lease AND p_lease>pg_catalog.statement_timestamp() AND w.id=p_write AND w.next_attempt_at=p_lease
        AND w.status IN ('pending','retrying','alerted'))
$fn$;
REVOKE ALL ON FUNCTION siljang_ledger_private.ledger_purged_orders(uuid,uuid,uuid,timestamptz,uuid[]) FROM PUBLIC;

-- 사장님과 열린 주문별 할 일을 확인하고, 주문·연결 잠금 아래 앱 암호문만 반환한다.
CREATE FUNCTION siljang_ledger_private.prepare_ledger_confirmation(p_shop uuid,p_owner uuid,p_task uuid)
RETURNS TABLE(link_id uuid,spreadsheet_id text,sheet_name text,envelope text,order_id uuid,order_no text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog SET lock_timeout='3s' AS $fn$
DECLARE v_order uuid; v_number text; v_link public.ledger_links%ROWTYPE; v_envelope text;
BEGIN
  PERFORM 1 FROM public.shops s WHERE s.id=p_shop AND s.ledger_write_enabled FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT o.id,o.order_no INTO v_order,v_number FROM public.owner_tasks t
    JOIN public.orders o ON o.shop_id=t.shop_id AND o.id=t.order_id
    JOIN public.shops s ON s.id=t.shop_id AND s.owner_id=p_owner
    WHERE t.shop_id=p_shop AND t.id=p_task AND t.closed_at IS NULL AND o.personal_data_purged_at IS NULL
      AND t.event_key IN ('task:ledger_conflict:'||o.id::text,'task:ledger_duplicate:'||o.id::text) FOR SHARE OF o;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT l.* INTO v_link FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status='linked' FOR UPDATE;
  IF NOT FOUND OR v_link.write_lease_until>pg_catalog.statement_timestamp() THEN RETURN; END IF;
  PERFORM 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.id=p_task AND t.order_id=v_order AND t.closed_at IS NULL FOR UPDATE;
  IF NOT FOUND OR pg_catalog.to_regclass('vault.decrypted_secrets') IS NULL THEN RETURN; END IF;
  EXECUTE 'SELECT decrypted_secret FROM vault.decrypted_secrets WHERE id::text=$1 AND name=$2'
    INTO v_envelope USING v_link.credential_ref,'siljang-ledger:'||p_shop::text||':'||v_link.id::text;
  IF v_envelope !~ '^v[1-9][0-9]{0,2}:[A-Za-z0-9_-]{39,}$' OR length(v_envelope)>12000 THEN RETURN; END IF;
  RETURN QUERY SELECT v_link.id,v_link.spreadsheet_id,v_link.sheet_name,v_envelope,v_order,v_number;
END
$fn$;
REVOKE ALL ON FUNCTION siljang_ledger_private.prepare_ledger_confirmation(uuid,uuid,uuid) FROM PUBLIC;

-- 서버가 같은 트랜잭션에서 읽은 행의 서명만 저장하고 해당 주문만 재개한다.
CREATE FUNCTION siljang_ledger_private.confirm_ledger_order(p_shop uuid,p_owner uuid,p_task uuid,p_link uuid,p_target text,p_event text,p_hash text,p_key_version text)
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
REVOKE ALL ON FUNCTION siljang_ledger_private.confirm_ledger_order(uuid,uuid,uuid,uuid,text,text,text,text) FROM PUBLIC;

CREATE FUNCTION siljang_ledger_private.claim_ledger_write(p_shop uuid,p_write uuid,p_lease timestamptz)
RETURNS TABLE(link_id uuid,spreadsheet_id text,sheet_name text,row_values jsonb,uncertain boolean,auditing boolean,order_id uuid,expected_hash text,expected_hashes jsonb,checkpoint_hashes jsonb,sheet_key_version text,confirmed_target_key text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE v_link public.ledger_links%ROWTYPE; v_order uuid; v_values jsonb; v_uncertain boolean; v_audit boolean; v_in_flight boolean; v_hash text; v_hashes jsonb; v_checkpoint jsonb; v_key_version text; v_confirmed text;
BEGIN
  PERFORM 1 FROM public.shops s WHERE s.id=p_shop AND s.ledger_write_enabled FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  IF p_lease IS NULL OR p_lease<=pg_catalog.statement_timestamp() OR p_lease>pg_catalog.statement_timestamp()+interval '5 minutes' THEN RETURN; END IF;
  SELECT w.ledger_row_id,w.write_uncertain,(w.status='written'),w.write_in_flight,w.checkpoint_hashes INTO v_order,v_uncertain,v_audit,v_in_flight,v_checkpoint FROM public.ledger_writes w
    WHERE w.shop_id=p_shop AND w.id=p_write AND ((w.status IN ('pending','retrying','alerted') AND w.next_attempt_at<=pg_catalog.statement_timestamp()) OR (w.status='written' AND w.audit_due_at<=pg_catalog.statement_timestamp())) FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  IF NOT v_audit AND v_in_flight THEN
    UPDATE public.ledger_writes SET write_in_flight=false,write_uncertain=true,first_failed_at=coalesce(first_failed_at,pg_catalog.statement_timestamp()),next_attempt_at=pg_catalog.statement_timestamp()+interval '5 minutes' WHERE shop_id=p_shop AND id=p_write;
    RETURN;
  END IF;
  IF NOT v_audit AND EXISTS (SELECT 1 FROM public.ledger_rows r JOIN public.owner_tasks t ON t.shop_id=r.shop_id AND t.order_id=r.order_id
      WHERE r.shop_id=p_shop AND r.id=v_order AND t.event_key IN ('task:ledger_conflict:'||r.order_id::text,'task:ledger_duplicate:'||r.order_id::text) AND t.closed_at IS NULL) THEN
    UPDATE public.ledger_writes SET status='unlinked',next_attempt_at=NULL,last_error_kind='conflict' WHERE shop_id=p_shop AND id=p_write;
    RETURN;
  END IF;
  IF NOT v_audit AND EXISTS (SELECT 1 FROM public.ledger_writes prior JOIN public.ledger_writes current ON current.shop_id=prior.shop_id AND current.ledger_row_id=prior.ledger_row_id
      WHERE current.shop_id=p_shop AND current.id=p_write AND prior.status<>'written'
        AND (prior.created_at,prior.id)<(current.created_at,current.id)) THEN
    UPDATE public.ledger_writes SET next_attempt_at=pg_catalog.statement_timestamp()+interval '1 minute' WHERE shop_id=p_shop AND id=p_write;
    RETURN;
  END IF;
  SELECT l.* INTO v_link FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status IN ('linked','auth_lost') FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN
    IF NOT EXISTS(SELECT 1 FROM public.ledger_links WHERE shop_id=p_shop AND status IN ('linked','auth_lost')) THEN
      IF v_audit THEN UPDATE public.ledger_writes SET audit_due_at=NULL,audit_deadline=NULL,write_uncertain=false WHERE shop_id=p_shop AND id=p_write;
      ELSE UPDATE public.ledger_writes SET status='unlinked',next_attempt_at=NULL WHERE shop_id=p_shop AND id=p_write; END IF;
    END IF;
    RETURN;
  END IF;
  IF v_link.write_lease_until IS NOT NULL AND v_link.write_lease_until>pg_catalog.statement_timestamp() THEN RETURN; END IF;
  -- 같은 가게의 불확실하거나 결과 기록 전인 다른 쓰기를 먼저 확인한다.
  IF EXISTS (SELECT 1 FROM public.ledger_writes other WHERE other.shop_id=p_shop AND other.id<>p_write
    AND other.status IN ('pending','retrying','alerted') AND (other.write_uncertain OR other.write_in_flight)) THEN
    IF v_audit THEN UPDATE public.ledger_writes SET audit_due_at=pg_catalog.statement_timestamp()+interval '1 minute' WHERE shop_id=p_shop AND id=p_write;
    ELSE UPDATE public.ledger_writes SET next_attempt_at=pg_catalog.statement_timestamp()+interval '1 minute' WHERE shop_id=p_shop AND id=p_write; END IF;
    RETURN;
  END IF;
  SELECT r.order_id,r.sheet_hash,r.sheet_hashes,r.sheet_key_version,r.confirmed_target_key INTO v_order,v_hash,v_hashes,v_key_version,v_confirmed FROM public.ledger_rows r WHERE r.shop_id=p_shop AND r.id=v_order;
  SELECT pg_catalog.jsonb_build_array(o.order_no,coalesce(d.customer_name,''),coalesce(d.customer_phone,''),
      pg_catalog.to_char(o.pickup_at AT TIME ZONE s.time_zone,'YYYY-MM-DD HH24:MI'),
      pg_catalog.concat_ws(' · ',sz.name,fl.name,de.name,ds.name,d.design_notes),coalesce(d.lettering,''),o.amount,
      CASE WHEN EXISTS(SELECT 1 FROM public.payments p WHERE p.shop_id=p_shop AND p.order_id=o.id AND p.voided_at IS NULL) THEN '확인됨' ELSE '미확인' END,
      CASE o.status WHEN 'requested' THEN '요청됨' WHEN 'awaiting_payment' THEN '결제 기다림' WHEN 'payment_overdue' THEN '결제 기한 지남' WHEN 'confirmed' THEN '확정됨' WHEN 'received' THEN '인도됨' WHEN 'no_pickup' THEN '미수령' WHEN 'rejected' THEN '거절됨' WHEN 'cancelled' THEN '취소됨' END,
      coalesce((SELECT sum(f.amount) FROM public.refunds f WHERE f.shop_id=p_shop AND f.order_id=o.id),0),
      coalesce(pg_catalog.to_char(pr.handed_over_at AT TIME ZONE s.time_zone,'YYYY-MM-DD HH24:MI'),''),
      coalesce((SELECT pg_catalog.to_char(m.pickup_at AT TIME ZONE s.time_zone,'YYYY-MM-DD HH24:MI')||' · '||CASE m.status WHEN 'confirmed' THEN '확정됨' WHEN 'received' THEN '인도됨' WHEN 'no_pickup' THEN '미수령' WHEN 'cancelled' THEN '취소됨' ELSE m.status END FROM public.orders m WHERE m.shop_id=p_shop AND m.remake_of_order_id=o.id ORDER BY m.requested_at DESC,m.id DESC LIMIT 1),'')) INTO v_values
    FROM public.orders o JOIN public.shops s ON s.id=o.shop_id
    JOIN public.order_details d ON d.shop_id=o.shop_id AND d.order_id=o.id AND d.version=o.version
    LEFT JOIN public.price_options sz ON sz.id=d.size_option_id AND sz.shop_id=o.shop_id
    LEFT JOIN public.price_options fl ON fl.id=d.flavor_option_id AND fl.shop_id=o.shop_id
    LEFT JOIN public.price_options de ON de.id=d.design_option_id AND de.shop_id=o.shop_id
    LEFT JOIN public.designs ds ON ds.id=d.design_id AND ds.shop_id=o.shop_id
    LEFT JOIN public.productions pr ON pr.order_id=o.id AND pr.shop_id=o.shop_id
    WHERE o.shop_id=p_shop AND o.id=v_order AND o.remake_of_order_id IS NULL AND o.personal_data_purged_at IS NULL;
  IF v_values IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id=v_order AND o.personal_data_purged_at IS NOT NULL) THEN
      IF v_audit THEN UPDATE public.ledger_writes SET audit_due_at=NULL,audit_deadline=NULL,write_uncertain=false,checkpoint_hashes=NULL WHERE shop_id=p_shop AND id=p_write;
      ELSE UPDATE public.ledger_writes SET status='unlinked',next_attempt_at=NULL,write_uncertain=false,write_in_flight=false,checkpoint_hashes=NULL,resume_needs_audit=false WHERE shop_id=p_shop AND id=p_write; END IF;
    END IF;
    RETURN;
  END IF;
  PERFORM pg_catalog.pg_advisory_xact_lock(157,1);
  DELETE FROM siljang_ledger_private.ledger_call_slots WHERE started_at<=pg_catalog.statement_timestamp()-interval '60 seconds';
  IF (SELECT count(*) FROM siljang_ledger_private.ledger_call_slots)>=5 THEN
    -- 원래 예정 시각을 보존해야 뒤 배치의 더 새 작업에 계속 추월당하지 않는다.
    RETURN;
  END IF;
  INSERT INTO siljang_ledger_private.ledger_call_slots(started_at) VALUES(pg_catalog.statement_timestamp());
  UPDATE public.ledger_links SET write_lease_id=p_write,write_lease_until=p_lease WHERE shop_id=p_shop AND id=v_link.id;
  IF v_audit THEN UPDATE public.ledger_writes SET audit_due_at=p_lease WHERE shop_id=p_shop AND id=p_write;
  ELSE UPDATE public.ledger_writes SET first_failed_at=CASE WHEN attempts>0 THEN coalesce(first_failed_at,next_attempt_at) ELSE first_failed_at END,
    attempts=least(attempts+1,32767),next_attempt_at=p_lease,write_in_flight=true WHERE shop_id=p_shop AND id=p_write; END IF;
  RETURN QUERY SELECT v_link.id,v_link.spreadsheet_id,v_link.sheet_name,v_values,v_uncertain,v_audit,v_order,v_hash,v_hashes,v_checkpoint,v_key_version,v_confirmed;
END
$fn$;
REVOKE ALL ON FUNCTION siljang_ledger_private.claim_ledger_write(uuid,uuid,timestamptz) FROM PUBLIC;

CREATE FUNCTION siljang_ledger_private.finish_ledger_write(p_shop uuid,p_write uuid,p_lease timestamptz,p_result text,p_now timestamptz,p_columns jsonb)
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
REVOKE ALL ON FUNCTION siljang_ledger_private.finish_ledger_write(uuid,uuid,timestamptz,text,timestamptz,jsonb) FROM PUBLIC;
CREATE FUNCTION siljang_ledger_private.count_unwritten_orders(p_shop uuid) RETURNS integer
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT least(count(DISTINCT ledger_row_id),100000)::integer FROM public.ledger_writes WHERE shop_id=p_shop AND status<>'written'
$fn$;
REVOKE ALL ON FUNCTION siljang_ledger_private.count_unwritten_orders(uuid) FROM PUBLIC;
DO $block$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=role_name) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON TABLE siljang_ledger_private.ledger_call_slots FROM %I',role_name);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION siljang_ledger_private.save_ledger_checkpoint(uuid,uuid,timestamptz,uuid,jsonb) FROM %I',role_name);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION siljang_ledger_private.prepare_ledger_confirmation(uuid,uuid,uuid) FROM %I',role_name);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION siljang_ledger_private.confirm_ledger_order(uuid,uuid,uuid,uuid,text,text,text,text) FROM %I',role_name);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION siljang_ledger_private.ledger_purged_orders(uuid,uuid,uuid,timestamptz,uuid[]) FROM %I',role_name);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION siljang_ledger_private.claim_ledger_write(uuid,uuid,timestamptz) FROM %I',role_name);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION siljang_ledger_private.guard_ledger_write(uuid,uuid,uuid,timestamptz,text,text) FROM %I',role_name);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION siljang_ledger_private.finish_ledger_write(uuid,uuid,timestamptz,text,timestamptz,jsonb) FROM %I',role_name);
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION siljang_ledger_private.count_unwritten_orders(uuid) FROM %I',role_name);
    END IF;
  END LOOP;
END
$block$;

-- 생성과 교체는 가게 행으로 직렬화하며, 토큰 저장은 같은 트랜잭션에서 이어진다.
CREATE OR REPLACE FUNCTION siljang_ledger_private.create_owner_ledger(p_shop uuid,p_owner uuid,p_link uuid,p_spreadsheet text,p_sheet text,p_columns jsonb,p_revision text,p_now timestamptz)
RETURNS TABLE(outcome text) LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE old_id uuid; old_status text; old_ref text; old_revision text; old_lease timestamptz; old_file text; old_sheet text;
BEGIN
  IF p_link IS NULL OR p_spreadsheet IS NULL OR p_sheet IS NULL OR p_columns IS NULL OR p_now IS NULL OR NOT pg_catalog.isfinite(p_now) THEN
    RAISE EXCEPTION 'invalid ledger input' USING ERRCODE='22023';
  END IF;
  PERFORM s.id FROM public.shops s WHERE s.id=p_shop AND s.owner_id=p_owner FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  SELECT l.id,l.status,l.credential_ref,l.id::text||CASE WHEN l.status='unlinked' THEN '.u' ELSE '.l' END,l.write_lease_until,l.spreadsheet_id,l.sheet_name INTO old_id,old_status,old_ref,old_revision,old_lease,old_file,old_sheet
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
  IF old_id IS NOT NULL AND (old_file IS DISTINCT FROM p_spreadsheet OR old_sheet IS DISTINCT FROM p_sheet) THEN
    UPDATE public.ledger_writes SET checkpoint_hashes=NULL,write_uncertain=false,write_in_flight=false WHERE shop_id=p_shop AND status<>'written' AND checkpoint_hashes IS NOT NULL;
    UPDATE public.ledger_writes SET audit_due_at=NULL,audit_deadline=NULL,write_uncertain=false WHERE shop_id=p_shop AND status='written' AND audit_due_at IS NOT NULL;
    UPDATE public.ledger_writes w SET status='written',written_at=coalesce((SELECT r.last_written_at FROM public.ledger_rows r WHERE r.shop_id=p_shop AND r.id=w.ledger_row_id),pg_catalog.statement_timestamp()),next_attempt_at=NULL,write_uncertain=false,write_in_flight=false,audit_due_at=NULL,audit_deadline=NULL,audit_repair_link_id=NULL WHERE w.shop_id=p_shop AND w.status<>'written' AND EXISTS (SELECT 1 FROM public.ledger_links origin WHERE origin.shop_id=w.shop_id AND origin.id=w.audit_repair_link_id AND (origin.spreadsheet_id IS DISTINCT FROM p_spreadsheet OR origin.sheet_name IS DISTINCT FROM p_sheet));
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
REVOKE ALL ON FUNCTION siljang_ledger_private.create_owner_ledger(uuid,uuid,uuid,text,text,jsonb,text,timestamptz) FROM PUBLIC;

-- 예약 임대와 무관하게 연결 ID·해제 여부로 설정 버전을 판정한다.
CREATE OR REPLACE FUNCTION read_owner_ledger(p_shop uuid,p_owner uuid,p_link uuid)
RETURNS TABLE(id uuid,status text,spreadsheet_id text,sheet_name text,our_columns jsonb,
  linked_at timestamptz,unlinked_at timestamptz,revision text,failing_since timestamptz,unwritten_count integer)
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT l.id,CASE WHEN l.status='linked' AND NOT siljang_ledger_private.ledger_vault_present(l.credential_ref,l.shop_id,l.id) THEN 'auth_lost' ELSE l.status END,l.spreadsheet_id,l.sheet_name,
    jsonb_build_object('columns',COALESCE((
      SELECT jsonb_agg(jsonb_build_object('header',c.value->'header','column',c.value->'column') ORDER BY c.position)
      FROM jsonb_array_elements(CASE
        WHEN jsonb_typeof(l.our_columns)='array' THEN l.our_columns
        WHEN jsonb_typeof(l.our_columns->'columns')='array' THEN l.our_columns->'columns'
        ELSE '[]'::jsonb END) WITH ORDINALITY AS c(value,position)
    ),'[]'::jsonb),'movedRight',COALESCE(l.our_columns->'movedRight','false'::jsonb)),
    l.linked_at,l.unlinked_at,l.id::text||CASE WHEN l.status='unlinked' THEN '.u' ELSE '.l' END,
    (SELECT min(w.first_failed_at) FROM public.ledger_writes w WHERE w.shop_id=p_shop AND w.status<>'written'),
    (SELECT least(count(*),100000)::int FROM public.ledger_writes wc WHERE wc.shop_id=p_shop AND wc.status<>'written')
  FROM public.ledger_links l WHERE l.shop_id=p_shop AND (p_link IS NULL OR l.id=p_link)
    AND EXISTS(SELECT 1 FROM public.shops s WHERE s.id=p_shop AND s.owner_id=p_owner)
  ORDER BY (l.status<>'unlinked') DESC,l.linked_at DESC,l.id DESC LIMIT 1
$fn$;
REVOKE ALL ON FUNCTION read_owner_ledger(uuid,uuid,uuid) FROM PUBLIC;


CREATE OR REPLACE FUNCTION siljang_ledger_private.lock_owner_ledger(p_shop uuid,p_owner uuid,p_revision text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
DECLARE old_id uuid; old_revision text;
BEGIN
  PERFORM s.id FROM public.shops s WHERE s.id=p_shop AND s.owner_id=p_owner FOR UPDATE;
  IF NOT FOUND THEN RETURN 'missing'; END IF;
  SELECT l.id,l.id::text||CASE WHEN l.status='unlinked' THEN '.u' ELSE '.l' END INTO old_id,old_revision FROM public.ledger_links l WHERE l.shop_id=p_shop
    ORDER BY (l.status<>'unlinked') DESC,l.linked_at DESC,l.id DESC LIMIT 1 FOR UPDATE;
  IF (old_id IS NULL AND p_revision IS NOT NULL) OR (old_id IS NOT NULL AND p_revision IS DISTINCT FROM old_revision) THEN
    RETURN 'conflict';
  END IF;
  RETURN 'ok';
END
$fn$;
REVOKE ALL ON FUNCTION siljang_ledger_private.lock_owner_ledger(uuid,uuid,text) FROM PUBLIC;

-- 주문 개인정보 삭제와 동시에 그 가게의 진행 중 비교 기준 및 해당 주문의 서명을 지운다.
CREATE FUNCTION public.purge_ledger_signatures() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $fn$
BEGIN
  IF OLD.personal_data_purged_at IS NULL AND NEW.personal_data_purged_at IS NOT NULL THEN
    UPDATE public.ledger_rows SET sheet_hash=NULL,sheet_hashes='{}'::jsonb,sheet_key_version=NULL,confirmed_target_key=NULL
      WHERE shop_id=NEW.shop_id AND order_id=NEW.id;
    UPDATE public.ledger_writes SET checkpoint_hashes=NULL WHERE shop_id=NEW.shop_id AND checkpoint_hashes IS NOT NULL;
  END IF;
  RETURN NEW;
END
$fn$;
REVOKE ALL ON FUNCTION public.purge_ledger_signatures() FROM PUBLIC;
DO $purge_revoke$
DECLARE role_name text;
BEGIN
  FOREACH role_name IN ARRAY ARRAY['anon','authenticated','service_role'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname=role_name) THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.purge_ledger_signatures() FROM %I',role_name);
    END IF;
  END LOOP;
END
$purge_revoke$;
CREATE TRIGGER orders_purge_ledger_signatures AFTER UPDATE OF personal_data_purged_at ON public.orders
FOR EACH ROW EXECUTE FUNCTION public.purge_ledger_signatures();

-- TBL-063 operator_demo_deposits (CTX-004) ← SPEC-071 | terms: none
CREATE TABLE operator_demo_deposits (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), -- 시연 입금 식별자
  shop_id uuid NOT NULL CHECK (shop_id = 'de000000-0000-4000-8000-000000000001'), -- 고정 시연 가게
  payment_request_id uuid NOT NULL, -- 같은 가게의 합성 결제 안내
  amount integer NOT NULL CHECK (amount BETWEEN 1 AND 100000000), -- 대조할 시연 금액
  received_at timestamptz NOT NULL, -- 시연에서 입금을 입력한 시각
  CONSTRAINT operator_demo_deposits_request_fk FOREIGN KEY (shop_id, payment_request_id) REFERENCES payment_requests (shop_id, id) ON DELETE RESTRICT
);
COMMENT ON TABLE operator_demo_deposits IS 'TBL-063 시연 입금 기록: 합성 결제 안내의 대조 입력';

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

-- 합성 손님의 기존 기록은 보존하고 같은 손님의 새 상담을 엽니다.
CREATE FUNCTION public.operator_demo_new_consultation(p_operator uuid, p_shop uuid, p_guest integer)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $demo_new$
DECLARE
  demo_shop constant uuid := 'de000000-0000-4000-8000-000000000001';
  demo_channel constant uuid := 'de000000-0000-4000-8000-000000000003';
  v_customer uuid;
  v_consultation uuid;
  v_now timestamptz := statement_timestamp();
BEGIN
  IF p_shop IS DISTINCT FROM demo_shop OR p_guest IS NULL OR p_guest NOT BETWEEN 0 AND 3 THEN
    RAISE insufficient_privilege;
  END IF;
  IF NOT public.operator_demo_lock(p_operator) THEN RAISE insufficient_privilege; END IF;
  SELECT id INTO v_customer FROM public.customers
   WHERE shop_id = demo_shop AND kakao_channel_id = demo_channel
     AND kakao_user_key = 'siljang-demo-guest-' || p_guest::text FOR UPDATE;
  IF v_customer IS NULL THEN RAISE insufficient_privilege; END IF;
  IF EXISTS (SELECT 1 FROM public.messages WHERE shop_id = demo_shop AND trace_id = 'operator-demo-ai'
             AND direction = 'inbound' AND kakao_callback_enc IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.consultations WHERE shop_id = demo_shop AND customer_id = v_customer
                AND status NOT IN ('ended','deleted') AND turn_trace_id IS NOT NULL) THEN
    RAISE EXCEPTION 'demo_busy' USING ERRCODE = '55000';
  END IF;
  -- 닫을 인계의 미전달 시스템 안내만 폐기 상태로 두고 본문·주문 알림은 보존합니다.
  UPDATE public.messages m SET delivery = 'failed'
   FROM public.consultations c
   WHERE m.shop_id=demo_shop AND c.shop_id=demo_shop AND m.consultation_id=c.id
     AND c.customer_id=v_customer AND c.status NOT IN ('ended','deleted')
     AND m.direction='outbound' AND m.author='system' AND m.kind='text'
     AND m.delivery='deferred' AND m.sent_at IS NULL AND m.body_masked='사장님 확인 뒤 답드릴게요.'
     AND EXISTS (SELECT 1 FROM public.handoffs h WHERE h.shop_id=demo_shop
                 AND h.consultation_id=c.id AND h.status='open');
  UPDATE public.owner_tasks SET wait_status = 'closed_no_answer', closed_at = v_now
   WHERE shop_id = demo_shop AND kind = 'handoff' AND closed_at IS NULL AND handoff_id IN (
     SELECT h.id FROM public.handoffs h JOIN public.consultations c
       ON c.shop_id=h.shop_id AND c.id=h.consultation_id
     WHERE h.shop_id=demo_shop AND c.customer_id=v_customer AND c.status NOT IN ('ended','deleted') AND h.status='open');
  UPDATE public.handoffs h SET status = 'closed_no_answer', closed_at = v_now
   FROM public.consultations c WHERE h.shop_id=demo_shop AND c.shop_id=demo_shop AND h.consultation_id=c.id
     AND c.customer_id=v_customer AND c.status NOT IN ('ended','deleted') AND h.status='open';
  UPDATE public.consultations SET status='ended', ended_at=v_now, dropped_at=NULL
   WHERE shop_id=demo_shop AND customer_id=v_customer AND status NOT IN ('ended','deleted');
  INSERT INTO public.consultations(shop_id,customer_id,opened_at)
    VALUES(demo_shop,v_customer,v_now) RETURNING id INTO v_consultation;
  RETURN v_consultation;
END
$demo_new$;
REVOKE ALL ON FUNCTION public.operator_demo_new_consultation(uuid,uuid,integer) FROM PUBLIC;
DO $demo_acl$
DECLARE r text;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.operator_demo_new_consultation(uuid,uuid,integer) FROM %I', r);
  END LOOP;
  -- 시연 기능을 이미 켜 둔 스테이징 역할에만 이행 시 새 함수를 연결합니다.
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime'
             AND pg_catalog.has_function_privilege(oid, 'public.operator_demo_lock(uuid)', 'EXECUTE')) THEN
    GRANT EXECUTE ON FUNCTION public.operator_demo_new_consultation(uuid,uuid,integer) TO siljang_runtime;
  END IF;
END
$demo_acl$;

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

-- 이미 답한 인계 건의 할 일만 그 답 시각에 닫는다. 다른 종류의 할 일에는 닫기 권한을 열지 않는다.
CREATE FUNCTION public.close_answered_handoff_tasks(p_shop uuid, p_handoff uuid)
RETURNS void LANGUAGE sql SECURITY DEFINER STRICT SET search_path = pg_catalog, pg_temp
AS $close_answered_handoff$
  UPDATE public.owner_tasks AS t SET wait_status='answered',closed_at=h.answered_at
    FROM public.handoffs AS h
    WHERE h.shop_id=p_shop AND h.id=p_handoff AND h.status='answered' AND isfinite(h.answered_at)
      AND t.shop_id=p_shop AND t.handoff_id=h.id AND t.kind='handoff'
      AND t.wait_status IN ('waiting','late') AND t.closed_at IS NULL AND t.opened_at<=h.answered_at;
$close_answered_handoff$;
REVOKE ALL ON FUNCTION public.close_answered_handoff_tasks(uuid,uuid) FROM PUBLIC;
DO $handoff_answer_acl$
DECLARE r text;
BEGIN
  FOR r IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.close_answered_handoff_tasks(uuid,uuid) FROM %I', r);
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.close_answered_handoff_tasks(uuid,uuid) TO siljang_runtime;
    GRANT UPDATE (status,answer_text,answered_at,day_decision,day_accept_expires_at,limit_decision,limit_accept_expires_at)
      ON public.handoffs TO siljang_runtime;
  END IF;
END
$handoff_answer_acl$;

-- TASK-075/SPEC-024/A28: 업무 대상과 기한을 확인해 에스컬레이션·맞춤 주문과 대기 중인 할 일을 닫는다.
CREATE FUNCTION public.close_owner_wait_tasks(
  target_shop uuid, target_kind text, target_id uuid, transition_at timestamptz
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $owner_wait$
DECLARE
  final_status text := 'closed_no_answer';
  valid_transition boolean;
  closed_time timestamptz := transition_at;
  answered_time timestamptz;
BEGIN
  IF target_shop IS NULL OR target_id IS NULL OR transition_at IS NULL OR NOT isfinite(transition_at)
    OR transition_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN false;
  END IF;
  CASE target_kind
    WHEN 'handoff' THEN
      UPDATE public.handoffs h SET status='closed_no_answer',closed_at=transition_at
       WHERE h.shop_id=target_shop AND h.id=target_id AND h.status='open'
         AND h.created_at+interval '168 hours'<=transition_at;
      SELECT CASE
          WHEN h.status='answered' AND h.answered_at<=transition_at THEN 'answered'
          WHEN h.status='closed_no_answer' AND h.closed_at=transition_at
            AND h.created_at+interval '168 hours'<=transition_at THEN 'closed_no_answer'
        END, h.answered_at INTO final_status, answered_time
        FROM public.handoffs h WHERE h.shop_id=target_shop AND h.id=target_id;
      valid_transition := final_status IS NOT NULL;
      IF final_status = 'answered' THEN closed_time := answered_time; END IF;
    WHEN 'custom_order' THEN
      UPDATE public.orders o
         SET status='cancelled',cancel_kind='no_answer',cancelled_at=transition_at,
             finished_at=transition_at,lock_version=o.lock_version+1
       WHERE o.shop_id=target_shop AND o.id=target_id AND o.kind='custom' AND o.status='requested'
         AND o.accepted_at IS NULL AND o.remake_of_order_id IS NULL
         AND EXISTS (
           SELECT FROM public.shops s
           JOIN public.business_calendars b ON b.shop_id=s.id
           CROSS JOIN LATERAL (
             SELECT (o.pickup_day-b.order_cutoff_days+b.order_cutoff_time) AT TIME ZONE s.time_zone AS cutoff_at
           ) deadline
           WHERE s.id=o.shop_id
             AND CASE WHEN o.requested_at>=deadline.cutoff_at THEN o.pickup_at ELSE deadline.cutoff_at END<=transition_at
         );
      valid_transition := FOUND;
    WHEN 'change_request' THEN
      SELECT EXISTS (
        SELECT FROM public.change_requests cr
        JOIN public.orders o ON o.shop_id=cr.shop_id AND o.id=cr.order_id
        JOIN public.operating_rules r ON r.shop_id=o.shop_id AND r.id=o.operating_rules_id
        WHERE cr.shop_id=target_shop AND cr.id=target_id AND cr.status='closed_no_answer'
          AND cr.closed_at=transition_at AND cr.decided_at IS NULL AND o.status='confirmed'
          AND o.pickup_at-make_interval(hours=>r.change_deadline_hours)<=transition_at
      ) INTO valid_transition;
    WHEN 'payment_claim' THEN
      SELECT EXISTS (
        SELECT FROM public.payment_requests p
        JOIN public.orders o ON o.shop_id=p.shop_id AND o.id=p.order_id
        WHERE p.shop_id=target_shop AND p.id=target_id AND p.kind<>'difference'
          AND p.status='expired' AND p.expired_at=transition_at AND p.claimed_at IS NOT NULL
          AND p.due_cap_at<=transition_at AND o.status='payment_overdue'
      ) INTO valid_transition;
    ELSE
      RETURN false;
  END CASE;
  IF NOT valid_transition THEN RETURN false; END IF;

  UPDATE public.owner_tasks t SET wait_status=final_status,closed_at=closed_time
   WHERE t.shop_id=target_shop AND t.kind=target_kind AND t.wait_status IN ('waiting','late')
     AND t.closed_at IS NULL AND t.opened_at<=closed_time
     AND CASE t.kind WHEN 'handoff' THEN t.handoff_id WHEN 'custom_order' THEN t.order_id
       WHEN 'change_request' THEN t.change_request_id WHEN 'payment_claim' THEN t.payment_request_id END=target_id;
  RETURN true;
END
$owner_wait$;
REVOKE ALL ON FUNCTION public.close_owner_wait_tasks(uuid,text,uuid,timestamptz) FROM PUBLIC;
DO $owner_wait_acl$
DECLARE
  denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.close_owner_wait_tasks(uuid,text,uuid,timestamptz) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.close_owner_wait_tasks(uuid,text,uuid,timestamptz) FROM %I', denied);
    IF pg_catalog.has_function_privilege(denied, 'public.close_owner_wait_tasks(uuid,text,uuid,timestamptz)', 'EXECUTE') THEN
      RAISE EXCEPTION '0065: 공개 API 역할에서 앱 함수 권한 상속';
    END IF;
  END LOOP;
END
$owner_wait_acl$;

-- TASK-092/SPEC-031: 답한 맞춤 주문의 할 일만 실제 답 시각으로 닫는다.
CREATE FUNCTION public.close_answered_custom_order_tasks(p_shop uuid, p_order uuid, p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $close_answered_custom_order$
DECLARE
  closed_time timestamptz;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_at IS NULL OR NOT isfinite(p_at)
    OR p_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN false;
  END IF;
  SELECT CASE WHEN o.status='awaiting_payment' THEN o.accepted_at WHEN o.status='rejected' THEN o.rejected_at END
    INTO closed_time FROM public.orders o
    WHERE o.shop_id=p_shop AND o.id=p_order AND o.kind='custom' AND o.personal_data_purged_at IS NULL
      AND o.remake_of_order_id IS NULL
    FOR UPDATE;
  IF closed_time IS NULL OR closed_time IS DISTINCT FROM p_at THEN
    RETURN false;
  END IF;
  UPDATE public.owner_tasks t SET wait_status='answered',closed_at=p_at
    WHERE t.shop_id=p_shop AND t.order_id=p_order AND t.kind='custom_order'
      AND t.wait_status IN ('waiting','late') AND t.closed_at IS NULL AND t.opened_at<=p_at;
  -- A22: 맞춤 주문 거절의 마지막 열린 일이 닫힌 때만 보존 시계를 시작한다.
  -- 이미 닫힌 할 일의 재호출로 과거 시각을 다시 쓰지 않는다.
  IF FOUND THEN
    UPDATE public.orders o SET finished_at=p_at WHERE o.shop_id=p_shop AND o.id=p_order
      AND o.status='rejected' AND o.finished_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.status IN ('open','claimed','mismatch','paid'))
      AND NOT EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.order_id=p_order AND r.amount>0 AND r.sent_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.order_id=p_order AND i.status<>'closed')
      AND NOT EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.status IN ('requested','awaiting_difference'))
      AND NOT EXISTS (SELECT 1 FROM public.orders m WHERE m.shop_id=p_shop AND m.remake_of_order_id=p_order AND m.finished_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.closed_at IS NULL AND (
        t.order_id=p_order
        OR EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.id=t.payment_request_id AND p.order_id=p_order)
        OR EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.id=t.change_request_id AND c.order_id=p_order)
        OR EXISTS (SELECT 1 FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.id=t.issue_report_id AND i.order_id=p_order)
        OR EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.id=t.refund_id AND r.order_id=p_order)
        OR EXISTS (SELECT 1 FROM public.handoffs h WHERE h.shop_id=p_shop AND h.id=t.handoff_id AND h.order_id=p_order)));
  END IF;
  RETURN true;
END
$close_answered_custom_order$;
REVOKE ALL ON FUNCTION public.close_answered_custom_order_tasks(uuid,uuid,timestamptz) FROM PUBLIC;
DO $custom_order_answer_acl$
DECLARE
  denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.close_answered_custom_order_tasks(uuid,uuid,timestamptz) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.close_answered_custom_order_tasks(uuid,uuid,timestamptz) FROM %I', denied);
    IF pg_catalog.has_function_privilege(denied, 'public.close_answered_custom_order_tasks(uuid,uuid,timestamptz)', 'EXECUTE') THEN
      RAISE EXCEPTION '0066: 공개 API 역할에서 앱 함수 권한 상속';
    END IF;
  END LOOP;
END
$custom_order_answer_acl$;

-- TASK-098/SPEC-037: 결제 없어 취소된 주문에만 할 일 종료와 장부 대기 행을 허용한다.
CREATE FUNCTION public.cancel_unpaid_overdue_order(p_shop uuid, p_order uuid, p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $cancel_unpaid_overdue$
DECLARE
  row_id uuid;
  old public.payment_requests%ROWTYPE;
  unresolved boolean;
  arrival_task uuid;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_at IS NULL OR NOT isfinite(p_at)
    OR p_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id=p_order
    AND o.status='payment_overdue' AND o.personal_data_purged_at IS NULL
    AND o.remake_of_order_id IS NULL AND o.confirmed_payment_id IS NULL AND o.finished_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  -- 주문 다음에 결제 안내를 잠근다. 정해진 결제나 살아 있는 자리에는 손대지 않는다.
  PERFORM 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order ORDER BY p.id FOR UPDATE;
  SELECT p.* INTO old FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
    AND p.kind<>'difference' ORDER BY p.issued_at DESC,p.id DESC LIMIT 1;
  IF NOT FOUND THEN RETURN false; END IF;
  IF old.expired_at IS NULL OR old.expired_at>p_at OR old.arrived_amount IS NOT NULL
    OR (old.claimed_at IS NOT NULL AND old.claimed_at>p_at)
    OR NOT (old.status='expired' OR (old.status='claimed' AND old.claimed_at>=old.due_at
        AND old.claim_rejected_at IS NULL))
    OR EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
       AND p.id<>old.id AND p.status IN ('open','claimed','mismatch','paid'))
    OR EXISTS (SELECT 1 FROM public.payments p WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed'))
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.closed_at IS NULL AND t.opened_at>p_at AND
       ((t.kind='payment_overdue' AND t.order_id=p_order) OR (t.kind='payment_claim' AND t.payment_request_id=old.id
         AND (t.order_id IS NULL OR t.order_id=p_order)))) THEN
    RETURN false;
  END IF;
  unresolved := old.claimed_at IS NOT NULL AND old.claim_rejected_at IS NULL;
  -- 이미 자리 보호가 끝난 확인 요청만 처리하고, 대조할 입금이 있으면 보존 시계를 시작하지 않는다.
  IF unresolved AND old.claimed_at<old.due_at AND old.expired_at<old.due_cap_at THEN
    RETURN false;
  END IF;
  -- 기존 키가 다른 업무에 붙어 있는 경우에는 쓰기 전에 거절한다.
  IF unresolved AND EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop
       AND t.event_key='task:arrival_check:'||old.id::text
       AND (t.order_id IS DISTINCT FROM p_order OR t.payment_request_id IS DISTINCT FROM old.id
         OR t.kind<>'arrival_check' OR t.closed_at IS NOT NULL OR t.opened_at>p_at)) THEN
    RETURN false;
  END IF;

  IF unresolved THEN
    UPDATE public.payment_requests p SET status='closed',closed_at=p_at,close_reason='order_cancelled',version=version+1
      WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.id=old.id;
    UPDATE public.owner_tasks t SET closed_at=p_at,
      wait_status=CASE WHEN t.wait_status IS NULL THEN NULL ELSE 'answered' END
      WHERE t.shop_id=p_shop AND (t.order_id IS NULL OR t.order_id=p_order) AND t.payment_request_id=old.id
        AND t.kind='payment_claim' AND t.closed_at IS NULL;
    INSERT INTO public.owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,opened_at)
      VALUES(p_shop,'task:arrival_check:'||old.id::text,p_order,old.id,'arrival_check',p_at)
      ON CONFLICT(shop_id,event_key) DO NOTHING;
    SELECT t.id INTO STRICT arrival_task FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
      AND t.payment_request_id=old.id AND t.kind='arrival_check' AND t.event_key='task:arrival_check:'||old.id::text;
    INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
      VALUES(p_shop,'alert:new_task:'||arrival_task::text,arrival_task,'new_task',p_at,p_at)
      ON CONFLICT(shop_id,event_key) DO NOTHING;
  END IF;
  UPDATE public.orders o SET status='cancelled',cancel_kind='no_payment',cancelled_at=p_at,
    updated_at=p_at,lock_version=lock_version+1 WHERE o.shop_id=p_shop AND o.id=p_order;
  UPDATE public.owner_tasks t SET closed_at=p_at WHERE t.shop_id=p_shop AND t.order_id=p_order
    AND t.kind='payment_overdue' AND t.closed_at IS NULL;
  -- A22: 취소와 개인정보 보존 시계의 시작은 다르다. 다른 열린 일이 있으면 아직 끝나지 않았다.
  UPDATE public.orders o SET finished_at=p_at WHERE o.shop_id=p_shop AND o.id=p_order
    AND NOT EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.order_id=p_order AND r.amount>0 AND r.sent_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.order_id=p_order AND i.status<>'closed')
    AND NOT EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.status IN ('requested','awaiting_difference'))
    AND NOT EXISTS (SELECT 1 FROM public.orders m WHERE m.shop_id=p_shop AND m.remake_of_order_id=p_order AND m.finished_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.closed_at IS NULL AND (
      t.order_id=p_order
      OR EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.id=t.payment_request_id AND p.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.id=t.change_request_id AND c.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.id=t.issue_report_id AND i.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.id=t.refund_id AND r.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.handoffs h WHERE h.shop_id=p_shop AND h.id=t.handoff_id AND h.order_id=p_order)));
  -- SPEC-064/R3: 연결이 있는 가게에만 작성 대기를 남기고 실제 장부 쓰기 허용 설정은 바꾸지 않는다.
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,p_order) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT row_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=p_order;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,row_id,'ledger:'||p_order::text||':cancelled','cancelled',p_at,p_at)
      ON CONFLICT(shop_id,event_key) DO NOTHING;
  END IF;
  RETURN true;
END
$cancel_unpaid_overdue$;
REVOKE ALL ON FUNCTION public.cancel_unpaid_overdue_order(uuid,uuid,timestamptz) FROM PUBLIC;
DO $cancel_unpaid_overdue_acl$
DECLARE
  denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.cancel_unpaid_overdue_order(uuid,uuid,timestamptz) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.cancel_unpaid_overdue_order(uuid,uuid,timestamptz) FROM %I', denied);
    IF pg_catalog.has_function_privilege(denied, 'public.cancel_unpaid_overdue_order(uuid,uuid,timestamptz)', 'EXECUTE') THEN
      RAISE EXCEPTION '0070: 공개 API 역할에서 앱 함수 권한 상속';
    END IF;
  END LOOP;
END
$cancel_unpaid_overdue_acl$;

-- TASK-103/SPEC-076: 결제 안내가 닫히고 자리까지 풀린 맞춤 주문만 취소한다.
CREATE FUNCTION public.finish_declined_amount(p_shop uuid, p_order uuid, p_payment uuid, p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $finish_declined_amount$
DECLARE
  row_id uuid;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_payment IS NULL OR p_at IS NULL OR NOT isfinite(p_at)
    OR p_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id=p_order
    AND o.kind='custom' AND o.status='awaiting_payment' AND o.personal_data_purged_at IS NULL
    AND o.remake_of_order_id IS NULL AND o.confirmed_payment_id IS NULL AND o.finished_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order ORDER BY p.id FOR UPDATE;
  IF NOT EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
       AND p.id=p_payment AND p.kind IN ('first','reissue') AND p.needs_amount_confirm
       AND p.status='closed' AND p.close_reason='order_cancelled' AND p.amount_declined_at=p_at
       AND p.closed_at=p_at AND p.amount_confirmed_at IS NULL AND p.arrived_amount IS NULL)
    OR EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
       AND p.status IN ('open','claimed','mismatch','paid'))
    OR EXISTS (SELECT 1 FROM public.payments p WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed'))
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
       AND t.kind IN ('custom_order','payment_overdue') AND t.closed_at IS NULL AND t.opened_at>p_at) THEN
    RETURN false;
  END IF;

  UPDATE public.orders o SET status='cancelled',cancel_kind='customer',cancelled_at=p_at,
    updated_at=p_at,lock_version=lock_version+1 WHERE o.shop_id=p_shop AND o.id=p_order;
  UPDATE public.owner_tasks t SET closed_at=p_at,wait_status=CASE WHEN t.wait_status IS NULL THEN NULL ELSE 'answered' END
    WHERE t.shop_id=p_shop AND t.order_id=p_order
    AND t.kind IN ('custom_order','payment_overdue') AND t.closed_at IS NULL;
  -- A22: 취소와 개인정보 보존 시계의 시작은 다르다. 다른 열린 일이 있으면 아직 끝나지 않았다.
  UPDATE public.orders o SET finished_at=p_at WHERE o.shop_id=p_shop AND o.id=p_order
    AND NOT EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.order_id=p_order AND r.amount>0 AND r.sent_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.order_id=p_order AND i.status<>'closed')
    AND NOT EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.status IN ('requested','awaiting_difference'))
    AND NOT EXISTS (SELECT 1 FROM public.orders m WHERE m.shop_id=p_shop AND m.remake_of_order_id=p_order AND m.finished_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.closed_at IS NULL AND (
      t.order_id=p_order
      OR EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.id=t.payment_request_id AND p.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.id=t.change_request_id AND c.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.id=t.issue_report_id AND i.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.id=t.refund_id AND r.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.handoffs h WHERE h.shop_id=p_shop AND h.id=t.handoff_id AND h.order_id=p_order)));
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,p_order) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT row_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=p_order;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,row_id,'ledger:'||p_order::text||':cancelled','cancelled',p_at,p_at)
      ON CONFLICT(shop_id,event_key) DO NOTHING;
  END IF;
  RETURN true;
END
$finish_declined_amount$;
REVOKE ALL ON FUNCTION public.finish_declined_amount(uuid,uuid,uuid,timestamptz) FROM PUBLIC;
DO $finish_declined_amount_acl$
DECLARE
  denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.finish_declined_amount(uuid,uuid,uuid,timestamptz) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.finish_declined_amount(uuid,uuid,uuid,timestamptz) FROM %I', denied);
    IF pg_catalog.has_function_privilege(denied, 'public.finish_declined_amount(uuid,uuid,uuid,timestamptz)', 'EXECUTE') THEN
      RAISE EXCEPTION '0068: 공개 API 역할에서 앱 함수 권한 상속';
    END IF;
  END LOOP;
END
$finish_declined_amount_acl$;

-- TASK-099/SPEC-038: 다시 낸 결제 안내와 새 자리가 저장된 경우에만 이전 안내의 할 일을 닫는다.
CREATE FUNCTION public.close_reissued_payment_overdue_task(p_shop uuid, p_order uuid, p_old uuid, p_new uuid, p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $close_reissued_payment_overdue$
DECLARE
  inherited boolean;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_old IS NULL OR p_new IS NULL OR p_old=p_new
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id=p_order
    AND o.status='awaiting_payment' AND o.updated_at=p_at AND o.pickup_at>p_at
    AND o.personal_data_purged_at IS NULL AND o.confirmed_payment_id IS NULL AND o.remake_of_order_id IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
    AND p.id IN(p_old,p_new) ORDER BY p.id FOR UPDATE;
  SELECT old.status='closed' INTO inherited FROM public.payment_requests old
    JOIN public.payment_requests new ON new.shop_id=old.shop_id AND new.order_id=old.order_id
    WHERE old.shop_id=p_shop AND old.order_id=p_order AND old.id=p_old AND old.kind<>'difference'
    AND old.expired_at<=p_at AND old.arrived_amount IS NULL
    AND (old.claimed_at IS NULL OR old.claimed_at<=p_at)
    AND new.id=p_new AND new.kind='reissue' AND new.event_key='pay:'||p_old::text||':reissue'
    AND new.amount=old.amount AND new.requested_amount IS NOT DISTINCT FROM old.requested_amount
    AND new.needs_amount_confirm=(old.needs_amount_confirm AND old.amount_confirmed_at IS NULL)
    AND new.issued_at=p_at AND new.due_at=new.due_cap_at AND new.due_at>p_at AND new.delivered_at IS NULL
    AND new.arrived_amount IS NULL AND new.claim_rejected_at IS NULL
    AND ((old.status='expired' AND (old.claimed_at IS NULL OR old.claim_rejected_at IS NOT NULL)
          AND new.status='open' AND new.claimed_at IS NULL AND new.depositor_name IS NULL)
       OR (old.status='closed' AND old.closed_at=p_at AND old.close_reason='superseded'
          AND old.claimed_at IS NOT NULL AND old.claim_rejected_at IS NULL AND old.depositor_name IS NOT NULL
          AND (old.claimed_at>=old.due_at OR old.expired_at>=old.due_cap_at)
          AND new.status='claimed' AND new.claimed_at=p_at AND new.claim_card_id IS NULL
          AND new.depositor_name=old.depositor_name AND NOT new.needs_amount_confirm))
    AND old.id=(SELECT p.id FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
       AND p.kind<>'difference' AND p.id<>p_new ORDER BY p.issued_at DESC,p.id DESC LIMIT 1);
  IF NOT FOUND
    OR NOT EXISTS (SELECT 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order
       AND h.payment_request_id=p_new AND h.status='held')
    OR EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
       AND p.id<>p_new AND p.status IN ('open','claimed','mismatch','paid'))
    OR EXISTS (SELECT 1 FROM public.payments p WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND (t.order_id IS NULL OR t.order_id=p_order)
       AND t.payment_request_id=p_old AND t.kind='payment_claim' AND t.closed_at IS NULL AND t.opened_at>p_at) THEN
    RETURN false;
  END IF;
  IF inherited AND EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop
       AND t.payment_request_id=p_old AND t.kind='arrival_check' AND t.closed_at IS NULL) THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
    AND t.payment_request_id=p_old AND t.kind='payment_overdue'
    AND t.event_key='task:payment_overdue:'||p_old::text AND t.closed_at IS NULL AND t.opened_at<=p_at FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.owner_tasks t SET closed_at=p_at
    WHERE t.shop_id=p_shop AND t.order_id=p_order AND t.payment_request_id=p_old
      AND t.kind='payment_overdue' AND t.event_key='task:payment_overdue:'||p_old::text
      AND t.closed_at IS NULL AND t.opened_at<=p_at;
  IF inherited THEN
    UPDATE public.owner_tasks t SET closed_at=p_at,
      wait_status=CASE WHEN t.wait_status IS NULL THEN NULL ELSE 'answered' END
      WHERE t.shop_id=p_shop AND (t.order_id IS NULL OR t.order_id=p_order) AND t.payment_request_id=p_old
        AND t.kind='payment_claim' AND t.closed_at IS NULL;
  END IF;
  RETURN true;
END
$close_reissued_payment_overdue$;
REVOKE ALL ON FUNCTION public.close_reissued_payment_overdue_task(uuid,uuid,uuid,uuid,timestamptz) FROM PUBLIC;
DO $close_reissued_payment_overdue_acl$
DECLARE
  denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.close_reissued_payment_overdue_task(uuid,uuid,uuid,uuid,timestamptz) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.close_reissued_payment_overdue_task(uuid,uuid,uuid,uuid,timestamptz) FROM %I', denied);
    IF pg_catalog.has_function_privilege(denied, 'public.close_reissued_payment_overdue_task(uuid,uuid,uuid,uuid,timestamptz)', 'EXECUTE') THEN
      RAISE EXCEPTION '0070: 공개 API 역할에서 앱 함수 권한 상속';
    END IF;
  END LOOP;
END
$close_reissued_payment_overdue_acl$;

-- TASK-095·097 / SPEC-034·036: 일반 결제의 확인과 미입금에만 쓰는 제한 함수.
CREATE FUNCTION public.confirm_first_payment(p_shop uuid, p_order uuid, p_request uuid, p_revision integer, p_at timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $confirm_first$
DECLARE
  o public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
  hold_id uuid;
  payment_id uuid;
  ledger_id uuid;
  due_hours integer;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_request IS NULL OR p_revision IS NULL
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN NULL;
  END IF;
  -- 공통 잠금 순서: 주문 → 모든 결제 안내(ID순) → 캘린더 설정/날짜.
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order
    AND status='awaiting_payment' AND personal_data_purged_at IS NULL AND finished_at IS NULL
    AND confirmed_payment_id IS NULL AND remake_of_order_id IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order ORDER BY id FOR UPDATE;
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order AND id=p_request
    AND version=p_revision AND kind IN ('first','reissue') AND status IN ('open','claimed')
    AND arrived_amount IS NULL AND expired_at IS NULL AND amount_declined_at IS NULL
    AND issued_at<=p_at AND (claimed_at IS NULL OR claimed_at<=p_at) AND (claim_rejected_at IS NULL OR claim_rejected_at<=p_at);
  IF NOT FOUND OR p.amount<>o.amount
    OR NOT EXISTS (SELECT 1 FROM public.order_details d WHERE d.shop_id=p_shop AND d.order_id=p_order AND d.version=o.version AND d.amount=p.amount)
    OR EXISTS (SELECT 1 FROM public.payment_requests a WHERE a.shop_id=p_shop AND a.order_id=p_order AND a.id<>p_request AND a.status IN ('open','claimed','mismatch','paid'))
    OR EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.productions v WHERE v.shop_id=p_shop AND v.order_id=p_order)
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.payment_request_id=p_request
       AND t.kind='payment_claim' AND t.closed_at IS NULL AND (t.opened_at>p_at OR (t.order_id IS NOT NULL AND t.order_id<>p_order))) THEN
    RETURN NULL;
  END IF;
  SELECT r.payment_due_hours INTO due_hours FROM public.operating_rules r
    WHERE r.shop_id=p_shop AND r.id=o.operating_rules_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- calendar.ts의 날짜 잠금과 같고, 거절할 때 새 날짜 행을 만들지 않는다.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||o.pickup_day::text,41029));
  PERFORM 1 FROM public.calendar_days d WHERE d.shop_id=p_shop AND d.day=o.pickup_day FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT h.id INTO hold_id FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order
    AND h.payment_request_id=p_request AND h.day=o.pickup_day AND h.status='held'
    AND h.hold_key='hold:'||p_order::text||':'||p_request::text FOR UPDATE;
  IF NOT FOUND OR (SELECT count(*) FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order
      AND h.status IN ('held','fixed'))<>1 THEN
    RETURN NULL;
  END IF;

  UPDATE public.payment_requests SET status='paid',paid_at=p_at,arrived_amount=p.amount,arrived_at=p_at,version=version+1,
    amount_confirmed_at=CASE WHEN p.needs_amount_confirm AND p.amount_confirmed_at IS NULL THEN p_at ELSE p.amount_confirmed_at END,
    delivered_at=CASE WHEN p.needs_amount_confirm AND p.amount_confirmed_at IS NULL THEN p_at ELSE p.delivered_at END,
    due_at=CASE WHEN p.needs_amount_confirm AND p.amount_confirmed_at IS NULL THEN least(p.due_cap_at,p_at+make_interval(hours=>due_hours)) ELSE p.due_at END
    WHERE shop_id=p_shop AND id=p_request;
  INSERT INTO public.payments(shop_id,order_id,payment_request_id,amount,resolution,confirmed_at)
    VALUES(p_shop,p_order,p_request,p.amount,'exact',p_at) RETURNING id INTO payment_id;
  UPDATE public.orders SET status='confirmed',confirmed_payment_id=payment_id,confirmed_at=p_at,updated_at=p_at,lock_version=lock_version+1
    WHERE shop_id=p_shop AND id=p_order;
  UPDATE public.slot_holds SET status='fixed',fixed_at=p_at WHERE shop_id=p_shop AND id=hold_id AND status='held';
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at WHERE shop_id=p_shop AND kind='payment_claim'
    AND payment_request_id=p_request AND (order_id=p_order OR order_id IS NULL) AND wait_status IN ('waiting','late')
    AND closed_at IS NULL AND opened_at<=p_at;
  INSERT INTO public.productions(shop_id,order_id,created_at) VALUES(p_shop,p_order,p_at);
  -- A33: 확정을 만든 결제 ID가 장부 이벤트 키의 대상이다.
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,p_order) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT ledger_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=p_order;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||payment_id::text||':confirmed','confirmed',p_at,p_at);
  END IF;
  RETURN payment_id;
END
$confirm_first$;

CREATE FUNCTION public.reject_payment_claim(p_shop uuid, p_order uuid, p_request uuid, p_revision integer, p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $reject_claim$
DECLARE
  o public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_request IS NULL OR p_revision IS NULL
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN false;
  END IF;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order
    AND status IN ('awaiting_payment','payment_overdue') AND personal_data_purged_at IS NULL AND finished_at IS NULL
    AND confirmed_payment_id IS NULL AND remake_of_order_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order ORDER BY id FOR UPDATE;
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order AND id=p_request
    AND version=p_revision AND kind IN ('first','reissue') AND status='claimed' AND claimed_at<=p_at
    AND claim_rejected_at IS NULL AND arrived_amount IS NULL;
  IF NOT FOUND
    OR EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.payment_request_id=p_request
       AND t.kind='payment_claim' AND t.closed_at IS NULL AND (t.opened_at>p_at OR (t.order_id IS NOT NULL AND t.order_id<>p_order))) THEN
    RETURN false;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||o.pickup_day::text,41029));
  PERFORM 1 FROM public.calendar_days d WHERE d.shop_id=p_shop AND d.day=o.pickup_day FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF o.status='payment_overdue' THEN
    IF p.expired_at IS NULL OR p.expired_at>p_at OR p.claimed_at<p.due_at OR p.due_at>p_at
      OR EXISTS (SELECT 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed')) THEN
      RETURN false;
    END IF;
  ELSIF p.expired_at IS NOT NULL OR NOT EXISTS (SELECT 1 FROM public.slot_holds h
      WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.payment_request_id=p_request
      AND h.day=o.pickup_day AND h.status='held' AND h.hold_key='hold:'||p_order::text||':'||p_request::text) THEN
    RETURN false;
  END IF;
  UPDATE public.payment_requests SET status=CASE WHEN o.status='payment_overdue' THEN 'expired' ELSE 'open' END,
    claim_rejected_at=p_at,version=version+1 WHERE shop_id=p_shop AND id=p_request;
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at WHERE shop_id=p_shop AND kind='payment_claim'
    AND payment_request_id=p_request AND (order_id=p_order OR order_id IS NULL) AND wait_status IN ('waiting','late')
    AND closed_at IS NULL AND opened_at<=p_at;
  RETURN true;
END
$reject_claim$;

REVOKE ALL ON FUNCTION public.confirm_first_payment(uuid,uuid,uuid,integer,timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.reject_payment_claim(uuid,uuid,uuid,integer,timestamptz) FROM PUBLIC;
DO $payment_reconciliation_acl$
DECLARE
  denied name;
  fn text;
BEGIN
  FOREACH fn IN ARRAY ARRAY['public.confirm_first_payment(uuid,uuid,uuid,integer,timestamptz)',
      'public.reject_payment_claim(uuid,uuid,uuid,integer,timestamptz)'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION '||fn||' TO siljang_runtime';
    END IF;
    FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %I', fn, denied);
      IF pg_catalog.has_function_privilege(denied,fn,'EXECUTE') THEN
        RAISE EXCEPTION '0071: 공개 API 역할에서 앱 함수 권한 상속';
      END IF;
    END LOOP;
  END LOOP;
END
$payment_reconciliation_acl$;

-- TASK-096 / SPEC-035: 같은 자리·입금 판정은 입금됨과 금액 불일치에서 공유한다.
-- 내부 함수에는 앱 실행 권한을 주지 않는다. 호출한 제한 함수의 트랜잭션 잠금은 유지된다.
CREATE FUNCTION public.lock_first_payment_for_reconciliation(p_shop uuid, p_order uuid, p_request uuid,
  p_revision integer, p_at timestamptz, p_mode text)
RETURNS public.payment_requests LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp
AS $lock_first$
DECLARE
  o public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
  hold_id uuid;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_request IS NULL OR p_revision IS NULL
    OR p_mode IS NULL OR p_mode NOT IN ('exact','mismatch','shortfall_paid','excess_returned')
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN NULL;
  END IF;
  -- 공통 잠금 순서: 주문 → 모든 결제 안내(ID순) → 캘린더 설정/날짜.
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order
    AND status='awaiting_payment' AND personal_data_purged_at IS NULL AND finished_at IS NULL
    AND confirmed_payment_id IS NULL AND remake_of_order_id IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order ORDER BY id FOR UPDATE;
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order AND id=p_request
    AND version=p_revision AND kind IN ('first','reissue')
    AND expired_at IS NULL AND amount_declined_at IS NULL
    AND ((p_mode IN ('exact','mismatch') AND status IN ('open','claimed') AND arrived_amount IS NULL)
      OR (status='mismatch' AND mismatch_at<=p_at AND arrived_at<=p_at AND arrived_amount=mismatch_amount
        AND ((p_mode='shortfall_paid' AND arrived_amount<amount) OR (p_mode='excess_returned' AND arrived_amount>amount))))
    AND issued_at<=p_at AND (claimed_at IS NULL OR claimed_at<=p_at) AND (claim_rejected_at IS NULL OR claim_rejected_at<=p_at);
  IF NOT FOUND OR p.amount<>o.amount
    OR NOT EXISTS (SELECT 1 FROM public.order_details d WHERE d.shop_id=p_shop AND d.order_id=p_order AND d.version=o.version AND d.amount=p.amount)
    OR EXISTS (SELECT 1 FROM public.payment_requests a WHERE a.shop_id=p_shop AND a.order_id=p_order AND a.id<>p_request AND a.status IN ('open','claimed','mismatch','paid'))
    OR EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.productions v WHERE v.shop_id=p_shop AND v.order_id=p_order)
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.payment_request_id=p_request
       AND t.kind IN ('payment_claim','payment_mismatch') AND t.closed_at IS NULL AND (t.opened_at>p_at OR (t.order_id IS NOT NULL AND t.order_id<>p_order))) THEN
    RETURN NULL;
  END IF;
  -- calendar.ts의 날짜 잠금과 같고, 거절할 때 새 날짜 행을 만들지 않는다.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||o.pickup_day::text,41029));
  PERFORM 1 FROM public.calendar_days d WHERE d.shop_id=p_shop AND d.day=o.pickup_day FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT h.id INTO hold_id FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order
    AND h.payment_request_id=p_request AND h.day=o.pickup_day AND h.status='held'
    AND h.hold_key='hold:'||p_order::text||':'||p_request::text FOR UPDATE;
  IF NOT FOUND OR (SELECT count(*) FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order
      AND h.status IN ('held','fixed'))<>1 THEN
    RETURN NULL;
  END IF;

  RETURN p;
END
$lock_first$;

CREATE FUNCTION public.mark_payment_mismatch(p_shop uuid, p_order uuid, p_request uuid,
  p_revision integer, p_at timestamptz, p_amount integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $mark_mismatch$
DECLARE
  p public.payment_requests%ROWTYPE;
BEGIN
  IF p_amount IS NULL OR p_amount<=0 OR p_amount>100000000 THEN RETURN false; END IF;
  p := public.lock_first_payment_for_reconciliation(p_shop,p_order,p_request,p_revision,p_at,'mismatch');
  IF p.id IS NULL OR p_amount=p.amount OR p_amount>p.amount*10 THEN RETURN false; END IF;
  UPDATE public.payment_requests SET status='mismatch',mismatch_amount=p_amount,mismatch_at=p_at,
    arrived_amount=p_amount,arrived_at=p_at,version=version+1 WHERE shop_id=p_shop AND order_id=p_order AND id=p_request;
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at WHERE shop_id=p_shop AND kind='payment_claim'
    AND payment_request_id=p_request AND (order_id=p_order OR order_id IS NULL) AND wait_status IN ('waiting','late')
    AND closed_at IS NULL AND opened_at<=p_at;
  RETURN true;
END
$mark_mismatch$;

-- 기존 앱의 5인자 호출은 아래 6인자 함수의 exact 경로에만 위임한다.
CREATE FUNCTION public.confirm_first_payment(p_shop uuid, p_order uuid, p_request uuid, p_revision integer,
  p_at timestamptz, p_resolution text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $confirm_first$
DECLARE
  o public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
  hold_id uuid;
  payment_id uuid;
  ledger_id uuid;
  due_hours integer;
BEGIN
  IF p_resolution IS NULL OR p_resolution NOT IN ('exact','shortfall_paid','excess_returned') THEN
    RETURN NULL;
  END IF;
  p := public.lock_first_payment_for_reconciliation(p_shop,p_order,p_request,p_revision,p_at,p_resolution);
  IF p.id IS NULL THEN RETURN NULL; END IF;
  SELECT * INTO STRICT o FROM public.orders WHERE shop_id=p_shop AND id=p_order;
  SELECT h.id INTO STRICT hold_id FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order
    AND h.payment_request_id=p_request AND h.day=o.pickup_day AND h.status='held';
  SELECT r.payment_due_hours INTO due_hours FROM public.operating_rules r
    WHERE r.shop_id=p_shop AND r.id=o.operating_rules_id;
  IF NOT FOUND THEN RETURN NULL; END IF;

  UPDATE public.payment_requests SET status='paid',paid_at=p_at,arrived_amount=greatest(p.amount,p.arrived_amount),arrived_at=p_at,version=version+1,
    amount_confirmed_at=CASE WHEN p.needs_amount_confirm AND p.amount_confirmed_at IS NULL THEN p_at ELSE p.amount_confirmed_at END,
    delivered_at=CASE WHEN p.needs_amount_confirm AND p.amount_confirmed_at IS NULL THEN p_at ELSE p.delivered_at END,
    due_at=CASE WHEN p.needs_amount_confirm AND p.amount_confirmed_at IS NULL THEN least(p.due_cap_at,p_at+make_interval(hours=>due_hours)) ELSE p.due_at END
    WHERE shop_id=p_shop AND order_id=p_order AND id=p_request;
  INSERT INTO public.payments(shop_id,order_id,payment_request_id,amount,resolution,confirmed_at)
    VALUES(p_shop,p_order,p_request,p.amount,p_resolution,p_at) RETURNING id INTO payment_id;
  UPDATE public.orders SET status='confirmed',confirmed_payment_id=payment_id,confirmed_at=p_at,updated_at=p_at,lock_version=lock_version+1
    WHERE shop_id=p_shop AND id=p_order;
  UPDATE public.slot_holds SET status='fixed',fixed_at=p_at WHERE shop_id=p_shop AND id=hold_id AND status='held';
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at WHERE shop_id=p_shop AND kind IN ('payment_claim','payment_mismatch')
    AND payment_request_id=p_request AND (order_id=p_order OR order_id IS NULL) AND wait_status IN ('waiting','late')
    AND closed_at IS NULL AND opened_at<=p_at;
  INSERT INTO public.productions(shop_id,order_id,created_at) VALUES(p_shop,p_order,p_at);
  -- A33: 확정을 만든 결제 ID가 장부 이벤트 키의 대상이다.
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,p_order) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT ledger_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=p_order;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||payment_id::text||':confirmed','confirmed',p_at,p_at);
  END IF;
  RETURN payment_id;
END
$confirm_first$;

CREATE OR REPLACE FUNCTION public.confirm_first_payment(p_shop uuid, p_order uuid, p_request uuid, p_revision integer, p_at timestamptz)
RETURNS uuid LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $confirm_exact$
  SELECT public.confirm_first_payment(p_shop,p_order,p_request,p_revision,p_at,'exact');
$confirm_exact$;

REVOKE ALL ON FUNCTION public.lock_first_payment_for_reconciliation(uuid,uuid,uuid,integer,timestamptz,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.mark_payment_mismatch(uuid,uuid,uuid,integer,timestamptz,integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.confirm_first_payment(uuid,uuid,uuid,integer,timestamptz,text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.confirm_first_payment(uuid,uuid,uuid,integer,timestamptz) FROM PUBLIC;
DO $payment_mismatch_acl$
DECLARE
  denied name;
  fn text;
  internal_fn text := 'public.lock_first_payment_for_reconciliation(uuid,uuid,uuid,integer,timestamptz,text)';
BEGIN
  FOREACH fn IN ARRAY ARRAY[internal_fn,
      'public.mark_payment_mismatch(uuid,uuid,uuid,integer,timestamptz,integer)',
      'public.confirm_first_payment(uuid,uuid,uuid,integer,timestamptz,text)',
      'public.confirm_first_payment(uuid,uuid,uuid,integer,timestamptz)'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
      IF fn=internal_fn THEN
        EXECUTE 'REVOKE ALL ON FUNCTION '||fn||' FROM siljang_runtime';
      ELSE
        EXECUTE 'GRANT EXECUTE ON FUNCTION '||fn||' TO siljang_runtime';
      END IF;
    END IF;
    FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role') LOOP
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %I', fn, denied);
      IF pg_catalog.has_function_privilege(denied,fn,'EXECUTE') THEN
        RAISE EXCEPTION '0072: 공개 API 역할에서 앱 함수 권한 상속';
      END IF;
    END LOOP;
  END LOOP;
END
$payment_mismatch_acl$;

-- A22 / TASK-158: 정기 삭제 직전에 누락된 주문 보존 시각만 복구한다.
-- 기존 주문 종료 명령을 교체하지 않고, 실제 종료 시각을 원본 업무에서 다시 판정한다.
CREATE FUNCTION public.settled_order_at(p_shop uuid, p_order uuid)
RETURNS timestamptz LANGUAGE sql STABLE STRICT SET search_path = pg_catalog, pg_temp
AS $settled_order_at$
  WITH target AS (
    SELECT o.id, o.status,
      CASE o.status
        WHEN 'rejected' THEN o.rejected_at
        WHEN 'cancelled' THEN o.cancelled_at
        WHEN 'received' THEN pr.handed_over_at
        WHEN 'no_pickup' THEN pr.no_pickup_at
      END AS terminal_at
    FROM public.orders o
    LEFT JOIN public.productions pr ON pr.shop_id=p_shop AND pr.order_id=o.id
    WHERE o.shop_id=p_shop AND o.id=p_order AND o.finished_at IS NULL
      AND o.personal_data_purged_at IS NULL
      AND o.status IN ('rejected','cancelled','received','no_pickup')
  ), related_handoffs AS (
    SELECT h.id,h.status,h.answered_at,h.closed_at FROM public.handoffs h
    WHERE h.shop_id=p_shop AND (
      p_order IN (h.order_id,h.day_used_order_id,h.limit_used_order_id)
      OR EXISTS (SELECT 1 FROM public.handoff_questions q
        WHERE q.shop_id=p_shop AND q.handoff_id=h.id AND q.order_id=p_order))
  ), related_refunds AS (
    SELECT r.id,r.amount,r.decided_at,r.sent_at FROM public.refunds r
    WHERE r.shop_id=p_shop AND (r.order_id=p_order OR r.cancelled_order_id=p_order
      OR EXISTS (SELECT 1 FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.id=r.issue_report_id AND i.order_id=p_order))
  ), related_tasks AS (
    SELECT t.closed_at FROM public.owner_tasks t
    WHERE t.shop_id=p_shop AND (
      t.order_id=p_order
      OR EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.id=t.payment_request_id AND p.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.id=t.change_request_id AND c.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.id=t.issue_report_id AND i.order_id=p_order)
      OR EXISTS (SELECT 1 FROM related_refunds r WHERE r.id=t.refund_id)
      OR EXISTS (SELECT 1 FROM related_handoffs h WHERE h.id=t.handoff_id))
  )
  SELECT greatest(o.terminal_at,
    (SELECT max(greatest(p.closed_at,p.expired_at,p.paid_at,p.arrived_at,p.claim_rejected_at))
      FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order),
    (SELECT max(greatest(p.confirmed_at,p.voided_at))
      FROM public.payments p WHERE p.shop_id=p_shop AND p.order_id=p_order),
    (SELECT max(greatest(r.decided_at,r.sent_at)) FROM related_refunds r),
    (SELECT max(i.closed_at) FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.order_id=p_order),
    (SELECT max(greatest(c.applied_at,c.closed_at,c.decided_at))
      FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order),
    (SELECT max(t.closed_at) FROM related_tasks t),
    (SELECT max(greatest(h.answered_at,h.closed_at)) FROM related_handoffs h),
    (SELECT max(m.finished_at) FROM public.orders m WHERE m.shop_id=p_shop AND m.remake_of_order_id=p_order))
  FROM target o
  WHERE o.terminal_at IS NOT NULL AND isfinite(o.terminal_at)
    AND NOT EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.status IN ('open','claimed','mismatch'))
    AND NOT EXISTS (SELECT 1 FROM related_refunds r WHERE r.amount>0 AND r.sent_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.order_id=p_order AND i.status<>'closed')
    AND NOT EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order
      AND (c.status IN ('requested','awaiting_difference')
        OR (c.status LIKE 'closed_%' AND c.closed_at IS NULL)))
    AND NOT EXISTS (SELECT 1 FROM public.orders m WHERE m.shop_id=p_shop AND m.remake_of_order_id=p_order AND m.finished_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM related_tasks t WHERE t.closed_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM related_handoffs h WHERE h.status='open')
    -- 확인된 결제는 받은 주문에서 정상 종료 상태다. 취소/거절은 환불 결정(0원 포함)까지 필요하다.
    AND (o.status IN ('received','no_pickup') OR (
      NOT EXISTS (
        SELECT 1 FROM public.payments p
        WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.voided_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.refunds r
            WHERE r.shop_id=p_shop AND r.order_id=p_order AND r.cancelled_order_id=p_order
              AND r.decided_at>=p.confirmed_at))
      AND NOT EXISTS (
        SELECT 1 FROM public.payment_requests p
        WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.arrived_amount>
          coalesce((SELECT sum(a.amount) FROM public.payments a
            WHERE a.shop_id=p_shop AND a.order_id=p_order AND a.payment_request_id=p.id AND a.voided_at IS NULL),0)
          AND NOT EXISTS (SELECT 1 FROM public.refunds r
            WHERE r.shop_id=p_shop AND r.order_id=p_order AND r.payment_request_id=p.id
              AND r.counted_arrived_amount>=p.arrived_amount AND r.decided_at>=p.arrived_at))
    ));
$settled_order_at$;

-- 선점 후 다른 SQL 문에서 다시 판정한다. 업무 행은 잠그지 않고 바쁜 주문은 다음 실행에 넘긴다.
-- caller가 준 시각은 대상의 상한일 뿐, finished_at의 값으로 쓰지 않는다.
CREATE FUNCTION public.finish_settled_order(p_shop uuid, p_order uuid, p_now timestamptz)
RETURNS boolean LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $finish_settled_order$
DECLARE v_at timestamptz;
BEGIN
  IF NOT isfinite(p_now) THEN RETURN false; END IF;
  PERFORM 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id=p_order
    AND o.finished_at IS NULL AND o.personal_data_purged_at IS NULL
    AND o.status IN ('rejected','cancelled','received','no_pickup')
    FOR UPDATE SKIP LOCKED;
  IF NOT FOUND THEN RETURN false; END IF;
  v_at := public.settled_order_at(p_shop,p_order);
  IF v_at IS NULL OR NOT isfinite(v_at) OR v_at>least(p_now,statement_timestamp()) THEN
    RETURN false;
  END IF;
  UPDATE public.orders o SET finished_at=v_at
    WHERE o.shop_id=p_shop AND o.id=p_order AND o.finished_at IS NULL AND o.personal_data_purged_at IS NULL;
  RETURN FOUND;
END
$finish_settled_order$;

-- 아직 열린 업무는 배치를 차지하지 않으며, ID와 판정 시각 외의 내용은 반환하지 않는다.
CREATE FUNCTION public.find_settled_orders(p_now timestamptz, p_limit integer, p_seen uuid[])
RETURNS TABLE(shop_id uuid,id uuid,due_at timestamptz)
LANGUAGE plpgsql STABLE STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $find_settled_orders$
BEGIN
  IF NOT isfinite(p_now) OR p_limit<1 OR p_limit>1000 OR cardinality(p_seen)>100000 THEN RETURN; END IF;
  RETURN QUERY
    WITH candidates AS MATERIALIZED (
      SELECT o.shop_id,o.id,public.settled_order_at(o.shop_id,o.id) AS due_at
      FROM public.orders o
      WHERE o.finished_at IS NULL AND o.personal_data_purged_at IS NULL
        AND o.status IN ('rejected','cancelled','received','no_pickup')
        AND NOT (o.id=ANY(p_seen))
    )
    SELECT c.shop_id,c.id,c.due_at FROM candidates c
    WHERE isfinite(c.due_at) AND c.due_at<=least(p_now,statement_timestamp())
    ORDER BY c.due_at,c.id LIMIT p_limit;
END
$find_settled_orders$;

REVOKE ALL ON FUNCTION public.settled_order_at(uuid,uuid),
  public.finish_settled_order(uuid,uuid,timestamptz),
  public.find_settled_orders(timestamptz,integer,uuid[]) FROM PUBLIC;
DO $finished_order_acl$
DECLARE denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_purge') THEN
    GRANT EXECUTE ON FUNCTION public.finish_settled_order(uuid,uuid,timestamptz),
      public.find_settled_orders(timestamptz,integer,uuid[]) TO siljang_purge;
    -- 커밋 때 기존 지연 제약(orders_remake_finish)이 실행 역할로 두 주문의 관계 ID를 읽는다.
    GRANT SELECT (remake_of_order_id) ON public.orders TO siljang_purge;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_runtime','siljang_purge') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.settled_order_at(uuid,uuid) FROM %I',denied);
    IF denied<>'siljang_purge' THEN
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.finish_settled_order(uuid,uuid,timestamptz), public.find_settled_orders(timestamptz,integer,uuid[]) FROM %I',denied);
    END IF;
    IF pg_catalog.has_function_privilege(denied,'public.settled_order_at(uuid,uuid)','EXECUTE')
      OR (denied<>'siljang_purge' AND (
        pg_catalog.has_function_privilege(denied,'public.finish_settled_order(uuid,uuid,timestamptz)','EXECUTE')
        OR pg_catalog.has_function_privilege(denied,'public.find_settled_orders(timestamptz,integer,uuid[])','EXECUTE'))) THEN
      RAISE EXCEPTION '0073: 보존 시각 복구 함수의 제한 권한 상속';
    END IF;
  END LOOP;
END
$finished_order_acl$;

-- TASK-102 / SPEC-071 / A22·A29·A33: 결제로 확인하지 않는 입금과 해당 대조 할 일만 처리한다.
CREATE FUNCTION public.record_unmatched_payment(p_shop uuid, p_order uuid, p_request uuid,
  p_revision integer, p_at timestamptz, p_amount integer, p_wait_due timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $record_unmatched$
DECLARE
  o public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
  t public.owner_tasks%ROWTYPE;
  sum_arrived integer;
  counted integer;
  refund_cause text;
  task_id uuid;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_request IS NULL OR p_revision IS NULL
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes'
    OR (p_amount IS NOT NULL AND (p_amount<1 OR p_amount>100000000 OR p_wait_due IS NULL
      OR NOT isfinite(p_wait_due) OR p_wait_due<p_at))
    OR (p_amount IS NULL AND p_wait_due IS NOT NULL) THEN
    RETURN false;
  END IF;
  -- 주문 -> 결제 안내 ID 순 -> 해당 할 일. 결제·취소·연장·정기 삭제와 같은 주문 잠금.
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order
    AND personal_data_purged_at IS NULL
    AND (finished_at IS NULL OR finished_at>p_at-interval '30 days')
    AND (cancelled_at IS NULL OR cancelled_at<=p_at)
    AND remake_of_order_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order ORDER BY id FOR UPDATE;
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order AND id=p_request
    AND version=p_revision AND issued_at<=p_at
    AND (arrived_at IS NULL OR arrived_at<=p_at)
    AND (closed_at IS NULL OR closed_at<=p_at)
    AND (paid_at IS NULL OR paid_at<=p_at)
    AND (expired_at IS NULL OR expired_at<=p_at);
  IF NOT FOUND OR NOT (p.status IN ('closed','paid') OR
      (p.status='expired' AND (o.status='cancelled' OR (p.kind='difference' AND EXISTS (
        SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order
          AND c.id=p.change_request_id AND c.status='closed_no_difference' AND c.closed_at<=p_at))))) THEN
    RETURN false;
  END IF;
  -- 서로 다른 주문을 가리키거나 아직 생기지 않은 업무에는 손대지 않는다.
  PERFORM 1 FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.closed_at IS NULL
    AND ((a.payment_request_id=p_request AND a.kind IN ('arrival_check','refund_decision'))
      OR (a.order_id=p_order AND a.kind='refund_decision' AND a.payment_request_id IS NULL))
    ORDER BY a.id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.payment_request_id=p_request
    AND a.kind IN ('arrival_check','refund_decision') AND a.closed_at IS NULL
    AND (a.order_id IS DISTINCT FROM p_order OR a.opened_at>p_at)) THEN RETURN false; END IF;

  IF p_amount IS NULL THEN
    -- 미입금은 금액이 없는 대조 할 일을 닫는 결정이다. 기존 받은 금액이나 결제 확인을 바꾸지 않는다.
    IF p.status='paid' OR p.arrived_amount IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
        AND a.payment_request_id=p_request AND a.kind='arrival_check' AND a.closed_at IS NULL) THEN
      RETURN false;
    END IF;
    UPDATE public.payment_requests SET version=version+1 WHERE shop_id=p_shop AND order_id=p_order AND id=p_request;
  ELSE
    IF coalesce(p.arrived_amount,0)::bigint+p_amount>least(100000000::bigint,p.amount::bigint*10) THEN
      RETURN false;
    END IF;
    sum_arrived := coalesce(p.arrived_amount,0)+p_amount;
    -- 384의 접미사 없는 키도 포함하여 이미 열린 업무(사유·대기 시각·알림)를 재사용한다.
    IF (SELECT count(*) FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
      AND a.payment_request_id=p_request AND a.kind='refund_decision' AND a.closed_at IS NULL)>1 THEN
      RETURN false;
    END IF;
    SELECT * INTO t FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
      AND a.payment_request_id=p_request AND a.kind='refund_decision' AND a.closed_at IS NULL;
    task_id := t.id;
    IF task_id IS NULL THEN
      SELECT coalesce(max(r.counted_arrived_amount),0) INTO counted FROM public.refunds r
        WHERE r.shop_id=p_shop AND r.order_id=p_order AND r.payment_request_id=p_request;
      IF counted>0 OR p.status='paid' THEN
        refund_cause := 'over_received';
      ELSIF o.status='cancelled' AND o.cancel_kind IN ('customer','shop')
        AND p.close_reason='order_cancelled'
        AND ((p.claimed_at IS NOT NULL AND p.claimed_at<=p.closed_at AND p.claim_rejected_at IS NULL)
          OR p.mismatch_at<=p.closed_at) THEN
        IF EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.cancelled_order_id=p_order) THEN
          refund_cause := 'over_received';
        ELSE
          refund_cause := CASE o.cancel_kind WHEN 'customer' THEN 'customer_cancel' ELSE 'shop_cancel' END;
        END IF;
      ELSIF o.status='cancelled' THEN
        refund_cause := 'paid_after_cancel';
      ELSE
        refund_cause := 'over_received';
      END IF;
      -- 취소 API가 결제 안내 없이 주문에만 남긴 취소 환불 업무도 같은 취소의 한 건이다.
      -- 이 입금이 취소의 계산에 드는 경우에만 결제 안내를 연결한다. 확인된 결제의 추가 입금이나
      -- 취소 전에 닫힌 별도 안내는 취소 환불 업무에 합치지 않는다(A29). 사유/이벤트 키/대기/알림은 유지한다.
      IF refund_cause IN ('customer_cancel','shop_cancel') THEN
        IF (SELECT count(*) FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
            AND a.payment_request_id IS NULL AND a.kind='refund_decision' AND a.closed_at IS NULL
            AND a.detail->>'cause'=refund_cause)>1 OR EXISTS (SELECT 1 FROM public.owner_tasks a
              WHERE a.shop_id=p_shop AND a.order_id=p_order AND a.payment_request_id IS NULL
                AND a.kind='refund_decision' AND a.closed_at IS NULL AND a.detail->>'cause'=refund_cause
                AND a.opened_at>p_at) THEN RETURN false; END IF;
        SELECT a.id INTO task_id FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
          AND a.payment_request_id IS NULL AND a.kind='refund_decision' AND a.closed_at IS NULL
          AND a.detail->>'cause'=refund_cause AND a.opened_at<=p_at;
        IF task_id IS NOT NULL THEN
          UPDATE public.owner_tasks SET payment_request_id=p_request WHERE shop_id=p_shop AND id=task_id;
        END IF;
      END IF;
    END IF;

    UPDATE public.payment_requests SET arrived_amount=sum_arrived,arrived_at=p_at,version=version+1
      WHERE shop_id=p_shop AND order_id=p_order AND id=p_request;
    -- A22: "끝난 뒤 늦은 신고나 들어온 입금 대조로 그 주문의 일이 다시 열리면 finished_at을 비우고
    -- ... 다시 끝날 때까지 지우지 않습니다." 결제 안내가 있는 원래 주문만 대상이며 재제작에는 안내가 없다.
    -- 기존 보존 시각이 있었을 때만 주문 revision을 바꾼다. 다른 주문 저장을 불필요하게 막지 않는다.
    UPDATE public.orders SET finished_at=NULL, lock_version=lock_version+1, updated_at=p_at
      WHERE shop_id=p_shop AND id=p_order AND finished_at IS NOT NULL;

    IF task_id IS NULL THEN
      INSERT INTO public.owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,wait_status,wait_due_at,opened_at,detail)
        VALUES(p_shop,'task:refund_decision:'||p_request::text||':'||sum_arrived::text,p_order,p_request,
          'refund_decision','waiting',p_wait_due,p_at,jsonb_build_object('cause',refund_cause)) RETURNING id INTO task_id;
      INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
        VALUES(p_shop,'alert:new_task:'||task_id::text,task_id,'new_task',p_at,p_at);
    END IF;
  END IF;
  -- 현재 안내의 대조만 닫고, 끝난 시각이 비어 있으면 0073 정기 복구가 실제 업무 종료 시각으로 채운다.
  UPDATE public.owner_tasks SET closed_at=p_at, detail=coalesce(detail,'{}'::jsonb)||
    jsonb_build_object('result',CASE WHEN p_amount IS NULL THEN 'not_received' ELSE 'arrived' END)
    WHERE shop_id=p_shop AND order_id=p_order AND payment_request_id=p_request
      AND kind='arrival_check' AND closed_at IS NULL;
  RETURN true;
END
$record_unmatched$;

REVOKE ALL ON FUNCTION public.record_unmatched_payment(uuid,uuid,uuid,integer,timestamptz,integer,timestamptz) FROM PUBLIC;
DO $unmatched_payment_acl$
DECLARE denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.record_unmatched_payment(uuid,uuid,uuid,integer,timestamptz,integer,timestamptz) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.record_unmatched_payment(uuid,uuid,uuid,integer,timestamptz,integer,timestamptz) FROM %I',denied);
    IF pg_catalog.has_function_privilege(denied,'public.record_unmatched_payment(uuid,uuid,uuid,integer,timestamptz,integer,timestamptz)','EXECUTE') THEN
      RAISE EXCEPTION '0074: 제한 함수의 공개 역할 실행 권한 상속';
    END IF;
  END LOOP;
END
$unmatched_payment_acl$;

-- TASK-101 / SPEC-070 / A17·A33: 제작 전 첫/다시 낸 결제 확인만 취소한다.
CREATE FUNCTION public.void_first_payment(p_shop uuid,p_order uuid,p_request uuid,p_revision integer,
  p_at timestamptz,p_reason text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $void_first$
DECLARE
  o public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
  v public.payments%ROWTYPE;
  hold_id uuid;
  production_id uuid;
  ledger_id uuid;
  undo_amount_confirm boolean;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_request IS NULL OR p_revision IS NULL
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes'
    OR p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 200 THEN RETURN NULL; END IF;
  -- 주문 -> 모든 결제 안내(ID 순) -> 날짜 -> 제작 행. 실패하는 검사는 쓰기보다 먼저 끝낸다.
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order AND status='confirmed'
    AND personal_data_purged_at IS NULL AND finished_at IS NULL AND remake_of_order_id IS NULL
    AND confirmed_payment_id IS NOT NULL AND confirmed_at<=p_at AND updated_at<=p_at FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order ORDER BY id FOR UPDATE;
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order AND id=p_request
    AND version=p_revision AND kind IN ('first','reissue') AND status='paid' AND paid_at<=p_at
    AND arrived_amount=amount AND arrived_at<=p_at AND expired_at IS NULL AND amount_declined_at IS NULL;
  IF NOT FOUND OR p.amount<>o.amount THEN RETURN NULL; END IF;
  SELECT * INTO v FROM public.payments WHERE shop_id=p_shop AND order_id=p_order AND payment_request_id=p_request
    AND id=o.confirmed_payment_id AND voided_at IS NULL AND amount=p.amount AND confirmed_at=p.paid_at
    AND confirmed_at=o.confirmed_at AND confirmed_at<=p_at FOR UPDATE;
  IF NOT FOUND OR v.resolution='excess_returned'
    OR EXISTS (SELECT 1 FROM public.payments x WHERE x.shop_id=p_shop AND x.order_id=p_order AND x.id<>v.id AND x.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.payment_requests x WHERE x.shop_id=p_shop AND x.order_id=p_order AND x.id<>p_request AND x.status IN ('open','claimed','mismatch','paid'))
    OR EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.status IN ('requested','awaiting_difference','applied'))
    OR EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.order_id=p_order)
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.kind='refund_decision' AND t.closed_at IS NULL
      AND (t.order_id=p_order OR EXISTS (SELECT 1 FROM public.payment_requests x WHERE x.shop_id=p_shop AND x.order_id=p_order AND x.id=t.payment_request_id)))
    THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||o.pickup_day::text,41029));
  PERFORM 1 FROM public.calendar_days d WHERE d.shop_id=p_shop AND d.day=o.pickup_day FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT h.id INTO hold_id FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order
    AND h.payment_request_id=p_request AND h.day=o.pickup_day AND h.status='fixed'
    AND h.fixed_at<=p_at AND h.hold_key='hold:'||p_order::text||':'||p_request::text FOR UPDATE;
  IF NOT FOUND OR (SELECT count(*) FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed'))<>1 THEN RETURN NULL; END IF;
  SELECT pr.id INTO production_id FROM public.productions pr WHERE pr.shop_id=p_shop AND pr.order_id=p_order
    AND pr.created_at<=p_at AND pr.custom_material_ordered_at IS NULL AND pr.production_started_at IS NULL
    AND pr.completed_at IS NULL AND pr.handed_over_at IS NULL AND pr.no_pickup_at IS NULL AND pr.discarded_at IS NULL
    AND NOT pr.changed_after_start FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- 실제 손님 새 금액 확인은 유지한다. 잘못 확인한 결제가 대신 남긴 확인과 시계만 원복한다.
  undo_amount_confirm := p.needs_amount_confirm AND p.amount_confirmed_at=v.confirmed_at
    AND NOT EXISTS (SELECT 1 FROM public.confirm_cards k WHERE k.shop_id=p_shop AND k.id=p.amount_card_id
      AND k.order_id=p_order AND k.kind='amount_confirm' AND k.used_at=p.amount_confirmed_at
      AND k.outcome='done' AND k.payload->'result'->>'outcome'='amount_confirmed');
  IF undo_amount_confirm AND p.claimed_at IS NOT NULL THEN RETURN NULL; END IF;

  UPDATE public.payments SET voided_at=p_at,void_reason=p_reason WHERE shop_id=p_shop AND id=v.id;
  UPDATE public.payment_requests SET status='open',paid_at=NULL,arrived_amount=NULL,arrived_at=NULL,
    mismatch_amount=NULL,mismatch_at=NULL,version=version+1,
    amount_confirmed_at=CASE WHEN undo_amount_confirm THEN NULL ELSE p.amount_confirmed_at END,
    delivered_at=CASE WHEN undo_amount_confirm THEN NULL ELSE p.delivered_at END,
    due_at=CASE WHEN undo_amount_confirm THEN p.due_cap_at ELSE p.due_at END
    WHERE shop_id=p_shop AND id=p_request AND order_id=p_order;
  UPDATE public.orders SET status='awaiting_payment',confirmed_payment_id=NULL,confirmed_at=NULL,updated_at=p_at,lock_version=lock_version+1
    WHERE shop_id=p_shop AND id=p_order;
  UPDATE public.slot_holds SET status='held',fixed_at=NULL WHERE shop_id=p_shop AND id=hold_id;
  DELETE FROM public.productions WHERE shop_id=p_shop AND id=production_id;
  -- 전송이 끝났거나 콜백이 선점한 안내는 전송 규칙에 맡긴다. 그 외 옛 확정 안내는 폐기한다.
  UPDATE public.notifications n SET status='dropped',next_attempt_at=NULL,reply_claim_id=NULL,reply_claim_until=NULL
    WHERE n.shop_id=p_shop AND n.order_id=p_order AND n.kind='order_confirmed' AND n.sent_at IS NULL
      AND n.status IN ('pending','retrying','deferred') AND (n.reply_claim_until IS NULL OR n.reply_claim_until<=p_at)
      AND (n.event_key='notice:'||v.id::text||':order_confirmed' OR
        (n.event_key='notice:'||p_order::text||':order_confirmed' AND NOT EXISTS (
          SELECT 1 FROM public.payments prior WHERE prior.shop_id=p_shop AND prior.order_id=p_order AND prior.id<>v.id AND prior.voided_at IS NOT NULL)));
  -- 결제 확인으로 폐기됐던 미전달 결제 안내는 다음 대화에서 다시 확인할 수 있게 한다.
  IF p.delivered_at IS NULL OR undo_amount_confirm THEN
    UPDATE public.notifications n SET status='deferred',next_attempt_at=NULL
      WHERE n.shop_id=p_shop AND n.order_id=p_order AND n.kind='payment_request' AND n.status='dropped'
        AND n.sent_at IS NULL AND n.event_key='notice:'||p_request::text||':payment_request';
  END IF;
  -- SPEC-064: 각 이벤트는 보존하고 장부 실행기는 그 주문의 최신 값으로 적는다.
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,p_order) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT ledger_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=p_order;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||v.id::text||':payment_voided','payment_voided',p_at,p_at);
  END IF;
  RETURN v.id;
END
$void_first$;

REVOKE ALL ON FUNCTION public.void_first_payment(uuid,uuid,uuid,integer,timestamptz,text) FROM PUBLIC;
DO $void_payment_acl$
DECLARE denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.void_first_payment(uuid,uuid,uuid,integer,timestamptz,text) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.void_first_payment(uuid,uuid,uuid,integer,timestamptz,text) FROM %I',denied);
    IF pg_catalog.has_function_privilege(denied,'public.void_first_payment(uuid,uuid,uuid,integer,timestamptz,text)','EXECUTE') THEN
      RAISE EXCEPTION '0075: 제한 함수의 공개 역할 실행 권한 상속';
    END IF;
  END LOOP;
END
$void_payment_acl$;

-- 확인 취소 이전에 이미 답한 요청은 연장/취소에서 다시 대조하지 않는다.
CREATE OR REPLACE FUNCTION public.cancel_unpaid_overdue_order(p_shop uuid, p_order uuid, p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $cancel_unpaid_overdue$
DECLARE
  row_id uuid;
  old public.payment_requests%ROWTYPE;
  unresolved boolean;
  arrival_task uuid;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_at IS NULL OR NOT isfinite(p_at)
    OR p_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id=p_order
    AND o.status='payment_overdue' AND o.personal_data_purged_at IS NULL
    AND o.remake_of_order_id IS NULL AND o.confirmed_payment_id IS NULL AND o.finished_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  -- 주문 다음에 결제 안내를 잠근다. 정해진 결제나 살아 있는 자리에는 손대지 않는다.
  PERFORM 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order ORDER BY p.id FOR UPDATE;
  SELECT p.* INTO old FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
    AND p.kind<>'difference' ORDER BY p.issued_at DESC,p.id DESC LIMIT 1;
  IF NOT FOUND THEN RETURN false; END IF;
  IF old.expired_at IS NULL OR old.expired_at>p_at OR old.arrived_amount IS NOT NULL
    OR (old.claimed_at IS NOT NULL AND old.claimed_at>p_at)
    OR NOT (old.status='expired' OR (old.status='claimed' AND old.claimed_at>=old.due_at
        AND old.claim_rejected_at IS NULL))
    OR EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
       AND p.id<>old.id AND p.status IN ('open','claimed','mismatch','paid'))
    OR EXISTS (SELECT 1 FROM public.payments p WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed'))
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.closed_at IS NULL AND t.opened_at>p_at AND
       ((t.kind='payment_overdue' AND t.order_id=p_order) OR (t.kind='payment_claim' AND t.payment_request_id=old.id
         AND (t.order_id IS NULL OR t.order_id=p_order)))) THEN
    RETURN false;
  END IF;
  unresolved := old.claimed_at IS NOT NULL AND old.claim_rejected_at IS NULL
    AND NOT EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order
      AND v.payment_request_id=old.id AND v.voided_at>=old.claimed_at);
  -- 이미 자리 보호가 끝난 확인 요청만 처리하고, 대조할 입금이 있으면 보존 시계를 시작하지 않는다.
  IF unresolved AND old.claimed_at<old.due_at AND old.expired_at<old.due_cap_at THEN
    RETURN false;
  END IF;
  -- 기존 키가 다른 업무에 붙어 있는 경우에는 쓰기 전에 거절한다.
  IF unresolved AND EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop
       AND t.event_key='task:arrival_check:'||old.id::text
       AND (t.order_id IS DISTINCT FROM p_order OR t.payment_request_id IS DISTINCT FROM old.id
         OR t.kind<>'arrival_check' OR t.closed_at IS NOT NULL OR t.opened_at>p_at)) THEN
    RETURN false;
  END IF;

  IF unresolved THEN
    UPDATE public.payment_requests p SET status='closed',closed_at=p_at,close_reason='order_cancelled',version=version+1
      WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.id=old.id;
    UPDATE public.owner_tasks t SET closed_at=p_at,
      wait_status=CASE WHEN t.wait_status IS NULL THEN NULL ELSE 'answered' END
      WHERE t.shop_id=p_shop AND (t.order_id IS NULL OR t.order_id=p_order) AND t.payment_request_id=old.id
        AND t.kind='payment_claim' AND t.closed_at IS NULL;
    INSERT INTO public.owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,opened_at)
      VALUES(p_shop,'task:arrival_check:'||old.id::text,p_order,old.id,'arrival_check',p_at)
      ON CONFLICT(shop_id,event_key) DO NOTHING;
    SELECT t.id INTO STRICT arrival_task FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
      AND t.payment_request_id=old.id AND t.kind='arrival_check' AND t.event_key='task:arrival_check:'||old.id::text;
    INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
      VALUES(p_shop,'alert:new_task:'||arrival_task::text,arrival_task,'new_task',p_at,p_at)
      ON CONFLICT(shop_id,event_key) DO NOTHING;
  END IF;
  UPDATE public.orders o SET status='cancelled',cancel_kind='no_payment',cancelled_at=p_at,
    updated_at=p_at,lock_version=lock_version+1 WHERE o.shop_id=p_shop AND o.id=p_order;
  UPDATE public.owner_tasks t SET closed_at=p_at WHERE t.shop_id=p_shop AND t.order_id=p_order
    AND t.kind='payment_overdue' AND t.closed_at IS NULL;
  -- A22: 취소와 개인정보 보존 시계의 시작은 다르다. 다른 열린 일이 있으면 아직 끝나지 않았다.
  UPDATE public.orders o SET finished_at=p_at WHERE o.shop_id=p_shop AND o.id=p_order
    AND NOT EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.order_id=p_order AND r.amount>0 AND r.sent_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.order_id=p_order AND i.status<>'closed')
    AND NOT EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.status IN ('requested','awaiting_difference'))
    AND NOT EXISTS (SELECT 1 FROM public.orders m WHERE m.shop_id=p_shop AND m.remake_of_order_id=p_order AND m.finished_at IS NULL)
    AND NOT EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.closed_at IS NULL AND (
      t.order_id=p_order
      OR EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.id=t.payment_request_id AND p.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.id=t.change_request_id AND c.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.issue_reports i WHERE i.shop_id=p_shop AND i.id=t.issue_report_id AND i.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.id=t.refund_id AND r.order_id=p_order)
      OR EXISTS (SELECT 1 FROM public.handoffs h WHERE h.shop_id=p_shop AND h.id=t.handoff_id AND h.order_id=p_order)));
  -- SPEC-064/R3: 연결이 있는 가게에만 작성 대기를 남기고 실제 장부 쓰기 허용 설정은 바꾸지 않는다.
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,p_order) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT row_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=p_order;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,row_id,'ledger:'||p_order::text||':cancelled','cancelled',p_at,p_at)
      ON CONFLICT(shop_id,event_key) DO NOTHING;
  END IF;
  RETURN true;
END
$cancel_unpaid_overdue$;

-- 확인 취소 이전에 이미 답한 요청은 연장/취소에서 다시 대조하지 않는다.
CREATE OR REPLACE FUNCTION public.close_reissued_payment_overdue_task(p_shop uuid, p_order uuid, p_old uuid, p_new uuid, p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $close_reissued_payment_overdue$
DECLARE
  inherited boolean;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_old IS NULL OR p_new IS NULL OR p_old=p_new
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id=p_order
    AND o.status='awaiting_payment' AND o.updated_at=p_at AND o.pickup_at>p_at
    AND o.personal_data_purged_at IS NULL AND o.confirmed_payment_id IS NULL AND o.remake_of_order_id IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
    AND p.id IN(p_old,p_new) ORDER BY p.id FOR UPDATE;
  SELECT old.status='closed' INTO inherited FROM public.payment_requests old
    JOIN public.payment_requests new ON new.shop_id=old.shop_id AND new.order_id=old.order_id
    WHERE old.shop_id=p_shop AND old.order_id=p_order AND old.id=p_old AND old.kind<>'difference'
    AND old.expired_at<=p_at AND old.arrived_amount IS NULL
    AND (old.claimed_at IS NULL OR old.claimed_at<=p_at)
    AND new.id=p_new AND new.kind='reissue' AND new.event_key='pay:'||p_old::text||':reissue'
    AND new.amount=old.amount AND new.requested_amount IS NOT DISTINCT FROM old.requested_amount
    AND new.needs_amount_confirm=(old.needs_amount_confirm AND old.amount_confirmed_at IS NULL)
    AND new.issued_at=p_at AND new.due_at=new.due_cap_at AND new.due_at>p_at AND new.delivered_at IS NULL
    AND new.arrived_amount IS NULL AND new.claim_rejected_at IS NULL
    AND ((old.status='expired' AND (old.claimed_at IS NULL OR old.claim_rejected_at IS NOT NULL OR EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.payment_request_id=old.id AND v.voided_at>=old.claimed_at))
          AND new.status='open' AND new.claimed_at IS NULL AND new.depositor_name IS NULL)
       OR (old.status='closed' AND old.closed_at=p_at AND old.close_reason='superseded'
          AND old.claimed_at IS NOT NULL AND old.claim_rejected_at IS NULL AND old.depositor_name IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.payment_request_id=old.id AND v.voided_at>=old.claimed_at)
          AND (old.claimed_at>=old.due_at OR old.expired_at>=old.due_cap_at)
          AND new.status='claimed' AND new.claimed_at=p_at AND new.claim_card_id IS NULL
          AND new.depositor_name=old.depositor_name AND NOT new.needs_amount_confirm))
    AND old.id=(SELECT p.id FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
       AND p.kind<>'difference' AND p.id<>p_new ORDER BY p.issued_at DESC,p.id DESC LIMIT 1);
  IF NOT FOUND
    OR NOT EXISTS (SELECT 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order
       AND h.payment_request_id=p_new AND h.status='held')
    OR EXISTS (SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
       AND p.id<>p_new AND p.status IN ('open','claimed','mismatch','paid'))
    OR EXISTS (SELECT 1 FROM public.payments p WHERE p.shop_id=p_shop AND p.order_id=p_order AND p.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND (t.order_id IS NULL OR t.order_id=p_order)
       AND t.payment_request_id=p_old AND t.kind='payment_claim' AND t.closed_at IS NULL AND t.opened_at>p_at) THEN
    RETURN false;
  END IF;
  IF inherited AND EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop
       AND t.payment_request_id=p_old AND t.kind='arrival_check' AND t.closed_at IS NULL) THEN
    RETURN false;
  END IF;
  PERFORM 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
    AND t.payment_request_id=p_old AND t.kind='payment_overdue'
    AND t.event_key='task:payment_overdue:'||p_old::text AND t.closed_at IS NULL AND t.opened_at<=p_at FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.owner_tasks t SET closed_at=p_at
    WHERE t.shop_id=p_shop AND t.order_id=p_order AND t.payment_request_id=p_old
      AND t.kind='payment_overdue' AND t.event_key='task:payment_overdue:'||p_old::text
      AND t.closed_at IS NULL AND t.opened_at<=p_at;
  IF inherited THEN
    UPDATE public.owner_tasks t SET closed_at=p_at,
      wait_status=CASE WHEN t.wait_status IS NULL THEN NULL ELSE 'answered' END
      WHERE t.shop_id=p_shop AND (t.order_id IS NULL OR t.order_id=p_order) AND t.payment_request_id=p_old
        AND t.kind='payment_claim' AND t.closed_at IS NULL;
  END IF;
  RETURN true;
END
$close_reissued_payment_overdue$;

-- SPEC-071: 확인 취소로 이미 처리된 요청은 취소 시점의 미대조 요청이 아니다.
CREATE OR REPLACE FUNCTION public.record_unmatched_payment(p_shop uuid, p_order uuid, p_request uuid,
  p_revision integer, p_at timestamptz, p_amount integer, p_wait_due timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $record_unmatched$
DECLARE
  o public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
  t public.owner_tasks%ROWTYPE;
  sum_arrived integer;
  counted integer;
  refund_cause text;
  task_id uuid;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_request IS NULL OR p_revision IS NULL
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes'
    OR (p_amount IS NOT NULL AND (p_amount<1 OR p_amount>100000000 OR p_wait_due IS NULL
      OR NOT isfinite(p_wait_due) OR p_wait_due<p_at))
    OR (p_amount IS NULL AND p_wait_due IS NOT NULL) THEN
    RETURN false;
  END IF;
  -- 주문 -> 결제 안내 ID 순 -> 해당 할 일. 결제·취소·연장·정기 삭제와 같은 주문 잠금.
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order
    AND personal_data_purged_at IS NULL
    AND (finished_at IS NULL OR finished_at>p_at-interval '30 days')
    AND (cancelled_at IS NULL OR cancelled_at<=p_at)
    AND remake_of_order_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order ORDER BY id FOR UPDATE;
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order AND id=p_request
    AND version=p_revision AND issued_at<=p_at
    AND (arrived_at IS NULL OR arrived_at<=p_at)
    AND (closed_at IS NULL OR closed_at<=p_at)
    AND (paid_at IS NULL OR paid_at<=p_at)
    AND (expired_at IS NULL OR expired_at<=p_at);
  IF NOT FOUND OR NOT (p.status IN ('closed','paid') OR
      (p.status='expired' AND (o.status='cancelled' OR (p.kind='difference' AND EXISTS (
        SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order
          AND c.id=p.change_request_id AND c.status='closed_no_difference' AND c.closed_at<=p_at))))) THEN
    RETURN false;
  END IF;
  -- 서로 다른 주문을 가리키거나 아직 생기지 않은 업무에는 손대지 않는다.
  PERFORM 1 FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.closed_at IS NULL
    AND ((a.payment_request_id=p_request AND a.kind IN ('arrival_check','refund_decision'))
      OR (a.order_id=p_order AND a.kind='refund_decision' AND a.payment_request_id IS NULL))
    ORDER BY a.id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.payment_request_id=p_request
    AND a.kind IN ('arrival_check','refund_decision') AND a.closed_at IS NULL
    AND (a.order_id IS DISTINCT FROM p_order OR a.opened_at>p_at)) THEN RETURN false; END IF;

  IF p_amount IS NULL THEN
    -- 미입금은 금액이 없는 대조 할 일을 닫는 결정이다. 기존 받은 금액이나 결제 확인을 바꾸지 않는다.
    IF p.status='paid' OR p.arrived_amount IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
        AND a.payment_request_id=p_request AND a.kind='arrival_check' AND a.closed_at IS NULL) THEN
      RETURN false;
    END IF;
    UPDATE public.payment_requests SET version=version+1 WHERE shop_id=p_shop AND order_id=p_order AND id=p_request;
  ELSE
    IF coalesce(p.arrived_amount,0)::bigint+p_amount>least(100000000::bigint,p.amount::bigint*10) THEN
      RETURN false;
    END IF;
    sum_arrived := coalesce(p.arrived_amount,0)+p_amount;
    -- 384의 접미사 없는 키도 포함하여 이미 열린 업무(사유·대기 시각·알림)를 재사용한다.
    IF (SELECT count(*) FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
      AND a.payment_request_id=p_request AND a.kind='refund_decision' AND a.closed_at IS NULL)>1 THEN
      RETURN false;
    END IF;
    SELECT * INTO t FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
      AND a.payment_request_id=p_request AND a.kind='refund_decision' AND a.closed_at IS NULL;
    task_id := t.id;
    IF task_id IS NULL THEN
      SELECT coalesce(max(r.counted_arrived_amount),0) INTO counted FROM public.refunds r
        WHERE r.shop_id=p_shop AND r.order_id=p_order AND r.payment_request_id=p_request;
      IF counted>0 OR p.status='paid' THEN
        refund_cause := 'over_received';
      ELSIF o.status='cancelled' AND o.cancel_kind IN ('customer','shop')
        AND p.close_reason='order_cancelled'
        AND ((p.claimed_at IS NOT NULL AND p.claimed_at<=p.closed_at AND p.claim_rejected_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.payment_request_id=p.id AND v.voided_at>=p.claimed_at))
          OR p.mismatch_at<=p.closed_at) THEN
        IF EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.cancelled_order_id=p_order) THEN
          refund_cause := 'over_received';
        ELSE
          refund_cause := CASE o.cancel_kind WHEN 'customer' THEN 'customer_cancel' ELSE 'shop_cancel' END;
        END IF;
      ELSIF o.status='cancelled' THEN
        refund_cause := 'paid_after_cancel';
      ELSE
        refund_cause := 'over_received';
      END IF;
      -- 취소 API가 결제 안내 없이 주문에만 남긴 취소 환불 업무도 같은 취소의 한 건이다.
      -- 이 입금이 취소의 계산에 드는 경우에만 결제 안내를 연결한다. 확인된 결제의 추가 입금이나
      -- 취소 전에 닫힌 별도 안내는 취소 환불 업무에 합치지 않는다(A29). 사유/이벤트 키/대기/알림은 유지한다.
      IF refund_cause IN ('customer_cancel','shop_cancel') THEN
        IF (SELECT count(*) FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
            AND a.payment_request_id IS NULL AND a.kind='refund_decision' AND a.closed_at IS NULL
            AND a.detail->>'cause'=refund_cause)>1 OR EXISTS (SELECT 1 FROM public.owner_tasks a
              WHERE a.shop_id=p_shop AND a.order_id=p_order AND a.payment_request_id IS NULL
                AND a.kind='refund_decision' AND a.closed_at IS NULL AND a.detail->>'cause'=refund_cause
                AND a.opened_at>p_at) THEN RETURN false; END IF;
        SELECT a.id INTO task_id FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
          AND a.payment_request_id IS NULL AND a.kind='refund_decision' AND a.closed_at IS NULL
          AND a.detail->>'cause'=refund_cause AND a.opened_at<=p_at;
        IF task_id IS NOT NULL THEN
          UPDATE public.owner_tasks SET payment_request_id=p_request WHERE shop_id=p_shop AND id=task_id;
        END IF;
      END IF;
    END IF;

    UPDATE public.payment_requests SET arrived_amount=sum_arrived,arrived_at=p_at,version=version+1
      WHERE shop_id=p_shop AND order_id=p_order AND id=p_request;
    -- A22: "끝난 뒤 늦은 신고나 들어온 입금 대조로 그 주문의 일이 다시 열리면 finished_at을 비우고
    -- ... 다시 끝날 때까지 지우지 않습니다." 결제 안내가 있는 원래 주문만 대상이며 재제작에는 안내가 없다.
    -- 기존 보존 시각이 있었을 때만 주문 revision을 바꾼다. 다른 주문 저장을 불필요하게 막지 않는다.
    UPDATE public.orders SET finished_at=NULL, lock_version=lock_version+1, updated_at=p_at
      WHERE shop_id=p_shop AND id=p_order AND finished_at IS NOT NULL;

    IF task_id IS NULL THEN
      INSERT INTO public.owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,wait_status,wait_due_at,opened_at,detail)
        VALUES(p_shop,'task:refund_decision:'||p_request::text||':'||sum_arrived::text,p_order,p_request,
          'refund_decision','waiting',p_wait_due,p_at,jsonb_build_object('cause',refund_cause)) RETURNING id INTO task_id;
      INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
        VALUES(p_shop,'alert:new_task:'||task_id::text,task_id,'new_task',p_at,p_at);
    END IF;
  END IF;
  -- 현재 안내의 대조만 닫고, 끝난 시각이 비어 있으면 0073 정기 복구가 실제 업무 종료 시각으로 채운다.
  UPDATE public.owner_tasks SET closed_at=p_at, detail=coalesce(detail,'{}'::jsonb)||
    jsonb_build_object('result',CASE WHEN p_amount IS NULL THEN 'not_received' ELSE 'arrived' END)
    WHERE shop_id=p_shop AND order_id=p_order AND payment_request_id=p_request
      AND kind='arrival_check' AND closed_at IS NULL;
  RETURN true;
END
$record_unmatched$;

-- TASK-123: 입금 대조 때마다 주문 revision을 올린다(미입금은 그대로). 0075의 UPDATE 조건 한 줄만 변경.
CREATE OR REPLACE FUNCTION public.record_unmatched_payment(p_shop uuid, p_order uuid, p_request uuid,
  p_revision integer, p_at timestamptz, p_amount integer, p_wait_due timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $record_unmatched$
DECLARE
  o public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
  t public.owner_tasks%ROWTYPE;
  sum_arrived integer;
  counted integer;
  refund_cause text;
  task_id uuid;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_request IS NULL OR p_revision IS NULL
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes'
    OR (p_amount IS NOT NULL AND (p_amount<1 OR p_amount>100000000 OR p_wait_due IS NULL
      OR NOT isfinite(p_wait_due) OR p_wait_due<p_at))
    OR (p_amount IS NULL AND p_wait_due IS NOT NULL) THEN
    RETURN false;
  END IF;
  -- 주문 -> 결제 안내 ID 순 -> 해당 할 일. 결제·취소·연장·정기 삭제와 같은 주문 잠금.
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order
    AND personal_data_purged_at IS NULL
    AND (finished_at IS NULL OR finished_at>p_at-interval '30 days')
    AND (cancelled_at IS NULL OR cancelled_at<=p_at)
    AND remake_of_order_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order ORDER BY id FOR UPDATE;
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order AND id=p_request
    AND version=p_revision AND issued_at<=p_at
    AND (arrived_at IS NULL OR arrived_at<=p_at)
    AND (closed_at IS NULL OR closed_at<=p_at)
    AND (paid_at IS NULL OR paid_at<=p_at)
    AND (expired_at IS NULL OR expired_at<=p_at);
  IF NOT FOUND OR NOT (p.status IN ('closed','paid') OR
      (p.status='expired' AND (o.status='cancelled' OR (p.kind='difference' AND EXISTS (
        SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order
          AND c.id=p.change_request_id AND c.status='closed_no_difference' AND c.closed_at<=p_at))))) THEN
    RETURN false;
  END IF;
  -- 서로 다른 주문을 가리키거나 아직 생기지 않은 업무에는 손대지 않는다.
  PERFORM 1 FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.closed_at IS NULL
    AND ((a.payment_request_id=p_request AND a.kind IN ('arrival_check','refund_decision'))
      OR (a.order_id=p_order AND a.kind='refund_decision' AND a.payment_request_id IS NULL))
    ORDER BY a.id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.payment_request_id=p_request
    AND a.kind IN ('arrival_check','refund_decision') AND a.closed_at IS NULL
    AND (a.order_id IS DISTINCT FROM p_order OR a.opened_at>p_at)) THEN RETURN false; END IF;

  IF p_amount IS NULL THEN
    -- 미입금은 금액이 없는 대조 할 일을 닫는 결정이다. 기존 받은 금액이나 결제 확인을 바꾸지 않는다.
    IF p.status='paid' OR p.arrived_amount IS NOT NULL OR NOT EXISTS (
      SELECT 1 FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
        AND a.payment_request_id=p_request AND a.kind='arrival_check' AND a.closed_at IS NULL) THEN
      RETURN false;
    END IF;
    UPDATE public.payment_requests SET version=version+1 WHERE shop_id=p_shop AND order_id=p_order AND id=p_request;
  ELSE
    IF coalesce(p.arrived_amount,0)::bigint+p_amount>least(100000000::bigint,p.amount::bigint*10) THEN
      RETURN false;
    END IF;
    sum_arrived := coalesce(p.arrived_amount,0)+p_amount;
    -- 384의 접미사 없는 키도 포함하여 이미 열린 업무(사유·대기 시각·알림)를 재사용한다.
    IF (SELECT count(*) FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
      AND a.payment_request_id=p_request AND a.kind='refund_decision' AND a.closed_at IS NULL)>1 THEN
      RETURN false;
    END IF;
    SELECT * INTO t FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
      AND a.payment_request_id=p_request AND a.kind='refund_decision' AND a.closed_at IS NULL;
    task_id := t.id;
    IF task_id IS NULL THEN
      SELECT coalesce(max(r.counted_arrived_amount),0) INTO counted FROM public.refunds r
        WHERE r.shop_id=p_shop AND r.order_id=p_order AND r.payment_request_id=p_request;
      IF counted>0 OR p.status='paid' THEN
        refund_cause := 'over_received';
      ELSIF o.status='cancelled' AND o.cancel_kind IN ('customer','shop')
        AND p.close_reason='order_cancelled'
        AND ((p.claimed_at IS NOT NULL AND p.claimed_at<=p.closed_at AND p.claim_rejected_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.payment_request_id=p.id AND v.voided_at>=p.claimed_at))
          OR p.mismatch_at<=p.closed_at) THEN
        IF EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.cancelled_order_id=p_order) THEN
          refund_cause := 'over_received';
        ELSE
          refund_cause := CASE o.cancel_kind WHEN 'customer' THEN 'customer_cancel' ELSE 'shop_cancel' END;
        END IF;
      ELSIF o.status='cancelled' THEN
        refund_cause := 'paid_after_cancel';
      ELSE
        refund_cause := 'over_received';
      END IF;
      -- 취소 API가 결제 안내 없이 주문에만 남긴 취소 환불 업무도 같은 취소의 한 건이다.
      -- 이 입금이 취소의 계산에 드는 경우에만 결제 안내를 연결한다. 확인된 결제의 추가 입금이나
      -- 취소 전에 닫힌 별도 안내는 취소 환불 업무에 합치지 않는다(A29). 사유/이벤트 키/대기/알림은 유지한다.
      IF refund_cause IN ('customer_cancel','shop_cancel') THEN
        IF (SELECT count(*) FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
            AND a.payment_request_id IS NULL AND a.kind='refund_decision' AND a.closed_at IS NULL
            AND a.detail->>'cause'=refund_cause)>1 OR EXISTS (SELECT 1 FROM public.owner_tasks a
              WHERE a.shop_id=p_shop AND a.order_id=p_order AND a.payment_request_id IS NULL
                AND a.kind='refund_decision' AND a.closed_at IS NULL AND a.detail->>'cause'=refund_cause
                AND a.opened_at>p_at) THEN RETURN false; END IF;
        SELECT a.id INTO task_id FROM public.owner_tasks a WHERE a.shop_id=p_shop AND a.order_id=p_order
          AND a.payment_request_id IS NULL AND a.kind='refund_decision' AND a.closed_at IS NULL
          AND a.detail->>'cause'=refund_cause AND a.opened_at<=p_at;
        IF task_id IS NOT NULL THEN
          UPDATE public.owner_tasks SET payment_request_id=p_request WHERE shop_id=p_shop AND id=task_id;
        END IF;
      END IF;
    END IF;

    UPDATE public.payment_requests SET arrived_amount=sum_arrived,arrived_at=p_at,version=version+1
      WHERE shop_id=p_shop AND order_id=p_order AND id=p_request;
    -- A22: "끝난 뒤 늦은 신고나 들어온 입금 대조로 그 주문의 일이 다시 열리면 finished_at을 비우고
    -- ... 다시 끝날 때까지 지우지 않습니다." 결제 안내가 있는 원래 주문만 대상이며 재제작에는 안내가 없다.
    -- 기존 보존 시각이 있었을 때만 주문 revision을 바꾼다. 다른 주문 저장을 불필요하게 막지 않는다.
    UPDATE public.orders SET finished_at=NULL, lock_version=lock_version+1, updated_at=p_at
      WHERE shop_id=p_shop AND id=p_order;

    IF task_id IS NULL THEN
      INSERT INTO public.owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,wait_status,wait_due_at,opened_at,detail)
        VALUES(p_shop,'task:refund_decision:'||p_request::text||':'||sum_arrived::text,p_order,p_request,
          'refund_decision','waiting',p_wait_due,p_at,jsonb_build_object('cause',refund_cause)) RETURNING id INTO task_id;
      INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
        VALUES(p_shop,'alert:new_task:'||task_id::text,task_id,'new_task',p_at,p_at);
    END IF;
  END IF;
  -- 현재 안내의 대조만 닫고, 끝난 시각이 비어 있으면 0073 정기 복구가 실제 업무 종료 시각으로 채운다.
  UPDATE public.owner_tasks SET closed_at=p_at, detail=coalesce(detail,'{}'::jsonb)||
    jsonb_build_object('result',CASE WHEN p_amount IS NULL THEN 'not_received' ELSE 'arrived' END)
    WHERE shop_id=p_shop AND order_id=p_order AND payment_request_id=p_request
      AND kind='arrival_check' AND closed_at IS NULL;
  RETURN true;
END
$record_unmatched$;

-- 0072: 이전 결제 안내의 환불 결정과 새 안내의 불일치 입금이 겹칠 수 있어 주문 revision도 증가.
CREATE OR REPLACE FUNCTION public.mark_payment_mismatch(p_shop uuid, p_order uuid, p_request uuid,
  p_revision integer, p_at timestamptz, p_amount integer)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $mark_mismatch$
DECLARE
  p public.payment_requests%ROWTYPE;
BEGIN
  IF p_amount IS NULL OR p_amount<=0 OR p_amount>100000000 THEN RETURN false; END IF;
  p := public.lock_first_payment_for_reconciliation(p_shop,p_order,p_request,p_revision,p_at,'mismatch');
  IF p.id IS NULL OR p_amount=p.amount OR p_amount>p.amount*10 THEN RETURN false; END IF;
  UPDATE public.payment_requests SET status='mismatch',mismatch_amount=p_amount,mismatch_at=p_at,
    arrived_amount=p_amount,arrived_at=p_at,version=version+1 WHERE shop_id=p_shop AND order_id=p_order AND id=p_request;
  UPDATE public.orders SET lock_version=lock_version+1,updated_at=p_at WHERE shop_id=p_shop AND id=p_order;
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at WHERE shop_id=p_shop AND kind='payment_claim'
    AND payment_request_id=p_request AND (order_id=p_order OR order_id IS NULL) AND wait_status IN ('waiting','late')
    AND closed_at IS NULL AND opened_at<=p_at;
  RETURN true;
END
$mark_mismatch$;

-- 기존 환불·재제작 트리거는 제한 함수 안에서도 동일한 규칙과 테이블을 사용한다.
CREATE OR REPLACE FUNCTION public.refunds_unconfirmed_check() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $unconfirmed$
DECLARE
  arrived integer;
  confirmed bigint;
  latest integer;
  prior integer;
BEGIN
  IF NEW.payment_request_id IS NULL THEN
    RETURN NEW;
  END IF;
  SELECT r.arrived_amount INTO arrived FROM public.payment_requests r WHERE r.id = NEW.payment_request_id AND r.shop_id = NEW.shop_id FOR NO KEY UPDATE;
  IF NOT FOUND THEN
    RETURN NEW;
  END IF;
  IF arrived IS NULL THEN
    RAISE EXCEPTION 'refunds_unconfirmed: 그 결제 안내에 들어온 금액이 없음' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.counted_arrived_amount IS NULL THEN
    NEW.counted_arrived_amount := arrived;
  END IF;
  IF NEW.counted_arrived_amount > arrived THEN
    RAISE EXCEPTION 'refunds_unconfirmed: 셈한 들어온 금액(%원)이 그 결제 안내의 들어온 금액(%원)을 넘음', NEW.counted_arrived_amount, arrived
      USING ERRCODE = 'check_violation';
  END IF;
  IF TG_OP = 'INSERT' OR NEW.payment_request_id IS DISTINCT FROM OLD.payment_request_id
     OR NEW.counted_arrived_amount IS DISTINCT FROM OLD.counted_arrived_amount THEN
    SELECT max(f.counted_arrived_amount) INTO latest FROM public.refunds f WHERE f.payment_request_id = NEW.payment_request_id AND f.id <> NEW.id;
    IF NEW.counted_arrived_amount < latest THEN
      RAISE EXCEPTION 'refunds_unconfirmed: 앞 환불이 그 결제 안내의 들어온 금액을 %원까지 셈함(새 환불은 그보다 적게 셈하지 못함)', latest
        USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF NEW.cause NOT IN ('paid_after_cancel', 'over_received') THEN
    RETURN NEW;
  END IF;
  SELECT max(f.counted_arrived_amount) INTO prior FROM public.refunds f
   WHERE f.payment_request_id = NEW.payment_request_id AND f.id <> NEW.id AND f.counted_arrived_amount < NEW.counted_arrived_amount;
  SELECT coalesce(sum(p.amount), 0) INTO confirmed FROM public.payments p WHERE p.payment_request_id = NEW.payment_request_id AND p.voided_at IS NULL;
  IF NEW.calculated_amount > NEW.counted_arrived_amount - greatest(confirmed, coalesce(prior, 0)) THEN
    RAISE EXCEPTION 'refunds_unconfirmed: 환불 계산값(%원)이 그 결제 안내에서 결제로 확인하지 않았고 앞 환불이 셈하지 않은 몫(%원)을 넘음',
      NEW.calculated_amount, NEW.counted_arrived_amount - greatest(confirmed, coalesce(prior, 0)) USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$unconfirmed$;

CREATE OR REPLACE FUNCTION public.refunds_cancelled_check() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $cancelled$
BEGIN
  IF NEW.cancelled_order_id IS NOT NULL AND NEW.cancelled_order_id <> NEW.order_id AND EXISTS (
       SELECT 1 FROM public.orders o WHERE o.id = NEW.cancelled_order_id AND o.shop_id = NEW.shop_id
          AND o.remake_of_order_id IS DISTINCT FROM NEW.order_id) THEN
    RAISE EXCEPTION 'refunds_cancelled: 취소 환불의 취소한 주문(%)은 환불을 남기는 주문(%)이나 그 재제작 주문이어야 함', NEW.cancelled_order_id, NEW.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$cancelled$;

CREATE OR REPLACE FUNCTION public.remake_money_check() RETURNS trigger
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $remake_money$
BEGIN
  IF EXISTS (SELECT 1 FROM public.orders o WHERE o.id = NEW.order_id AND o.shop_id = NEW.shop_id AND o.remake_of_order_id IS NOT NULL) THEN
    RAISE EXCEPTION '%: 재제작 주문(%)에는 결제 안내·환불·장부 행을 두지 않고 원래 주문에 남김', TG_NAME, NEW.order_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END
$remake_money$;

-- 계산은 API-049와 공통인 서버 helper에서 수행한다. 제한 함수는 금액과 근거의 경계,
-- 소유 관계, 업무 및 입금 합계를 다시 확인하고 생성한 행의 ID만 반환한다.
CREATE FUNCTION public.decide_order_refund(p_shop uuid,p_requested uuid,p_root uuid,p_task uuid,p_payment uuid,p_change uuid,
  p_cause text,p_decision text,p_amount integer,p_calculated integer,p_basis jsonb,p_reason text,
  p_revision integer,p_counted integer,p_at timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $decide_refund$
DECLARE
  o public.orders%ROWTYPE; root public.orders%ROWTYPE; t public.owner_tasks%ROWTYPE;
  p public.payment_requests%ROWTYPE; received bigint; decided bigint; counted integer; confirmed bigint;
  target_id uuid; refund_id uuid; send_task_id uuid; ledger_id uuid; refund_key text;
  k text; n numeric; rule_version integer;
BEGIN
  IF p_at IS NULL OR NOT isfinite(p_at) OR p_revision IS NULL OR p_amount IS NULL OR p_calculated IS NULL
    OR p_amount NOT BETWEEN 0 AND 100000000 OR p_calculated NOT BETWEEN 0 AND p_amount
    OR p_cause IS NULL OR p_cause NOT IN ('customer_cancel','shop_cancel','change_reduced','paid_after_cancel','over_received')
    OR p_decision IS NULL OR p_decision NOT IN ('full','partial','none')
    OR (p_decision='none')<>(p_amount=0) OR (p_cause='change_reduced' AND p_decision='full')
    OR (p_amount<>p_calculated)<>(p_reason IS NOT NULL)
    OR (p_reason IS NOT NULL AND (char_length(p_reason) NOT BETWEEN 1 AND 200 OR btrim(p_reason)=''))
    OR (p_cause='change_reduced')<>(p_change IS NOT NULL)
    OR (p_cause IN ('paid_after_cancel','over_received') AND p_payment IS NULL)
    OR (p_cause='change_reduced' AND p_payment IS NOT NULL)
    OR (p_payment IS NULL)<>(p_counted IS NULL) THEN RETURN NULL; END IF;

  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_requested AND personal_data_purged_at IS NULL
    AND finished_at IS NULL AND lock_version=p_revision FOR UPDATE;
  IF NOT FOUND OR coalesce(o.remake_of_order_id,o.id) IS DISTINCT FROM p_root THEN RETURN NULL; END IF;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=p_root AND remake_of_order_id IS NULL
    AND personal_data_purged_at IS NULL AND finished_at IS NULL FOR UPDATE;
  IF NOT FOUND OR root.customer_id IS DISTINCT FROM o.customer_id THEN RETURN NULL; END IF;
  IF p_cause IN ('customer_cancel','shop_cancel') THEN
    IF o.status<>'cancelled' OR o.cancelled_at>p_at
      OR o.cancel_kind IS DISTINCT FROM (CASE p_cause WHEN 'customer_cancel' THEN 'customer' ELSE 'shop' END) THEN RETURN NULL; END IF;
  ELSIF p_requested<>p_root THEN RETURN NULL;
  END IF;

  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_root ORDER BY id FOR UPDATE;
  SELECT coalesce(sum(arrived_amount),0) INTO received FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_root;
  SELECT coalesce(sum(amount),0) INTO decided FROM public.refunds WHERE shop_id=p_shop AND order_id=p_root;
  IF received>100000000 OR decided+p_amount>received THEN RETURN NULL; END IF;
  IF p_payment IS NOT NULL THEN
    SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_root AND id=p_payment;
    IF NOT FOUND OR p.status NOT IN ('paid','expired','closed') OR p.arrived_amount IS DISTINCT FROM p_counted
      OR p_counted<1 OR p.arrived_at>p_at THEN RETURN NULL; END IF;
    SELECT coalesce(max(counted_arrived_amount),0) INTO counted FROM public.refunds
      WHERE shop_id=p_shop AND order_id=p_root AND payment_request_id=p_payment;
    IF counted>=p_counted THEN RETURN NULL; END IF;
    IF p_cause IN ('paid_after_cancel','over_received') THEN
      SELECT coalesce(sum(amount),0) INTO confirmed FROM public.payments
        WHERE shop_id=p_shop AND order_id=p_root AND payment_request_id=p_payment AND voided_at IS NULL;
      IF p_counted<=greatest(counted,confirmed)
        OR p_calculated<>least(p_counted-greatest(counted,confirmed),received-decided) THEN RETURN NULL; END IF;
    ELSIF counted<>0 THEN RETURN NULL;
    END IF;
  END IF;
  IF p_change IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.change_requests c
    WHERE c.shop_id=p_shop AND c.id=p_change AND c.order_id=p_root AND c.status='applied'
      AND c.amount_delta<0 AND p_calculated=least(-c.amount_delta,received-decided)) THEN RETURN NULL; END IF;
  IF p_decision='full' AND p_amount<>(CASE WHEN p_cause IN ('paid_after_cancel','over_received') THEN p_calculated ELSE received-decided END)
    THEN RETURN NULL; END IF;
  SELECT * INTO t FROM public.owner_tasks WHERE shop_id=p_shop AND id=p_task AND kind='refund_decision'
    AND order_id=p_requested AND closed_at IS NULL AND opened_at<=p_at AND detail->>'cause'=p_cause
    AND change_request_id IS NOT DISTINCT FROM p_change AND payment_request_id IS NOT DISTINCT FROM p_payment
    AND wait_status IN ('waiting','late') FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM public.owner_tasks other WHERE other.shop_id=p_shop AND other.id<>p_task
    AND other.kind='refund_decision' AND other.order_id=p_requested AND other.closed_at IS NULL
    AND other.detail->>'cause'=p_cause AND other.change_request_id IS NOT DISTINCT FROM p_change
    AND ((p_cause IN ('customer_cancel','shop_cancel')) OR other.payment_request_id IS NOT DISTINCT FROM p_payment)) THEN RETURN NULL; END IF;

  -- 허용된 근거 필드만. 수치/시각/조문/재제작 주문 참조 이외의 데이터는 받지 않는다.
  IF p_basis IS NULL OR jsonb_typeof(p_basis)<>'object' OR octet_length(p_basis::text)>8192
    OR NOT (p_basis ?& ARRAY['operatingRulesVersion','clauseTitles','cancelledAt','customMaterialOrderedAt','productionStartedAt',
       'tierRefundPct','preProductionRefundPct','pickupBasisAt','cancellationFeeKrw','receivedAmount','excludedAmount','remakeOrder'])
    OR (SELECT count(*) FROM jsonb_object_keys(p_basis))<>12 THEN RETURN NULL; END IF;
  FOREACH k IN ARRAY ARRAY['operatingRulesVersion','cancellationFeeKrw','receivedAmount','excludedAmount','tierRefundPct','preProductionRefundPct'] LOOP
    IF k IN ('tierRefundPct','preProductionRefundPct') AND p_basis->k='null'::jsonb THEN CONTINUE; END IF;
    IF jsonb_typeof(p_basis->k)<>'number' THEN RETURN NULL; END IF;
    n := (p_basis->>k)::numeric;
    IF n<>trunc(n) OR n<0 OR n>(CASE k WHEN 'operatingRulesVersion' THEN 2147483647 WHEN 'cancellationFeeKrw' THEN 10000000
       WHEN 'tierRefundPct' THEN 100 WHEN 'preProductionRefundPct' THEN 100 ELSE 100000000 END) THEN RETURN NULL; END IF;
  END LOOP;
  SELECT version INTO rule_version FROM public.operating_rules WHERE shop_id=p_shop AND id=root.operating_rules_id;
  IF (p_basis->>'operatingRulesVersion')::numeric IS DISTINCT FROM rule_version
    OR (p_basis->>'receivedAmount')::numeric<>received THEN RETURN NULL; END IF;
  FOREACH k IN ARRAY ARRAY['cancelledAt','customMaterialOrderedAt','productionStartedAt','pickupBasisAt'] LOOP
    IF p_basis->k='null'::jsonb THEN CONTINUE; END IF;
    IF jsonb_typeof(p_basis->k)<>'string' OR (p_basis->>k)!~'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$'
      THEN RETURN NULL; END IF;
  END LOOP;
  IF jsonb_typeof(p_basis->'clauseTitles')<>'array' THEN RETURN NULL; END IF;
  IF jsonb_array_length(p_basis->'clauseTitles')<>(CASE WHEN p_cause IN ('customer_cancel','shop_cancel') THEN 1 ELSE 0 END) THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_basis->'clauseTitles') x(value)
    WHERE jsonb_typeof(x.value)<>'string' OR char_length(x.value#>>'{}') NOT BETWEEN 1 AND 60
      OR ((x.value#>>'{}') NOT IN ('가게 사정 취소','제작 전 취소','제작 뒤 취소')
        AND NOT EXISTS (SELECT 1 FROM public.rule_clauses c WHERE c.shop_id=p_shop AND c.operating_rules_id=root.operating_rules_id
          AND c.clause_key IN ('pre_production_cancel','staged_refund') AND c.title=x.value#>>'{}'))) THEN RETURN NULL; END IF;
  IF p_basis->'remakeOrder' IS DISTINCT FROM (CASE WHEN p_requested=p_root THEN 'null'::jsonb
    ELSE jsonb_build_object('orderId',o.id,'orderNo',o.order_no) END) THEN RETURN NULL; END IF;

  -- 같은 업무/결제 안내의 입금 합에는 UNIQUE 제약도 적용한다.
  target_id := CASE WHEN p_cause IN ('customer_cancel','shop_cancel') THEN p_requested
    WHEN p_cause='change_reduced' THEN p_change ELSE p_payment END;
  refund_key := 'refund:'||target_id::text||':'||p_cause||CASE WHEN p_cause IN ('paid_after_cancel','over_received') THEN ':'||p_counted::text ELSE '' END;
  INSERT INTO public.refunds(shop_id,order_id,cause,change_request_id,payment_request_id,counted_arrived_amount,cancelled_order_id,
    event_key,decision,amount,calculated_amount,calc_basis,override_reason,decided_at)
  VALUES(p_shop,p_root,p_cause,p_change,p_payment,p_counted,CASE WHEN p_cause IN ('customer_cancel','shop_cancel') THEN p_requested ELSE NULL END,
    refund_key,p_decision,p_amount,p_calculated,p_basis,p_reason,p_at)
  ON CONFLICT DO NOTHING RETURNING id INTO refund_id;
  IF refund_id IS NULL THEN RETURN NULL; END IF;
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at WHERE shop_id=p_shop AND id=p_task;
  IF p_amount>0 THEN
    INSERT INTO public.owner_tasks(shop_id,event_key,order_id,refund_id,kind,opened_at)
      VALUES(p_shop,'task:refund_send:'||refund_id::text,p_root,refund_id,'refund_send',p_at) RETURNING id INTO send_task_id;
    INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
      VALUES(p_shop,'notice:'||refund_id::text||':refund',o.customer_id,o.consultation_id,p_root,'refund','refund:v1',
        '환불 금액은 '||p_amount::text||'원이에요. 가게 계좌에서 반환하거나 카드 결제를 취소해 드려요. 계좌로 환불받으시려면 은행, 계좌번호, 예금주를 한 번에 적어 주세요. 카드로 결제하셨다면 계좌는 적지 않으셔도 돼요.','deferred',p_at);
  END IF;
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,p_root) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT ledger_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=p_root;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||refund_id::text||':refund','refund',p_at,p_at);
  END IF;
  UPDATE public.orders SET lock_version=lock_version+1,updated_at=p_at WHERE shop_id=p_shop AND id IN (p_requested,p_root);
  RETURN refund_id;
END
$decide_refund$;

-- xmin은 제한된 컬럼 SELECT만으로 읽을 수 없어 계좌 없는 투영으로 제공한다.
CREATE FUNCTION public.read_order_refund(p_shop uuid,p_refund uuid)
RETURNS TABLE(shop_id uuid,id uuid,order_id uuid,cause text,decision text,amount integer,calculated_amount integer,
  calc_basis jsonb,override_reason text,method text,decided_at timestamptz,sent_at timestamptz,revision text)
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $read_refund$
  SELECT r.shop_id,r.id,r.order_id,r.cause,r.decision,r.amount,r.calculated_amount,r.calc_basis,r.override_reason,
    r.method,r.decided_at,r.sent_at,r.xmin::text
  FROM public.refunds r JOIN public.orders o ON o.shop_id=p_shop AND o.id=r.order_id
  LEFT JOIN public.orders c ON c.shop_id=p_shop AND c.id=r.cancelled_order_id
  WHERE r.shop_id=p_shop AND r.id=p_refund AND o.personal_data_purged_at IS NULL AND c.personal_data_purged_at IS NULL
$read_refund$;

CREATE FUNCTION public.read_order_refund_account(p_shop uuid,p_refund uuid)
RETURNS TABLE(shop_id uuid,bank_name text,account_enc text,holder_name text)
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $read_refund_account$
  SELECT r.shop_id,r.refund_bank_name,r.refund_account_enc,r.refund_holder_name
  FROM public.refunds r JOIN public.orders o ON o.shop_id=p_shop AND o.id=r.order_id
  LEFT JOIN public.orders c ON c.shop_id=p_shop AND c.id=r.cancelled_order_id
  WHERE r.shop_id=p_shop AND r.id=p_refund AND o.personal_data_purged_at IS NULL AND c.personal_data_purged_at IS NULL
$read_refund_account$;

CREATE FUNCTION public.mark_order_refund_sent(p_shop uuid,p_refund uuid,p_revision text,p_method text,
  p_bank text,p_enc text,p_last4 text,p_holder text,p_at timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $mark_refund_sent$
DECLARE
  f public.refunds%ROWTYPE; o public.orders%ROWTYPE; root public.orders%ROWTYPE; ledger_id uuid; rv text;
  send_task_id uuid;
BEGIN
  IF p_at IS NULL OR NOT isfinite(p_at) OR p_method IS NULL OR p_method NOT IN ('bank_transfer','card_cancel')
    OR p_revision IS NULL OR p_revision!~'^[A-Za-z0-9._-]{1,64}$'
    OR (p_enc IS NULL)<>(p_last4 IS NULL) OR (p_enc IS NULL)<>(p_bank IS NULL) OR (p_enc IS NULL)<>(p_holder IS NULL)
    OR (p_enc IS NOT NULL AND (p_method<>'bank_transfer' OR p_enc!~'^v[1-9][0-9]{0,2}:[A-Za-z0-9_-]{39,}$'
      OR char_length(p_enc)>256 OR p_last4!~'^[0-9]{4}$' OR char_length(p_bank) NOT BETWEEN 1 AND 30
      OR char_length(p_holder) NOT BETWEEN 1 AND 30 OR btrim(p_bank)='' OR btrim(p_holder)='')) THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO f FROM public.refunds WHERE shop_id=p_shop AND id=p_refund;
  IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=coalesce(f.cancelled_order_id,f.order_id)
    AND personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=f.order_id AND personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO f FROM public.refunds WHERE shop_id=p_shop AND id=p_refund FOR UPDATE;
  SELECT xmin::text INTO rv FROM public.refunds WHERE shop_id=p_shop AND id=p_refund;
  IF f.sent_at IS NOT NULL THEN RETURN 'unchanged'; END IF;
  IF f.amount=0 OR f.decided_at>p_at OR rv IS DISTINCT FROM p_revision OR o.finished_at IS NOT NULL OR root.finished_at IS NOT NULL THEN RETURN 'invalid_state'; END IF;
  IF p_method='bank_transfer' AND p_enc IS NULL AND f.refund_account_enc IS NULL THEN RETURN 'account_required'; END IF;
  PERFORM 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.refund_id=p_refund AND t.kind='refund_send'
    AND t.order_id=f.order_id AND t.closed_at IS NULL AND t.opened_at<=p_at ORDER BY t.id FOR UPDATE;
  IF (SELECT count(*) FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.refund_id=p_refund AND t.kind='refund_send'
    AND t.order_id=f.order_id AND t.closed_at IS NULL AND t.opened_at<=p_at)<>1 THEN RETURN 'invalid_state'; END IF;
  UPDATE public.refunds SET method=p_method,sent_at=p_at,
    refund_bank_name=coalesce(p_bank,refund_bank_name),refund_account_enc=coalesce(p_enc,refund_account_enc),
    refund_account_last4=coalesce(p_last4,refund_account_last4),refund_holder_name=coalesce(p_holder,refund_holder_name)
    WHERE shop_id=p_shop AND id=p_refund;
  UPDATE public.owner_tasks SET closed_at=p_at WHERE shop_id=p_shop AND order_id=f.order_id AND refund_id=p_refund
    AND kind='refund_send' AND closed_at IS NULL RETURNING id INTO send_task_id;
  INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
    VALUES(p_shop,'notice:'||p_refund::text||':refund_sent',o.customer_id,o.consultation_id,f.order_id,'refund_sent','refund_sent:v1',
      '환불 '||f.amount::text||'원을 '||CASE p_method WHEN 'bank_transfer' THEN '보냈어요.' ELSE '카드 결제 취소로 돌려드렸어요.' END,
      'deferred',p_at);
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,f.order_id) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT ledger_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=f.order_id;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||p_refund::text||':refund_sent','refund_sent',p_at,p_at);
  END IF;
  RETURN 'done';
END
$mark_refund_sent$;

REVOKE ALL ON FUNCTION public.decide_order_refund(uuid,uuid,uuid,uuid,uuid,uuid,text,text,integer,integer,jsonb,text,integer,integer,timestamptz),
  public.mark_order_refund_sent(uuid,uuid,text,text,text,text,text,text,timestamptz),
  public.read_order_refund(uuid,uuid), public.read_order_refund_account(uuid,uuid) FROM PUBLIC;
DO $refund_acl$
DECLARE denied name; fn text;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT SELECT (cancelled_order_id) ON public.refunds TO siljang_runtime;
  END IF;
  FOREACH fn IN ARRAY ARRAY[
    'public.decide_order_refund(uuid,uuid,uuid,uuid,uuid,uuid,text,text,integer,integer,jsonb,text,integer,integer,timestamptz)',
    'public.mark_order_refund_sent(uuid,uuid,text,text,text,text,text,text,timestamptz)',
    'public.read_order_refund(uuid,uuid)', 'public.read_order_refund_account(uuid,uuid)'] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
      EXECUTE 'GRANT EXECUTE ON FUNCTION '||fn||' TO siljang_runtime';
    END IF;
    FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %I',fn,denied);
      IF pg_catalog.has_function_privilege(denied,fn,'EXECUTE') THEN
        RAISE EXCEPTION '0076: 제한 함수의 공개 역할 실행 권한 상속';
      END IF;
    END LOOP;
  END LOOP;
END
$refund_acl$;

-- 항목 539 / SPEC-033: 취소한 확인 뒤의 새 요청만 이전 거절 표시를 비울 수 있다.
CREATE FUNCTION public.reclaim_payment_claim(p_shop uuid,p_order uuid,p_request uuid,p_revision integer,
  p_void uuid,p_card uuid,p_at timestamptz,p_depositor text,p_expired_here boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $reclaim$
DECLARE
  o public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
  latest_void uuid;
  void_at timestamptz;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_request IS NULL OR p_revision IS NULL
    OR p_void IS NULL OR p_card IS NULL OR p_at IS NULL OR NOT isfinite(p_at)
    OR p_at>statement_timestamp()+interval '2 minutes' OR p_expired_here IS NULL
    OR p_depositor IS NULL OR char_length(p_depositor) NOT BETWEEN 1 AND 30 OR btrim(p_depositor)='' THEN RETURN false; END IF;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order
    AND status IN ('awaiting_payment','payment_overdue') AND personal_data_purged_at IS NULL
    AND finished_at IS NULL AND remake_of_order_id IS NULL AND confirmed_payment_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order AND id=p_request
    AND kind IN ('first','reissue') AND status IN ('open','expired') AND version=p_revision
    AND claimed_at IS NOT NULL AND arrived_amount IS NULL AND paid_at IS NULL
    AND delivered_at<=p_at AND issued_at<=p_at AND due_cap_at>p_at
    AND (NOT needs_amount_confirm OR amount_confirmed_at IS NOT NULL) AND amount_declined_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF (p.status='open' AND (o.status<>'awaiting_payment' OR p.expired_at IS NOT NULL OR p.due_at<=p_at))
    OR (p.status='expired' AND (o.status<>'payment_overdue' OR p.expired_at IS NULL OR p.expired_at>p_at OR p.due_at>p_at))
    OR (p_expired_here AND (p.status<>'expired' OR p.expired_at<>p_at)) THEN RETURN false; END IF;
  SELECT v.id,v.voided_at INTO latest_void,void_at FROM public.payments v
    LEFT JOIN public.notifications n ON n.shop_id=p_shop AND n.order_id=v.order_id AND n.kind='payment_corrected'
      AND n.event_key='notice:'||v.id::text||':payment_corrected'
    WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.payment_request_id=p_request AND v.voided_at IS NOT NULL
    ORDER BY v.voided_at DESC,substring(n.template_key from '^payment_corrected:v1:([0-9]{1,10})$')::bigint DESC NULLS LAST,v.confirmed_at DESC,v.id DESC LIMIT 1;
  IF NOT FOUND OR latest_void<>p_void OR void_at<=p.claimed_at OR p_at<=void_at
    OR (p.claim_rejected_at IS NOT NULL AND p.claim_rejected_at>void_at)
    OR EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.payment_request_id=p_request AND t.kind='payment_claim' AND t.closed_at IS NULL)
    OR NOT EXISTS (SELECT 1 FROM public.confirm_cards c WHERE c.shop_id=p_shop AND c.id=p_card
      AND c.order_id=p_order AND c.customer_id=o.customer_id AND c.consultation_id=o.consultation_id
      AND c.kind='payment_claim' AND c.order_version=o.version AND c.used_at IS NULL AND c.created_at<=p_at AND c.expires_at>p_at
      AND c.payload->'paymentClaimBinding'->>'paymentRequestId'=p_request::text
      AND c.payload->'paymentClaimBinding'->'amount'=to_jsonb(p.amount)
      AND c.payload->'paymentClaimBinding'->>'dueAt'=to_char(p.due_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      AND c.payload->'paymentClaimBinding'->'awaitingDelivery'='false'::jsonb
      AND c.payload->'paymentClaimBinding'->'version'=to_jsonb(CASE WHEN p_expired_here THEN p_revision-1 ELSE p_revision END))
    THEN RETURN false; END IF;
  UPDATE public.payment_requests SET status='claimed',claimed_at=p_at,claim_card_id=p_card,depositor_name=p_depositor,
    claim_rejected_at=NULL,version=version+1 WHERE shop_id=p_shop AND order_id=p_order AND id=p_request;
  RETURN true;
END
$reclaim$;

REVOKE ALL ON FUNCTION public.reclaim_payment_claim(uuid,uuid,uuid,integer,uuid,uuid,timestamptz,text,boolean) FROM PUBLIC;
DO $reclaim_acl$
DECLARE denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.reclaim_payment_claim(uuid,uuid,uuid,integer,uuid,uuid,timestamptz,text,boolean) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.reclaim_payment_claim(uuid,uuid,uuid,integer,uuid,uuid,timestamptz,text,boolean) FROM %I',denied);
    IF pg_catalog.has_function_privilege(denied,'public.reclaim_payment_claim(uuid,uuid,uuid,integer,uuid,uuid,timestamptz,text,boolean)','EXECUTE') THEN
      RAISE EXCEPTION '0077: 제한 함수의 공개 역할 실행 권한 상속';
    END IF;
  END LOOP;
END
$reclaim_acl$;

-- 새 요청 때 이전 거절 표시를 비워도 닫힌 업무의 결과를 보존한다.
CREATE OR REPLACE FUNCTION public.reject_payment_claim(p_shop uuid, p_order uuid, p_request uuid, p_revision integer, p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $reject_claim$
DECLARE
  o public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_request IS NULL OR p_revision IS NULL
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes' THEN
    RETURN false;
  END IF;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order
    AND status IN ('awaiting_payment','payment_overdue') AND personal_data_purged_at IS NULL AND finished_at IS NULL
    AND confirmed_payment_id IS NULL AND remake_of_order_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order ORDER BY id FOR UPDATE;
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_order AND id=p_request
    AND version=p_revision AND kind IN ('first','reissue') AND status='claimed' AND claimed_at<=p_at
    AND claim_rejected_at IS NULL AND arrived_amount IS NULL;
  IF NOT FOUND
    OR EXISTS (SELECT 1 FROM public.payments v WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.voided_at IS NULL)
    OR EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.payment_request_id=p_request
       AND t.kind='payment_claim' AND t.closed_at IS NULL AND (t.opened_at>p_at OR (t.order_id IS NOT NULL AND t.order_id<>p_order))) THEN
    RETURN false;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||o.pickup_day::text,41029));
  PERFORM 1 FROM public.calendar_days d WHERE d.shop_id=p_shop AND d.day=o.pickup_day FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  IF o.status='payment_overdue' THEN
    IF p.expired_at IS NULL OR p.expired_at>p_at OR p.claimed_at<p.due_at OR p.due_at>p_at
      OR EXISTS (SELECT 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed')) THEN
      RETURN false;
    END IF;
  ELSIF p.expired_at IS NOT NULL OR NOT EXISTS (SELECT 1 FROM public.slot_holds h
      WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.payment_request_id=p_request
      AND h.day=o.pickup_day AND h.status='held' AND h.hold_key='hold:'||p_order::text||':'||p_request::text) THEN
    RETURN false;
  END IF;
  UPDATE public.payment_requests SET status=CASE WHEN o.status='payment_overdue' THEN 'expired' ELSE 'open' END,
    claim_rejected_at=p_at,version=version+1 WHERE shop_id=p_shop AND id=p_request;
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at,detail=coalesce(detail,'{}'::jsonb)||jsonb_build_object('result','not_received') WHERE shop_id=p_shop AND kind='payment_claim'
    AND payment_request_id=p_request AND (order_id=p_order OR order_id IS NULL) AND wait_status IN ('waiting','late')
    AND closed_at IS NULL AND opened_at<=p_at;
  RETURN true;
END
$reject_claim$;

-- TASK-122 / SPEC-046: 0078의 취소 단일 구현. 인증된 두 경로만 실행한다.
CREATE FUNCTION public.cancel_order_payment(p_shop uuid,p_order uuid,p_status text)
RETURNS public.payment_requests LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp
AS $cancel_payment$
DECLARE p public.payment_requests%ROWTYPE;
BEGIN
  -- 만료된 첫/다시 낸 현 안내 또는 여전히 열린 변경의 만료 안내만 취소로 닫는다.
  SELECT * INTO p FROM public.payment_requests x WHERE x.shop_id=p_shop AND x.order_id=p_order AND (
    x.status IN ('open','claimed','mismatch') OR (x.status='expired' AND (
      (x.kind IN ('first','reissue') AND p_status='payment_overdue' AND NOT EXISTS (
        SELECT 1 FROM public.payment_requests newer WHERE newer.shop_id=p_shop AND newer.order_id=p_order
          AND newer.kind IN ('first','reissue') AND (newer.issued_at,newer.id)>(x.issued_at,x.id)))
      OR (x.kind='difference' AND EXISTS (
        SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.id=x.change_request_id
          AND c.status='awaiting_difference')))))
    ORDER BY (x.status IN ('open','claimed','mismatch')) DESC,x.issued_at DESC,x.id DESC LIMIT 1;
  RETURN p;
END
$cancel_payment$;

CREATE FUNCTION public.cancel_order_has_claim(p_shop uuid,p_order uuid,p public.payment_requests)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp
AS $cancel_claim$
BEGIN
  RETURN p.id IS NOT NULL AND (p.status='claimed' OR (p.status='expired' AND p.claimed_at IS NOT NULL
    AND p.claim_rejected_at IS NULL AND NOT EXISTS (SELECT 1 FROM public.payments v
      WHERE v.shop_id=p_shop AND v.order_id=p_order AND v.payment_request_id=p.id AND v.voided_at>=p.claimed_at)));
END
$cancel_claim$;

-- 0078의 달력→자리→변경→제작 잠금 순서는 미리보기와 실제 취소에 공통이다.
CREATE FUNCTION public.lock_cancel_order_dependencies(p_shop uuid,p_order uuid)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp
AS $cancel_dependencies$
DECLARE hold_day date;
BEGIN
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  FOR hold_day IN SELECT DISTINCT h.day FROM public.slot_holds h
    WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed') ORDER BY h.day LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||hold_day::text,41029));
    PERFORM 1 FROM public.calendar_days d WHERE d.shop_id=p_shop AND d.day=hold_day FOR UPDATE;
  END LOOP;
  PERFORM 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed') ORDER BY h.id FOR UPDATE;
  PERFORM 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.status IN ('requested','awaiting_difference') ORDER BY c.id FOR UPDATE;
  PERFORM 1 FROM public.productions pr WHERE pr.shop_id=p_shop AND pr.order_id=p_order FOR UPDATE;
END
$cancel_dependencies$;

CREATE FUNCTION public.cancel_order_core(p_shop uuid,p_order uuid,p_revision integer,p_at timestamptz,
  p_kind text,p_reason text,p_wait_due timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path=pg_catalog,pg_temp
AS $cancel_core$
DECLARE
  o public.orders%ROWTYPE;
  root public.orders%ROWTYPE;
  p public.payment_requests%ROWTYPE;
  has_claim boolean;
  received bigint;
  decided bigint;
  task_id uuid;
  ledger_id uuid;
  compensation text;
BEGIN
  IF p_shop IS NULL OR p_order IS NULL OR p_revision IS NULL OR p_at IS NULL OR NOT isfinite(p_at)
    OR p_at>statement_timestamp()+interval '2 minutes' OR p_kind IS NULL OR p_kind NOT IN ('shop','customer')
    OR (p_kind='shop' AND (p_reason IS NULL OR char_length(p_reason) NOT BETWEEN 1 AND 200 OR btrim(p_reason)=''))
    OR (p_kind='customer' AND p_reason IS NOT NULL)
    OR p_wait_due IS NULL OR NOT isfinite(p_wait_due) OR p_wait_due<p_at THEN RETURN 'invalid_state'; END IF;
  -- 손님/상담은 API에서 먼저 잠근다. 주문(재제작→원래 주문)→결제 안내→달력 날짜 오름차순.
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order AND personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND OR o.status NOT IN ('requested','awaiting_payment','payment_overdue','confirmed')
    OR o.finished_at IS NOT NULL OR o.lock_version<>p_revision OR greatest(o.requested_at,o.updated_at)>p_at
    THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=coalesce(o.remake_of_order_id,o.id)
    AND remake_of_order_id IS NULL AND personal_data_purged_at IS NULL AND finished_at IS NULL FOR UPDATE;
  IF NOT FOUND OR root.customer_id IS DISTINCT FROM o.customer_id OR root.updated_at>p_at THEN RETURN 'invalid_state'; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=root.id ORDER BY id FOR UPDATE;
  p := public.cancel_order_payment(p_shop,p_order,o.status);
  has_claim := public.cancel_order_has_claim(p_shop,p_order,p);
  -- 이미 이 취소의 결정/업무가 있거나, 맞추는 중인 안내에 별도 업무가 있는 모순된 기록은 변경하지 않는다.
  IF EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
       AND t.kind='refund_decision' AND t.detail->>'cause'=p_kind||'_cancel')
    OR EXISTS (SELECT 1 FROM public.refunds r WHERE r.shop_id=p_shop AND r.order_id=root.id AND r.cancelled_order_id=p_order)
    OR (p.status='mismatch' AND EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
      AND t.payment_request_id=p.id AND t.kind='refund_decision' AND t.closed_at IS NULL))
    OR (p.id IS NOT NULL AND greatest(p.issued_at,p.claimed_at,p.mismatch_at,p.arrived_at,p.expired_at)>p_at)
    THEN RETURN 'invalid_state'; END IF;
  SELECT coalesce(sum(arrived_amount),0) INTO received FROM public.payment_requests WHERE shop_id=p_shop AND order_id=root.id;
  SELECT coalesce(sum(amount),0) INTO decided FROM public.refunds WHERE shop_id=p_shop AND order_id=root.id;
  IF decided>received THEN RETURN 'invalid_state'; END IF;
  PERFORM public.lock_cancel_order_dependencies(p_shop,p_order);
  -- 열린 대기 업무를 종료하되, 기존 환불/별도 입금 대조/신고는 유지한다.
  PERFORM 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.closed_at IS NULL
    AND t.kind IN ('custom_order','change_request','payment_claim','payment_mismatch','payment_overdue')
    AND (t.order_id=p_order
      OR EXISTS (SELECT 1 FROM public.payment_requests a WHERE a.shop_id=p_shop AND a.order_id=p_order AND a.id=t.payment_request_id)
      OR EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.id=t.change_request_id))
    ORDER BY t.id FOR UPDATE;
  IF EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.closed_at IS NULL
    AND t.kind IN ('custom_order','change_request','payment_claim','payment_mismatch','payment_overdue')
    AND (t.order_id=p_order
      OR EXISTS (SELECT 1 FROM public.payment_requests a WHERE a.shop_id=p_shop AND a.order_id=p_order AND a.id=t.payment_request_id)
      OR EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.id=t.change_request_id))
    AND t.opened_at>p_at) THEN RETURN 'invalid_state'; END IF;

  UPDATE public.orders SET status='cancelled',cancel_kind=p_kind,cancelled_at=p_at,cancel_reason=p_reason,
    updated_at=p_at,lock_version=lock_version+1 WHERE shop_id=p_shop AND id=p_order;
  IF root.id<>p_order THEN
    UPDATE public.orders SET lock_version=lock_version+1,updated_at=p_at WHERE shop_id=p_shop AND id=root.id;
  END IF;
  UPDATE public.slot_holds SET status='released',released_at=p_at,release_reason='order_cancelled'
    WHERE shop_id=p_shop AND order_id=p_order AND status IN ('held','fixed');
  IF p.id IS NOT NULL THEN
    UPDATE public.payment_requests SET status='closed',closed_at=p_at,close_reason='order_cancelled',version=version+1
      WHERE shop_id=p_shop AND order_id=p_order AND id=p.id;
  END IF;
  UPDATE public.change_requests SET status='closed_by_cancel',closed_at=p_at,lock_version=lock_version+1
    WHERE shop_id=p_shop AND order_id=p_order AND status IN ('requested','awaiting_difference');
  UPDATE public.owner_tasks t SET closed_at=p_at,wait_status=CASE WHEN t.wait_status IS NULL THEN NULL ELSE 'answered' END
    WHERE t.shop_id=p_shop AND t.closed_at IS NULL
      AND t.kind IN ('custom_order','change_request','payment_claim','payment_mismatch','payment_overdue')
      AND (t.order_id=p_order
        OR EXISTS (SELECT 1 FROM public.payment_requests a WHERE a.shop_id=p_shop AND a.order_id=p_order AND a.id=t.payment_request_id)
        OR EXISTS (SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.id=t.change_request_id));
  IF has_claim AND NOT EXISTS (SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.order_id=p_order
      AND t.payment_request_id=p.id AND t.kind='arrival_check' AND t.closed_at IS NULL) THEN
    INSERT INTO public.owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,opened_at)
      VALUES(p_shop,'task:arrival_check:'||p.id::text,p_order,p.id,'arrival_check',p_at) RETURNING id INTO task_id;
    INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
      VALUES(p_shop,'alert:new_task:'||task_id::text,task_id,'new_task',p_at,p_at);
  END IF;
  -- 계산값이 0이어도 미결정 수신 금액이 있으면 정할 일은 남긴다. 바탕 계산은 API-049와 공유한다.
  IF received>decided THEN
    INSERT INTO public.owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,wait_status,wait_due_at,opened_at,detail)
      VALUES(p_shop,'task:refund_decision:'||p_kind||'_cancel:'||p_order::text,p_order,
        CASE WHEN p.status='mismatch' THEN p.id ELSE NULL END,'refund_decision','waiting',p_wait_due,p_at,
        jsonb_build_object('cause',p_kind||'_cancel')) RETURNING id INTO task_id;
    INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
      VALUES(p_shop,'alert:new_task:'||task_id::text,task_id,'new_task',p_at,p_at);
  END IF;
  -- 0075와 같이 이미 전달된/선점된 안내는 전송 규칙에 맡기고, 아직 나가지 않은 옛 안내만 폐기한다.
  UPDATE public.notifications n SET status='dropped',next_attempt_at=NULL,reply_claim_id=NULL,reply_claim_until=NULL
    WHERE n.shop_id=p_shop AND n.order_id=p_order AND n.sent_at IS NULL
      AND n.status IN ('pending','retrying','deferred') AND (n.reply_claim_until IS NULL OR n.reply_claim_until<=p_at)
      AND n.kind IN ('order_confirmed','payment_request','payment_mismatch','payment_corrected','day_before','completion_photo',
        'change_result','change_not_applied');
  IF p_kind='shop' THEN
    SELECT effect_text INTO compensation FROM public.rule_clauses WHERE shop_id=p_shop
      AND operating_rules_id=root.operating_rules_id AND clause_key='shop_cancel_compensation';
  END IF;
  INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
    VALUES(p_shop,'notice:'||p_order::text||':cancelled',o.customer_id,o.consultation_id,p_order,'cancelled','cancelled:'||p_kind||':v1',
      CASE WHEN p_kind='shop' THEN '가게 사정으로 주문이 취소됐어요. 주문번호 '||o.order_no||coalesce(chr(10)||compensation,'')
        ELSE '주문을 취소했어요. 주문번호 '||o.order_no END,'deferred',p_at);
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,root.id) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT ledger_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=root.id;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||p_order::text||':cancelled','cancelled',p_at,p_at);
  END IF;
  RETURN 'done';
END
$cancel_core$;
-- 기존 API-048 시그니처와 권한, 검증·부수효과를 유지한다.
CREATE FUNCTION public.cancel_order_by_shop(p_shop uuid,p_order uuid,p_revision integer,p_at timestamptz,
  p_reason text,p_wait_due timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $shop_cancel$
BEGIN
  RETURN public.cancel_order_core(p_shop,p_order,p_revision,p_at,'shop',p_reason,p_wait_due);
END
$shop_cancel$;

REVOKE ALL ON FUNCTION public.cancel_order_by_shop(uuid,uuid,integer,timestamptz,text,timestamptz) FROM PUBLIC;
DO $shop_cancel_acl$
DECLARE denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.cancel_order_by_shop(uuid,uuid,integer,timestamptz,text,timestamptz) TO siljang_runtime;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.cancel_order_by_shop(uuid,uuid,integer,timestamptz,text,timestamptz) FROM %I',denied);
    IF pg_catalog.has_function_privilege(denied,'public.cancel_order_by_shop(uuid,uuid,integer,timestamptz,text,timestamptz)','EXECUTE') THEN
      RAISE EXCEPTION '0078: 제한 함수의 공개 역할 실행 권한 상속';
    END IF;
  END LOOP;
END
$shop_cancel_acl$;

-- 손님·상담은 카드 경로가 먼저 잠근다. 실제 계산을 하기 전에 0078과 동일한 순서로
-- 주문→원래 주문→결제 안내→날짜/자리/변경→제작을 잡는다. 규정은 스냅샷의 행도 잠근다.
CREATE FUNCTION public.lock_customer_cancel_source(p_shop uuid,p_order uuid,p_customer uuid,p_consultation uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $cancel_source$
DECLARE o public.orders%ROWTYPE; root public.orders%ROWTYPE; p public.payment_requests%ROWTYPE;
BEGIN
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order
    AND customer_id=p_customer AND consultation_id=p_consultation AND personal_data_purged_at IS NULL
    AND finished_at IS NULL AND status IN ('requested','awaiting_payment','payment_overdue','confirmed') FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=coalesce(o.remake_of_order_id,o.id)
    AND customer_id=p_customer AND remake_of_order_id IS NULL AND personal_data_purged_at IS NULL AND finished_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=root.id ORDER BY id FOR UPDATE;
  PERFORM public.lock_cancel_order_dependencies(p_shop,p_order);
  PERFORM 1 FROM public.operating_rules WHERE shop_id=p_shop AND id=root.operating_rules_id FOR SHARE;
  p := public.cancel_order_payment(p_shop,p_order,o.status);
  RETURN jsonb_build_object('revision',o.lock_version,'payment',CASE WHEN p.id IS NULL THEN NULL ELSE
    jsonb_build_object('id',p.id,'status',p.status,'version',p.version,'amount',p.amount,
      'dueAt',p.due_at,'dueCapAt',p.due_cap_at,'arrivedAmount',p.arrived_amount,
      'claim',public.cancel_order_has_claim(p_shop,p_order,p)) END);
END
$cancel_source$;

-- 외부 입력은 card key/choice뿐이다. 카드·주문 소유와 만료를 SQL에서도 대조한다.
-- 호출자는 위 잠금에 걸린 서버 자료로 계산을 다시 하고 저장한 binding이 같은 경우에만 호출한다.
CREATE FUNCTION public.cancel_order_by_customer(p_shop uuid,p_card uuid,p_customer uuid,p_consultation uuid,
  p_revision integer,p_binding text,p_at timestamptz,p_wait_due timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $customer_cancel$
DECLARE c public.confirm_cards%ROWTYPE; source jsonb;
BEGIN
  IF p_binding IS NULL OR octet_length(p_binding)>8192 OR p_at IS NULL OR NOT isfinite(p_at) THEN RETURN 'invalid_state'; END IF;
  PERFORM 1 FROM public.customers WHERE shop_id=p_shop AND id=p_customer FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
  PERFORM 1 FROM public.consultations WHERE shop_id=p_shop AND id=p_consultation AND customer_id=p_customer
    AND status NOT IN ('ended','deleted','dropped') FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO c FROM public.confirm_cards WHERE shop_id=p_shop AND id=p_card AND customer_id=p_customer
    AND consultation_id=p_consultation AND kind='cancel' AND used_at IS NULL AND created_at<=p_at AND expires_at>p_at;
  IF NOT FOUND OR c.order_id IS NULL THEN RETURN 'invalid_state'; END IF;
  source := public.lock_customer_cancel_source(p_shop,c.order_id,p_customer,p_consultation);
  IF source IS NULL OR (source->>'revision')::integer IS DISTINCT FROM p_revision THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO c FROM public.confirm_cards WHERE shop_id=p_shop AND id=p_card AND customer_id=p_customer
    AND consultation_id=p_consultation AND kind='cancel' AND used_at IS NULL AND created_at<=p_at AND expires_at>p_at FOR UPDATE;
  IF NOT FOUND OR c.payload->>'cancelBinding' IS DISTINCT FROM p_binding OR NOT EXISTS (
    SELECT 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id=c.order_id AND o.customer_id=p_customer
      AND o.consultation_id=p_consultation AND o.version=c.order_version)
    THEN RETURN 'invalid_state'; END IF;
  RETURN public.cancel_order_core(p_shop,c.order_id,p_revision,p_at,'customer',NULL,p_wait_due);
END
$customer_cancel$;

-- 공통부는 wrapper의 함수 소유자로만 실행된다. 좁은 두 손님 함수만 서버 역할에 허용한다.
DO $cancel_acl$
DECLARE fn text; denied name;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.cancel_order_payment(uuid,uuid,text)',
    'public.cancel_order_has_claim(uuid,uuid,public.payment_requests)',
    'public.lock_cancel_order_dependencies(uuid,uuid)',
    'public.cancel_order_core(uuid,uuid,integer,timestamptz,text,text,timestamptz)',
    'public.lock_customer_cancel_source(uuid,uuid,uuid,uuid)',
    'public.cancel_order_by_customer(uuid,uuid,uuid,uuid,integer,text,timestamptz,timestamptz)'
  ] LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',fn);
    FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge','siljang_runtime') LOOP
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %I',fn,denied);
      IF pg_catalog.has_function_privilege(denied,fn,'EXECUTE') THEN
        RAISE EXCEPTION '0079: 제한 함수의 공개 역할 실행 권한 상속';
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.lock_customer_cancel_source(uuid,uuid,uuid,uuid),
      public.cancel_order_by_customer(uuid,uuid,uuid,uuid,integer,text,timestamptz,timestamptz) TO siljang_runtime;
  END IF;
END
$cancel_acl$;

-- 살아 있는 주문의 가게 사정 사유는 필수다. 삭제 전환에서만 해당 개인정보를 제거한다.
CREATE FUNCTION public.purge_shop_cancel_reason() RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp
AS $purge_shop_cancel_reason$
BEGIN
  NEW.cancel_reason := NULL;
  RETURN NEW;
END
$purge_shop_cancel_reason$;
CREATE TRIGGER orders_purge_shop_cancel_reason BEFORE UPDATE OF personal_data_purged_at ON public.orders
  FOR EACH ROW WHEN (OLD.personal_data_purged_at IS NULL AND NEW.personal_data_purged_at IS NOT NULL)
  EXECUTE FUNCTION public.purge_shop_cancel_reason();
REVOKE ALL ON FUNCTION public.purge_shop_cancel_reason() FROM PUBLIC;
DO $purge_reason_acl$
DECLARE denied name;
BEGIN
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname IN ('anon','authenticated','service_role','siljang_runtime','siljang_purge') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.purge_shop_cancel_reason() FROM %I',denied);
    IF pg_catalog.has_function_privilege(denied,'public.purge_shop_cancel_reason()','EXECUTE') THEN
      RAISE EXCEPTION '0078: 삭제 트리거 함수의 직접 실행 권한 상속';
    END IF;
  END LOOP;
END
$purge_reason_acl$;

-- 그 가게의 그 손님이 이번 상담에서 실제로 말한 계좌만, 원래 주문의 열린 환불 모두에 남긴다.
-- 손님→상담→메시지→재제작 주문→원래 주문→환불 ID 순서. 보내기·삭제와 직렬화한다.
CREATE FUNCTION public.save_customer_refund_account(p_shop uuid,p_customer uuid,p_consultation uuid,p_message uuid,
  p_order uuid,p_placeholder text,p_bank text,p_enc text,p_last4 text,p_holder text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $save_refund_account$
DECLARE source_at timestamptz; source_body text; eligible integer; changed integer;
BEGIN
  IF p_shop IS NULL OR p_customer IS NULL OR p_consultation IS NULL OR p_message IS NULL OR p_order IS NULL
    OR p_placeholder IS NULL OR p_placeholder!~'^\[계좌번호[0-9]{1,3}\]$'
    OR p_enc IS NULL OR p_enc!~'^v[1-9][0-9]{0,2}:[A-Za-z0-9_-]{39,}$' OR char_length(p_enc)>256
    OR p_last4 IS NULL OR p_last4!~'^[0-9]{4}$'
    OR p_bank IS NULL OR char_length(p_bank) NOT BETWEEN 1 AND 30 OR btrim(p_bank)=''
    OR p_holder IS NULL OR char_length(p_holder) NOT BETWEEN 1 AND 30 OR btrim(p_holder)=''
    OR p_bank~'[[:cntrl:]0-9［］]' OR p_holder~'[[:cntrl:]0-9［］]'
    OR position('[' in p_bank)>0 OR position(']' in p_bank)>0
    OR position('[' in p_holder)>0 OR position(']' in p_holder)>0 THEN RETURN 'invalid'; END IF;
  PERFORM 1 FROM public.customers WHERE shop_id=p_shop AND id=p_customer FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid'; END IF;
  PERFORM 1 FROM public.consultations WHERE shop_id=p_shop AND id=p_consultation AND customer_id=p_customer
    AND turn_trace_id=p_message::text AND status NOT IN ('ended','deleted','dropped') FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid'; END IF;
  SELECT created_at,body_masked INTO source_at,source_body FROM public.messages
    WHERE shop_id=p_shop AND id=p_message AND consultation_id=p_consultation
      AND direction='inbound' AND author='customer' AND kind='text' FOR UPDATE;
  IF NOT FOUND OR source_body IS NULL OR NOT isfinite(source_at) OR position(p_placeholder in source_body)=0
    OR (SELECT count(DISTINCT v[1]) FROM regexp_matches(source_body,'(\[계좌번호[0-9]{1,3}\])','g') v)<>1
    OR NOT EXISTS (SELECT 1 FROM public.masked_values WHERE shop_id=p_shop AND consultation_id=p_consultation
      AND kind='account' AND placeholder=p_placeholder AND original_enc IS NOT NULL AND last4=p_last4)
    THEN RETURN 'invalid'; END IF;

  -- 재제작 취소 환불의 주문부터 잡는다(0076과 동일). 손님 잠금으로 새 결정·보냄과도 차례를 정한다.
  PERFORM 1 FROM public.orders c WHERE c.shop_id=p_shop AND c.customer_id=p_customer AND c.id<>p_order
    AND c.remake_of_order_id=p_order AND EXISTS (
      SELECT 1 FROM public.refunds f WHERE f.shop_id=p_shop AND f.order_id=p_order AND f.cancelled_order_id=c.id
        AND f.amount>0 AND f.sent_at IS NULL AND f.decided_at<=source_at)
    ORDER BY c.id FOR UPDATE;
  PERFORM 1 FROM public.orders WHERE shop_id=p_shop AND id=p_order AND customer_id=p_customer
    AND remake_of_order_id IS NULL AND personal_data_purged_at IS NULL AND finished_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'none'; END IF;
  PERFORM 1 FROM public.refunds f WHERE f.shop_id=p_shop AND f.order_id=p_order AND f.amount>0
    AND f.sent_at IS NULL AND f.method IS DISTINCT FROM 'card_cancel' AND f.decided_at<=source_at
    AND (f.cancelled_order_id IS NULL OR EXISTS (
      SELECT 1 FROM public.orders c WHERE c.shop_id=p_shop AND c.id=f.cancelled_order_id AND c.customer_id=p_customer
        AND c.personal_data_purged_at IS NULL AND c.finished_at IS NULL
        AND (c.id=p_order OR c.remake_of_order_id=p_order)))
    ORDER BY f.id FOR UPDATE;
  GET DIAGNOSTICS eligible = ROW_COUNT;
  IF eligible=0 THEN RETURN 'none'; END IF;
  UPDATE public.refunds f SET refund_bank_name=p_bank,refund_account_enc=p_enc,
    refund_account_last4=p_last4,refund_holder_name=p_holder,refund_account_received_at=source_at
    WHERE f.shop_id=p_shop AND f.order_id=p_order AND f.amount>0
      AND f.sent_at IS NULL AND f.method IS DISTINCT FROM 'card_cancel' AND f.decided_at<=source_at
      AND (f.refund_account_received_at IS NULL OR f.refund_account_received_at<source_at)
      AND (f.cancelled_order_id IS NULL OR EXISTS (
        SELECT 1 FROM public.orders c WHERE c.shop_id=p_shop AND c.id=f.cancelled_order_id AND c.customer_id=p_customer
          AND c.personal_data_purged_at IS NULL AND c.finished_at IS NULL
          AND (c.id=p_order OR c.remake_of_order_id=p_order)));
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN CASE WHEN changed=0 THEN 'unchanged' ELSE 'saved' END;
END
$save_refund_account$;

REVOKE ALL ON FUNCTION public.save_customer_refund_account(uuid,uuid,uuid,uuid,uuid,text,text,text,text,text) FROM PUBLIC;
DO $refund_account_acl$
DECLARE denied name;
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.save_customer_refund_account(uuid,uuid,uuid,uuid,uuid,text,text,text,text,text) TO siljang_runtime;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_purge') THEN
    GRANT SELECT (refund_account_received_at), UPDATE (refund_account_received_at) ON public.refunds TO siljang_purge;
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION public.save_customer_refund_account(uuid,uuid,uuid,uuid,uuid,text,text,text,text,text) FROM %I',denied);
    IF pg_catalog.has_function_privilege(denied,'public.save_customer_refund_account(uuid,uuid,uuid,uuid,uuid,text,text,text,text,text)','EXECUTE') THEN
      RAISE EXCEPTION '0080: 제한 함수의 공개 역할 실행 권한 상속';
    END IF;
  END LOOP;
END
$refund_account_acl$;

-- TASK-116 / SPEC-041: 확정 주문의 변경 제안만 남긴다. 주문/금액/자리는 쓰지 않는다.
CREATE FUNCTION public.lock_customer_change_source(p_shop uuid,p_order uuid,p_customer uuid,p_consultation uuid,
  p_new_pickup timestamptz)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $change_source$
DECLARE o public.orders%ROWTYPE; root public.orders%ROWTYPE; hold_day date; new_day date; zone text;
BEGIN
  PERFORM 1 FROM public.customers WHERE shop_id=p_shop AND id=p_customer FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.consultations WHERE shop_id=p_shop AND id=p_consultation AND customer_id=p_customer
    AND status NOT IN ('ended','deleted','dropped') FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order AND customer_id=p_customer
    AND consultation_id=p_consultation AND status='confirmed' AND finished_at IS NULL AND personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=coalesce(o.remake_of_order_id,o.id)
    AND customer_id=p_customer AND remake_of_order_id IS NULL AND finished_at IS NULL AND personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=root.id ORDER BY id FOR UPDATE;
  SELECT time_zone INTO zone FROM public.shops WHERE id=p_shop;
  IF p_new_pickup IS NOT NULL THEN
    IF NOT isfinite(p_new_pickup) THEN RETURN NULL; END IF;
    new_day := (p_new_pickup AT TIME ZONE zone)::date;
  END IF;
  -- 0079와 동일한 달력 설정→모든 관련 날짜 오름차순→자리→변경→제작 잠금.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  FOR hold_day IN
    SELECT day FROM (
      SELECT h.day FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed')
      UNION SELECT o.pickup_day UNION SELECT new_day WHERE new_day IS NOT NULL
    ) days ORDER BY day
  LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||hold_day::text,41029));
    PERFORM 1 FROM public.calendar_days d WHERE d.shop_id=p_shop AND d.day=hold_day FOR UPDATE;
  END LOOP;
  PERFORM 1 FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=p_order AND h.status IN ('held','fixed') ORDER BY h.id FOR UPDATE;
  PERFORM 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.status IN ('requested','awaiting_difference') ORDER BY c.id FOR UPDATE;
  PERFORM 1 FROM public.productions pr WHERE pr.shop_id=p_shop AND pr.order_id=p_order FOR UPDATE;
  PERFORM 1 FROM public.operating_rules WHERE shop_id=p_shop AND id=root.operating_rules_id FOR SHARE;
  PERFORM 1 FROM public.price_lists WHERE shop_id=p_shop AND id=o.price_list_id FOR SHARE;
  RETURN o.lock_version;
END
$change_source$;

-- 잠긴 원본에서 TS가 계산한 변경 마감/가격표/날짜/표시 binding과 기존 카드가 일치해야 한다.
-- 변경 마감의 별도 계산은 만들지 않는다. 호출자의 같은 거래 안에서 받은 p_at을 사용한다.
CREATE FUNCTION public.request_customer_change(p_shop uuid,p_card uuid,p_customer uuid,p_consultation uuid,
  p_revision integer,p_binding text,p_at timestamptz,p_wait_due timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $request_change$
DECLARE c public.confirm_cards%ROWTYPE; proposed jsonb; binding jsonb; new_pickup timestamptz;
  needs_day boolean; request_id uuid; task_id uuid; revision integer;
BEGIN
  IF p_binding IS NULL OR octet_length(p_binding)>32768 OR p_revision IS NULL
    OR p_at IS NULL OR NOT isfinite(p_at) OR p_at>statement_timestamp()+interval '2 minutes'
    OR p_wait_due IS NULL OR NOT isfinite(p_wait_due) OR p_wait_due<p_at THEN RETURN 'invalid_state'; END IF;
  PERFORM 1 FROM public.customers WHERE shop_id=p_shop AND id=p_customer FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
  PERFORM 1 FROM public.consultations WHERE shop_id=p_shop AND id=p_consultation AND customer_id=p_customer
    AND status NOT IN ('ended','deleted','dropped') FOR UPDATE;
  IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO c FROM public.confirm_cards WHERE shop_id=p_shop AND id=p_card AND customer_id=p_customer
    AND consultation_id=p_consultation AND kind='change_request' AND created_at<=p_at AND expires_at>p_at;
  IF NOT FOUND OR c.order_id IS NULL OR c.used_at IS NOT NULL THEN RETURN 'invalid_state'; END IF;
  proposed := c.payload->'proposedChanges';
  IF c.payload->>'changeBinding' IS DISTINCT FROM p_binding OR jsonb_typeof(proposed) IS DISTINCT FROM 'object'
    OR proposed='{}'::jsonb THEN RETURN 'invalid_state'; END IF;
  binding := p_binding::jsonb;
  IF binding->'proposal' IS DISTINCT FROM proposed OR jsonb_typeof(binding->'needsOwnerDay') IS DISTINCT FROM 'boolean'
    OR proposed - ARRAY['size','flavor','design','extras','designNotes','lettering','colors','pickupAt','courierPickup'] <> '{}'::jsonb
    THEN RETURN 'invalid_state'; END IF;
  needs_day := (binding->>'needsOwnerDay')::boolean;
  new_pickup := (proposed->>'pickupAt')::timestamptz;
  IF needs_day AND new_pickup IS NULL THEN RETURN 'invalid_state'; END IF;
  revision := public.lock_customer_change_source(p_shop,c.order_id,p_customer,p_consultation,new_pickup);
  IF revision IS DISTINCT FROM p_revision THEN RETURN 'invalid_state'; END IF;
  SELECT * INTO c FROM public.confirm_cards WHERE shop_id=p_shop AND id=p_card AND customer_id=p_customer
    AND consultation_id=p_consultation AND kind='change_request' AND used_at IS NULL AND created_at<=p_at AND expires_at>p_at FOR UPDATE;
  IF NOT FOUND OR c.payload->>'changeBinding' IS DISTINCT FROM p_binding
    OR c.payload->'proposedChanges' IS DISTINCT FROM proposed OR NOT EXISTS (
      SELECT 1 FROM public.orders o WHERE o.shop_id=p_shop AND o.id=c.order_id AND o.customer_id=p_customer
        AND o.consultation_id=p_consultation AND o.version=c.order_version AND o.lock_version=p_revision
        AND o.status='confirmed' AND o.confirmed_at<=p_at AND greatest(o.requested_at,o.updated_at)<=p_at
        AND o.finished_at IS NULL AND o.personal_data_purged_at IS NULL)
    THEN RETURN 'invalid_state'; END IF;

  -- 동일 카드의 최초 결과와 다른 카드의 열린 요청을 구분한다. 부분 유일 색인은 최후 방어선이다.
  IF EXISTS (SELECT 1 FROM public.change_requests r WHERE r.shop_id=p_shop AND r.order_id=c.order_id AND r.card_id=p_card)
    THEN RETURN 'done'; END IF;
  IF EXISTS (SELECT 1 FROM public.change_requests r WHERE r.shop_id=p_shop AND r.order_id=c.order_id AND r.status IN ('requested','awaiting_difference'))
    THEN RETURN 'open_request'; END IF;
  INSERT INTO public.change_requests(shop_id,order_id,card_id,base_version,changes,new_pickup_at,needs_owner_day,created_at)
    VALUES(p_shop,c.order_id,p_card,c.order_version,proposed,new_pickup,needs_day,p_at)
    ON CONFLICT DO NOTHING RETURNING id INTO request_id;
  IF request_id IS NULL THEN
    IF EXISTS (SELECT 1 FROM public.change_requests r WHERE r.shop_id=p_shop AND r.order_id=c.order_id AND r.card_id=p_card)
      THEN RETURN 'done'; END IF;
    IF EXISTS (SELECT 1 FROM public.change_requests r WHERE r.shop_id=p_shop AND r.order_id=c.order_id AND r.status IN ('requested','awaiting_difference'))
      THEN RETURN 'open_request'; END IF;
    RETURN 'invalid_state';
  END IF;
  INSERT INTO public.owner_tasks(shop_id,event_key,order_id,change_request_id,kind,wait_status,wait_due_at,opened_at)
    VALUES(p_shop,'task:change_request:'||request_id::text,c.order_id,request_id,'change_request','waiting',p_wait_due,p_at)
    RETURNING id INTO task_id;
  INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
    VALUES(p_shop,'alert:new_task:'||task_id::text,task_id,'new_task',p_at,p_at);
  RETURN 'done';
END
$request_change$;

DO $change_acl$
DECLARE fn text; denied name;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.lock_customer_change_source(uuid,uuid,uuid,uuid,timestamptz)',
    'public.request_customer_change(uuid,uuid,uuid,uuid,integer,text,timestamptz,timestamptz)'
  ] LOOP
    EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',fn);
    FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge','siljang_runtime') LOOP
      EXECUTE pg_catalog.format('REVOKE ALL ON FUNCTION %s FROM %I',fn,denied);
      IF pg_catalog.has_function_privilege(denied,fn,'EXECUTE') THEN
        RAISE EXCEPTION '0081: 제한 함수의 공개 역할 실행 권한 상속';
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.lock_customer_change_source(uuid,uuid,uuid,uuid,timestamptz),
      public.request_customer_change(uuid,uuid,uuid,uuid,integer,text,timestamptz,timestamptz) TO siljang_runtime;
  END IF;
END
$change_acl$;

-- TASK-117 / TASK-120: 즉시 반영·거절·마감과 감소분 환불.
-- 0원 첫 주문은 여전히 불가. 결제된 주문의 변경 반영 버전만 0원이 될 수 있다.
ALTER TABLE public.orders DROP CONSTRAINT orders_amount_paid_chk;
ALTER TABLE public.orders ADD CONSTRAINT orders_amount_paid_chk CHECK
  (remake_of_order_id IS NOT NULL OR amount>=1 OR (version>1 AND confirmed_at IS NOT NULL));

-- 일반 확정 주문을 직접 0원으로 수정할 수 없고, 연결된 반영 버전만 허용한다.
CREATE FUNCTION public.orders_zero_change_check()
RETURNS trigger LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $zero$
BEGIN
  IF NEW.amount=0 AND NEW.remake_of_order_id IS NULL AND NOT EXISTS (
    SELECT 1 FROM public.order_details d JOIN public.change_requests c ON c.shop_id=d.shop_id AND c.id=d.change_request_id
    WHERE d.shop_id=NEW.shop_id AND d.order_id=NEW.id AND d.version=NEW.version AND d.amount=0
      AND d.source='change_request' AND c.order_id=NEW.id AND c.status='applied' AND c.applied_version=NEW.version
      AND c.amount_delta<=0
  ) THEN
    RAISE EXCEPTION 'orders_amount_paid_chk: 반영된 변경 버전만 0원 가능'
      USING ERRCODE='check_violation', CONSTRAINT='orders_amount_paid_chk';
  END IF;
  RETURN NEW;
END
$zero$;
CREATE TRIGGER orders_zero_change BEFORE INSERT OR UPDATE OF amount,version ON public.orders
  FOR EACH ROW EXECUTE FUNCTION public.orders_zero_change_check();

-- 내부 함수. 먼저 변경 ID로 소속 주문을 찾고 0079/0081 순서를 따른다.
CREATE FUNCTION public.lock_owner_change(p_shop uuid,p_change uuid)
RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $lock$
DECLARE o public.orders%ROWTYPE; root public.orders%ROWTYPE; c public.change_requests%ROWTYPE;
  hold_day date; zone text;
BEGIN
  SELECT * INTO c FROM public.change_requests WHERE shop_id=p_shop AND id=p_change;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=c.order_id;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.customers WHERE shop_id=p_shop AND id=o.customer_id AND purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.consultations WHERE shop_id=p_shop AND id=o.consultation_id AND customer_id=o.customer_id
    AND status<>'deleted' FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=c.order_id AND personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=coalesce(o.remake_of_order_id,o.id)
    AND customer_id=o.customer_id AND remake_of_order_id IS NULL AND personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=root.id ORDER BY id FOR UPDATE;
  SELECT time_zone INTO zone FROM public.shops WHERE id=p_shop;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  FOR hold_day IN SELECT day FROM (
    SELECT h.day FROM public.slot_holds h WHERE h.shop_id=p_shop AND h.order_id=o.id AND h.status IN ('held','fixed')
    UNION SELECT o.pickup_day UNION SELECT (c.new_pickup_at AT TIME ZONE zone)::date WHERE c.new_pickup_at IS NOT NULL
  ) days ORDER BY day LOOP
    PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||hold_day::text,41029));
    PERFORM 1 FROM public.calendar_days d WHERE d.shop_id=p_shop AND d.day=hold_day FOR UPDATE;
  END LOOP;
  PERFORM 1 FROM public.slot_holds WHERE shop_id=p_shop AND order_id=o.id AND status IN ('held','fixed') ORDER BY id FOR UPDATE;
  PERFORM 1 FROM public.change_requests WHERE shop_id=p_shop AND id=p_change FOR UPDATE;
  PERFORM 1 FROM public.productions WHERE shop_id=p_shop AND order_id=o.id FOR UPDATE;
  PERFORM 1 FROM public.operating_rules WHERE shop_id=p_shop AND id=root.operating_rules_id FOR SHARE;
  PERFORM 1 FROM public.price_lists WHERE shop_id=p_shop AND id=o.price_list_id FOR SHARE;
  PERFORM 1 FROM public.price_options WHERE shop_id=p_shop AND price_list_id=o.price_list_id ORDER BY id FOR SHARE;
  PERFORM 1 FROM public.designs WHERE shop_id=p_shop AND price_list_id=o.price_list_id ORDER BY id FOR SHARE;
  PERFORM 1 FROM public.price_option_rules WHERE shop_id=p_shop AND price_list_id=o.price_list_id ORDER BY id FOR SHARE;
  RETURN o.id;
END
$lock$;

-- 지연 안내의 다른 종류를 조회할 때 변경 내용/버전 열 권한이 없어도 마감만 안전하게 읽는다.
CREATE FUNCTION public.owner_change_wait_deadline(p_shop uuid,p_change uuid)
RETURNS timestamptz LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $deadline$
  SELECT d.pickup_at-make_interval(hours=>r.change_deadline_hours)
  FROM public.change_requests c
  JOIN public.orders o ON o.shop_id=p_shop AND o.id=c.order_id
  JOIN public.orders root ON root.shop_id=p_shop AND root.id=coalesce(o.remake_of_order_id,o.id)
  JOIN public.operating_rules r ON r.shop_id=p_shop AND r.id=root.operating_rules_id
  JOIN public.order_details d ON d.shop_id=p_shop AND d.order_id=o.id AND d.version=c.base_version
  WHERE c.shop_id=p_shop AND c.id=p_change AND o.personal_data_purged_at IS NULL
$deadline$;

-- API와 정기 작업에서 동일한 상태·마감 검사 및 닫힘 쓰기를 수행한다.
CREATE FUNCTION public.close_owner_change_no_answer(p_shop uuid,p_change uuid,p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $close$
DECLARE order_id_locked uuid; o public.orders%ROWTYPE;
BEGIN
  IF p_at IS NULL OR NOT isfinite(p_at) THEN RETURN false; END IF;
  order_id_locked := public.lock_owner_change(p_shop,p_change);
  IF order_id_locked IS NULL THEN RETURN false; END IF;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=order_id_locked;
  UPDATE public.change_requests c SET status='closed_no_answer',closed_at=p_at,lock_version=c.lock_version+1
    WHERE c.shop_id=p_shop AND c.id=p_change AND c.order_id=o.id AND c.status='requested'
      AND c.decided_at IS NULL AND c.created_at<=p_at AND o.status='confirmed' AND o.finished_at IS NULL
      AND public.owner_change_wait_deadline(p_shop,p_change)<=p_at;
  IF NOT FOUND THEN RETURN false; END IF;
  UPDATE public.owner_tasks SET closed_at=p_at,wait_status='closed_no_answer'
    WHERE shop_id=p_shop AND change_request_id=p_change AND kind='change_request' AND closed_at IS NULL;
  INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
    VALUES(p_shop,'notice:'||p_change::text||':no_answer_closed',o.customer_id,o.consultation_id,o.id,
      'no_answer_closed','no_answer_closed:change:v1','사장님이 변경 마감까지 답하지 못해 변경 요청이 닫혔어요. 주문은 원래대로예요','deferred',p_at);
  RETURN true;
END
$close$;

CREATE FUNCTION public.decide_owner_change(p_shop uuid,p_change uuid,p_owner uuid,p_revision text,p_at timestamptz,
  p_decision text,p_delta integer,p_reason text,p_confirm text[],p_wait_due timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $decide$
DECLARE o public.orders%ROWTYPE; root public.orders%ROWTYPE; c public.change_requests%ROWTYPE;
  d public.order_details%ROWTYPE; deadline timestamptz; order_id_locked uuid;
  proposal jsonb; pickup timestamptz; zone text; day_new date; today date; cal public.business_calendars%ROWTYPE;
  day_row public.calendar_days%ROWTYPE; old_slot uuid; closed_day boolean; overbooking boolean;
  missing_closed boolean; missing_over boolean; size_id uuid; flavor_id uuid; design_id uuid; design_option_id uuid;
  priced_design uuid; catalog_option uuid; extras uuid[]; chosen uuid[]; count_extras integer; detail_id uuid;
  task_id uuid; ledger_id uuid; notice_body text;
BEGIN
  IF p_at IS NULL OR NOT isfinite(p_at) OR p_revision IS NULL OR p_decision IS NULL
    OR p_decision NOT IN ('accept','reject') OR (p_decision='accept')<>(p_delta IS NOT NULL)
    OR (p_delta IS NOT NULL AND p_delta NOT BETWEEN -10000000 AND 10000000)
    OR (p_reason IS NOT NULL AND (p_decision<>'reject' OR char_length(p_reason)>200))
    OR p_confirm IS NULL OR array_position(p_confirm,NULL) IS NOT NULL OR NOT p_confirm <@ ARRAY['closed_day','overbooking']::text[]
    OR p_wait_due IS NULL OR NOT isfinite(p_wait_due) OR p_wait_due<p_at THEN RETURN 'invalid_state'; END IF;
  SELECT time_zone INTO zone FROM public.shops WHERE id=p_shop AND owner_id=p_owner;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  order_id_locked := public.lock_owner_change(p_shop,p_change);
  IF order_id_locked IS NULL THEN RETURN 'not_found'; END IF;
  SELECT * INTO c FROM public.change_requests WHERE shop_id=p_shop AND id=p_change;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=order_id_locked;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=coalesce(o.remake_of_order_id,o.id);
  IF o.finished_at<=p_at-interval '30 days' OR root.finished_at<=p_at-interval '30 days' THEN RETURN 'not_found'; END IF;
  IF o.status='cancelled' OR c.status='closed_by_cancel' THEN RETURN 'order_cancelled'; END IF;
  IF c.status='closed_no_answer' THEN RETURN 'closed_no_answer'; END IF;
  IF c.status<>'requested' OR c.decided_at IS NOT NULL THEN RETURN 'already_decided'; END IF;
  IF o.status<>'confirmed' OR o.finished_at IS NOT NULL OR root.finished_at IS NOT NULL OR c.created_at>p_at
    OR greatest(o.requested_at,o.updated_at,root.updated_at)>p_at THEN RETURN 'invalid_state'; END IF;
  deadline := public.owner_change_wait_deadline(p_shop,p_change);
  IF deadline IS NULL THEN RETURN 'invalid_state'; END IF;
  IF deadline<=p_at THEN
    IF public.close_owner_change_no_answer(p_shop,p_change,p_at) THEN RETURN 'closed_now'; END IF;
    RETURN 'invalid_state';
  END IF;
  IF c.lock_version::text<>p_revision THEN RETURN 'version_conflict'; END IF;
  IF p_decision='reject' THEN
    UPDATE public.change_requests SET status='rejected',decided_at=p_at,reject_reason=p_reason,closed_at=p_at,lock_version=lock_version+1
      WHERE shop_id=p_shop AND id=p_change;
    notice_body := '사장님이 변경 요청을 받기 어렵다고 답했어요. 주문은 원래대로예요'||
      CASE WHEN btrim(coalesce(p_reason,''))<>'' THEN chr(10)||'사유: '||p_reason ELSE '' END;
  ELSE
    IF c.base_version<>o.version THEN RETURN 'invalid_state'; END IF;
    IF o.remake_of_order_id IS NOT NULL AND p_delta<>0 THEN RETURN 'remake_amount'; END IF;
    IF o.amount+p_delta NOT BETWEEN 0 AND 10000000 THEN RETURN 'amount_range'; END IF;
    -- TASK-118/119에서 이 분기만 차액 결제 전체 트랜잭션으로 교체한다.
    IF p_delta>0 THEN RETURN 'increase_not_ready'; END IF;
    SELECT * INTO d FROM public.order_details WHERE shop_id=p_shop AND order_id=o.id AND version=o.version;
    IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
    proposal := c.changes;
    IF jsonb_typeof(proposal)<>'object' OR proposal='{}'::jsonb
      OR proposal-ARRAY['size','flavor','design','extras','designNotes','lettering','colors','pickupAt','courierPickup']<>'{}'::jsonb
      THEN RETURN 'invalid_state'; END IF;
    pickup := coalesce(c.new_pickup_at,d.pickup_at);
    day_new := (pickup AT TIME ZONE zone)::date;
    today := (p_at AT TIME ZONE zone)::date;
    IF c.new_pickup_at IS NOT NULL AND (NOT isfinite(pickup) OR pickup<=p_at OR day_new NOT BETWEEN today AND today+59)
      THEN RETURN 'pickup_unavailable'; END IF;
    size_id := d.size_option_id; flavor_id := d.flavor_option_id; design_id := d.design_id; design_option_id := d.design_option_id;
    SELECT coalesce(array_agg(option_id),'{}'::uuid[]) INTO extras FROM public.order_detail_extras WHERE shop_id=p_shop AND order_detail_id=d.id;
    IF proposal ? 'size' THEN
      SELECT id INTO size_id FROM public.price_options WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND option_group='size' AND name=proposal->>'size';
      IF NOT FOUND THEN RETURN 'option_unavailable'; END IF;
    END IF;
    IF proposal ? 'flavor' THEN
      SELECT id INTO flavor_id FROM public.price_options WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND option_group='flavor' AND name=proposal->>'flavor';
      IF NOT FOUND THEN RETURN 'option_unavailable'; END IF;
    END IF;
    IF proposal ? 'design' THEN
      SELECT id,price_option_id INTO design_id,catalog_option FROM public.designs WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND name=proposal->>'design';
      SELECT id INTO design_option_id FROM public.price_options WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND option_group='design' AND name=proposal->>'design';
      IF (design_id IS NULL)=(design_option_id IS NULL) THEN RETURN 'option_unavailable'; END IF;
    END IF;
    IF proposal ? 'extras' THEN
      IF jsonb_typeof(proposal->'extras')<>'array' THEN RETURN 'option_unavailable'; END IF;
      SELECT coalesce(array_agg(DISTINCT p.id),'{}'::uuid[]),count(DISTINCT p.id) INTO extras,count_extras
        FROM jsonb_array_elements_text(proposal->'extras') n(name)
        JOIN public.price_options p ON p.shop_id=p_shop AND p.price_list_id=d.price_list_id AND p.option_group='extra' AND p.name=n.name;
      IF count_extras<>jsonb_array_length(proposal->'extras') THEN RETURN 'option_unavailable'; END IF;
    END IF;
    IF proposal ?| ARRAY['size','flavor','design','extras'] THEN
      SELECT price_option_id INTO catalog_option FROM public.designs WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND id=design_id;
      priced_design := coalesce(design_option_id,catalog_option);
      chosen := array_remove(ARRAY[size_id,flavor_id,priced_design]||extras,NULL);
      IF EXISTS(SELECT 1 FROM public.price_option_rules WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND rule_kind='exclude'
          AND option_a_id=ANY(chosen) AND option_b_id=ANY(chosen)) THEN RETURN 'option_unavailable'; END IF;
    END IF;
    IF day_new<>o.pickup_day THEN
      SELECT id INTO old_slot FROM public.slot_holds WHERE shop_id=p_shop AND order_id=o.id AND day=o.pickup_day AND status='fixed';
      IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
      SELECT * INTO cal FROM public.business_calendars WHERE shop_id=p_shop;
      IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
      SELECT * INTO day_row FROM public.calendar_days WHERE shop_id=p_shop AND day=day_new;
      closed_day := coalesce(day_row.closed,false) OR extract(isodow FROM day_new)::smallint=ANY(cal.closed_weekdays);
      overbooking := day_row.manually_closed_at IS NOT NULL
        OR p_at>=((day_new-cal.order_cutoff_days+cal.order_cutoff_time) AT TIME ZONE zone)
        OR (SELECT count(*)>=coalesce(day_row.capacity,cal.daily_capacity) OR coalesce(bool_or(overbooked),false)
            FROM public.slot_holds WHERE shop_id=p_shop AND day=day_new AND status IN ('held','fixed','done'));
      missing_closed := closed_day AND NOT 'closed_day'=ANY(p_confirm);
      missing_over := overbooking AND NOT 'overbooking'=ANY(p_confirm);
      IF missing_closed AND missing_over THEN RETURN 'confirm_both'; END IF;
      IF missing_closed THEN RETURN 'confirm_closed'; END IF;
      IF missing_over THEN RETURN 'confirm_over'; END IF;
      INSERT INTO public.calendar_days(shop_id,day) VALUES(p_shop,day_new) ON CONFLICT DO NOTHING;
      UPDATE public.slot_holds SET status='released',released_at=p_at,release_reason='date_changed' WHERE shop_id=p_shop AND id=old_slot;
      INSERT INTO public.slot_holds(shop_id,day,order_id,hold_key,status,overbooked,fixed_at,created_at)
        VALUES(p_shop,day_new,o.id,'hold:'||o.id::text||':'||p_change::text,'fixed',closed_day OR overbooking,p_at,p_at);
    END IF;
    INSERT INTO public.order_details(shop_id,order_id,version,source,change_request_id,quote_id,price_list_id,pickup_at,courier_pickup,
      size_option_id,flavor_option_id,design_option_id,design_id,design_notes,lettering,colors,allergy_consent,allergy_consent_version,
      allergy_consent_at,allergy_answer,excluded_ingredients,customer_name,customer_phone,amount,created_at)
      VALUES(p_shop,o.id,o.version+1,'change_request',p_change,d.quote_id,d.price_list_id,pickup,
        coalesce((proposal->>'courierPickup')::boolean,d.courier_pickup),size_id,flavor_id,design_option_id,design_id,
        coalesce(proposal->>'designNotes',d.design_notes),coalesce(proposal->>'lettering',d.lettering),coalesce(proposal->>'colors',d.colors),
        d.allergy_consent,d.allergy_consent_version,d.allergy_consent_at,d.allergy_answer,d.excluded_ingredients,d.customer_name,d.customer_phone,o.amount+p_delta,p_at)
      RETURNING id INTO detail_id;
    INSERT INTO public.order_detail_extras(shop_id,order_detail_id,price_list_id,option_id)
      SELECT p_shop,detail_id,d.price_list_id,x FROM unnest(extras) x;
    UPDATE public.change_requests SET status='applied',amount_delta=p_delta,decided_at=p_at,applied_at=p_at,
      applied_version=o.version+1,lock_version=lock_version+1 WHERE shop_id=p_shop AND id=p_change;
    UPDATE public.orders SET version=o.version+1,amount=o.amount+p_delta,pickup_at=pickup,pickup_day=day_new,
      updated_at=p_at,lock_version=lock_version+1 WHERE shop_id=p_shop AND id=o.id;
    UPDATE public.productions SET changed_after_start=true WHERE shop_id=p_shop AND order_id=o.id
      AND (custom_material_ordered_at IS NOT NULL OR production_started_at IS NOT NULL);
    IF p_delta<0 THEN
      INSERT INTO public.owner_tasks(shop_id,event_key,order_id,change_request_id,kind,wait_status,wait_due_at,opened_at,detail)
        VALUES(p_shop,'task:refund_decision:change_reduced:'||p_change::text,o.id,p_change,'refund_decision','waiting',p_wait_due,p_at,
          jsonb_build_object('cause','change_reduced')) RETURNING id INTO task_id;
      INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
        VALUES(p_shop,'alert:new_task:'||task_id::text,task_id,'new_task',p_at,p_at);
    END IF;
    IF EXISTS(SELECT 1 FROM public.ledger_links WHERE shop_id=p_shop AND status<>'unlinked') THEN
      INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,root.id) ON CONFLICT(order_id) DO NOTHING;
      SELECT id INTO STRICT ledger_id FROM public.ledger_rows WHERE shop_id=p_shop AND order_id=root.id;
      INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
        VALUES(p_shop,ledger_id,'ledger:'||p_change::text||CASE WHEN o.remake_of_order_id IS NULL THEN ':changed' ELSE ':remake:changed' END,
          CASE WHEN o.remake_of_order_id IS NULL THEN 'changed' ELSE 'remake' END,p_at,p_at);
    END IF;
    notice_body := '변경 요청이 반영됐어요. 주문번호 '||o.order_no||', 주문 금액 '||(o.amount+p_delta)::text||'원'||
      CASE WHEN c.new_pickup_at IS NOT NULL THEN chr(10)||'새 픽업 일시: '||to_char(pickup AT TIME ZONE zone,'YYYY-MM-DD HH24:MI') ELSE '' END||
      CASE WHEN p_delta<0 THEN chr(10)||'차액 환불을 사장님이 확인해요' ELSE '' END;
  END IF;
  UPDATE public.owner_tasks SET closed_at=p_at,wait_status='answered' WHERE shop_id=p_shop AND change_request_id=p_change
    AND kind='change_request' AND closed_at IS NULL;
  INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
    VALUES(p_shop,'notice:'||p_change::text||':change_result',o.customer_id,o.consultation_id,o.id,'change_result',
      'change_result:'||CASE WHEN p_decision='accept' THEN 'applied' ELSE 'rejected' END||':v1',notice_body,'deferred',p_at);
  RETURN 'done';
END
$decide$;

-- 다른 미결정 감소분은 현재 환불의 가용 금액에서 제외한다.
CREATE FUNCTION public.pending_change_refund_amount(p_shop uuid,p_order uuid,p_except uuid)
RETURNS bigint LANGUAGE sql STABLE SET search_path=pg_catalog,pg_temp AS $pending$
  SELECT coalesce(sum(-c.amount_delta),0) FROM public.change_requests c
  WHERE c.shop_id=p_shop AND c.order_id=p_order AND c.status='applied' AND c.amount_delta<0
    AND c.id IS DISTINCT FROM p_except
    AND NOT EXISTS(SELECT 1 FROM public.refunds f WHERE f.shop_id=p_shop AND f.change_request_id=c.id)
$pending$;

CREATE OR REPLACE FUNCTION public.decide_order_refund(p_shop uuid,p_requested uuid,p_root uuid,p_task uuid,p_payment uuid,p_change uuid,
  p_cause text,p_decision text,p_amount integer,p_calculated integer,p_basis jsonb,p_reason text,
  p_revision integer,p_counted integer,p_at timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $decide_refund$
DECLARE
  o public.orders%ROWTYPE; root public.orders%ROWTYPE; t public.owner_tasks%ROWTYPE;
  p public.payment_requests%ROWTYPE; received bigint; decided bigint; available bigint; counted integer; confirmed bigint;
  target_id uuid; refund_id uuid; send_task_id uuid; ledger_id uuid; refund_key text;
  k text; n numeric; rule_version integer;
BEGIN
  IF p_at IS NULL OR NOT isfinite(p_at) OR p_revision IS NULL OR p_amount IS NULL OR p_calculated IS NULL
    OR p_amount NOT BETWEEN 0 AND 100000000 OR p_calculated NOT BETWEEN 0 AND p_amount
    OR p_cause IS NULL OR p_cause NOT IN ('customer_cancel','shop_cancel','change_reduced','paid_after_cancel','over_received')
    OR p_decision IS NULL OR p_decision NOT IN ('full','partial','none')
    OR (p_decision='none')<>(p_amount=0) OR (p_cause='change_reduced' AND p_decision='full')
    OR (p_amount<>p_calculated)<>(p_reason IS NOT NULL)
    OR (p_reason IS NOT NULL AND (char_length(p_reason) NOT BETWEEN 1 AND 200 OR btrim(p_reason)=''))
    OR (p_cause='change_reduced')<>(p_change IS NOT NULL)
    OR (p_cause IN ('paid_after_cancel','over_received') AND p_payment IS NULL)
    OR (p_cause='change_reduced' AND p_payment IS NOT NULL)
    OR (p_payment IS NULL)<>(p_counted IS NULL) THEN RETURN NULL; END IF;

  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_requested AND personal_data_purged_at IS NULL
    AND finished_at IS NULL AND lock_version=p_revision FOR UPDATE;
  IF NOT FOUND OR coalesce(o.remake_of_order_id,o.id) IS DISTINCT FROM p_root THEN RETURN NULL; END IF;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=p_root AND remake_of_order_id IS NULL
    AND personal_data_purged_at IS NULL AND finished_at IS NULL FOR UPDATE;
  IF NOT FOUND OR root.customer_id IS DISTINCT FROM o.customer_id THEN RETURN NULL; END IF;
  IF p_cause IN ('customer_cancel','shop_cancel') THEN
    IF o.status<>'cancelled' OR o.cancelled_at>p_at
      OR o.cancel_kind IS DISTINCT FROM (CASE p_cause WHEN 'customer_cancel' THEN 'customer' ELSE 'shop' END) THEN RETURN NULL; END IF;
  ELSIF p_requested<>p_root THEN RETURN NULL;
  END IF;

  PERFORM 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_root ORDER BY id FOR UPDATE;
  SELECT coalesce(sum(arrived_amount),0) INTO received FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_root;
  SELECT coalesce(sum(amount),0) INTO decided FROM public.refunds WHERE shop_id=p_shop AND order_id=p_root;
  available := greatest(0,received-decided-public.pending_change_refund_amount(p_shop,p_root,p_change));
  IF received>100000000 OR decided>received OR p_amount>available THEN RETURN NULL; END IF;
  IF p_payment IS NOT NULL THEN
    SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND order_id=p_root AND id=p_payment;
    IF NOT FOUND OR p.status NOT IN ('paid','expired','closed') OR p.arrived_amount IS DISTINCT FROM p_counted
      OR p_counted<1 OR p.arrived_at>p_at THEN RETURN NULL; END IF;
    SELECT coalesce(max(counted_arrived_amount),0) INTO counted FROM public.refunds
      WHERE shop_id=p_shop AND order_id=p_root AND payment_request_id=p_payment;
    IF counted>=p_counted THEN RETURN NULL; END IF;
    IF p_cause IN ('paid_after_cancel','over_received') THEN
      SELECT coalesce(sum(amount),0) INTO confirmed FROM public.payments
        WHERE shop_id=p_shop AND order_id=p_root AND payment_request_id=p_payment AND voided_at IS NULL;
      IF p_counted<=greatest(counted,confirmed)
        OR p_calculated<>least(p_counted-greatest(counted,confirmed),available) THEN RETURN NULL; END IF;
    ELSIF counted<>0 THEN RETURN NULL;
    END IF;
  END IF;
  IF p_change IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.change_requests c
    WHERE c.shop_id=p_shop AND c.id=p_change AND c.order_id=p_root AND c.status='applied'
      AND c.amount_delta<0 AND p_calculated=least(-c.amount_delta,available)) THEN RETURN NULL; END IF;
  IF p_decision='full' AND p_amount<>(CASE WHEN p_cause IN ('paid_after_cancel','over_received') THEN p_calculated ELSE available END)
    THEN RETURN NULL; END IF;
  SELECT * INTO t FROM public.owner_tasks WHERE shop_id=p_shop AND id=p_task AND kind='refund_decision'
    AND order_id=p_requested AND closed_at IS NULL AND opened_at<=p_at AND detail->>'cause'=p_cause
    AND change_request_id IS NOT DISTINCT FROM p_change AND payment_request_id IS NOT DISTINCT FROM p_payment
    AND wait_status IN ('waiting','late') FOR UPDATE;
  IF NOT FOUND OR EXISTS (SELECT 1 FROM public.owner_tasks other WHERE other.shop_id=p_shop AND other.id<>p_task
    AND other.kind='refund_decision' AND other.order_id=p_requested AND other.closed_at IS NULL
    AND other.detail->>'cause'=p_cause AND other.change_request_id IS NOT DISTINCT FROM p_change
    AND ((p_cause IN ('customer_cancel','shop_cancel')) OR other.payment_request_id IS NOT DISTINCT FROM p_payment)) THEN RETURN NULL; END IF;

  -- 허용된 근거 필드만. 수치/시각/조문/재제작 주문 참조 이외의 데이터는 받지 않는다.
  IF p_basis IS NULL OR jsonb_typeof(p_basis)<>'object' OR octet_length(p_basis::text)>8192
    OR NOT (p_basis ?& ARRAY['operatingRulesVersion','clauseTitles','cancelledAt','customMaterialOrderedAt','productionStartedAt',
       'tierRefundPct','preProductionRefundPct','pickupBasisAt','cancellationFeeKrw','receivedAmount','excludedAmount','remakeOrder'])
    OR (SELECT count(*) FROM jsonb_object_keys(p_basis))<>12 THEN RETURN NULL; END IF;
  FOREACH k IN ARRAY ARRAY['operatingRulesVersion','cancellationFeeKrw','receivedAmount','excludedAmount','tierRefundPct','preProductionRefundPct'] LOOP
    IF k IN ('tierRefundPct','preProductionRefundPct') AND p_basis->k='null'::jsonb THEN CONTINUE; END IF;
    IF jsonb_typeof(p_basis->k)<>'number' THEN RETURN NULL; END IF;
    n := (p_basis->>k)::numeric;
    IF n<>trunc(n) OR n<0 OR n>(CASE k WHEN 'operatingRulesVersion' THEN 2147483647 WHEN 'cancellationFeeKrw' THEN 10000000
       WHEN 'tierRefundPct' THEN 100 WHEN 'preProductionRefundPct' THEN 100 ELSE 100000000 END) THEN RETURN NULL; END IF;
  END LOOP;
  SELECT version INTO rule_version FROM public.operating_rules WHERE shop_id=p_shop AND id=root.operating_rules_id;
  IF (p_basis->>'operatingRulesVersion')::numeric IS DISTINCT FROM rule_version
    OR (p_basis->>'receivedAmount')::numeric<>received THEN RETURN NULL; END IF;
  FOREACH k IN ARRAY ARRAY['cancelledAt','customMaterialOrderedAt','productionStartedAt','pickupBasisAt'] LOOP
    IF p_basis->k='null'::jsonb THEN CONTINUE; END IF;
    IF jsonb_typeof(p_basis->k)<>'string' OR (p_basis->>k)!~'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$'
      THEN RETURN NULL; END IF;
  END LOOP;
  IF jsonb_typeof(p_basis->'clauseTitles')<>'array' THEN RETURN NULL; END IF;
  IF jsonb_array_length(p_basis->'clauseTitles')<>(CASE WHEN p_cause IN ('customer_cancel','shop_cancel') THEN 1 ELSE 0 END) THEN RETURN NULL; END IF;
  IF EXISTS (SELECT 1 FROM jsonb_array_elements(p_basis->'clauseTitles') x(value)
    WHERE jsonb_typeof(x.value)<>'string' OR char_length(x.value#>>'{}') NOT BETWEEN 1 AND 60
      OR ((x.value#>>'{}') NOT IN ('가게 사정 취소','제작 전 취소','제작 뒤 취소')
        AND NOT EXISTS (SELECT 1 FROM public.rule_clauses c WHERE c.shop_id=p_shop AND c.operating_rules_id=root.operating_rules_id
          AND c.clause_key IN ('pre_production_cancel','staged_refund') AND c.title=x.value#>>'{}'))) THEN RETURN NULL; END IF;
  IF p_basis->'remakeOrder' IS DISTINCT FROM (CASE WHEN p_requested=p_root THEN 'null'::jsonb
    ELSE jsonb_build_object('orderId',o.id,'orderNo',o.order_no) END) THEN RETURN NULL; END IF;

  -- 같은 업무/결제 안내의 입금 합에는 UNIQUE 제약도 적용한다.
  target_id := CASE WHEN p_cause IN ('customer_cancel','shop_cancel') THEN p_requested
    WHEN p_cause='change_reduced' THEN p_change ELSE p_payment END;
  refund_key := 'refund:'||target_id::text||':'||p_cause||CASE WHEN p_cause IN ('paid_after_cancel','over_received') THEN ':'||p_counted::text ELSE '' END;
  INSERT INTO public.refunds(shop_id,order_id,cause,change_request_id,payment_request_id,counted_arrived_amount,cancelled_order_id,
    event_key,decision,amount,calculated_amount,calc_basis,override_reason,decided_at)
  VALUES(p_shop,p_root,p_cause,p_change,p_payment,p_counted,CASE WHEN p_cause IN ('customer_cancel','shop_cancel') THEN p_requested ELSE NULL END,
    refund_key,p_decision,p_amount,p_calculated,p_basis,p_reason,p_at)
  ON CONFLICT DO NOTHING RETURNING id INTO refund_id;
  IF refund_id IS NULL THEN RETURN NULL; END IF;
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at WHERE shop_id=p_shop AND id=p_task;
  IF p_amount>0 THEN
    INSERT INTO public.owner_tasks(shop_id,event_key,order_id,refund_id,kind,opened_at)
      VALUES(p_shop,'task:refund_send:'||refund_id::text,p_root,refund_id,'refund_send',p_at) RETURNING id INTO send_task_id;
    INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
      VALUES(p_shop,'notice:'||refund_id::text||':refund',o.customer_id,o.consultation_id,p_root,'refund','refund:v1',
        '환불 금액은 '||p_amount::text||'원이에요. 가게 계좌에서 반환하거나 카드 결제를 취소해 드려요. 계좌로 환불받으시려면 은행, 계좌번호, 예금주를 한 번에 적어 주세요. 카드로 결제하셨다면 계좌는 적지 않으셔도 돼요.','deferred',p_at);
  END IF;
  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,p_root) ON CONFLICT(order_id) DO NOTHING;
    SELECT l.id INTO STRICT ledger_id FROM public.ledger_rows l WHERE l.shop_id=p_shop AND l.order_id=p_root;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||refund_id::text||':refund','refund',p_at,p_at);
  END IF;
  UPDATE public.orders SET lock_version=lock_version+1,updated_at=p_at WHERE shop_id=p_shop AND id IN (p_requested,p_root);
  RETURN refund_id;
END
$decide_refund$;

DO $acl$
DECLARE fn text; denied name;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.orders_zero_change_check()',
    'public.lock_owner_change(uuid,uuid)',
    'public.owner_change_wait_deadline(uuid,uuid)',
    'public.close_owner_change_no_answer(uuid,uuid,timestamptz)',
    'public.decide_owner_change(uuid,uuid,uuid,text,timestamptz,text,integer,text,text[],timestamptz)',
    'public.pending_change_refund_amount(uuid,uuid,uuid)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',fn);
    FOR denied IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge','siljang_runtime') LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',fn,denied);
      IF has_function_privilege(denied,fn,'EXECUTE') THEN RAISE EXCEPTION '0082: 제한 함수의 공개 역할 실행 권한 상속'; END IF;
    END LOOP;
  END LOOP;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.owner_change_wait_deadline(uuid,uuid),
      public.close_owner_change_no_answer(uuid,uuid,timestamptz),
      public.decide_owner_change(uuid,uuid,uuid,text,timestamptz,text,integer,text,text[],timestamptz),
      public.pending_change_refund_amount(uuid,uuid,uuid) TO siljang_runtime;
  END IF;
END
$acl$;

-- TASK-118/119/120: 수락·차액 발급·반영은 동일한 주문/버전 판정과 저장 경로를 사용한다.
-- 기존 주문의 가격표 버전은 바뀌지 않는다. 차액 확인 때 현재 가격/휴무/정원은 다시 판정하지 않는다.
CREATE FUNCTION public.accept_or_apply_owner_change_locked(p_shop uuid,p_change uuid,p_at timestamptz,
  p_delta integer,p_confirm text[],p_wait_due timestamptz,p_payment uuid)
RETURNS text LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $apply$
DECLARE o public.orders%ROWTYPE; root public.orders%ROWTYPE; c public.change_requests%ROWTYPE;
  d public.order_details%ROWTYPE; deadline timestamptz; account public.payment_accounts%ROWTYPE; payment_id uuid; new_slot uuid;
  proposal jsonb; pickup timestamptz; zone text; day_new date; today date; cal public.business_calendars%ROWTYPE;
  day_row public.calendar_days%ROWTYPE; old_slot uuid; closed_day boolean; overbooking boolean;
  missing_closed boolean; missing_over boolean; size_id uuid; flavor_id uuid; design_id uuid; design_option_id uuid;
  priced_design uuid; catalog_option uuid; extras uuid[]; chosen uuid[]; count_extras integer; detail_id uuid;
  task_id uuid; ledger_id uuid; notice_body text;
BEGIN
  SELECT * INTO c FROM public.change_requests WHERE shop_id=p_shop AND id=p_change;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=c.order_id;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=coalesce(o.remake_of_order_id,o.id);
  SELECT time_zone INTO zone FROM public.shops WHERE id=p_shop;
  IF o.id IS NULL OR root.id IS NULL OR o.status<>'confirmed' OR o.finished_at IS NOT NULL
    OR root.finished_at IS NOT NULL OR o.personal_data_purged_at IS NOT NULL
    OR c.base_version<>o.version THEN RETURN 'invalid_state'; END IF;
  IF p_payment IS NULL THEN
    IF c.status<>'requested' OR c.decided_at IS NOT NULL OR EXISTS (
      SELECT 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=root.id
        AND status IN ('open','claimed','mismatch')) THEN RETURN 'invalid_state'; END IF;
  ELSIF c.status<>'awaiting_difference' OR c.amount_delta IS DISTINCT FROM p_delta OR p_delta<=0
    OR NOT EXISTS(SELECT 1 FROM public.payment_requests WHERE shop_id=p_shop AND order_id=o.id
      AND id=p_payment AND kind='difference' AND change_request_id=p_change AND amount=p_delta
      AND status IN ('open','claimed','mismatch')) THEN RETURN 'invalid_state'; END IF;
  IF o.remake_of_order_id IS NOT NULL AND p_delta<>0 THEN RETURN 'remake_amount'; END IF;
  IF o.amount+p_delta NOT BETWEEN 0 AND 10000000 THEN RETURN 'amount_range'; END IF;
  SELECT * INTO d FROM public.order_details WHERE shop_id=p_shop AND order_id=o.id AND version=o.version;
  IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
  proposal := c.changes;
  IF jsonb_typeof(proposal)<>'object' OR proposal='{}'::jsonb
    OR proposal-ARRAY['size','flavor','design','extras','designNotes','lettering','colors','pickupAt','courierPickup']<>'{}'::jsonb
    THEN RETURN 'invalid_state'; END IF;
  pickup := coalesce(c.new_pickup_at,d.pickup_at);
  day_new := (pickup AT TIME ZONE zone)::date;
  today := (p_at AT TIME ZONE zone)::date;
  IF p_payment IS NOT NULL AND (NOT isfinite(pickup) OR pickup<=p_at) THEN RETURN 'invalid_state'; END IF;
  IF p_payment IS NULL AND c.new_pickup_at IS NOT NULL AND (NOT isfinite(pickup) OR pickup<=p_at OR day_new NOT BETWEEN today AND today+59)
    THEN RETURN 'pickup_unavailable'; END IF;
  size_id := d.size_option_id; flavor_id := d.flavor_option_id; design_id := d.design_id; design_option_id := d.design_option_id;
  SELECT coalesce(array_agg(option_id),'{}'::uuid[]) INTO extras FROM public.order_detail_extras WHERE shop_id=p_shop AND order_detail_id=d.id;
  IF proposal ? 'size' THEN
    SELECT id INTO size_id FROM public.price_options WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND option_group='size' AND name=proposal->>'size';
    IF NOT FOUND THEN RETURN 'option_unavailable'; END IF;
  END IF;
  IF proposal ? 'flavor' THEN
    SELECT id INTO flavor_id FROM public.price_options WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND option_group='flavor' AND name=proposal->>'flavor';
    IF NOT FOUND THEN RETURN 'option_unavailable'; END IF;
  END IF;
  IF proposal ? 'design' THEN
    SELECT id,price_option_id INTO design_id,catalog_option FROM public.designs WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND name=proposal->>'design';
    SELECT id INTO design_option_id FROM public.price_options WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND option_group='design' AND name=proposal->>'design';
    IF (design_id IS NULL)=(design_option_id IS NULL) THEN RETURN 'option_unavailable'; END IF;
  END IF;
  IF proposal ? 'extras' THEN
    IF jsonb_typeof(proposal->'extras')<>'array' THEN RETURN 'option_unavailable'; END IF;
    SELECT coalesce(array_agg(DISTINCT p.id),'{}'::uuid[]),count(DISTINCT p.id) INTO extras,count_extras
      FROM jsonb_array_elements_text(proposal->'extras') n(name)
      JOIN public.price_options p ON p.shop_id=p_shop AND p.price_list_id=d.price_list_id AND p.option_group='extra' AND p.name=n.name;
    IF count_extras<>jsonb_array_length(proposal->'extras') THEN RETURN 'option_unavailable'; END IF;
  END IF;
  IF p_payment IS NULL AND proposal ?| ARRAY['size','flavor','design','extras'] THEN
    SELECT price_option_id INTO catalog_option FROM public.designs WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND id=design_id;
    priced_design := coalesce(design_option_id,catalog_option);
    chosen := array_remove(ARRAY[size_id,flavor_id,priced_design]||extras,NULL);
    IF EXISTS(SELECT 1 FROM public.price_option_rules WHERE shop_id=p_shop AND price_list_id=d.price_list_id AND rule_kind='exclude'
        AND option_a_id=ANY(chosen) AND option_b_id=ANY(chosen)) THEN RETURN 'option_unavailable'; END IF;
  END IF;
  IF day_new<>o.pickup_day THEN
    SELECT id INTO old_slot FROM public.slot_holds WHERE shop_id=p_shop AND order_id=o.id AND day=o.pickup_day AND status='fixed';
    IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
    IF p_payment IS NOT NULL THEN
      SELECT id INTO new_slot FROM public.slot_holds WHERE shop_id=p_shop AND order_id=o.id AND day=day_new
        AND payment_request_id=p_payment AND hold_key='hold:'||o.id::text||':'||p_change::text AND status='held';
      IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
    ELSE
      SELECT * INTO cal FROM public.business_calendars WHERE shop_id=p_shop;
      IF NOT FOUND THEN RETURN 'invalid_state'; END IF;
      SELECT * INTO day_row FROM public.calendar_days WHERE shop_id=p_shop AND day=day_new;
      closed_day := coalesce(day_row.closed,false) OR extract(isodow FROM day_new)::smallint=ANY(cal.closed_weekdays);
      overbooking := day_row.manually_closed_at IS NOT NULL
        OR p_at>=((day_new-cal.order_cutoff_days+cal.order_cutoff_time) AT TIME ZONE zone)
        OR (SELECT count(*)>=coalesce(day_row.capacity,cal.daily_capacity) OR coalesce(bool_or(overbooked),false)
            FROM public.slot_holds WHERE shop_id=p_shop AND day=day_new AND status IN ('held','fixed','done'));
      missing_closed := closed_day AND NOT 'closed_day'=ANY(p_confirm);
      missing_over := overbooking AND NOT 'overbooking'=ANY(p_confirm);
      IF missing_closed AND missing_over THEN RETURN 'confirm_both'; END IF;
      IF missing_closed THEN RETURN 'confirm_closed'; END IF;
      IF missing_over THEN RETURN 'confirm_over'; END IF;
    END IF;
  END IF;
  IF p_payment IS NOT NULL AND (
    NOT EXISTS(SELECT 1 FROM public.slot_holds WHERE shop_id=p_shop AND order_id=o.id AND day=o.pickup_day AND status='fixed')
    OR (SELECT count(*) FROM public.slot_holds WHERE shop_id=p_shop AND order_id=o.id AND status IN ('held','fixed'))
      <>CASE WHEN day_new=o.pickup_day THEN 1 ELSE 2 END
  ) THEN RETURN 'invalid_state'; END IF;
  -- 금액 증가 수락: 현재 계좌를 고정하고 변경·결제·자리·안내만 남긴다.
  IF p_delta>0 AND p_payment IS NULL THEN
    IF NOT EXISTS(SELECT 1 FROM public.slot_holds WHERE shop_id=p_shop AND order_id=o.id AND day=o.pickup_day AND status='fixed')
      OR (SELECT count(*) FROM public.slot_holds WHERE shop_id=p_shop AND order_id=o.id AND status IN ('held','fixed'))<>1
      THEN RETURN 'invalid_state'; END IF;
    deadline := public.owner_change_wait_deadline(p_shop,p_change);
    IF deadline IS NULL OR deadline<=p_at THEN RETURN 'invalid_state'; END IF;
    PERFORM 1 FROM public.shops WHERE id=p_shop FOR SHARE;
    SELECT * INTO account FROM public.payment_accounts WHERE shop_id=p_shop AND retired_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RETURN 'not_found'; END IF;
    INSERT INTO public.payment_requests(shop_id,order_id,kind,change_request_id,event_key,amount,needs_amount_confirm,
      payment_account_id,card_payment_url,issued_at,due_at,due_cap_at)
    VALUES(p_shop,o.id,'difference',p_change,'pay:'||p_change::text||':difference',p_delta,true,
      account.id,account.card_payment_url,p_at,deadline,deadline) RETURNING id INTO payment_id;
    UPDATE public.change_requests SET status='awaiting_difference',amount_delta=p_delta,decided_at=p_at,lock_version=lock_version+1
      WHERE shop_id=p_shop AND id=p_change;
    IF day_new<>o.pickup_day THEN
      INSERT INTO public.calendar_days(shop_id,day) VALUES(p_shop,day_new) ON CONFLICT DO NOTHING;
      INSERT INTO public.slot_holds(shop_id,day,order_id,payment_request_id,hold_key,status,overbooked,created_at)
        VALUES(p_shop,day_new,o.id,payment_id,'hold:'||o.id::text||':'||p_change::text,'held',closed_day OR overbooking,p_at);
    END IF;
    UPDATE public.owner_tasks SET closed_at=p_at,wait_status='answered' WHERE shop_id=p_shop AND change_request_id=p_change
      AND kind='change_request' AND closed_at IS NULL;
    INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
      VALUES(p_shop,'notice:'||payment_id::text||':payment_request',o.customer_id,o.consultation_id,o.id,'payment_request',
        'payment_request:v1','결제 안내를 확인해 주세요','deferred',p_at);
    RETURN 'done';
  END IF;
  -- 반영: 사장님이 확보한 새 날짜 자리만 확정한다. 옛 자리를 먼저 풀어 UNIQUE를 지킨다.
  IF day_new<>o.pickup_day THEN
    INSERT INTO public.calendar_days(shop_id,day) VALUES(p_shop,day_new) ON CONFLICT DO NOTHING;
    UPDATE public.slot_holds SET status='released',released_at=p_at,release_reason='date_changed' WHERE shop_id=p_shop AND id=old_slot;
    IF p_payment IS NOT NULL THEN
      UPDATE public.slot_holds SET status='fixed',fixed_at=p_at WHERE shop_id=p_shop AND id=new_slot;
    ELSE
      INSERT INTO public.slot_holds(shop_id,day,order_id,hold_key,status,overbooked,fixed_at,created_at)
        VALUES(p_shop,day_new,o.id,'hold:'||o.id::text||':'||p_change::text,'fixed',closed_day OR overbooking,p_at,p_at);
    END IF;
  END IF;
  INSERT INTO public.order_details(shop_id,order_id,version,source,change_request_id,quote_id,price_list_id,pickup_at,courier_pickup,
    size_option_id,flavor_option_id,design_option_id,design_id,design_notes,lettering,colors,allergy_consent,allergy_consent_version,
    allergy_consent_at,allergy_answer,excluded_ingredients,customer_name,customer_phone,amount,created_at)
    VALUES(p_shop,o.id,o.version+1,'change_request',p_change,d.quote_id,d.price_list_id,pickup,
      coalesce((proposal->>'courierPickup')::boolean,d.courier_pickup),size_id,flavor_id,design_option_id,design_id,
      coalesce(proposal->>'designNotes',d.design_notes),coalesce(proposal->>'lettering',d.lettering),coalesce(proposal->>'colors',d.colors),
      d.allergy_consent,d.allergy_consent_version,d.allergy_consent_at,d.allergy_answer,d.excluded_ingredients,d.customer_name,d.customer_phone,o.amount+p_delta,p_at)
    RETURNING id INTO detail_id;
  INSERT INTO public.order_detail_extras(shop_id,order_detail_id,price_list_id,option_id)
    SELECT p_shop,detail_id,d.price_list_id,x FROM unnest(extras) x;
  UPDATE public.change_requests SET status='applied',amount_delta=p_delta,decided_at=coalesce(c.decided_at,p_at),applied_at=p_at,
    applied_version=o.version+1,lock_version=lock_version+1 WHERE shop_id=p_shop AND id=p_change;
  UPDATE public.orders SET version=o.version+1,amount=o.amount+p_delta,pickup_at=pickup,pickup_day=day_new,
    updated_at=p_at,lock_version=lock_version+1 WHERE shop_id=p_shop AND id=o.id;
  UPDATE public.productions SET changed_after_start=true WHERE shop_id=p_shop AND order_id=o.id
    AND (custom_material_ordered_at IS NOT NULL OR production_started_at IS NOT NULL);
  IF p_delta<0 THEN
    INSERT INTO public.owner_tasks(shop_id,event_key,order_id,change_request_id,kind,wait_status,wait_due_at,opened_at,detail)
      VALUES(p_shop,'task:refund_decision:change_reduced:'||p_change::text,o.id,p_change,'refund_decision','waiting',p_wait_due,p_at,
        jsonb_build_object('cause','change_reduced')) RETURNING id INTO task_id;
    INSERT INTO public.owner_alerts(shop_id,event_key,owner_task_id,kind,next_attempt_at,created_at)
      VALUES(p_shop,'alert:new_task:'||task_id::text,task_id,'new_task',p_at,p_at);
  END IF;
  IF EXISTS(SELECT 1 FROM public.ledger_links WHERE shop_id=p_shop AND status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,root.id) ON CONFLICT(order_id) DO NOTHING;
    SELECT id INTO STRICT ledger_id FROM public.ledger_rows WHERE shop_id=p_shop AND order_id=root.id;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||p_change::text||CASE WHEN o.remake_of_order_id IS NULL THEN ':changed' ELSE ':remake:changed' END,
        CASE WHEN o.remake_of_order_id IS NULL THEN 'changed' ELSE 'remake' END,p_at,p_at);
  END IF;
  notice_body := '변경 요청이 반영됐어요. 주문번호 '||o.order_no||', 주문 금액 '||(o.amount+p_delta)::text||'원'||
    CASE WHEN c.new_pickup_at IS NOT NULL THEN chr(10)||'새 픽업 일시: '||to_char(pickup AT TIME ZONE zone,'YYYY-MM-DD HH24:MI') ELSE '' END||
    CASE WHEN p_delta<0 THEN chr(10)||'차액 환불을 사장님이 확인해요' ELSE '' END;
  UPDATE public.owner_tasks SET closed_at=p_at,wait_status='answered' WHERE shop_id=p_shop AND change_request_id=p_change
    AND kind='change_request' AND closed_at IS NULL;
  INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
    VALUES(p_shop,'notice:'||p_change::text||':change_result',o.customer_id,o.consultation_id,o.id,'change_result',
      'change_result:applied:v1',notice_body,'deferred',p_at);
  RETURN 'done';
END
$apply$;

CREATE OR REPLACE FUNCTION public.decide_owner_change(p_shop uuid,p_change uuid,p_owner uuid,p_revision text,p_at timestamptz,
  p_decision text,p_delta integer,p_reason text,p_confirm text[],p_wait_due timestamptz)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $decide$
DECLARE o public.orders%ROWTYPE; root public.orders%ROWTYPE; c public.change_requests%ROWTYPE;
  deadline timestamptz; order_id_locked uuid; zone text; notice_body text;
BEGIN
  IF p_at IS NULL OR NOT isfinite(p_at) OR p_revision IS NULL OR p_decision IS NULL
    OR p_decision NOT IN ('accept','reject') OR (p_decision='accept')<>(p_delta IS NOT NULL)
    OR (p_delta IS NOT NULL AND p_delta NOT BETWEEN -10000000 AND 10000000)
    OR (p_reason IS NOT NULL AND (p_decision<>'reject' OR char_length(p_reason)>200))
    OR p_confirm IS NULL OR array_position(p_confirm,NULL) IS NOT NULL OR NOT p_confirm <@ ARRAY['closed_day','overbooking']::text[]
    OR p_wait_due IS NULL OR NOT isfinite(p_wait_due) OR p_wait_due<p_at THEN RETURN 'invalid_state'; END IF;
  SELECT time_zone INTO zone FROM public.shops WHERE id=p_shop AND owner_id=p_owner;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  order_id_locked := public.lock_owner_change(p_shop,p_change);
  IF order_id_locked IS NULL THEN RETURN 'not_found'; END IF;
  SELECT * INTO c FROM public.change_requests WHERE shop_id=p_shop AND id=p_change;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=order_id_locked;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=coalesce(o.remake_of_order_id,o.id);
  IF o.finished_at<=p_at-interval '30 days' OR root.finished_at<=p_at-interval '30 days' THEN RETURN 'not_found'; END IF;
  IF o.status='cancelled' OR c.status='closed_by_cancel' THEN RETURN 'order_cancelled'; END IF;
  IF c.status='closed_no_answer' THEN RETURN 'closed_no_answer'; END IF;
  IF c.status<>'requested' OR c.decided_at IS NOT NULL THEN RETURN 'already_decided'; END IF;
  IF o.status<>'confirmed' OR o.finished_at IS NOT NULL OR root.finished_at IS NOT NULL OR c.created_at>p_at
    OR greatest(o.requested_at,o.updated_at,root.updated_at)>p_at THEN RETURN 'invalid_state'; END IF;
  deadline := public.owner_change_wait_deadline(p_shop,p_change);
  IF deadline IS NULL THEN RETURN 'invalid_state'; END IF;
  IF deadline<=p_at THEN
    IF public.close_owner_change_no_answer(p_shop,p_change,p_at) THEN RETURN 'closed_now'; END IF;
    RETURN 'invalid_state';
  END IF;
  IF c.lock_version::text<>p_revision THEN RETURN 'version_conflict'; END IF;
  IF p_decision='reject' THEN
    UPDATE public.change_requests SET status='rejected',decided_at=p_at,reject_reason=p_reason,closed_at=p_at,lock_version=lock_version+1
      WHERE shop_id=p_shop AND id=p_change;
    notice_body := '사장님이 변경 요청을 받기 어렵다고 답했어요. 주문은 원래대로예요'||
      CASE WHEN btrim(coalesce(p_reason,''))<>'' THEN chr(10)||'사유: '||p_reason ELSE '' END;
  ELSE
    RETURN public.accept_or_apply_owner_change_locked(p_shop,p_change,p_at,p_delta,p_confirm,p_wait_due,NULL);
  END IF;
  UPDATE public.owner_tasks SET closed_at=p_at,wait_status='answered' WHERE shop_id=p_shop AND change_request_id=p_change
    AND kind='change_request' AND closed_at IS NULL;
  INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
    VALUES(p_shop,'notice:'||p_change::text||':change_result',o.customer_id,o.consultation_id,o.id,'change_result',
      'change_result:'||CASE WHEN p_decision='accept' THEN 'applied' ELSE 'rejected' END||':v1',notice_body,'deferred',p_at);
  RETURN 'done';
END
$decide$;


-- 조회는 잠금 없이 시작하되, 0082와 같은 손님/상담/주문/결제/날짜 순으로 다시 검증한다.
CREATE FUNCTION public.lock_difference_change(p_shop uuid,p_request uuid)
RETURNS uuid LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $lock$
DECLARE change_id uuid; order_id_locked uuid;
BEGIN
  SELECT change_request_id INTO change_id FROM public.payment_requests
    WHERE shop_id=p_shop AND id=p_request AND kind='difference';
  IF change_id IS NULL THEN RETURN NULL; END IF;
  order_id_locked := public.lock_owner_change(p_shop,change_id);
  IF order_id_locked IS NULL OR NOT EXISTS(
    SELECT 1 FROM public.payment_requests p JOIN public.change_requests c
      ON c.shop_id=p_shop AND c.id=p.change_request_id AND c.order_id=p.order_id
    WHERE p.shop_id=p_shop AND p.id=p_request AND p.order_id=order_id_locked AND p.kind='difference'
      AND c.id=change_id AND c.status='awaiting_difference' AND c.amount_delta=p.amount AND c.decided_at IS NOT NULL
  ) THEN RETURN NULL; END IF;
  RETURN change_id;
END
$lock$;

-- 닫힘·대조가 끝난 해당 안내와 할 일의 미발송 글만 폐기한다.
CREATE FUNCTION public.drop_difference_notices(p_shop uuid,p_request uuid,p_order uuid)
RETURNS void LANGUAGE sql SET search_path=pg_catalog,pg_temp AS $drop$
  UPDATE public.notifications n SET status='dropped',next_attempt_at=NULL,reply_claim_id=NULL,reply_claim_until=NULL
  WHERE n.shop_id=p_shop AND n.order_id=p_order AND n.sent_at IS NULL AND n.status IN ('pending','retrying','deferred')
    AND (n.event_key='notice:'||p_request::text||':payment_request'
      OR (n.event_key='notice:'||p_request::text||':payment_mismatch' AND EXISTS (
        SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.id=p_request AND p.status<>'mismatch'))
      OR (n.kind='delay_notice' AND EXISTS (
        SELECT 1 FROM public.owner_tasks t WHERE t.shop_id=p_shop AND t.payment_request_id=p_request
          AND t.kind IN ('payment_claim','payment_mismatch') AND t.closed_at IS NOT NULL
          AND n.event_key='notice:'||t.id::text||':delay_notice')))
$drop$;

-- 세 끝(기한, 손님 거절, 맞추는 중 닫기)은 같은 저장 경로로 들어간다.
-- 이미 받은 금액은 없애지 않고 호출자가 해당 환불 할 일을 같은 트랜잭션에서 남긴다.
CREATE FUNCTION public.close_difference_locked(p_shop uuid,p_request uuid,p_change uuid,p_at timestamptz,p_mode text)
RETURNS boolean LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $close$
DECLARE p public.payment_requests%ROWTYPE; c public.change_requests%ROWTYPE; o public.orders%ROWTYPE;
BEGIN
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND id=p_request AND kind='difference' AND change_request_id=p_change;
  SELECT * INTO c FROM public.change_requests WHERE shop_id=p_shop AND id=p_change AND order_id=p.order_id AND status='awaiting_difference';
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p.order_id AND personal_data_purged_at IS NULL;
  IF p.id IS NULL OR c.id IS NULL OR o.id IS NULL OR o.status='cancelled'
    OR p_at IS NULL OR NOT isfinite(p_at) OR greatest(p.issued_at,p.claimed_at,p.mismatch_at,p.arrived_at,c.decided_at)>p_at
    OR NOT (CASE p_mode
      WHEN 'expiry' THEN (p.status='open' AND p.due_at<=p_at) OR (p.status='claimed' AND p.due_cap_at<=p_at)
      WHEN 'decline' THEN p.status='open' AND p.needs_amount_confirm AND p.amount_confirmed_at IS NULL
        AND p.amount_declined_at IS NULL AND p.arrived_amount IS NULL AND p.due_cap_at>p_at
      WHEN 'close_change' THEN p.status='mismatch'
      ELSE false END) THEN RETURN false; END IF;
  UPDATE public.payment_requests SET status=CASE WHEN p_mode='expiry' THEN 'expired' ELSE 'closed' END,
    expired_at=CASE WHEN p_mode='expiry' THEN p_at ELSE expired_at END,
    closed_at=CASE WHEN p_mode='expiry' THEN NULL ELSE p_at END,
    close_reason=CASE WHEN p_mode='expiry' THEN NULL ELSE 'change_closed' END,
    amount_declined_at=CASE WHEN p_mode='decline' THEN p_at ELSE amount_declined_at END,
    version=version+1 WHERE shop_id=p_shop AND id=p_request;
  UPDATE public.slot_holds SET status='released',released_at=p_at,release_reason='change_closed'
    WHERE shop_id=p_shop AND order_id=o.id AND payment_request_id=p_request
      AND hold_key='hold:'||o.id::text||':'||p_change::text AND status='held';
  UPDATE public.change_requests SET status='closed_no_difference',closed_at=p_at,lock_version=lock_version+1
    WHERE shop_id=p_shop AND id=p_change;
  UPDATE public.owner_tasks SET closed_at=p_at,
    wait_status=CASE WHEN p_mode='expiry' AND kind='payment_claim' THEN 'closed_no_answer' ELSE 'answered' END
    WHERE shop_id=p_shop AND payment_request_id=p_request AND (order_id=o.id OR order_id IS NULL)
      AND kind IN ('payment_claim','payment_mismatch') AND closed_at IS NULL;
  PERFORM public.drop_difference_notices(p_shop,p_request,o.id);
  INSERT INTO public.owner_alerts(shop_id,event_key,kind,next_attempt_at,created_at)
    VALUES(p_shop,'alert:change_not_applied:'||p_change::text,'change_not_applied',p_at,p_at);
  -- 손님이 직접 거절한 때는 카드 응답 자체가 한 번의 안내이다.
  IF p_mode<>'decline' THEN
    INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
      VALUES(p_shop,'notice:'||p_change::text||':change_not_applied',o.customer_id,o.consultation_id,o.id,'change_not_applied',
        'change_not_applied:v1','변경 요청이 반영되지 않았어요. 주문은 원래대로예요','deferred',p_at);
  END IF;
  RETURN true;
END
$close$;

-- 정기 작업은 후보를 잠그지 않고 고르고, 여기서 잠금 아래 상태·기한을 다시 본다.
CREATE FUNCTION public.expire_difference_payment(p_shop uuid,p_request uuid,p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $expiry$
DECLARE change_id uuid;
BEGIN
  IF p_at IS NULL OR NOT isfinite(p_at) THEN RETURN false; END IF;
  change_id := public.lock_difference_change(p_shop,p_request);
  IF change_id IS NULL THEN RETURN false; END IF;
  RETURN public.close_difference_locked(p_shop,p_request,change_id,p_at,'expiry');
END
$expiry$;

-- API-071에서 검증된 카드만 손님 거절로 닫을 수 있다. 카드 결과는 같은 트랜잭션에서 남긴다.
CREATE FUNCTION public.decline_difference_payment(p_shop uuid,p_request uuid,p_card uuid,p_customer uuid,p_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $decline$
DECLARE change_id uuid;
BEGIN
  IF p_at IS NULL OR NOT isfinite(p_at) THEN RETURN false; END IF;
  change_id := public.lock_difference_change(p_shop,p_request);
  IF change_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.payment_requests p JOIN public.orders o ON o.shop_id=p_shop AND o.id=p.order_id
    JOIN public.confirm_cards k ON k.shop_id=p_shop AND k.id=p.amount_card_id AND k.order_id=o.id
      AND k.customer_id=o.customer_id AND k.consultation_id=o.consultation_id
    WHERE p.shop_id=p_shop AND p.id=p_request AND k.id=p_card AND o.customer_id=p_customer
      AND k.kind='amount_confirm' AND k.used_at IS NULL AND k.order_version=o.version
      AND k.created_at<=p_at AND k.expires_at>p_at AND o.status='confirmed'
  ) THEN RETURN false; END IF;
  RETURN public.close_difference_locked(p_shop,p_request,change_id,p_at,'decline');
END
$decline$;

-- API-059: 상태/금액/버전과 날짜 확보를 같은 잠금에서 검사한다.
-- 값에 맞는 결제만 새 버전과 같은 트랜잭션으로 저장한다. 원래 주문의 확정 결제 ID는 유지한다.
CREATE FUNCTION public.reconcile_difference_payment(p_shop uuid,p_order uuid,p_request uuid,p_revision integer,
  p_at timestamptz,p_mode text,p_amount integer,p_resolution text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $reconcile$
DECLARE p public.payment_requests%ROWTYPE; c public.change_requests%ROWTYPE; o public.orders%ROWTYPE;
  change_id uuid; payment_id uuid; due_hours integer; applied text;
BEGIN
  IF p_at IS NULL OR NOT isfinite(p_at) OR p_revision IS NULL OR p_mode IS NULL
    OR p_mode NOT IN ('received','not_received','mismatch','resolved','close_change')
    OR (p_mode='mismatch')<>(p_amount IS NOT NULL) OR (p_mode='resolved')<>(p_resolution IS NOT NULL)
    OR (p_resolution IS NOT NULL AND p_resolution NOT IN ('shortfall_paid','excess_returned'))
    THEN RETURN jsonb_build_object('outcome','invalid_state'); END IF;
  change_id := public.lock_difference_change(p_shop,p_request);
  IF change_id IS NULL THEN RETURN jsonb_build_object('outcome','invalid_state'); END IF;
  SELECT * INTO STRICT c FROM public.change_requests WHERE shop_id=p_shop AND id=change_id;
  SELECT * INTO p FROM public.payment_requests WHERE shop_id=p_shop AND id=p_request AND order_id=p_order;
  SELECT * INTO o FROM public.orders WHERE shop_id=p_shop AND id=p_order;
  IF p.id IS NULL OR o.id IS NULL OR o.status='cancelled' OR p.expired_at IS NOT NULL
    OR greatest(p.issued_at,p.claimed_at,p.claim_rejected_at,p.mismatch_at,p.arrived_at,c.decided_at)>p_at
    OR p.amount_declined_at IS NOT NULL THEN RETURN jsonb_build_object('outcome','invalid_state'); END IF;
  IF p.version<>p_revision THEN RETURN jsonb_build_object('outcome','version_conflict'); END IF;
  IF p_mode='close_change' THEN
    IF NOT public.close_difference_locked(p_shop,p_request,change_id,p_at,'close_change') THEN
      RETURN jsonb_build_object('outcome','invalid_state'); END IF;
  ELSIF p_mode='not_received' THEN
    IF p.status<>'claimed' THEN RETURN jsonb_build_object('outcome','invalid_state'); END IF;
    UPDATE public.payment_requests SET status='open',claim_rejected_at=p_at,version=version+1
      WHERE shop_id=p_shop AND id=p_request;
    UPDATE public.owner_tasks SET closed_at=p_at,wait_status='answered',detail=coalesce(detail,'{}'::jsonb)||jsonb_build_object('result','not_received')
      WHERE shop_id=p_shop AND payment_request_id=p_request AND kind='payment_claim'
        AND (order_id=p_order OR order_id IS NULL) AND closed_at IS NULL;
    IF p.due_at<=p_at AND NOT public.close_difference_locked(p_shop,p_request,change_id,p_at,'expiry') THEN
      RAISE EXCEPTION 'difference expiry rejected after claim rejection';
    END IF;
    -- 기한 전 미입금은 결제 안내를 다시 표시할 수 있게 둔다.
  ELSIF p_mode='mismatch' THEN
    IF p.status NOT IN ('open','claimed') OR p.arrived_amount IS NOT NULL OR p_amount<=0
      OR p_amount>p.amount*10 OR p_amount=p.amount THEN RETURN jsonb_build_object('outcome','invalid_state'); END IF;
    UPDATE public.payment_requests SET status='mismatch',mismatch_amount=p_amount,mismatch_at=p_at,
      arrived_amount=p_amount,arrived_at=p_at,version=version+1 WHERE shop_id=p_shop AND id=p_request;
    UPDATE public.owner_tasks SET closed_at=p_at,wait_status='answered' WHERE shop_id=p_shop AND payment_request_id=p_request
      AND kind='payment_claim' AND (order_id=p_order OR order_id IS NULL) AND closed_at IS NULL;
    PERFORM public.drop_difference_notices(p_shop,p_request,p_order);
  ELSE
    IF NOT (CASE p_mode WHEN 'received' THEN p.status IN ('open','claimed') AND p.arrived_amount IS NULL
      WHEN 'resolved' THEN p.status='mismatch' AND p.arrived_amount=p.mismatch_amount
        AND ((p_resolution='shortfall_paid' AND p.arrived_amount<p.amount)
          OR (p_resolution='excess_returned' AND p.arrived_amount>p.amount))
      ELSE false END) THEN RETURN jsonb_build_object('outcome','invalid_state'); END IF;
    SELECT payment_due_hours INTO due_hours FROM public.operating_rules WHERE shop_id=p_shop AND id=o.operating_rules_id;
    IF due_hours IS NULL THEN RETURN jsonb_build_object('outcome','invalid_state'); END IF;
    -- 여기까지는 쓰기 없음. 이미 확보한 자리/기존 가격표/본 버전을 사용하며 지나간 픽업은 반영하지 않는다.
    applied := public.accept_or_apply_owner_change_locked(p_shop,change_id,p_at,p.amount,ARRAY[]::text[],p_at,p_request);
    IF applied<>'done' THEN RETURN jsonb_build_object('outcome','invalid_state'); END IF;
    UPDATE public.payment_requests SET status='paid',paid_at=p_at,arrived_amount=greatest(p.amount,p.arrived_amount),
      arrived_at=p_at,version=version+1,
      amount_confirmed_at=coalesce(p.amount_confirmed_at,p_at),delivered_at=coalesce(p.delivered_at,p_at),
      due_at=CASE WHEN p.amount_confirmed_at IS NULL THEN least(p.due_cap_at,p_at+make_interval(hours=>due_hours)) ELSE p.due_at END
      WHERE shop_id=p_shop AND id=p_request;
    INSERT INTO public.payments(shop_id,order_id,payment_request_id,amount,resolution,confirmed_at)
      VALUES(p_shop,p_order,p_request,p.amount,coalesce(p_resolution,'exact'),p_at) RETURNING id INTO payment_id;
    UPDATE public.owner_tasks SET closed_at=p_at,wait_status='answered' WHERE shop_id=p_shop AND payment_request_id=p_request
      AND kind IN ('payment_claim','payment_mismatch') AND (order_id=p_order OR order_id IS NULL) AND closed_at IS NULL;
    PERFORM public.drop_difference_notices(p_shop,p_request,p_order);
  END IF;
  RETURN jsonb_build_object('outcome','done','paymentId',payment_id);
END
$reconcile$;

DO $acl$
DECLARE fn text; denied name;
BEGIN
  FOREACH fn IN ARRAY ARRAY[
    'public.accept_or_apply_owner_change_locked(uuid,uuid,timestamptz,integer,text[],timestamptz,uuid)',
    'public.lock_difference_change(uuid,uuid)',
    'public.drop_difference_notices(uuid,uuid,uuid)',
    'public.close_difference_locked(uuid,uuid,uuid,timestamptz,text)',
    'public.expire_difference_payment(uuid,uuid,timestamptz)',
    'public.decline_difference_payment(uuid,uuid,uuid,uuid,timestamptz)',
    'public.reconcile_difference_payment(uuid,uuid,uuid,integer,timestamptz,text,integer,text)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',fn);
    FOR denied IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge','siljang_runtime') LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',fn,denied);
      IF has_function_privilege(denied,fn,'EXECUTE') THEN RAISE EXCEPTION '0083: 제한 함수의 공개 역할 실행 권한 상속'; END IF;
    END LOOP;
  END LOOP;
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.expire_difference_payment(uuid,uuid,timestamptz),
      public.decline_difference_payment(uuid,uuid,uuid,uuid,timestamptz),
      public.reconcile_difference_payment(uuid,uuid,uuid,integer,timestamptz,text,integer,text) TO siljang_runtime;
  END IF;
END
$acl$;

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
  -- 주문을 먼저 잠근 이 명령 안에서만 상세의 주문 revision도 올린다.
  UPDATE public.orders SET lock_version=lock_version+1 WHERE shop_id=p_shop AND id=p_order;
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

-- TASK-136·137 / A27: 주문과 제작 상태, 종료 시각, 후속 업무를 한 트랜잭션에서 기록한다.
CREATE FUNCTION public.record_order_disposition(p_shop uuid,p_order uuid,p_owner uuid,p_revision text,
  p_action text,p_kind text,p_confirmed boolean)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp
AS $disposition$
DECLARE
  ord public.orders%ROWTYPE;
  root public.orders%ROWTYPE;
  prod record;
  change_row record;
  payment_id uuid;
  ledger_id uuid;
  event_kind text;
  zone text;
  changed_at timestamptz;
  review_time time;
BEGIN
  IF p_revision IS NULL OR p_revision !~ '^[A-Za-z0-9._-]{1,64}$'
    OR p_action IS NULL OR p_action NOT IN ('handover','no_pickup','discard')
    OR p_confirmed IS NULL
    OR (p_action='handover' AND (p_kind IS NULL OR p_kind NOT IN ('pickup','courier')))
    OR (p_action<>'handover' AND (p_kind IS NOT NULL OR p_confirmed))
    THEN RETURN 'validation_failed'; END IF;

  SELECT o.* INTO ord FROM public.orders o JOIN public.shops s ON s.id=p_shop AND s.owner_id=p_owner
    WHERE o.shop_id=p_shop AND o.id=p_order AND o.personal_data_purged_at IS NULL;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  -- 변경·취소 카드 및 만료 함수가 사용하는 손님과 상담 잠금을 먼저 잡는다.
  PERFORM 1 FROM public.customers WHERE shop_id=p_shop AND id=ord.customer_id AND purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  PERFORM 1 FROM public.consultations WHERE shop_id=p_shop AND id=ord.consultation_id
    AND customer_id=ord.customer_id AND status<>'deleted' FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  SELECT * INTO root FROM public.orders WHERE shop_id=p_shop AND id=coalesce(ord.remake_of_order_id,ord.id)
    AND customer_id=ord.customer_id AND remake_of_order_id IS NULL AND personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF root.id=p_order THEN
    ord := root;
  ELSE
    -- 기존 환불 명령은 재제작 주문을 먼저 잠글 수 있다. 그 잠금에 걸리면 다시 읽도록 응답한다.
    SELECT * INTO ord FROM public.orders WHERE shop_id=p_shop AND id=p_order
      AND remake_of_order_id=root.id AND customer_id=root.customer_id AND personal_data_purged_at IS NULL
      FOR UPDATE NOWAIT;
    IF NOT FOUND THEN RETURN 'not_found'; END IF;
  END IF;
  SELECT p.*,public.production_revision(p.xmin,ord.version) AS revision INTO prod
    FROM public.productions p WHERE p.shop_id=p_shop AND p.order_id=p_order FOR UPDATE;
  changed_at := clock_timestamp();
  IF ord.finished_at<=changed_at-interval '30 days' OR root.finished_at<=changed_at-interval '30 days' THEN
    RETURN 'not_found';
  END IF;
  IF ord.status NOT IN ('confirmed','no_pickup','received') THEN RETURN 'invalid_state'; END IF;
  IF prod.id IS NULL THEN RETURN 'internal'; END IF;

  IF p_action='handover' THEN
    IF prod.discarded_at IS NOT NULL THEN RETURN 'invalid_state'; END IF;
    IF ord.status='received' THEN
      IF prod.handover_kind=p_kind THEN RETURN 'unchanged'; END IF;
      RETURN 'already_decided';
    END IF;
  ELSIF p_action='no_pickup' THEN
    IF ord.status='received' OR ord.pickup_at IS NULL OR changed_at<=ord.pickup_at THEN RETURN 'invalid_state'; END IF;
    IF ord.status='no_pickup' THEN RETURN 'unchanged'; END IF;
  ELSE
    IF ord.status<>'no_pickup' THEN RETURN 'invalid_state'; END IF;
    IF prod.discarded_at IS NOT NULL THEN RETURN 'unchanged'; END IF;
  END IF;
  -- 유효한 변경이나 입금 대조는 사장님이 먼저 끝낸다. 이미 지난 요청은 기존 업무 함수로만 닫는다.
  IF p_action<>'discard' AND EXISTS (
    SELECT 1 FROM public.change_requests c WHERE c.shop_id=p_shop AND c.order_id=p_order AND (
      (c.status='requested' AND (
        (public.owner_change_wait_deadline(p_shop,c.id)<=changed_at) IS NOT TRUE OR c.created_at>changed_at
      )) OR (c.status='awaiting_difference' AND NOT EXISTS (
        SELECT 1 FROM public.payment_requests p WHERE p.shop_id=p_shop AND p.order_id=p_order
          AND p.change_request_id=c.id AND p.kind='difference' AND p.status='open' AND p.arrived_amount IS NULL
          AND p.due_at<=changed_at
      ))
    )
  ) THEN RETURN 'invalid_state'; END IF;
  IF p_revision<>(CASE WHEN position('.' IN p_revision)>0 THEN prod.revision ELSE ord.lock_version::text END) THEN
    RETURN 'version_conflict';
  END IF;
  SELECT time_zone INTO zone FROM public.shops WHERE id=p_shop AND owner_id=p_owner;
  IF NOT FOUND THEN RETURN 'not_found'; END IF;
  IF p_action='discard' THEN
    UPDATE public.productions SET discarded_at=changed_at WHERE shop_id=p_shop AND id=prod.id;
    UPDATE public.orders SET lock_version=lock_version+1,updated_at=changed_at WHERE shop_id=p_shop AND id=p_order;
    RETURN 'done';
  END IF;
  IF p_action='handover' AND (changed_at AT TIME ZONE zone)::date<(ord.pickup_at AT TIME ZONE zone)::date
    AND NOT p_confirmed THEN RETURN 'confirmation_required'; END IF;
  FOR change_row IN SELECT id,status FROM public.change_requests
    WHERE shop_id=p_shop AND order_id=p_order AND status IN ('requested','awaiting_difference') ORDER BY id
  LOOP
    IF change_row.status='requested' THEN
      IF NOT public.close_owner_change_no_answer(p_shop,change_row.id,changed_at) THEN
        RAISE SQLSTATE 'P0085';
      END IF;
    ELSE
      SELECT id INTO STRICT payment_id FROM public.payment_requests
        WHERE shop_id=p_shop AND order_id=p_order AND change_request_id=change_row.id AND kind='difference'
          AND status='open' AND arrived_amount IS NULL AND due_at<=changed_at;
      IF NOT public.expire_difference_payment(p_shop,payment_id,changed_at) THEN
        RAISE SQLSTATE 'P0085';
      END IF;
    END IF;
  END LOOP;

  UPDATE public.productions SET
    handed_over_at=CASE WHEN p_action='handover' THEN changed_at END,
    handover_kind=CASE WHEN p_action='handover' THEN p_kind END,
    no_pickup_at=CASE WHEN p_action='no_pickup' THEN changed_at ELSE no_pickup_at END
    WHERE shop_id=p_shop AND id=prod.id;
  UPDATE public.orders SET status=CASE WHEN p_action='handover' THEN 'received' ELSE 'no_pickup' END,
    finished_at=NULL,lock_version=lock_version+1,updated_at=changed_at WHERE shop_id=p_shop AND id=p_order;
  UPDATE public.orders SET finished_at=public.settled_order_at(p_shop,p_order) WHERE shop_id=p_shop AND id=p_order;
  IF root.id<>p_order THEN
    -- 미수령으로 이미 종료했던 원래 주문도 늦은 인도/업무의 종료 시각을 반영한다.
    UPDATE public.orders SET finished_at=NULL WHERE shop_id=p_shop AND id=root.id AND finished_at IS NOT NULL;
    UPDATE public.orders SET finished_at=public.settled_order_at(p_shop,root.id) WHERE shop_id=p_shop AND id=root.id;
  END IF;

  IF EXISTS(SELECT 1 FROM public.ledger_links WHERE shop_id=p_shop AND status<>'unlinked') THEN
    event_kind := CASE WHEN p_action='handover' THEN 'handed_over' ELSE 'no_pickup' END;
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,root.id) ON CONFLICT(order_id) DO NOTHING;
    SELECT id INTO STRICT ledger_id FROM public.ledger_rows WHERE shop_id=p_shop AND order_id=root.id;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
      VALUES(p_shop,ledger_id,'ledger:'||p_order::text||CASE WHEN root.id<>p_order THEN ':remake:' ELSE ':' END||event_kind,
        CASE WHEN root.id<>p_order THEN 'remake' ELSE event_kind END,changed_at,changed_at)
      ON CONFLICT(shop_id,event_key) DO NOTHING;
  END IF;
  IF p_action='handover' AND root.id=p_order AND NOT EXISTS (
    SELECT 1 FROM public.issue_reports WHERE shop_id=p_shop AND order_id=p_order
  ) THEN
    SELECT review_request_time INTO review_time FROM public.business_calendars WHERE shop_id=p_shop FOR SHARE;
    INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,
      status,scheduled_for,created_at)
      VALUES(p_shop,'notice:'||p_order::text||':review_request',ord.customer_id,ord.consultation_id,p_order,
        'review_request','review_request:v1','케이크 후기를 남겨 주세요','deferred',
        (((changed_at AT TIME ZONE zone)::date+1)+coalesce(review_time,'11:00'::time)) AT TIME ZONE zone,changed_at)
      ON CONFLICT(shop_id,event_key) DO NOTHING;
  END IF;
  RETURN 'done';
EXCEPTION WHEN lock_not_available THEN
  RETURN 'version_conflict';
WHEN SQLSTATE 'P0085' THEN
  RETURN 'invalid_state';
END
$disposition$;

REVOKE ALL ON FUNCTION public.record_order_disposition(uuid,uuid,uuid,text,text,text,boolean) FROM PUBLIC;
DO $disposition_acl$
DECLARE denied name;
DECLARE command_signature constant text := 'public.record_order_disposition(uuid,uuid,uuid,text,text,text,boolean)';
BEGIN
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO siljang_runtime',command_signature);
  END IF;
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',command_signature,denied);
    IF pg_catalog.has_function_privilege(denied,command_signature,'EXECUTE') THEN
      RAISE EXCEPTION '0085: 인도 함수의 공개 역할 실행 권한 상속';
    END IF;
  END LOOP;
END
$disposition_acl$;

-- TASK-139·140: 수집·접수에 필요한 권한만 함수로 연다.
CREATE FUNCTION public.collect_customer_issue(p_shop uuid, p_customer uuid, p_consultation uuid,
  p_order uuid, p_message uuid, p_description text, p_health boolean, p_at timestamptz)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $collect_issue$
DECLARE
  collecting public.issue_details%ROWTYPE;
  order_status text;
BEGIN
  PERFORM c.id FROM public.consultations c JOIN public.messages m ON m.shop_id=c.shop_id
    AND m.consultation_id=c.id AND m.id=p_message AND m.direction='inbound' AND m.author='customer'
  WHERE c.shop_id=p_shop AND c.id=p_consultation AND c.customer_id=p_customer
    AND c.status NOT IN ('ended','deleted','dropped') FOR UPDATE OF c;
  IF NOT FOUND THEN RETURN false; END IF;
  IF p_order IS NOT NULL THEN
    SELECT o.status INTO order_status FROM public.orders o LEFT JOIN public.productions p ON p.shop_id=o.shop_id AND p.order_id=o.id
    WHERE o.shop_id=p_shop AND o.id=p_order AND o.customer_id=p_customer AND o.personal_data_purged_at IS NULL
      AND (o.status<>'received' OR isfinite(p.handed_over_at)) FOR UPDATE OF o;
    IF NOT FOUND THEN RETURN false; END IF;
  ELSIF p_description IS NOT NULL THEN
    RETURN false;
  END IF;

  SELECT * INTO collecting FROM public.issue_details i WHERE i.shop_id=p_shop AND i.consultation_id=p_consultation
    AND i.status='collecting' FOR UPDATE;
  IF order_status <> 'received' THEN
    UPDATE public.issue_details SET status='abandoned',updated_at=p_at
      WHERE id=collecting.id AND order_id IS NULL;
    RETURN false;
  END IF;
  IF FOUND AND ((collecting.order_id IS NOT NULL AND collecting.order_id IS DISTINCT FROM p_order)
    OR collecting.content_purged_at IS NOT NULL) THEN
    UPDATE public.issue_details SET status='abandoned',updated_at=p_at WHERE id=collecting.id;
    collecting.id := NULL;
  END IF;
  IF collecting.id IS NULL THEN
    INSERT INTO public.issue_details (shop_id,consultation_id,order_id,description,health_concern,created_at,updated_at)
      VALUES (p_shop,p_consultation,p_order,p_description,p_health,p_at,p_at);
  ELSE
    UPDATE public.issue_details SET order_id=p_order,description=coalesce(p_description,description),
      health_concern=health_concern OR p_health,updated_at=p_at WHERE id=collecting.id;
  END IF;
  RETURN true;
END
$collect_issue$;
REVOKE ALL ON FUNCTION public.collect_customer_issue(uuid,uuid,uuid,uuid,uuid,text,boolean,timestamptz) FROM PUBLIC;

CREATE FUNCTION public.read_collecting_issue(p_shop uuid, p_customer uuid, p_consultation uuid)
RETURNS TABLE(details_id uuid, order_id uuid, photo_count integer, health_concern boolean)
LANGUAGE sql STRICT STABLE SECURITY DEFINER SET search_path = pg_catalog AS $read_collecting$
  SELECT i.id,i.order_id,
    (SELECT count(*)::integer FROM public.issue_photos ip WHERE ip.shop_id=p_shop AND ip.issue_details_id=i.id),i.health_concern
  FROM public.issue_details i
  JOIN public.consultations c ON c.shop_id=p_shop AND c.id=i.consultation_id AND c.customer_id=p_customer
    AND c.status NOT IN ('ended','deleted','dropped')
  LEFT JOIN public.orders o ON o.shop_id=p_shop AND o.id=i.order_id AND o.customer_id=p_customer AND o.status='received'
    AND o.personal_data_purged_at IS NULL
  WHERE i.shop_id=p_shop AND i.consultation_id=p_consultation AND i.status='collecting' AND i.content_purged_at IS NULL
    AND (i.order_id IS NULL OR o.id IS NOT NULL)
$read_collecting$;
REVOKE ALL ON FUNCTION public.read_collecting_issue(uuid,uuid,uuid) FROM PUBLIC;

CREATE FUNCTION public.submit_customer_issue(p_shop uuid, p_customer uuid, p_consultation uuid,
  p_order uuid, p_details uuid, p_card uuid, p_at timestamptz)
RETURNS TABLE(report_id uuid, late boolean)
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog AS $report_issue$
DECLARE
  received_at timestamptz;
  allowed_hours smallint;
  first_report uuid;
  is_late boolean;
  created_report uuid;
BEGIN
  SELECT p.handed_over_at INTO received_at FROM public.orders o
  JOIN public.productions p ON p.shop_id=o.shop_id AND p.order_id=o.id
  WHERE o.shop_id=p_shop AND o.id=p_order AND o.customer_id=p_customer AND o.status='received'
    AND o.personal_data_purged_at IS NULL AND isfinite(p.handed_over_at) FOR UPDATE OF o;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM c.id FROM public.confirm_cards c WHERE c.shop_id=p_shop AND c.id=p_card AND c.customer_id=p_customer
    AND c.consultation_id=p_consultation AND c.order_id=p_order AND c.kind='issue_report'
    AND c.used_at IS NULL AND c.expires_at>p_at
    AND c.payload->'issueReportBinding'->>'detailsId'=p_details::text FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  UPDATE public.issue_details i SET status='reported',updated_at=p_at
    WHERE i.shop_id=p_shop AND i.id=p_details AND i.consultation_id=p_consultation AND i.order_id=p_order
    AND i.status='collecting' AND i.content_purged_at IS NULL AND length(btrim(i.description))>0;
  IF NOT FOUND THEN RETURN; END IF;

  SELECT r.issue_report_hours INTO allowed_hours FROM public.operating_rules r
    WHERE r.shop_id=p_shop ORDER BY r.version DESC LIMIT 1;
  is_late := p_at>received_at+coalesce(allowed_hours,24)*interval '1 hour';
  SELECT coalesce(r.follows_report_id,r.id) INTO first_report FROM public.issue_reports r
    WHERE r.shop_id=p_shop AND r.order_id=p_order ORDER BY r.reported_at,r.id LIMIT 1;
  INSERT INTO public.issue_reports (shop_id,order_id,issue_details_id,card_id,follows_report_id,late,reported_at)
    VALUES (p_shop,p_order,p_details,p_card,first_report,is_late,p_at) RETURNING id INTO created_report;
  -- 열린 신고가 있는 동안 주문은 개인정보 정리의 종료 시각 기준을 충족하지 않는다.
  UPDATE public.orders SET finished_at=NULL WHERE shop_id=p_shop AND id=p_order AND finished_at IS NOT NULL;
  RETURN QUERY SELECT created_report,is_late;
END
$report_issue$;
REVOKE ALL ON FUNCTION public.submit_customer_issue(uuid,uuid,uuid,uuid,uuid,uuid,timestamptz) FROM PUBLIC;

CREATE FUNCTION public.attach_customer_issue_photo(p_shop uuid, p_customer uuid, p_consultation uuid,
  p_details uuid, p_message uuid, p_index integer, p_key text, p_content_type text, p_byte_size integer)
RETURNS boolean
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path = pg_catalog AS $issue_photo$
DECLARE
  received_at timestamptz;
  next_position integer;
BEGIN
  SELECT m.created_at INTO received_at FROM public.messages m JOIN public.consultations c ON c.shop_id=m.shop_id
    AND c.id=m.consultation_id AND c.customer_id=p_customer AND c.status NOT IN ('ended','deleted','dropped')
  WHERE m.shop_id=p_shop AND m.id=p_message AND m.consultation_id=p_consultation AND m.direction='inbound'
    AND m.trace_id='kakao-issue-photo:'||p_message::text AND m.kakao_callback_enc IS NOT NULL FOR UPDATE OF c;
  IF NOT FOUND OR p_index NOT BETWEEN 1 AND 5 OR p_key<>'shops/'||p_shop::text||'/issue/'||p_message::text||'/'||p_index::text THEN RETURN false; END IF;
  PERFORM o.id FROM public.orders o JOIN public.issue_details i ON i.shop_id=o.shop_id AND i.order_id=o.id
  WHERE o.shop_id=p_shop AND o.customer_id=p_customer AND o.status='received' AND o.personal_data_purged_at IS NULL
    AND i.id=p_details AND i.consultation_id=p_consultation AND i.status='collecting'
    AND i.content_purged_at IS NULL FOR UPDATE OF o,i;
  IF NOT FOUND THEN RETURN false; END IF;
  IF EXISTS (SELECT 1 FROM public.issue_photos ip WHERE ip.shop_id=p_shop AND ip.message_id=p_message AND ip.storage_key=p_key) THEN
    RETURN true;
  END IF;
  SELECT min(slot) INTO next_position FROM generate_series(1,5) slot WHERE NOT EXISTS (
    SELECT 1 FROM public.issue_photos ip WHERE ip.shop_id=p_shop AND ip.issue_details_id=p_details AND ip.position=slot);
  IF next_position IS NULL THEN RETURN false; END IF;
  INSERT INTO public.issue_photos (shop_id,issue_details_id,message_id,position,storage_key,content_type,byte_size,created_at)
    VALUES(p_shop,p_details,p_message,next_position,p_key,p_content_type,p_byte_size,received_at);
  UPDATE public.issue_details SET updated_at=greatest(updated_at,received_at) WHERE id=p_details;
  RETURN true;
END
$issue_photo$;
REVOKE ALL ON FUNCTION public.attach_customer_issue_photo(uuid,uuid,uuid,uuid,uuid,integer,text,text,integer) FROM PUBLIC;

-- API-064: 가게 사장님에게만 신고와 화면에 필요한 항목을 반환한다.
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

CREATE FUNCTION public.read_owner_issue_report(p_shop uuid, p_owner uuid, p_report uuid)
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
REVOKE ALL ON FUNCTION public.read_owner_issue_report(uuid,uuid,uuid) FROM PUBLIC;

-- API-083: 상담과 에스컬레이션 건의 리비전을 검증한 요청만 호출한다.
CREATE FUNCTION public.report_issue_from_handoff(p_shop uuid, p_owner uuid, p_handoff uuid, p_description text, p_at timestamptz)
RETURNS TABLE(report_id uuid, late boolean)
LANGUAGE plpgsql STRICT SECURITY DEFINER SET search_path=pg_catalog AS $from_handoff$
DECLARE
  ord uuid;
  consultation uuid;
  received_at timestamptz;
  handoff_at timestamptz;
  allowed_hours smallint;
  first_report uuid;
  details uuid;
  is_late boolean;
  created_report uuid;
BEGIN
  SELECT h.order_id,h.consultation_id,p.handed_over_at,h.created_at INTO ord,consultation,received_at,handoff_at
  FROM public.handoffs h
  JOIN public.shops s ON s.id=p_shop AND s.owner_id=p_owner
  JOIN public.consultations c ON c.shop_id=p_shop AND c.id=h.consultation_id AND c.status<>'deleted'
  JOIN public.orders o ON o.shop_id=p_shop AND o.id=h.order_id AND o.customer_id<>c.customer_id
  JOIN public.productions p ON p.shop_id=p_shop AND p.order_id=o.id
  WHERE h.shop_id=p_shop AND h.id=p_handoff AND h.status='open' AND h.reason='other_user'
    AND o.status='received' AND o.personal_data_purged_at IS NULL AND isfinite(p.handed_over_at) FOR UPDATE OF h,o;
  IF NOT FOUND OR char_length(p_description) NOT BETWEEN 1 AND 1000 OR length(btrim(p_description))=0 THEN RETURN; END IF;
  IF EXISTS (SELECT 1 FROM public.issue_reports r WHERE r.shop_id=p_shop AND r.handoff_id=p_handoff) THEN RETURN; END IF;

  SELECT r.issue_report_hours INTO allowed_hours FROM public.operating_rules r
    WHERE r.shop_id=p_shop ORDER BY r.version DESC LIMIT 1;
  is_late := handoff_at>received_at+coalesce(allowed_hours,24)*interval '1 hour';
  SELECT coalesce(r.follows_report_id,r.id) INTO first_report FROM public.issue_reports r
    WHERE r.shop_id=p_shop AND r.order_id=ord AND r.status<>'closed' ORDER BY r.reported_at,r.id LIMIT 1;
  INSERT INTO public.issue_details (shop_id,consultation_id,order_id,description,status,created_at,updated_at)
    VALUES (p_shop,consultation,ord,p_description,'reported',p_at,p_at) RETURNING id INTO details;
  INSERT INTO public.issue_reports (shop_id,order_id,issue_details_id,follows_report_id,late,reported_at,reported_by,handoff_id)
    VALUES (p_shop,ord,details,first_report,is_late,p_at,'owner_from_handoff',p_handoff) RETURNING id INTO created_report;
  UPDATE public.orders SET finished_at=NULL WHERE shop_id=p_shop AND id=ord AND finished_at IS NOT NULL;
  RETURN QUERY SELECT created_report,is_late;
END
$from_handoff$;
REVOKE ALL ON FUNCTION public.report_issue_from_handoff(uuid,uuid,uuid,text,timestamptz) FROM PUBLIC;

DO $owner_issue_acl$
DECLARE
  routine text;
  denied name;
BEGIN
  FOREACH routine IN ARRAY ARRAY[
    'public.read_owner_issue_report(uuid,uuid,uuid)',
    'public.report_issue_from_handoff(uuid,uuid,uuid,text,timestamptz)'
  ] LOOP
    IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION %s TO siljang_runtime',routine);
    END IF;
    FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',routine,denied);
      IF pg_catalog.has_function_privilege(denied,routine,'EXECUTE') THEN
        RAISE EXCEPTION '0088: 신고 함수의 공개 역할 실행 권한 상속';
      END IF;
    END LOOP;
  END LOOP;
END
$owner_issue_acl$;

-- 늦은 재제작 신고의 접수는 재제작 주문과 원래 주문을 함께 다시 연다(A22).
CREATE FUNCTION public.reopen_issue_money_order() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $reopen$
DECLARE original uuid;
BEGIN
  SELECT o.remake_of_order_id INTO original FROM public.orders o
    WHERE o.shop_id=NEW.shop_id AND o.id=NEW.order_id;
  IF original IS NOT NULL THEN
    PERFORM 1 FROM public.orders WHERE shop_id=NEW.shop_id AND id=original AND personal_data_purged_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Archived remake origin'; END IF;
    UPDATE public.orders SET finished_at=NULL WHERE shop_id=NEW.shop_id AND id=original AND finished_at IS NOT NULL;
  END IF;
  RETURN NEW;
END
$reopen$;
CREATE TRIGGER issue_reports_reopen_money_order BEFORE INSERT ON public.issue_reports
  FOR EACH ROW WHEN (NEW.status='reported') EXECUTE FUNCTION public.reopen_issue_money_order();

-- 감사 대상은 주문자와 이번 결정으로 닫은 신고들의 신고자다. 재생에서도 같은 범위를 기록한다.
CREATE FUNCTION public.issue_compensation_subjects(p_shop uuid,p_owner uuid,p_report uuid)
RETURNS TABLE(customer_id uuid)
LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $subjects$
  SELECT o.customer_id FROM public.issue_reports r
    JOIN public.shops s ON s.id=r.shop_id AND s.owner_id=p_owner
    JOIN public.orders o ON o.shop_id=r.shop_id AND o.id=r.order_id AND o.personal_data_purged_at IS NULL
    WHERE r.shop_id=p_shop AND r.id=p_report
  UNION
  SELECT c.customer_id FROM public.issue_reports r
    JOIN public.shops s ON s.id=r.shop_id AND s.owner_id=p_owner
    JOIN public.orders o ON o.shop_id=r.shop_id AND o.id=r.order_id AND o.personal_data_purged_at IS NULL
    JOIN public.issue_details i ON i.shop_id=r.shop_id AND i.id=r.issue_details_id
    JOIN public.consultations c ON c.shop_id=i.shop_id AND c.id=i.consultation_id
    WHERE r.shop_id=p_shop AND (r.id=p_report OR r.resolved_with_report_id=p_report)
$subjects$;

CREATE FUNCTION public.record_issue_compensation_refund(p_shop uuid,p_report uuid,p_order uuid,p_root uuid,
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

-- 결정에 필요한 행은 손님, 상담, 신고 주문, 원래 주문, 신고 순으로 잠근다.
CREATE FUNCTION public.lock_issue_compensation(p_shop uuid,p_owner uuid,p_report uuid,p_revision text)
RETURNS TABLE(outcome text,reported_order_id uuid,original_order_id uuid,reporter text,reported_at timestamptz)
LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $lock$
DECLARE
  ord public.orders%ROWTYPE;
  report record;
  original uuid;
BEGIN
  SELECT o.* INTO ord FROM public.issue_reports r
    JOIN public.shops s ON s.id=r.shop_id AND s.owner_id=p_owner
    JOIN public.orders o ON o.shop_id=r.shop_id AND o.id=r.order_id AND o.personal_data_purged_at IS NULL
    WHERE r.shop_id=p_shop AND r.id=p_report;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found',NULL::uuid,NULL::uuid,NULL::text,NULL::timestamptz; RETURN; END IF;

  PERFORM 1 FROM public.customers WHERE shop_id=p_shop AND id=ord.customer_id AND purged_at IS NULL FOR KEY SHARE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found',NULL::uuid,NULL::uuid,NULL::text,NULL::timestamptz; RETURN; END IF;
  PERFORM 1 FROM public.consultations WHERE shop_id=p_shop AND id=ord.consultation_id AND status<>'deleted' FOR KEY SHARE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found',NULL::uuid,NULL::uuid,NULL::text,NULL::timestamptz; RETURN; END IF;
  SELECT o.* INTO ord FROM public.orders o WHERE o.shop_id=p_shop AND o.id=ord.id AND o.personal_data_purged_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN QUERY SELECT 'not_found',NULL::uuid,NULL::uuid,NULL::text,NULL::timestamptz; RETURN; END IF;
  original := coalesce(ord.remake_of_order_id,ord.id);
  IF original<>ord.id THEN
    PERFORM 1 FROM public.orders WHERE shop_id=p_shop AND id=original AND customer_id=ord.customer_id
      AND remake_of_order_id IS NULL AND personal_data_purged_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN QUERY SELECT 'not_found',NULL::uuid,NULL::uuid,NULL::text,NULL::timestamptz; RETURN; END IF;
  END IF;
  SELECT r.*,r.xmin::text AS revision INTO STRICT report FROM public.issue_reports r
    WHERE r.shop_id=p_shop AND r.id=p_report AND r.order_id=ord.id FOR UPDATE;

  IF report.status<>'reported' OR EXISTS (SELECT 1 FROM public.issue_reports first
    WHERE first.shop_id=p_shop AND first.order_id=ord.id AND first.id=report.follows_report_id AND first.status<>'closed') THEN
    RETURN QUERY SELECT 'already_decided',NULL::uuid,NULL::uuid,NULL::text,NULL::timestamptz; RETURN;
  END IF;
  IF p_revision IS DISTINCT FROM report.revision THEN RETURN QUERY SELECT 'version_conflict',NULL::uuid,NULL::uuid,NULL::text,NULL::timestamptz; RETURN; END IF;
  IF ord.status<>'received' THEN
    RETURN QUERY SELECT 'invalid_state',NULL::uuid,NULL::uuid,NULL::text,NULL::timestamptz; RETURN;
  END IF;
  RETURN QUERY SELECT 'done',ord.id,original,report.reported_by,report.reported_at;
END
$lock$;

-- 호출자는 lock_issue_compensation의 잠금을 보유한다. 결정과 후속 신고 종료의 공통 처리다.
CREATE FUNCTION public.complete_issue_compensation(p_shop uuid,p_report uuid,p_order uuid,p_root uuid,
  p_kind text,p_compensation text,p_reason text,p_note text,p_other_amount integer,p_remake uuid,p_reporter text,p_at timestamptz)
RETURNS void LANGUAGE plpgsql SET search_path=pg_catalog,pg_temp AS $complete$
DECLARE
  closed_reports uuid[];
  notice_body text;
BEGIN
  UPDATE public.issue_reports SET status='closed',problem_kind=p_kind,compensation=p_compensation,decided_at=p_at,
    closed_at=p_at,remake_order_id=p_remake,no_compensation_reason=p_reason,other_compensation_note=p_note,other_compensation_amount=p_other_amount
    WHERE shop_id=p_shop AND id=p_report;
  WITH closed AS (
    UPDATE public.issue_reports SET status='closed',problem_kind=coalesce(problem_kind,'other'),
      compensation=coalesce(compensation,'none'),decided_at=coalesce(decided_at,p_at),
      closed_at=p_at,resolved_with_report_id=p_report
      WHERE shop_id=p_shop AND order_id=p_order AND follows_report_id=p_report AND status<>'closed'
      RETURNING id
  ) SELECT coalesce(array_agg(id),'{}'::uuid[]) INTO closed_reports FROM closed;
  UPDATE public.owner_tasks SET wait_status='answered',closed_at=p_at,
    detail=CASE WHEN issue_report_id=p_report THEN detail
      ELSE coalesce(detail,'{}'::jsonb)||jsonb_build_object('resolution','첫 신고와 함께 처리') END
    WHERE shop_id=p_shop AND kind='issue_report' AND closed_at IS NULL
      AND (issue_report_id=p_report OR issue_report_id=ANY(closed_reports));
  IF p_reporter='orderer' OR cardinality(closed_reports)>0 THEN
    notice_body := CASE p_compensation
      WHEN 'other_compensation' THEN '사장님이 직접 연락해 보상을 처리해 드려요'
      WHEN 'remake' THEN '문제 신고 결과 재제작이 정해졌어요.'
      WHEN 'partial_refund' THEN '문제 신고 결과 일부 환불이 정해졌어요.'
      WHEN 'full_refund' THEN '문제 신고 결과 전액 환불이 정해졌어요.'
      ELSE '문제 신고 처리가 끝났어요.'
    END;
    INSERT INTO public.notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
    SELECT p_shop,'notice:'||p_report::text||':compensation',o.customer_id,i.consultation_id,p_order,
      'compensation','compensation:v1',notice_body,'deferred',p_at
      FROM public.issue_reports r
      JOIN public.issue_details i ON i.shop_id=r.shop_id AND i.id=r.issue_details_id
      JOIN public.orders o ON o.shop_id=r.shop_id AND o.id=r.order_id
      JOIN public.consultations c ON c.shop_id=i.shop_id AND c.id=i.consultation_id AND c.customer_id=o.customer_id
      WHERE r.shop_id=p_shop AND (r.id=p_report OR r.id=ANY(closed_reports)) AND r.reported_by='orderer'
      ORDER BY (r.id=p_report) DESC,r.reported_at,r.id
      LIMIT 1;
  END IF;

  UPDATE public.orders SET finished_at=NULL,lock_version=lock_version+1,updated_at=p_at
    WHERE shop_id=p_shop AND id IN (p_order,p_root);
  UPDATE public.orders SET finished_at=public.settled_order_at(p_shop,p_order) WHERE shop_id=p_shop AND id=p_order;
  IF p_root<>p_order THEN
    UPDATE public.orders SET finished_at=public.settled_order_at(p_shop,p_root) WHERE shop_id=p_shop AND id=p_root;
  END IF;
END
$complete$;

CREATE FUNCTION public.decide_owner_issue_compensation(p_shop uuid,p_owner uuid,p_report uuid,p_revision text,
  p_kind text,p_compensation text,p_amount integer,p_reason text,p_note text,p_other_amount integer,p_confirmed boolean,p_at timestamptz)
RETURNS TABLE(outcome text, refund_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $decide$
DECLARE
  target record;
  saved uuid;
BEGIN
  SELECT * INTO STRICT target FROM public.lock_issue_compensation(p_shop,p_owner,p_report,p_revision);
  IF target.outcome<>'done' THEN RETURN QUERY SELECT target.outcome,NULL::uuid; RETURN; END IF;
  IF p_at IS NULL OR NOT isfinite(p_at) OR p_at<target.reported_at
    OR p_compensation IS NULL OR p_compensation NOT IN ('partial_refund','full_refund','other_compensation','none')
    OR p_kind IS NULL OR p_kind NOT IN ('spoiled','foreign_matter','other')
    OR (p_compensation='partial_refund')<>(p_amount IS NOT NULL)
    OR (p_amount IS NOT NULL AND p_amount NOT BETWEEN 1 AND 100000000)
    OR (p_compensation='other_compensation')<>(p_note IS NOT NULL)
    OR (p_note IS NOT NULL AND (char_length(p_note) NOT BETWEEN 1 AND 200 OR btrim(p_note)=''))
    OR (p_other_amount IS NOT NULL AND (p_compensation<>'other_compensation' OR p_other_amount NOT BETWEEN 0 AND 100000000))
    OR (p_reason IS NOT NULL AND (p_compensation<>'none' OR p_kind='other'
      OR char_length(p_reason) NOT BETWEEN 1 AND 200 OR btrim(p_reason)='')) THEN
    RETURN QUERY SELECT 'invalid_state',NULL::uuid; RETURN;
  END IF;

  IF p_compensation='none' AND p_kind<>'other' THEN
    IF p_confirmed IS DISTINCT FROM true THEN RETURN QUERY SELECT 'confirmation_required',NULL::uuid; RETURN; END IF;
    IF p_reason IS NULL THEN RETURN QUERY SELECT 'reason_required',NULL::uuid; RETURN; END IF;
  END IF;
  IF p_compensation IN ('partial_refund','full_refund') THEN
    saved := public.record_issue_compensation_refund(p_shop,p_report,target.reported_order_id,target.original_order_id,p_amount,
      p_compensation='full_refund',p_at);
    IF saved IS NULL THEN RETURN QUERY SELECT 'exceeds_received',NULL::uuid; RETURN; END IF;
  END IF;
  PERFORM public.complete_issue_compensation(p_shop,p_report,target.reported_order_id,target.original_order_id,
    p_kind,p_compensation,p_reason,p_note,p_other_amount,NULL,target.reporter,p_at);
  RETURN QUERY SELECT 'done',saved;
END
$decide$;

DO $issue_compensation_acl$
DECLARE
  routine text;
  denied name;
BEGIN
  FOREACH routine IN ARRAY ARRAY[
    'public.reopen_issue_money_order()',
    'public.record_issue_compensation_refund(uuid,uuid,uuid,uuid,integer,boolean,timestamptz)',
    'public.lock_issue_compensation(uuid,uuid,uuid,text)',
    'public.complete_issue_compensation(uuid,uuid,uuid,uuid,text,text,text,text,integer,uuid,text,timestamptz)',
    'public.issue_compensation_subjects(uuid,uuid,uuid)',
    'public.decide_owner_issue_compensation(uuid,uuid,uuid,text,text,text,integer,text,text,integer,boolean,timestamptz)'
  ] LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC',routine);
    FOR denied IN SELECT rolname FROM pg_catalog.pg_roles
      WHERE rolname IN ('anon','authenticated','service_role','siljang_purge','siljang_runtime')
    LOOP
      EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',routine,denied);
      IF pg_catalog.has_function_privilege(denied,routine,'EXECUTE') THEN
        RAISE EXCEPTION '0089: 제한 함수의 실행 권한 상속';
      END IF;
    END LOOP;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.issue_compensation_subjects(uuid,uuid,uuid),
      public.decide_owner_issue_compensation(uuid,uuid,uuid,text,text,text,integer,text,text,integer,boolean,timestamptz)
      TO siljang_runtime;
  END IF;
END
$issue_compensation_acl$;

-- TASK-142 / SPEC-060. 보상 결정과 같은 잠금 안에서 재제작 주문과 확정 자리를 만든다.
CREATE FUNCTION public.decide_owner_issue_remake(p_shop uuid,p_owner uuid,p_report uuid,p_revision text,p_kind text,
  p_pickup timestamptz,p_confirm text[],p_order_no text,p_at timestamptz)
RETURNS TABLE(outcome text,remake_id uuid,pickup_day text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,pg_temp AS $remake$
DECLARE
  target record;
  source public.orders%ROWTYPE;
  original public.orders%ROWTYPE;
  detail public.order_details%ROWTYPE;
  cal public.business_calendars%ROWTYPE;
  day_row public.calendar_days%ROWTYPE;
  zone text;
  day_for_pickup date;
  closed_day boolean;
  overbooking boolean;
  confirm_closed boolean;
  confirm_overbooking boolean;
  new_order uuid;
  new_detail uuid;
  ledger_id uuid;
BEGIN
  SELECT * INTO STRICT target FROM public.lock_issue_compensation(p_shop,p_owner,p_report,p_revision);
  IF target.outcome<>'done' THEN RETURN QUERY SELECT target.outcome,NULL::uuid,NULL::text; RETURN; END IF;
  IF p_at IS NULL OR NOT isfinite(p_at) OR p_at<target.reported_at
    OR p_kind IS NULL OR p_kind NOT IN ('spoiled','foreign_matter','other')
    OR p_order_no IS NULL OR p_order_no!~'^[A-Z0-9]{8}$' OR p_confirm IS NULL
    OR array_position(p_confirm,NULL) IS NOT NULL OR NOT p_confirm <@ ARRAY['closed_day','overbooking']::text[] THEN
    RETURN QUERY SELECT 'invalid_state',NULL::uuid,NULL::text; RETURN;
  END IF;
  IF p_pickup IS NULL OR NOT isfinite(p_pickup) OR p_pickup<=p_at OR p_pickup>p_at+interval '1440 hours' THEN
    RETURN QUERY SELECT 'outside_window',NULL::uuid,NULL::text; RETURN;
  END IF;

  SELECT time_zone INTO STRICT zone FROM public.shops WHERE id=p_shop AND owner_id=p_owner;
  day_for_pickup := (p_pickup AT TIME ZONE zone)::date;
  -- 변경/취소 및 자리 잡기와 같은 가게 공유 잠금과 날짜 전용 잠금이다.
  PERFORM pg_advisory_xact_lock_shared(hashtextextended(p_shop::text,41027));
  PERFORM pg_advisory_xact_lock(hashtextextended(p_shop::text||':'||day_for_pickup::text,41029));
  SELECT * INTO cal FROM public.business_calendars WHERE shop_id=p_shop;
  IF NOT FOUND THEN RETURN QUERY SELECT 'invalid_state',NULL::uuid,NULL::text; RETURN; END IF;
  SELECT * INTO day_row FROM public.calendar_days WHERE shop_id=p_shop AND day=day_for_pickup FOR UPDATE;
  closed_day := coalesce(day_row.closed,false) OR extract(isodow FROM day_for_pickup)::smallint=ANY(cal.closed_weekdays);
  overbooking := day_row.manually_closed_at IS NOT NULL
    OR p_at>=((day_for_pickup-cal.order_cutoff_days+cal.order_cutoff_time) AT TIME ZONE zone)
    OR (SELECT count(*)>=coalesce(day_row.capacity,cal.daily_capacity) OR coalesce(bool_or(overbooked),false)
        FROM public.slot_holds WHERE shop_id=p_shop AND day=day_for_pickup AND status IN ('held','fixed','done'));
  confirm_closed := closed_day AND NOT 'closed_day'=ANY(p_confirm);
  confirm_overbooking := overbooking AND NOT 'overbooking'=ANY(p_confirm);
  IF confirm_closed OR confirm_overbooking THEN
    RETURN QUERY SELECT CASE WHEN confirm_closed AND confirm_overbooking THEN 'confirm_both'
      WHEN confirm_closed THEN 'confirm_closed' ELSE 'confirm_overbooking' END,NULL::uuid,day_for_pickup::text;
    RETURN;
  END IF;

  SELECT * INTO STRICT source FROM public.orders WHERE shop_id=p_shop AND id=target.reported_order_id;
  SELECT * INTO STRICT original FROM public.orders WHERE shop_id=p_shop AND id=target.original_order_id;
  SELECT * INTO STRICT detail FROM public.order_details WHERE shop_id=p_shop AND order_id=source.id AND version=source.version;
  IF detail.price_list_id<>original.price_list_id THEN
    RETURN QUERY SELECT 'invalid_state',NULL::uuid,NULL::text; RETURN;
  END IF;
  INSERT INTO public.orders(shop_id,order_no,customer_id,consultation_id,kind,status,price_list_id,operating_rules_id,
    pickup_at,pickup_day,amount,remake_of_order_id,requested_at,confirmed_at,updated_at)
  VALUES(p_shop,p_order_no,source.customer_id,source.consultation_id,source.kind,'confirmed',original.price_list_id,
    original.operating_rules_id,p_pickup,day_for_pickup,0,original.id,p_at,p_at,p_at)
  ON CONFLICT(shop_id,order_no) DO NOTHING RETURNING id INTO new_order;
  IF new_order IS NULL THEN RETURN QUERY SELECT 'order_number_conflict',NULL::uuid,NULL::text; RETURN; END IF;

  INSERT INTO public.order_details(shop_id,order_id,version,source,price_list_id,pickup_at,courier_pickup,
    size_option_id,flavor_option_id,design_option_id,design_id,design_notes,lettering,colors,allergy_consent,allergy_consent_version,
    allergy_consent_at,allergy_answer,excluded_ingredients,customer_name,customer_phone,amount,created_at)
  VALUES(p_shop,new_order,1,'remake',original.price_list_id,p_pickup,detail.courier_pickup,
    detail.size_option_id,detail.flavor_option_id,detail.design_option_id,detail.design_id,detail.design_notes,
    detail.lettering,detail.colors,detail.allergy_consent,detail.allergy_consent_version,detail.allergy_consent_at,
    detail.allergy_answer,detail.excluded_ingredients,detail.customer_name,detail.customer_phone,0,p_at)
  RETURNING id INTO new_detail;
  INSERT INTO public.order_detail_extras(shop_id,order_detail_id,price_list_id,option_id)
  SELECT p_shop,new_detail,e.price_list_id,e.option_id FROM public.order_detail_extras e
    WHERE e.shop_id=p_shop AND e.order_detail_id=detail.id;
  INSERT INTO public.calendar_days(shop_id,day) VALUES(p_shop,day_for_pickup) ON CONFLICT DO NOTHING;
  INSERT INTO public.slot_holds(shop_id,day,order_id,hold_key,status,overbooked,fixed_at,created_at)
  VALUES(p_shop,day_for_pickup,new_order,'hold:'||new_order::text||':remake','fixed',closed_day OR overbooking,p_at,p_at);
  INSERT INTO public.productions(shop_id,order_id,needs_custom_material,created_at)
  SELECT p_shop,new_order,p.needs_custom_material,p_at FROM public.productions p
    WHERE p.shop_id=p_shop AND p.order_id=source.id;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing source production'; END IF;

  IF EXISTS (SELECT 1 FROM public.ledger_links l WHERE l.shop_id=p_shop AND l.status<>'unlinked') THEN
    INSERT INTO public.ledger_rows(shop_id,order_id) VALUES(p_shop,original.id) ON CONFLICT(order_id) DO NOTHING;
    SELECT id INTO STRICT ledger_id FROM public.ledger_rows WHERE shop_id=p_shop AND order_id=original.id;
    INSERT INTO public.ledger_writes(shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at)
    VALUES(p_shop,ledger_id,'ledger:'||new_order::text||':remake:created','remake',p_at,p_at);
  END IF;
  PERFORM public.complete_issue_compensation(p_shop,p_report,source.id,original.id,p_kind,'remake',
    NULL,NULL,NULL,new_order,target.reporter,p_at);
  UPDATE public.notifications SET body='문제 신고 결과 재제작이 정해졌어요. 새 픽업 일시: '
    ||to_char(p_pickup AT TIME ZONE zone,'YYYY-MM-DD HH24:MI')
    WHERE shop_id=p_shop AND event_key='notice:'||p_report::text||':compensation' AND kind='compensation';
  RETURN QUERY SELECT 'done',new_order,NULL::text;
END
$remake$;
REVOKE ALL ON FUNCTION public.decide_owner_issue_remake(uuid,uuid,uuid,text,text,timestamptz,text[],text,timestamptz) FROM PUBLIC;

DO $issue_remake_acl$
DECLARE
  signature constant text := 'public.decide_owner_issue_remake(uuid,uuid,uuid,text,text,timestamptz,text[],text,timestamptz)';
  denied name;
BEGIN
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles WHERE rolname IN ('anon','authenticated','service_role','siljang_purge') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM %I',signature,denied);
    IF pg_catalog.has_function_privilege(denied,signature,'EXECUTE') THEN
      RAISE EXCEPTION '0090: 재제작 함수의 실행 권한 상속';
    END IF;
  END LOOP;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname='siljang_runtime') THEN
    GRANT EXECUTE ON FUNCTION public.decide_owner_issue_remake(uuid,uuid,uuid,text,text,timestamptz,text[],text,timestamptz)
      TO siljang_runtime;
  END IF;
END
$issue_remake_acl$;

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

-- TASK-146: 사진 출처를 한 곳에서 확인하고 정기 정리 뒤에는 주문 참조를 감춘다.
CREATE VIEW public.portfolio_photo_sources AS
SELECT p.shop_id,p.id AS photo_id,'completion_photo'::text AS source,p.storage_key,p.created_at,w.order_id
FROM public.completion_photos p
JOIN public.productions w ON w.shop_id=p.shop_id AND w.id=p.production_id
UNION ALL
SELECT p.shop_id,p.id,'review_photo',p.storage_key,p.created_at,r.order_id
FROM public.review_photos p
JOIN public.reviews r ON r.shop_id=p.shop_id AND r.id=p.review_id;

CREATE VIEW public.portfolio_photo_details AS
SELECT p.*,o.customer_id,
  CASE WHEN o.personal_data_purged_at IS NULL AND c.status<>'deleted' THEN o.id END AS visible_order_id,
  CASE WHEN o.personal_data_purged_at IS NULL AND c.status<>'deleted' THEN o.order_no::text END AS order_no,
  s.time_zone::text AS time_zone,pc.id AS consent_id,pc.publishable AS publishable,
  CASE WHEN pc.withdrawn_at IS NOT NULL THEN 'withdrawn'
    WHEN pc.publishable THEN 'consented' ELSE 'not_consented' END AS consent
FROM public.portfolio_photo_sources p
JOIN public.orders o ON o.shop_id=p.shop_id AND o.id=p.order_id
JOIN public.shops s ON s.id=p.shop_id
JOIN public.consultations c ON c.shop_id=p.shop_id AND c.id=o.consultation_id
LEFT JOIN public.photo_consents pc ON pc.shop_id=p.shop_id AND pc.order_id=p.order_id AND pc.scope=p.source
  AND coalesce(pc.completion_photo_id,pc.review_photo_id)=p.photo_id;
REVOKE ALL ON public.portfolio_photo_sources,public.portfolio_photo_details FROM PUBLIC;

CREATE FUNCTION public.read_owner_portfolio(p_shop uuid,p_owner uuid,p_now timestamptz,p_item uuid)
RETURNS TABLE(item_id uuid, source text, photo_id uuid, storage_key text, order_id uuid,
  order_no text, customer_id uuid, time_zone text, consent text, published_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog AS $fn$
  SELECT entry.item_id,entry.source,entry.photo_id,entry.storage_key,entry.visible_order_id,
    entry.order_no,entry.customer_id,entry.time_zone,entry.consent,entry.published_at
  FROM (
    (SELECT i.id AS item_id,p.source,p.photo_id,p.storage_key,p.visible_order_id,p.order_no,p.customer_id,
       p.time_zone,p.consent,i.published_at,i.published_at AS sort_at,i.id AS sort_id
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
       p.consent,NULL::timestamptz,p.created_at,p.photo_id
     FROM public.portfolio_photo_details p
     JOIN public.shops s ON s.id=p_shop AND s.owner_id=p_owner
     WHERE p.shop_id=p_shop AND p_item IS NULL
     ORDER BY p.created_at DESC,p.photo_id,p.source LIMIT 200)
  ) entry
  ORDER BY entry.sort_at DESC,entry.sort_id,entry.source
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
  SELECT p.order_id INTO target FROM public.portfolio_photo_details p
  JOIN public.shops s ON s.id=p_shop AND s.owner_id=p_owner
  WHERE p.shop_id=p_shop AND p.source=p_source AND p.photo_id=p_photo;
  IF NOT FOUND THEN RETURN QUERY SELECT 'reference_not_found'::text,NULL::uuid; RETURN; END IF;

  -- 철회와 같은 주문을 먼저 잡고 사진과 동의를 잠근다.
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
  SELECT coalesce(jsonb_agg(jsonb_build_object('id',p.id,'scope',p.scope,
    'published',item.id IS NOT NULL,'publishedItemId',item.id) ORDER BY p.id),'[]'::jsonb) INTO photo_metadata
  FROM public.photo_consents p
  LEFT JOIN LATERAL (
    SELECT i.id FROM public.portfolio_items i WHERE i.shop_id=requesting_shop AND i.photo_consent_id=p.id
      AND i.unpublished_at IS NULL
  ) item ON true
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

  -- 활성 동의 FK를 지키도록 게시를 내린 뒤 같은 트랜잭션에서 철회한다.
  UPDATE public.portfolio_items SET unpublished_at=p_now,unpublish_reason='consent_withdrawn',consent_live=NULL
  WHERE shop_id=p_shop AND photo_consent_id=ANY(current_ids) AND unpublished_at IS NULL;
  UPDATE public.photo_consents SET withdrawn_at=p_now,publishable=false
  WHERE shop_id=p_shop AND id=ANY(current_ids) AND consented AND withdrawn_at IS NULL;
  RETURN true;
END
$fn$;

DO $acl$
DECLARE signature text;
  denied name;
BEGIN
  FOR denied IN SELECT rolname FROM pg_catalog.pg_roles
    WHERE rolname IN ('anon','authenticated','service_role','siljang_purge','siljang_runtime')
  LOOP
    EXECUTE format('REVOKE ALL ON public.portfolio_photo_sources,public.portfolio_photo_details FROM %I',denied);
    IF pg_catalog.has_table_privilege(denied,'public.portfolio_photo_sources','SELECT')
      OR pg_catalog.has_table_privilege(denied,'public.portfolio_photo_details','SELECT') THEN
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

-- ▼ 컬럼 설명: build_erd.py가 각 컬럼 줄 끝의 설명에서 만듦. 이 아래는 손으로 고치지 않음.
COMMENT ON COLUMN owners.id IS '사장님 ID';
COMMENT ON COLUMN owners.kakao_account_id IS '카카오 로그인 사용자 번호. 사장님 알림을 보내는 Event API의 appUserId(SPEC-067, REQ-260). 카카오 토큰은 어디에도 두지 않음(SPEC-001, REQ-135)';
COMMENT ON COLUMN owners.alert_channel_friend IS '우리 서비스 채널 친구인지. 로그인 때의 채널 관계 조회와 알림 발송 결과로 고침. 아니면 알림은 ''못 보냄''으로 할 일 목록에만(SPEC-067)';
COMMENT ON COLUMN owners.alert_friend_checked_at IS '우리 채널 친구인지 마지막으로 본 시각(채널 관계 조회나 발송 결과, SPEC-001)';
COMMENT ON COLUMN owners.last_login_at IS '마지막 로그인 시각';
COMMENT ON COLUMN owners.created_at IS '처음 들어온 시각';
COMMENT ON COLUMN operators.id IS '운영자 ID';
COMMENT ON COLUMN operators.email IS '운영자 계정 이메일. 비밀번호·2단계 인증 키는 인증 서비스나 시크릿 저장소에(REQ-135)';
COMMENT ON COLUMN operators.display_name IS '화면에 보일 이름';
COMMENT ON COLUMN operators.mfa_enrolled_at IS '2단계 인증을 켠 시각. 빈 동안 운영자 화면에 못 들어옴(R2). 인증 수단 ID와 함께 있거나 함께 비고, 바뀌면 열린 세션이 끝남(DEC-27)';
COMMENT ON COLUMN operators.disabled_at IS '계정을 막은 시각. 바뀌면 그 운영자의 열린 세션이 끝남(DEC-27)';
COMMENT ON COLUMN operators.created_at IS '만든 시각';
COMMENT ON COLUMN operators.auth_user_id IS 'Supabase Auth 사용자 ID(등록 도구가 씀). 비밀번호 로그인이 돌려준 사용자가 이것과 같아야 로그인됨. 바뀌면 열린 세션이 끝남';
COMMENT ON COLUMN operators.mfa_factor_id IS '등록 도구가 확인한 Supabase TOTP 인증 수단 ID. 로그인은 이 인증 수단으로만 확인하고, 바뀌면 열린 세션이 끝남(DEC-27)';
COMMENT ON COLUMN shops.id IS '가게 ID. 모든 기록이 이 값으로 나뉨(SPEC-068)';
COMMENT ON COLUMN shops.owner_id IS '가게 주인';
COMMENT ON COLUMN shops.name IS '가게 이름';
COMMENT ON COLUMN shops.contact_phone IS '가게 연락처(전화번호). 예약 링크 페이지의 가게 신원 정보(REQ-239). 사장님이 가게 설정에서 바로 고침(REQ-244)';
COMMENT ON COLUMN shops.contact_email IS '전자우편주소. 예약 링크 페이지의 가게 신원 정보(REQ-239). 사장님이 가게 설정에서 바로 고침(REQ-244)';
COMMENT ON COLUMN shops.business_address IS '사업장 주소. 예약 링크 페이지와 확정 안내의 가게 신원 정보(REQ-239, REQ-242). 픽업 장소와 다를 수 있음. 사장님이 가게 설정에서 바로 고침(REQ-244)';
COMMENT ON COLUMN shops.pickup_address IS '픽업 장소(가게 위치). 전날 안내에 포함함(SPEC-052). 등록 필드(SPEC-002)에 없어 가게 설정에서 받음(SPEC-077)';
COMMENT ON COLUMN shops.business_name IS '상호. 등록 뒤에는 변경 요청을 운영자가 반영해야 바뀜(REQ-245, TBL-058)';
COMMENT ON COLUMN shops.representative_name IS '대표자 성명. 등록 뒤에는 변경 요청을 운영자가 반영해야 바뀜(REQ-245, TBL-058)';
COMMENT ON COLUMN shops.business_reg_no IS '사업자등록번호(검증 숫자는 앱이 봄). 중복돼도 받고 운영자 화면에 중복 표시(SPEC-002). 등록 뒤에는 변경 요청을 운영자가 반영해야 바뀜(REQ-245)';
COMMENT ON COLUMN shops.mail_order_reg_no IS '통신판매업 신고번호';
COMMENT ON COLUMN shops.mail_order_authority IS '통신판매업 신고를 받은 기관(예: 서울특별시 마포구청). 신고번호와 함께 있음(REQ-239)';
COMMENT ON COLUMN shops.mail_order_exemption IS '신고번호 대신 면제 사유';
COMMENT ON COLUMN shops.food_license_no IS '영업 신고 번호';
COMMENT ON COLUMN shops.food_business_type IS '영업 종류: 즉석판매제조·가공업, 제과점영업. 그 밖은 첫 버전에서 받지 않음';
COMMENT ON COLUMN shops.license_photo_key IS '신고증 사진 저장 위치. 그 가게 사장님과 운영자만 봄(G1, G6)';
COMMENT ON COLUMN shops.license_status IS '영업 신고: 확인 기다림·보류·확인됨(SPEC-003). 확인됨은 결제 계좌가 있고 그 예금주가 대표자·상호와 같은지 운영자가 본 뒤(REQ-197, 4절 A25)';
COMMENT ON COLUMN shops.license_hold_reason IS '보류 이유. 사장님은 자기 가게의 상태와 이 이유만 봄';
COMMENT ON COLUMN shops.license_reviewed_by IS '마지막으로 확인·보류한 운영자';
COMMENT ON COLUMN shops.license_reviewed_at IS '마지막으로 확인·보류한 시각';
COMMENT ON COLUMN shops.entrustment_terms_version IS '동의한 개인정보 처리 위탁·재위탁 조건의 버전(REQ-107). 동의 없이는 가게가 생기지 않음';
COMMENT ON COLUMN shops.entrustment_consented_at IS '그 조건에 동의한 시각';
COMMENT ON COLUMN shops.time_zone IS '가게 시간대. 시각 계산은 이 시간대로(G8)';
COMMENT ON COLUMN shops.completion_photo_enabled IS '완성 사진 보내기(SPEC-009, 기본 꺼짐)';
COMMENT ON COLUMN shops.idle_close_hours IS '문의 끊김까지 시간(REQ-211, 기본 24시간). 사장님이 바꾸면 저장한 때부터 씀(REQ-243)';
COMMENT ON COLUMN shops.owner_wait_minutes IS '사장님 답 기다리는 시간(REQ-116, 기본 2시간). 바꾸면 그 뒤 시작된 기다림부터(owner_tasks.wait_due_at, REQ-243)';
COMMENT ON COLUMN shops.daily_ai_cost_limit_krw IS '하루 AI 비용 한도(REQ-163, 기본 5,000원). 사장님이 정하고 바꾸면 저장한 때부터 그날 쓴 비용과 견줌(REQ-243)';
COMMENT ON COLUMN shops.awaiting_payment_limit IS '한 손님의 결제 기다림 주문 한도(REQ-263, REQ-265, 기본 2건, 0이면 한도 없음). 기본 디자인 주문 요청 때 그 손님의 결제 기다림 주문 수와 견줌(4절 A40). 바꾸면 저장한 때부터 씀';
COMMENT ON COLUMN shops.booking_slug IS '예약 링크(TERM-042) 주소의 가게 몫. 낸 뒤 바뀌지 않음(SPEC-010)';
COMMENT ON COLUMN shops.booking_issued_at IS '예약 링크를 낸 시각';
COMMENT ON COLUMN shops.created_at IS '등록한 시각';
COMMENT ON COLUMN shops.updated_at IS '마지막으로 고친 시각';
COMMENT ON COLUMN shops.ledger_write_enabled IS '관리자만 켜는 장부 쓰기 허용 여부';
COMMENT ON COLUMN kakao_channels.id IS '채널 연결 ID';
COMMENT ON COLUMN kakao_channels.shop_id IS '채널을 묶은 가게';
COMMENT ON COLUMN kakao_channels.bot_id IS '오픈빌더 설정의 기본 봇 ID. 수신 값의 끝 느낌표 하나를 제거한 뒤 가게를 찾음(SPEC-017, 06 DEC-28)';
COMMENT ON COLUMN kakao_channels.channel_public_id IS '채널 공개 ID. 예약 링크 페이지의 문의 버튼이 여는 채팅 주소(SPEC-011)';
COMMENT ON COLUMN kakao_channels.status IS '연결 확인 중·연결됨·연결 안 됨·바꿔서 그만 받음(SPEC-008)';
COMMENT ON COLUMN kakao_channels.check_started_at IS '''연결 확인''을 누른 시각(10분 안에 연결 문구와 버튼 블록 다섯이 와야 함)';
COMMENT ON COLUMN kakao_channels.linked_at IS '연결됨이 된 시각';
COMMENT ON COLUMN kakao_channels.retired_at IS '다른 채널로 바꿔 더 받지 않게 된 시각';
COMMENT ON COLUMN kakao_channels.card_block_id IS '가게 봇의 ''확인 카드'' 블록 ID. 확인 카드 버튼이 부름(SPEC-008, REQ-206)';
COMMENT ON COLUMN kakao_channels.orderer_block_id IS '가게 봇의 ''주문자 정보'' 블록 ID. 주문자 정보 카드 버튼이 부름(SPEC-072)';
COMMENT ON COLUMN kakao_channels.allergy_block_id IS '가게 봇의 ''알레르기 답'' 블록 ID. 알레르기 정보 동의 카드의 버튼이 부르고 AI를 거치지 않고 답을 받음(SPEC-075, REQ-202, REQ-206)';
COMMENT ON COLUMN kakao_channels.depositor_block_id IS '가게 봇의 ''입금자 이름'' 블록 ID. 결제 확인 요청 카드 버튼이 부름(SPEC-033)';
COMMENT ON COLUMN kakao_channels.review_block_id IS '가게 봇의 ''후기'' 블록 ID. 후기 부탁 버튼이 부름(SPEC-061)';
COMMENT ON COLUMN kakao_channels.verified_blocks IS '연결 확인 때 시험 버튼으로 우리 스킬에 닿은 블록(REQ-206)';
COMMENT ON COLUMN kakao_channels.test_user_key IS '연결 확인 때 연결 문구를 보낸 사용자 키. 시험 버튼과 시험 안내를 이 사용자로 함(SPEC-008, REQ-238)';
COMMENT ON COLUMN kakao_channels.event_status IS '먼저 보내기(Event API): 아직 안 봄·시험 중·됨·안 됨. 안 되면 손님 안내는 다음 대화 때(REQ-180, REQ-181)';
COMMENT ON COLUMN kakao_channels.event_task_id IS '시험 안내의 카카오 taskId. 발송 결과 조회에 씀(REQ-182)';
COMMENT ON COLUMN kakao_channels.event_checked_at IS '시험 안내의 발송 결과를 받은 시각';
COMMENT ON COLUMN kakao_channels.event_fail_reason IS '먼저 보내기가 안 되는 사유: 채널이 우리 앱에 연결 안 됨·월렛 없음·이벤트 이름이나 배포·안내 스킬·사장님이 가게 채널 친구 아님·닿지 않음·카카오 오류';
COMMENT ON COLUMN kakao_channels.skill_key_version IS '스킬 키 버전. 키는 서버 시크릿·연결 ID·버전으로 만들고 저장하지 않음(06단계 DEC-08). 사장님이 바꿀 때마다 1 늘림(REQ-237)';
COMMENT ON COLUMN kakao_channels.skill_key_issued_at IS '지금 버전의 스킬 키를 만든 시각(REQ-237)';
COMMENT ON COLUMN kakao_channels.previous_key_until IS '바로 앞 버전의 키도 받는 끝 시각: 바꾼 때부터 24시간까지. 바로 끊었거나 바꾼 적이 없으면 비움(REQ-237)';
COMMENT ON COLUMN kakao_channels.claim_expires_at IS '''연결 확인 중'' 선점이 풀리는 시각: 마지막 저장이나 연결 확인 시작에서 30분. 지난 뒤 다른 가게가 같은 봇을 넣으면 이 연결은 ''연결 안 됨''(REQ-238)';
COMMENT ON COLUMN kakao_channels.created_at IS '만든 시각';
COMMENT ON COLUMN kakao_channels.configuration_order IS '마지막으로 고른 연결의 순번. 같은 생성 시각에도 현재 설정 하나를 찾고 스킬 키 교체만으로 선택은 바꾸지 않음(API-030/031)';
COMMENT ON COLUMN privacy_policies.id IS '처리방침 버전 ID';
COMMENT ON COLUMN privacy_policies.shop_id IS '처리방침의 가게';
COMMENT ON COLUMN privacy_policies.version IS '버전. 바뀌면 새 버전';
COMMENT ON COLUMN privacy_policies.body IS '처리방침 글';
COMMENT ON COLUMN privacy_policies.overseas_transfers IS '국외 이전 다섯 항목. 받는 자마다 옮기는 개인정보, 나라·시기·방법, 받는 자, 목적·보유 기간, 거부 방법·절차와 결과(REQ-141)';
COMMENT ON COLUMN privacy_policies.published_at IS '낸 시각. 가장 최근 버전을 예약 링크 페이지와 AI 상담 고지에 게시함(REQ-140)';
COMMENT ON COLUMN price_lists.id IS '가격표 버전 ID';
COMMENT ON COLUMN price_lists.shop_id IS '가격표의 가게';
COMMENT ON COLUMN price_lists.version IS '버전(TERM-005). 저장할 때마다 하나 오르고, 바꾼 것이 없으면 새 버전 없음(SPEC-004)';
COMMENT ON COLUMN price_lists.created_at IS '이 버전을 저장한 시각';
COMMENT ON COLUMN price_lists.superseded_at IS '새 버전이 생겨 ''이전 버전''이 된 시각. 빈 값이 현재 버전. 이전 버전은 읽기만(REQ-027)';
COMMENT ON COLUMN price_options.id IS '옵션 ID';
COMMENT ON COLUMN price_options.shop_id IS '가게';
COMMENT ON COLUMN price_options.price_list_id IS '가격표 버전';
COMMENT ON COLUMN price_options.option_group IS '크기·맛·디자인·더하는 옵션';
COMMENT ON COLUMN price_options.name IS '옵션 이름';
COMMENT ON COLUMN price_options.price_kind IS '값 표시: 확정·부터·범위';
COMMENT ON COLUMN price_options.amount IS '값(원). 범위면 아래 끝';
COMMENT ON COLUMN price_options.amount_max IS '범위의 위 끝';
COMMENT ON COLUMN price_options.in_standard IS '기본 디자인 범위 안인지: 사장님이 옵션마다 고르고 가격표 버전에 함께 남음. 값이 ''확정''인 옵션만 넣음(price_options_standard_fixed_chk). 범위 밖 옵션을 고르면 맞춤 주문(SPEC-004, SPEC-013, REQ-228, REQ-229)';
COMMENT ON COLUMN price_options.position IS '보이는 순서';
COMMENT ON COLUMN price_option_rules.id IS '옵션 규칙 ID';
COMMENT ON COLUMN price_option_rules.shop_id IS '가게';
COMMENT ON COLUMN price_option_rules.price_list_id IS '가격표 버전';
COMMENT ON COLUMN price_option_rules.rule_kind IS '함께 못 고름·함께 고르면 더하는 값';
COMMENT ON COLUMN price_option_rules.option_a_id IS '옵션 하나(같은 버전)';
COMMENT ON COLUMN price_option_rules.option_b_id IS '다른 옵션(같은 버전)';
COMMENT ON COLUMN price_option_rules.amount IS '더하는 값(원)';
COMMENT ON COLUMN designs.id IS '도안 ID';
COMMENT ON COLUMN designs.shop_id IS '가게';
COMMENT ON COLUMN designs.price_list_id IS '이 도안을 담은 가격표 버전(REQ-026)';
COMMENT ON COLUMN designs.price_option_id IS '이 도안의 값을 정하는 디자인 옵션(같은 버전)';
COMMENT ON COLUMN designs.name IS '도안 이름';
COMMENT ON COLUMN designs.image_key IS '도안 그림 저장 위치(한 장 10MB, 버전마다 50장까지는 앱이 봄)';
COMMENT ON COLUMN designs.in_standard IS '기본 디자인 범위 안인지: 사장님이 도안마다 고르고 가격표 버전에 함께 남음. 값을 정하는 디자인 옵션이 범위 밖이면 넣지 않음(앱, SPEC-004, REQ-228)';
COMMENT ON COLUMN designs.position IS '보이는 순서';
COMMENT ON COLUMN operating_rules.id IS '운영규정 버전 ID';
COMMENT ON COLUMN operating_rules.shop_id IS '가게';
COMMENT ON COLUMN operating_rules.version IS '버전(TERM-005). 받은 주문은 그때 버전을 따름(REQ-030)';
COMMENT ON COLUMN operating_rules.quote_valid_hours IS '견적 유효 기한(REQ-034, 기본 안내 뒤 72시간)';
COMMENT ON COLUMN operating_rules.payment_due_hours IS '결제 기한(TERM-030, REQ-218): 결제 안내가 손님에게 전해진 뒤 기본 12시간, 결제 기한 상한까지';
COMMENT ON COLUMN operating_rules.issue_report_hours IS '문제 신고 기한(REQ-072, 기본 받은 뒤 24시간)';
COMMENT ON COLUMN operating_rules.change_deadline_hours IS '변경 마감(TERM-076): 픽업 일시 몇 시간 전까지(SPEC-041). 기본값 없음, 가게가 넣음';
COMMENT ON COLUMN operating_rules.cancellation_fee_krw IS '고정 취소 수수료(TERM-016), 0원~1,000만 원. 저장할 때는 주문 금액과 견주지 않고, 환불 계산에서 비율보다 먼저 빼며 바탕보다 크면 환불 0원(SPEC-016, 4절 A30)';
COMMENT ON COLUMN operating_rules.pre_production_refund_pct IS '제작 전 취소의 환불 비율: 수수료를 뺀 값에 곱하고 원 미만 버림, 기본 전액(REQ-031). 단계별 환불이 없는 버전은 맞춤 재료 주문·제작 시작 뒤 취소에도 씀(SPEC-016)';
COMMENT ON COLUMN operating_rules.pre_production_lowered_ack IS '전액보다 낮출 때 위험과 근거를 보고 ''그래도 저장''을 누름(REQ-032)';
COMMENT ON COLUMN operating_rules.date_change_refund_basis IS '날짜를 바꾼 주문의 환불 기준일: 처음 픽업일(주문 내용 첫 버전의 픽업 일시)·바꾼 픽업일. 단계별 환불의 남은 시간을 이 픽업 일시까지로 셈(SPEC-016). 기본값 없음, 가게가 정함';
COMMENT ON COLUMN operating_rules.created_at IS '이 버전을 확정한 시각';
COMMENT ON COLUMN operating_rules.superseded_at IS '새 버전이 생긴 시각. 빈 값이 현재 버전';
COMMENT ON COLUMN rule_clauses.id IS '조문 ID';
COMMENT ON COLUMN rule_clauses.shop_id IS '가게';
COMMENT ON COLUMN rule_clauses.operating_rules_id IS '운영규정 버전';
COMMENT ON COLUMN rule_clauses.clause_key IS '템플릿의 조문 필드(REQ-031, REQ-258)나 가게가 더한 조문';
COMMENT ON COLUMN rule_clauses.position IS '조문 순서(제 몇 조)';
COMMENT ON COLUMN rule_clauses.title IS '조문 제목';
COMMENT ON COLUMN rule_clauses.condition_text IS '조건';
COMMENT ON COLUMN rule_clauses.effect_text IS '효과. AI가 인용할 때는 이 글자 그대로(AI-1 서버 확인)';
COMMENT ON COLUMN refund_tiers.id IS '단계 ID';
COMMENT ON COLUMN refund_tiers.shop_id IS '가게';
COMMENT ON COLUMN refund_tiers.operating_rules_id IS '운영규정 버전';
COMMENT ON COLUMN refund_tiers.hours_before_min IS '취소가 기준 픽업 일시 몇 시간 전부터(이 값 포함). 남은 시간은 1시간 미만을 버림(SPEC-016)';
COMMENT ON COLUMN refund_tiers.hours_before_max IS '몇 시간 전까지(이 값 빼고). 빈 값은 그보다 이른 때 전부';
COMMENT ON COLUMN refund_tiers.refund_pct IS '환불 비율';
COMMENT ON COLUMN business_calendars.shop_id IS '가게(가게마다 하나)';
COMMENT ON COLUMN business_calendars.closed_weekdays IS '요일별 휴무(1=월 … 7=일)';
COMMENT ON COLUMN business_calendars.daily_capacity IS '하루 최대 개수(TERM-026). 바꾼 값은 그 뒤 잡는 자리에만(R4)';
COMMENT ON COLUMN business_calendars.order_cutoff_days IS '주문 마감(TERM-027): 픽업일 며칠 전';
COMMENT ON COLUMN business_calendars.order_cutoff_time IS '주문 마감: 그날 몇 시';
COMMENT ON COLUMN business_calendars.reply_start IS '답하는 시간(TERM-080) 시작(REQ-259). 사장님 답 기다림은 이 안에서만 셈';
COMMENT ON COLUMN business_calendars.reply_end IS '답하는 시간 끝';
COMMENT ON COLUMN business_calendars.day_before_notice_time IS '전날 안내 시각(SPEC-052)';
COMMENT ON COLUMN business_calendars.review_request_time IS '후기 부탁 시각(SPEC-061, 인도한 다음 날). 바꾸면 아직 보내지 않은 후기 부탁부터 씀(REQ-243)';
COMMENT ON COLUMN business_calendars.updated_at IS '마지막으로 바꾼 시각';
COMMENT ON COLUMN calendar_days.shop_id IS '가게';
COMMENT ON COLUMN calendar_days.day IS '가게 시간대의 날짜';
COMMENT ON COLUMN calendar_days.closed IS '날짜별 휴무(요일 휴무는 business_calendars)';
COMMENT ON COLUMN calendar_days.capacity IS '그날만 다른 하루 최대 개수. 빈 값은 가게 기준';
COMMENT ON COLUMN calendar_days.manually_closed_at IS '사장님이 누른 그날 주문 마감(SPEC-012). 빈 값이면 열림. 다 찬 날의 마감은 잡힌 자리를 세어서 앎';
COMMENT ON COLUMN calendar_days.updated_at IS '마지막으로 바꾼 시각';
COMMENT ON COLUMN payment_accounts.id IS '결제 수단 ID';
COMMENT ON COLUMN payment_accounts.shop_id IS '가게';
COMMENT ON COLUMN payment_accounts.bank_name IS '은행';
COMMENT ON COLUMN payment_accounts.account_number_enc IS '가게 명의 계좌번호를 앱이 암호화한 값(키 버전:nonce·암호문·태그의 base64url, 5절 E20). 평문은 두지 않음(REQ-191). 숫자와 ''-'' 10~16자리 확인은 06단계 API가 함. 사장님 화면과 그 가게 손님의 결제 안내를 보일 때만 복호화하고, AI로는 마스킹함(SPEC-006)';
COMMENT ON COLUMN payment_accounts.account_last4 IS '계좌번호 끝 4자리. 운영자 화면은 이것만 보임(SPEC-003, SPEC-073)';
COMMENT ON COLUMN payment_accounts.holder_name IS '예금주';
COMMENT ON COLUMN payment_accounts.holder_mismatch_confirmed IS '예금주가 상호·대표자와 다를 때 ''가게 명의가 맞다''는 사장님 답. 같으면 빈 값';
COMMENT ON COLUMN payment_accounts.holder_checked_by IS '영업 신고를 확인하며 예금주가 대표자·상호와 같은지 본 운영자(REQ-197, SPEC-003)';
COMMENT ON COLUMN payment_accounts.holder_checked_at IS '예금주를 확인한 시각. 확인된 가게가 계좌를 바꾸면 새 예금주는 확인된 대표자·상호나 이 확인을 거친 예금주와 같아야 함(REQ-199, 4절 A25)';
COMMENT ON COLUMN payment_accounts.card_payment_url IS '가게 명의 카드 결제 링크(있으면, REQ-078)';
COMMENT ON COLUMN payment_accounts.created_at IS '등록한 시각';
COMMENT ON COLUMN payment_accounts.retired_at IS '바꿔서 그만 쓰게 된 시각. 이미 나간 결제 안내는 옛 행을 그대로 참조함';
COMMENT ON COLUMN customers.id IS '손님 ID';
COMMENT ON COLUMN customers.shop_id IS '가게';
COMMENT ON COLUMN customers.kakao_channel_id IS '메시지를 보낸 가게 채널';
COMMENT ON COLUMN customers.kakao_user_key IS '그 채널의 카카오 사용자 키. 손님 명령은 이 키로 구분함(G1). 상담이 모두 지워지고 주문이 모두 보관 기록이 되면 지움(SPEC-065, REQ-190)';
COMMENT ON COLUMN customers.channel_friend IS '채널 친구(TERM-077)인지. 손님이 말을 걸 때마다 카카오가 알린 값으로 고치고 알리지 않았으면 친구 아님, 먼저 보낸 안내가 친구 아님으로 실패해도 친구 아님(REQ-219). 먼저 보내는 안내는 친구에게만(REQ-120)';
COMMENT ON COLUMN customers.friend_checked_at IS '친구 여부를 마지막으로 본 시각';
COMMENT ON COLUMN customers.created_at IS '처음 말을 건 시각';
COMMENT ON COLUMN customers.purged_at IS '카카오 사용자 키를 지운 시각(SPEC-065, REQ-190). 같은 사용자가 다시 말을 걸면 새 손님 행으로 받음';
COMMENT ON COLUMN consultations.id IS '상담 ID(AI 호출 기록의 대화 ID)';
COMMENT ON COLUMN consultations.shop_id IS '가게. 채널로 찾은 가게 ID로만 읽고 씀(SPEC-068)';
COMMENT ON COLUMN consultations.customer_id IS '손님';
COMMENT ON COLUMN consultations.status IS '열림·사장님 답 기다림·문의 끊김(TERM-075)·주문으로 전환됨·상담 끝남·지워짐(1-1). 상담 끝남과 지워짐은 다시 열지 않고 손님의 다음 말은 새 상담(REQ-189)';
COMMENT ON COLUMN consultations.ai_disclosed_at IS 'AI 상담 고지(TERM-041)를 보낸 시각(REQ-002). 상담마다 한 번, 이어가는 상담에는 다시 보내지 않음(R5)';
COMMENT ON COLUMN consultations.ai_disclosed_policy_version IS 'AI 상담 고지를 보낸 때 게시된 가장 최근 가게 처리방침(TBL-005)의 버전(REQ-140). 고지 시각과 함께 씀. 고지의 링크는 늘 가장 최근 버전을 보여 고지 때의 버전은 이 값으로 앎(4절 A39, 설계 재검토 RC-20)';
COMMENT ON COLUMN consultations.last_customer_message_at IS '손님의 마지막 메시지 시각(문의 끊김 셈, REQ-211)';
COMMENT ON COLUMN consultations.dropped_at IS '문의 끊김으로 닫은 시각(30일 지우기 셈, REQ-186)';
COMMENT ON COLUMN consultations.ended_at IS '상담 끝남으로 닫은 시각: 다룬 주문이 모두 끝나고 손님의 마지막 메시지 뒤 가게가 정한 시간이 지남(30일 지우기 셈, SPEC-025, REQ-189)';
COMMENT ON COLUMN consultations.turn_trace_id IS 'AI 답을 만드는 중인 차례의 추적 ID. 빈 값이면 쉬는 중. 이어 온 메시지는 다음 차례에 모아 답함(3-3)';
COMMENT ON COLUMN consultations.turn_started_at IS '그 차례를 시작한 시각';
COMMENT ON COLUMN consultations.opened_at IS '상담을 연 시각';
COMMENT ON COLUMN consultations.deleted_at IS '대화·사진·주문이 되지 않은 초안을 지운 시각(SPEC-065, REQ-186). 이 행은 내용 없이 남기고 주문·AI 호출 기록(비용)이 참조함';
COMMENT ON COLUMN messages.timeline_seq IS '같은 시각의 메시지·손님 안내를 함께 정렬하는 삽입 순번(API-043, DEC-14)';
COMMENT ON COLUMN messages.id IS '메시지 ID';
COMMENT ON COLUMN messages.shop_id IS '가게';
COMMENT ON COLUMN messages.consultation_id IS '상담';
COMMENT ON COLUMN messages.direction IS '수신·발신';
COMMENT ON COLUMN messages.author IS '손님·AI 상담·서버가 만든 글(고지·정해진 문장). 사장님 답과 먼저 보내는 안내는 notifications';
COMMENT ON COLUMN messages.kind IS '글·사진·확인 카드·받지 않는 것(음성·파일·이모티콘)';
COMMENT ON COLUMN messages.kakao_message_id IS '수신 카카오 메시지의 HMAC-SHA256 중복 확인 키. 정규 봇 ID·사용자 키·블록 ID·발화·수신 2초 구간에서 만듦(REQ-132, 06 DEC-28)';
COMMENT ON COLUMN messages.body_masked IS '마스킹한 글: 전화·계좌·카드 번호는 플레이스홀더(SPEC-021). AI·로그는 이것만. 원래 값은 masked_values';
COMMENT ON COLUMN messages.trace_id IS '이 메시지를 다룬 차례의 추적 ID(ai_calls와 연결, REQ-131을 잼)';
COMMENT ON COLUMN messages.delivery IS '나간 글이 간 길: 바로 답·콜백·다음 대화 때 전할 것·그렇게 전함·실패(SPEC-017)';
COMMENT ON COLUMN messages.kakao_callback_enc IS '수신 메시지에 연결한 콜백 주소의 암호화 봉투(SPEC-017, DEC-29)';
COMMENT ON COLUMN messages.kakao_callback_deadline_at IS '수신 뒤 최대 55초의 콜백 처리 기한';
COMMENT ON COLUMN messages.kakao_callback_claim_until IS '같은 콜백을 중복 실행하지 않도록 잡은 끝 시각';
COMMENT ON COLUMN messages.created_at IS '받은 시각이나 만든 시각';
COMMENT ON COLUMN messages.sent_at IS '나간 글을 보낸 시각';
COMMENT ON COLUMN masked_values.id IS '마스킹한 값 ID';
COMMENT ON COLUMN masked_values.shop_id IS '가게';
COMMENT ON COLUMN masked_values.consultation_id IS '상담. 플레이스홀더 번호는 상담 안에서 바뀌지 않음';
COMMENT ON COLUMN masked_values.kind IS '전화번호·계좌번호·카드번호·8자리 넘는 긴 숫자(주민등록번호처럼 보이는 숫자 포함). 나누는 규칙은 SPEC-021';
COMMENT ON COLUMN masked_values.placeholder IS '플레이스홀더, 예: [전화번호1]';
COMMENT ON COLUMN masked_values.original_enc IS '원래 값을 앱이 암호화한 값(5절 E20). 전화번호·계좌번호만 둠(REQ-191). 그 가게 사장님 화면과 사유를 적고 연 운영자에게만(REQ-193, SPEC-073)';
COMMENT ON COLUMN masked_values.value_hmac IS '같은 값 찾기: 원래 값 대신 비밀 키로 만든 HMAC-SHA256(5절 E20). 전화번호·계좌번호만';
COMMENT ON COLUMN masked_values.last4 IS '끝 4자리(운영자 화면의 가린 값, SPEC-073). 카드번호는 이것만 둠. 긴 숫자는 두지 않음(REQ-192)';
COMMENT ON COLUMN masked_values.created_at IS '처음 마스킹한 시각';
COMMENT ON COLUMN order_drafts.id IS '초안 ID';
COMMENT ON COLUMN order_drafts.shop_id IS '가게';
COMMENT ON COLUMN order_drafts.consultation_id IS '상담';
COMMENT ON COLUMN order_drafts.status IS '채우는 중·주문 요청됨';
COMMENT ON COLUMN order_drafts.revision IS '고칠 때마다 오르는 번호(버전이 아님, TERM-003). 주문 요청 카드가 이 값에 묶임(SPEC-028)';
COMMENT ON COLUMN order_drafts.price_list_id IS '옵션을 고른 가격표 버전';
COMMENT ON COLUMN order_drafts.pickup_day IS '원하는 픽업 날짜(가게 시간대). 날짜만 알아도 남김(SPEC-014, SPEC-020, 설계 재검토 M17)';
COMMENT ON COLUMN order_drafts.pickup_time IS '원하는 픽업 시각(가게 시간대). 비어 있으면 아직 모름. 주문 요청 때 날짜와 합쳐 가게 시간대로 픽업 일시(orders.pickup_at)를 만듦(SPEC-029)';
COMMENT ON COLUMN order_drafts.courier_pickup IS '손님이 부른 퀵(TERM-024)으로 받겠다고 함. 말이 없으면 매장 픽업';
COMMENT ON COLUMN order_drafts.size_option_id IS '크기';
COMMENT ON COLUMN order_drafts.flavor_option_id IS '맛';
COMMENT ON COLUMN order_drafts.design_option_id IS '디자인 옵션';
COMMENT ON COLUMN order_drafts.design_id IS '고른 도안';
COMMENT ON COLUMN order_drafts.design_notes IS '손님이 말한 디자인 설명';
COMMENT ON COLUMN order_drafts.lettering IS '문구(TERM-021), 50자까지(AI-1)';
COMMENT ON COLUMN order_drafts.colors IS '색';
COMMENT ON COLUMN order_drafts.allergy_answer IS '알레르기 답(''없음''도 답, REQ-200). 알레르기 정보에 동의한 뒤 전용 블록으로 AI를 거치지 않고 받음(SPEC-075, REQ-202). AI로 보내지 않고(REQ-204) 이 주문 밖에서 쓰지 않음(REQ-236)';
COMMENT ON COLUMN order_drafts.allergy_consent IS '알레르기 정보 동의: 동의함·동의 안 함·동의 필요 없음(배포 설정으로 동의 단계를 끔, REQ-205). 비어 있으면 아직 묻지 않음(SPEC-075). 잠정, 5-2 질문 4';
COMMENT ON COLUMN order_drafts.allergy_consent_version IS '손님이 본 알레르기 정보 동의 글의 버전. 동의함·동의 안 함에만(REQ-201)';
COMMENT ON COLUMN order_drafts.allergy_consent_at IS '동의함·동의 안 함을 누른 시각, 동의 필요 없음이면 알레르기 답 블록을 연 시각(REQ-201, REQ-205)';
COMMENT ON COLUMN order_drafts.excluded_ingredients IS '빼야 할 재료';
COMMENT ON COLUMN order_drafts.customer_name IS '주문자 이름(SPEC-064·065가 말하는 주문의 이름). 주문 요청 확인 카드 전에 AI를 거치지 않는 입력으로 받음(SPEC-072, REQ-175). AI로 보내지 않음(REQ-178)';
COMMENT ON COLUMN order_drafts.customer_phone IS '주문자 연락처(픽업·급한 연락). 주문 요청 확인 카드 전에 AI를 거치지 않는 입력으로 받음(SPEC-072, REQ-175). AI로 보내지 않음(REQ-178)';
COMMENT ON COLUMN order_drafts.order_kind IS '가게 규칙이 가른 주문 종류(견적과 같음, SPEC-013). 기본 디자인 범위 밖 옵션·도안, 참고 사진(SPEC-019), 빼야 할 재료, ''부터''·''범위'' 값이 하나라도 있으면 맞춤(REQ-229)';
COMMENT ON COLUMN order_drafts.created_at IS '만든 시각';
COMMENT ON COLUMN order_drafts.updated_at IS '마지막으로 고친 시각';
COMMENT ON COLUMN reference_photos.id IS '사진 ID';
COMMENT ON COLUMN reference_photos.shop_id IS '가게';
COMMENT ON COLUMN reference_photos.draft_id IS '붙인 주문서 초안(REQ-003). 주문이 되면 주문이 이 초안을 참조함';
COMMENT ON COLUMN reference_photos.message_id IS '사진이 온 메시지';
COMMENT ON COLUMN reference_photos.position IS '메시지 안 순서(상담마다 10장까지는 앱이 봄)';
COMMENT ON COLUMN reference_photos.storage_key IS '저장 위치. 그 가게 사장님 화면과 그 상담에만 보이고 AI 모델로 보내지 않음(3-3)';
COMMENT ON COLUMN reference_photos.content_type IS '사진 종류';
COMMENT ON COLUMN reference_photos.byte_size IS '크기(20MB까지)';
COMMENT ON COLUMN reference_photos.created_at IS '받은 시각';
COMMENT ON COLUMN quotes.id IS '견적 ID';
COMMENT ON COLUMN quotes.shop_id IS '가게';
COMMENT ON COLUMN quotes.draft_id IS '계산한 주문서 초안';
COMMENT ON COLUMN quotes.draft_revision IS '계산할 때 초안의 고친 번호';
COMMENT ON COLUMN quotes.price_list_id IS '계산한 가격표 버전(REQ-007)';
COMMENT ON COLUMN quotes.operating_rules_id IS '유효 기한을 정한 운영규정 버전';
COMMENT ON COLUMN quotes.order_kind IS '기본 디자인·맞춤: 고른 옵션·도안이 모두 그 버전의 기본 디자인 범위 안이고 참고 사진·빼야 할 재료가 없고 표시 방식이 ''확정''일 때만 기본 디자인(quotes_standard_fixed_chk, SPEC-013, REQ-229)';
COMMENT ON COLUMN quotes.display_kind IS '표시 방식: 확정·부터·범위(REQ-006). 고른 옵션에 ''부터''가 있으면 부터, 아니고 ''범위''가 있으면 범위(SPEC-013)';
COMMENT ON COLUMN quotes.amount IS '금액: 고른 옵션 값(범위면 아래 끝)과 더하는 값의 합. ''부터''·''범위''면 아래 끝이고 맞춤 주문의 최종 금액은 이 값 이상(SPEC-031, REQ-230)';
COMMENT ON COLUMN quotes.amount_max IS '범위의 위 끝: 범위 옵션의 위 끝과 나머지 값의 합. 사장님이 정한 금액이 이보다 높으면 손님이 새 금액을 확인(SPEC-076)';
COMMENT ON COLUMN quotes.basis IS '근거: 쓴 옵션 행과 규칙. 사장님 화면에 전부, 손님에게는 금액·표시 방식·유효 기한만(SPEC-013)';
COMMENT ON COLUMN quotes.valid_until IS '유효 기한(기본 안내 뒤 72시간). 그 전에 가격표 버전이 바뀌면 만료됨(TERM-013)';
COMMENT ON COLUMN quotes.quoted_at IS '안내한 시각';
COMMENT ON COLUMN orders.id IS '주문 ID(손님에게 보이지 않음)';
COMMENT ON COLUMN orders.shop_id IS '가게';
COMMENT ON COLUMN orders.order_no IS '주문번호(TERM-081): 손님에게 보이는 유일한 번호. 영문 대문자·숫자 6~8자(SPEC-029). 차례 번호가 아닌 무작위라 주문 수가 드러나지 않음(G6)';
COMMENT ON COLUMN orders.customer_id IS '요청한 카카오 사용자. 변경·취소·신고는 이 사용자만(REQ-062)';
COMMENT ON COLUMN orders.consultation_id IS '요청한 상담';
COMMENT ON COLUMN orders.draft_id IS '요청한 주문서 초안. 참고 사진은 이 초안에 붙어 있음. 재제작 주문은 빈 값';
COMMENT ON COLUMN orders.kind IS '기본 디자인 주문(TERM-039)·맞춤 주문(TERM-038). 가게 규칙이 가른 값';
COMMENT ON COLUMN orders.status IS '주문 요청됨·결제 기다림·결제 기한 지남·확정·받음(픽업 완료됨·퀵으로 보냄)·미수령·거절됨·취소됨(1-2)';
COMMENT ON COLUMN orders.version IS '주문 내용의 지금 버전(TERM-005). 카드·변경 요청이 이 값에 묶임(G3, G9). 상태만 바꾸는 쓰기에는 오르지 않아 동시 쓰기는 잠금 번호(lock_version)로 견줌(A6)';
COMMENT ON COLUMN orders.price_list_id IS '금액을 계산한 가격표 버전(REQ-030)';
COMMENT ON COLUMN orders.operating_rules_id IS '동의한 운영규정 버전. 환불·변경 마감은 이 버전으로(REQ-030, REQ-055)';
COMMENT ON COLUMN orders.details_confirmed_at IS '주문 내용 확인(TERM-009)한 시각';
COMMENT ON COLUMN orders.terms_consented_at IS '취소·환불 규정 동의(TERM-040)한 시각. 주문 요청과 같은 행에 함께 남겨 하나만 남을 수 없음(REQ-054)';
COMMENT ON COLUMN orders.pickup_at IS '픽업 일시(TERM-023). 현재 버전의 주문 내용과 같음(orders_current_details_fk)';
COMMENT ON COLUMN orders.pickup_day IS '가게 시간대의 픽업 날짜(자리·목록용, 픽업 일시에서 셈)';
COMMENT ON COLUMN orders.amount IS '현재 버전의 금액(원). 현재 버전의 주문 내용과 같음(orders_current_details_fk)';
COMMENT ON COLUMN orders.requested_at IS '주문 요청(TERM-010) 시각';
COMMENT ON COLUMN orders.accepted_at IS '사장님 수락(TERM-011) 시각. 1-2에 수락 상태가 없어 상태가 아닌 시각으로 둠';
COMMENT ON COLUMN orders.accepted_version IS '수락한 버전. 결제 안내 금액의 기준(REQ-076)';
COMMENT ON COLUMN orders.confirmed_at IS '주문 확정(TERM-012) 시각. 결제 확인됨으로만(REQ-060). 받음·미수령의 시각은 productions에';
COMMENT ON COLUMN orders.confirmed_payment_id IS '주문을 확정한 확인된 결제(첫 결제나 다시 낸 결제, SPEC-034, SPEC-036). 주문 확정 뒤 상태면 꼭 있음(재제작 주문은 빼고). 그 결제 확인을 취소하면 비우고 결제 기다림으로 돌림(SPEC-070, 트리거 payments_confirmed_void, 설계 재검토 M7)';
COMMENT ON COLUMN orders.rejected_at IS '맞춤 주문을 거절한 시각';
COMMENT ON COLUMN orders.reject_reason IS '거절 사유';
COMMENT ON COLUMN orders.cancelled_at IS '취소된 시각';
COMMENT ON COLUMN orders.cancel_kind IS '손님이 취소함·가게 사정으로 취소됨·결제 없어 취소됨(사장님이 고르거나 픽업 일시까지 고르지 않음, REQ-217)·답 없어 닫힘(맞춤 주문 요청에 그 픽업 날짜의 주문 마감까지 사장님 답이 없음, REQ-213)';
COMMENT ON COLUMN orders.cancel_reason IS '가게 사정 취소의 사유(SPEC-048)';
COMMENT ON COLUMN orders.remake_of_order_id IS '재제작(TERM-034) 주문이면 돈을 낸 원래 주문(R21). 재제작 주문을 가리키지 않음(트리거 orders_remake_root). 가격표·운영규정 버전은 원래 주문 것(SPEC-060, 4절 A31)';
COMMENT ON COLUMN orders.finished_at IS '주문이 끝난 시각: 받음·미수령·거절됨·취소됨이고 보내지 않은 환불·열린 신고·변경 요청·결제 안내·할 일이 없고, 원래 주문은 끝나지 않은 재제작 주문도 없음(SPEC-025, SPEC-060, SPEC-065, 트리거 orders_remake_finish). 그 뒤 늦은 신고나 들어온 입금 대조로 다시 열리면 개인정보를 지우기 전까지는 비움(A22)';
COMMENT ON COLUMN orders.personal_data_purged_at IS '끝나고 30일 뒤 개인정보를 지우고 보관 기록(kept_records)으로 나눈 시각(SPEC-065, REQ-185, REQ-187). 이 주문은 화면·API·AI가 읽지 않음(A22)';
COMMENT ON COLUMN orders.updated_at IS '마지막으로 바뀐 시각';
COMMENT ON COLUMN orders.lock_version IS '잠금 번호: 이 행을 쓸 때마다(상태·시각·금액·버전) 하나 오름. 읽은 값과 같을 때만 씀(A6, E15, 설계 재검토 H12). 06단계 주문의 revision(DEC-05)';
COMMENT ON COLUMN confirm_cards.id IS '카드 ID';
COMMENT ON COLUMN confirm_cards.shop_id IS '가게';
COMMENT ON COLUMN confirm_cards.consultation_id IS '카드를 보낸 상담';
COMMENT ON COLUMN confirm_cards.customer_id IS '카드를 받은 사용자. 이 사용자만 누름(G9)';
COMMENT ON COLUMN confirm_cards.card_key IS '버튼에 포함한 카드 키(G2)';
COMMENT ON COLUMN confirm_cards.kind IS '주문 요청·입금 알리기(TERM-082)·변경 요청·취소·신고·동의 철회(SPEC-069)·주문자 정보(SPEC-072, 주문 요청 카드 앞에서 이름·연락처를 받음)·알레르기 정보(SPEC-075, 주문자 정보 카드 앞에서 따로 동의를 받음)·사진 게시 동의(SPEC-053, 완성 사진 안내의 버튼)·새 금액 확인(SPEC-076, 결제 안내를 전할 때 계좌 대신)';
COMMENT ON COLUMN confirm_cards.draft_id IS '주문 요청·주문자 정보·알레르기 정보 카드의 초안';
COMMENT ON COLUMN confirm_cards.draft_revision IS '묶인 초안 고친 번호(SPEC-028)';
COMMENT ON COLUMN confirm_cards.order_id IS '대상 주문. 주문 요청 카드는 누른 뒤 생긴 주문';
COMMENT ON COLUMN confirm_cards.order_version IS '묶인 주문 버전(G9)';
COMMENT ON COLUMN confirm_cards.payload IS '서버가 저장된 값으로 만든 카드 내용(요약·금액·규정 버전·환불 계산값). AI가 쓰지 않음. 주문이 끝나고 30일 뒤 빈 객체({})로 비움(SPEC-065)';
COMMENT ON COLUMN confirm_cards.expires_at IS '보낸 뒤 30분(G9)';
COMMENT ON COLUMN confirm_cards.used_at IS '누른 시각. 한 카드는 한 번만 명령을 내림';
COMMENT ON COLUMN confirm_cards.outcome IS '명령함·버전이 바뀌어 거절(새 카드)·기한 지나 거절(새 카드)';
COMMENT ON COLUMN confirm_cards.created_at IS '보낸 시각';
COMMENT ON COLUMN change_requests.id IS '변경 요청 ID';
COMMENT ON COLUMN change_requests.shop_id IS '가게';
COMMENT ON COLUMN change_requests.order_id IS '바꾸려는 주문(확정된 주문만, R16)';
COMMENT ON COLUMN change_requests.card_id IS '손님이 누른 변경 요청 카드';
COMMENT ON COLUMN change_requests.base_version IS '카드에 묶인 주문 버전. 현재 버전과 다르면 받지 않음(REQ-133)';
COMMENT ON COLUMN change_requests.changes IS '바꾸려는 내용(디자인·문구·날짜·시간). 주문이 끝나고 30일 뒤 빈 객체({})로 비움(SPEC-065)';
COMMENT ON COLUMN change_requests.new_pickup_at IS '날짜·시간을 바꾸면 새 픽업 일시';
COMMENT ON COLUMN change_requests.needs_owner_day IS '새 날이 휴무일이거나 마감된 날이라 사장님이 휴무일임이나 초과해 받는 것을 확인한 뒤에만 받음(SPEC-041, REQ-221, REQ-226)';
COMMENT ON COLUMN change_requests.status IS '요청됨·차액 결제 기다림(손님의 새 금액 확인과 차액 맞추는 중을 포함하고 차액 결제 안내의 상태로 가름)·반영됨·거절됨·차액 없어 닫힘(차액 결제 기한 지남·손님이 새 금액을 받지 않음·변경 닫기)·주문 취소로 닫힘·답 없어 닫힘(1-5). 답 없어 닫힘은 변경 마감까지 사장님 답이 없을 때(REQ-214)';
COMMENT ON COLUMN change_requests.amount_delta IS '수락할 때 금액 차이: 사장님이 고른 방향(그대로·올라감·내려감)과 양수 차이 금액으로 앱이 셈(올라감 +, 내려감 -, 그대로 0). 사장님이 부호를 넣지 않음(SPEC-042, 설계 재검토 M5)';
COMMENT ON COLUMN change_requests.reject_reason IS '거절 사유';
COMMENT ON COLUMN change_requests.decided_at IS '사장님이 답한 시각';
COMMENT ON COLUMN change_requests.applied_version IS '반영으로 생긴 주문 버전';
COMMENT ON COLUMN change_requests.applied_at IS '반영한 시각';
COMMENT ON COLUMN change_requests.closed_at IS '반영되지 않고 종료된 시각';
COMMENT ON COLUMN change_requests.created_at IS '요청한 시각';
COMMENT ON COLUMN change_requests.lock_version IS '잠금 번호: 이 행을 쓸 때마다(상태·답·반영·닫힘) 하나 오름. 읽은 값과 같을 때만 씀(A6, E15, 설계 재검토 H12). 06단계 변경 요청의 revision(DEC-05)';
COMMENT ON COLUMN order_details.id IS '주문 내용 버전 ID';
COMMENT ON COLUMN order_details.shop_id IS '가게';
COMMENT ON COLUMN order_details.order_id IS '주문';
COMMENT ON COLUMN order_details.version IS '버전(TERM-005): 요청 1, 금액 변경 수락·변경 반영마다 하나 오름';
COMMENT ON COLUMN order_details.source IS '이 버전이 생긴 이유: 주문 요청·금액 변경 수락·변경 반영·재제작';
COMMENT ON COLUMN order_details.change_request_id IS '변경 반영으로 생긴 버전의 변경 요청';
COMMENT ON COLUMN order_details.quote_id IS '요청 때 쓴 견적';
COMMENT ON COLUMN order_details.price_list_id IS '옵션의 가격표 버전';
COMMENT ON COLUMN order_details.pickup_at IS '픽업 일시(TERM-023)';
COMMENT ON COLUMN order_details.courier_pickup IS '손님이 부른 퀵(TERM-024)으로 받음. 오늘 픽업 목록의 퀵 여부(REQ-092)';
COMMENT ON COLUMN order_details.size_option_id IS '크기';
COMMENT ON COLUMN order_details.flavor_option_id IS '맛';
COMMENT ON COLUMN order_details.design_option_id IS '디자인 옵션';
COMMENT ON COLUMN order_details.design_id IS '도안';
COMMENT ON COLUMN order_details.design_notes IS '디자인 설명. 주문이 끝나고 30일 뒤 비움(SPEC-065)';
COMMENT ON COLUMN order_details.lettering IS '문구(TERM-021). 철자는 손님이 쓴 그대로(SPEC-028). 주문이 끝나고 30일 뒤 비움(SPEC-065)';
COMMENT ON COLUMN order_details.colors IS '색';
COMMENT ON COLUMN order_details.allergy_answer IS '알레르기 답. 알레르기 정보에 동의한 주문에만(REQ-200, REQ-203). 이 주문 밖에서 쓰지 않고 장부에 적지 않고 AI로 보내지 않음(REQ-236, REQ-204, SPEC-064). 주문이 끝나고 30일 뒤 지움(SPEC-065)';
COMMENT ON COLUMN order_details.allergy_consent IS '초안에서 옮긴 알레르기 정보 동의: 동의함·동의 안 함(''알레르기 정보 동의 안 함''으로 보임, SPEC-050)·동의 필요 없음(REQ-201, REQ-205). 지우기는 이 동의 기록을 남김(SPEC-065)';
COMMENT ON COLUMN order_details.allergy_consent_version IS '손님이 본 알레르기 정보 동의 글의 버전. 동의함·동의 안 함에만(REQ-201)';
COMMENT ON COLUMN order_details.allergy_consent_at IS '알레르기 정보 동의의 답을 남긴 시각(초안에서 옮김)';
COMMENT ON COLUMN order_details.excluded_ingredients IS '빼야 할 재료. 주문이 끝나고 30일 뒤 비움(SPEC-065)';
COMMENT ON COLUMN order_details.customer_name IS '주문자 이름. 주문이 끝나고 30일 뒤 비우고 보관 기록으로 옮김(SPEC-065, REQ-185)';
COMMENT ON COLUMN order_details.customer_phone IS '주문자 연락처. 주문이 끝나고 30일 뒤 지움(SPEC-065)';
COMMENT ON COLUMN order_details.amount IS '이 버전의 금액(원)';
COMMENT ON COLUMN order_details.amount_change_reason IS '금액 변경 수락의 사유(SPEC-031)';
COMMENT ON COLUMN order_details.created_at IS '이 버전이 생긴 시각';
COMMENT ON COLUMN handoffs.id IS '에스컬레이션 건 ID';
COMMENT ON COLUMN handoffs.shop_id IS '가게';
COMMENT ON COLUMN handoffs.consultation_id IS '상담';
COMMENT ON COLUMN handoffs.source_message_id IS '에스컬레이션한 손님 말. 같은 메시지는 한 번만 에스컬레이션함(SPEC-022). 열린 동안 온 새 질문은 덧붙은 질문(handoff_questions)으로 남음';
COMMENT ON COLUMN handoffs.order_id IS '관련 주문(있으면)';
COMMENT ON COLUMN handoffs.reason IS '에스컬레이션한 사유: 먹어도 되는지·답할 수 없음·마감된 날·법·의료·손님 요청·다른 사용자·받기 전 문제·AI 실패·AI 비용 한도·콜백 시간 초과·마스킹 실패·빈 답·조문 없음·결제 기다림 주문 한도(REQ-263)';
COMMENT ON COLUMN handoffs.requested_day IS '마감된 날에 추가로 받을지 묻는 질문의 날짜(SPEC-014). 마감된 날 질문에만 있고, 다른 열린 건이 있어도 날짜마다 따로 건(handoffs_one_open_day_per_consultation, 설계 재검토 M17)';
COMMENT ON COLUMN handoffs.status IS '열림·답함·답 없어 닫힘(남긴 지 7일, REQ-216)';
COMMENT ON COLUMN handoffs.answer_text IS '사장님 답. AI가 고치지 않고 그대로 전함(SPEC-023)';
COMMENT ON COLUMN handoffs.day_decision IS '마감된 날: 추가 수락·받지 않음';
COMMENT ON COLUMN handoffs.day_accept_expires_at IS '추가 수락한 날에 주문 요청으로 자리를 잡을 수 있는 기한(24시간, SPEC-023)';
COMMENT ON COLUMN handoffs.day_used_order_id IS '추가 수락을 쓴 주문 요청: 그 날짜에 마감 후 추가 수락(slot_holds.overbooked)으로 자리를 잡은 주문. 추가 수락 하나는 주문 요청 하나에만(SPEC-023, SPEC-029, 4절 A34)';
COMMENT ON COLUMN handoffs.limit_decision IS '결제 기다림 주문 한도: 한도를 넘겨 받기·받지 않음(SPEC-023, REQ-264)';
COMMENT ON COLUMN handoffs.limit_accept_expires_at IS '한도를 넘겨 받은 상담의 주문 요청이 한도를 넘을 수 있는 기한(24시간, SPEC-023, REQ-264)';
COMMENT ON COLUMN handoffs.limit_used_order_id IS '한도 넘겨 받기를 쓴 주문 요청. 넘겨 받기 하나는 주문 요청 하나에만(SPEC-023, SPEC-029, 4절 A40)';
COMMENT ON COLUMN handoffs.appended_alerted_at IS '''새 질문 덧붙음'' 알림을 마지막으로 보낸 시각(하루 한 번까지, SPEC-022)';
COMMENT ON COLUMN handoffs.answered_at IS '답한 시각';
COMMENT ON COLUMN handoffs.closed_at IS '답 없어 닫힌 시각(남긴 지 7일, REQ-216). 그 뒤 상담은 문의 끊김으로 닫히고 지워질 수 있음(1-1)';
COMMENT ON COLUMN handoffs.created_at IS '에스컬레이션한 시각';
COMMENT ON COLUMN issue_details.id IS '신고 내용 ID';
COMMENT ON COLUMN issue_details.shop_id IS '가게';
COMMENT ON COLUMN issue_details.consultation_id IS '상담';
COMMENT ON COLUMN issue_details.order_id IS '받은 주문(픽업 완료됨·퀵으로 보냄). 모으는 동안은 비어 있을 수 있고 신고 때는 있어야 함';
COMMENT ON COLUMN issue_details.description IS '설명. 사진 없이도 신고할 수 있음. 신고된 것은 주문이 끝난 날부터 3년 뒤 비움(SPEC-065, REQ-188)';
COMMENT ON COLUMN issue_details.health_concern IS '먹고 아프다는 말: 정해진 문장을 덧붙이고 사장님께 바로 알림(SPEC-057)';
COMMENT ON COLUMN issue_details.status IS '모으는 중·신고됨·그만둠';
COMMENT ON COLUMN issue_details.created_at IS '모으기 시작한 시각';
COMMENT ON COLUMN issue_details.updated_at IS '마지막으로 더한 시각';
COMMENT ON COLUMN issue_details.content_purged_at IS '신고된 설명과 사진을 지운 시각(주문이 끝난 날부터 3년, SPEC-065, REQ-188)';
COMMENT ON COLUMN issue_photos.id IS '신고 사진 ID';
COMMENT ON COLUMN issue_photos.shop_id IS '가게';
COMMENT ON COLUMN issue_photos.issue_details_id IS '신고 내용';
COMMENT ON COLUMN issue_photos.message_id IS '사진이 온 메시지. 상담을 지울 때 신고된 사진은 메시지 연결만 비우고 주문이 끝난 날부터 3년 남김(SPEC-065, REQ-187)';
COMMENT ON COLUMN issue_photos.position IS '순서(5장까지, SPEC-057)';
COMMENT ON COLUMN issue_photos.storage_key IS '저장 위치. AI 모델로 보내지 않음(3-3)';
COMMENT ON COLUMN issue_photos.content_type IS '사진 종류';
COMMENT ON COLUMN issue_photos.byte_size IS '크기(20MB까지)';
COMMENT ON COLUMN issue_photos.created_at IS '받은 시각';
COMMENT ON COLUMN issue_reports.id IS '문제 신고 ID';
COMMENT ON COLUMN issue_reports.shop_id IS '가게';
COMMENT ON COLUMN issue_reports.order_id IS '받은 주문';
COMMENT ON COLUMN issue_reports.issue_details_id IS '모은 신고 내용(TERM-032)';
COMMENT ON COLUMN issue_reports.card_id IS '손님이 누른 신고 카드. 주문자의 신고에만 있고 사장님이 에스컬레이션 건에서 남긴 신고에는 없음(issue_reports_reporter_chk)';
COMMENT ON COLUMN issue_reports.follows_report_id IS '같은 주문의 두 번째 신고면 첫 신고(연결, SPEC-058)';
COMMENT ON COLUMN issue_reports.late IS '운영규정의 신고 기한 뒤에 옴(REQ-072)';
COMMENT ON COLUMN issue_reports.status IS '신고됨·보상 정해짐·닫힘(1-6)';
COMMENT ON COLUMN issue_reports.compensation IS '보상(TERM-033): 재제작·일부 환불·전액 환불·그 밖의 보상(사장님이 직접 처리, 환불·장부 없음)·보상 없음. 사장님만 정함(REQ-246)';
COMMENT ON COLUMN issue_reports.decided_at IS '보상을 정한 시각';
COMMENT ON COLUMN issue_reports.remake_order_id IS '재제작 주문(TERM-034). 보상 하나에 하나(SPEC-060)';
COMMENT ON COLUMN issue_reports.closed_at IS '보상 안내를 보내고 닫은 시각';
COMMENT ON COLUMN issue_reports.reported_at IS '신고한 시각';
COMMENT ON COLUMN issue_reports.problem_kind IS '문제 종류: 상함·변질·이물·그 밖. 사장님이 보상을 정할 때 꼭 고름(REQ-247). 손님과 AI 상담은 고르지 않음';
COMMENT ON COLUMN issue_reports.no_compensation_reason IS '상함·변질·이물에 보상 없음을 고른 사유(REQ-248, 소비자분쟁해결기준을 보인 뒤). 사장님 화면에만. 주문이 끝난 날부터 3년 뒤 비움(SPEC-065)';
COMMENT ON COLUMN issue_reports.other_compensation_note IS '그 밖의 보상에서 사장님이 한 일(REQ-249). 사장님 화면에만. 주문이 끝난 날부터 3년 뒤 비움(SPEC-065)';
COMMENT ON COLUMN issue_reports.other_compensation_amount IS '그 밖의 보상의 금액(선택, 0원~1억 원). 환불·장부 행은 만들지 않음(REQ-249)';
COMMENT ON COLUMN issue_reports.reported_by IS '신고한 사람: 주문자(신고 카드)·사장님이 에스컬레이션 건에서 남김(주문자가 아닌 사람의 말, SPEC-079)';
COMMENT ON COLUMN issue_reports.handoff_id IS '사장님이 남긴 신고의 에스컬레이션 건(사유 다른 사용자, 같은 주문, 건마다 하나, 4절 A38). 상담을 지울 때 그 건을 지우기 전에 비움(SPEC-065, 5절 E32)';
COMMENT ON COLUMN issue_reports.notes_purged_at IS '보상 없음 사유와 그 밖의 보상의 한 일을 비운 시각(주문이 끝난 날부터 3년, SPEC-065)';
COMMENT ON COLUMN issue_reports.resolved_with_report_id IS '첫 신고와 함께 처리. 환불, 재제작과 안내는 참조한 신고에만 기록합니다.';
COMMENT ON COLUMN payment_requests.id IS '결제 안내 ID';
COMMENT ON COLUMN payment_requests.shop_id IS '가게';
COMMENT ON COLUMN payment_requests.order_id IS '주문. 재제작 주문에는 없음(트리거 payment_requests_remake, SPEC-060)';
COMMENT ON COLUMN payment_requests.kind IS '첫 결제·다시 낸 결제(결제 기한 연장, TERM-037·TERM-086)·차액 결제(R13, TERM-079). 날짜 변경·재제작에는 없음';
COMMENT ON COLUMN payment_requests.change_request_id IS '차액 결제의 변경 요청';
COMMENT ON COLUMN payment_requests.event_key IS '같은 이벤트의 결제 안내는 한 번(REQ-154). 형식 pay:{대상 ID}:{결제 종류}. 대상은 첫 결제면 주문, 다시 낸 결제면 기한이 지난 결제 안내, 차액 결제면 변경 요청(4절 A33)';
COMMENT ON COLUMN payment_requests.status IS '나감·확인 요청됨(TERM-083)·맞추는 중(TERM-084)·확인됨·기한 지남·닫힘(1-3)';
COMMENT ON COLUMN payment_requests.version IS '비교해 쓰는 번호(G3)';
COMMENT ON COLUMN payment_requests.amount IS '안내 금액: 수락한 버전(기본 디자인은 요청한 버전)의 금액(REQ-076). 차액 결제는 사장님이 고른 방향과 차이 금액으로 셈한 오른 금액(SPEC-042)';
COMMENT ON COLUMN payment_requests.requested_amount IS '금액을 정하거나 바꿔 수락한 맞춤 주문에서 손님이 요청한 견적 금액(''부터''·''범위''면 아래 끝). 표시 방식과 위 끝은 그 주문 첫 버전의 견적(order_details.quote_id)에서 읽어 함께 보임(REQ-231). 다시 낸 결제도 같은 값';
COMMENT ON COLUMN payment_requests.needs_amount_confirm IS '새 금액 확인이 필요한 결제 안내: 손님이 본 금액(견적이 금액 하나면 그 금액, ''부터''면 아래 끝, ''범위''면 위 끝)보다 높게 정한 맞춤 주문의 첫 결제와 확인 전에 다시 낸 결제, 금액이 오르는 변경의 차액 결제. 손님이 확인하기 전에는 계좌를 보이지 않고 결제 기한은 상한(SPEC-076, REQ-232)';
COMMENT ON COLUMN payment_requests.amount_confirmed_at IS '손님이 새 금액을 확인한 시각. 이때가 전해진 시각(payment_requests_amount_delivered_chk). 확인 전에 들어온 돈을 사장님이 결제로 확인(''입금됨''·''대조 완료'')하면 그 시각(SPEC-034)';
COMMENT ON COLUMN payment_requests.amount_declined_at IS '손님이 새 금액을 받지 않은 시각. 결제 안내를 닫음: 맞춤 주문은 손님 취소(주문 취소), 변경은 변경 요청이 차액 없어 닫힘(REQ-233)';
COMMENT ON COLUMN payment_requests.amount_card_id IS '손님이 누른 새 금액 확인 카드(SPEC-076). 사장님의 결제 확인으로 남긴 확인이면 빈 값';
COMMENT ON COLUMN payment_requests.payment_account_id IS '이 안내에 포함한 가게 계좌. 계좌를 바꿔도 나간 안내는 그대로';
COMMENT ON COLUMN payment_requests.card_payment_url IS '이 안내에 포함한 카드 결제 링크(있으면)';
COMMENT ON COLUMN payment_requests.issued_at IS '낸 시각. 결제 기한은 이때가 아니라 손님에게 전해진 시각부터 셈(REQ-218)';
COMMENT ON COLUMN payment_requests.delivered_at IS '결제 안내가 손님에게 전해진 시각: 대화 중 답으로 보임·먼저 보낸 안내가 닿음·다음 대화 때 전함(SPEC-032). 새 금액 확인이 필요하면 손님이 확인한 시각(SPEC-076). 빈 값이면 ''아직 못 전함''(SPEC-037)';
COMMENT ON COLUMN payment_requests.due_at IS '결제 기한(TERM-030): 전해진 시각에 운영규정의 결제 기한을 더한 때와 결제 기한 상한 가운데 이른 쪽. 전해지기 전에는 상한(REQ-218)';
COMMENT ON COLUMN payment_requests.due_cap_at IS '결제 기한 상한: 첫 결제·다시 낸 결제는 그 픽업 날짜의 주문 마감(이미 지났으면 픽업 일시), 차액 결제는 변경 마감(REQ-218, R18). 낼 때 정함. 확인 요청됨도 이때 기한 지남(REQ-223)';
COMMENT ON COLUMN payment_requests.claimed_at IS '손님이 입금했다고 알려 마지막 결제 확인을 요청한 시각(REQ-224). 확인 취소 뒤 새 요청이면 교체함(DEC-34). 기한 전이면 결제 기한 상한까지 자리를 지킴(R14, REQ-223)';
COMMENT ON COLUMN payment_requests.claim_card_id IS '손님이 누른 입금 알리기 카드';
COMMENT ON COLUMN payment_requests.claim_rejected_at IS '사장님이 현재 요청에 ''미입금''을 고른 시각. 나중의 결제 확인 취소 뒤 새 요청에서 비우고 닫힌 업무에 이전 거절 결과를 보존함(SPEC-033, DEC-34)';
COMMENT ON COLUMN payment_requests.depositor_name IS '입금자 이름(입금 대조, TERM-063). 손님이 결제 확인을 요청할 때 AI를 거치지 않는 입력으로 받고, 따로 넣지 않으면 주문자 이름(SPEC-033, REQ-176). AI로 보내지 않음(REQ-178). 주문이 끝나고 30일 뒤 지움(SPEC-065)';
COMMENT ON COLUMN payment_requests.mismatch_amount IS '다르게 들어온 금액(R15). 안내 금액의 10배까지(SPEC-035)';
COMMENT ON COLUMN payment_requests.mismatch_at IS '''금액 불일치''를 남긴 시각. 맞추는 중에는 결제 기한을 멈춤(REQ-161)';
COMMENT ON COLUMN payment_requests.arrived_amount IS '들어온 금액(받은 금액의 몫, REQ-165). 입금됨은 안내 금액, 맞추는 중은 다르게 들어온 금액(모자란 금액이 마저 들어오면 안내 금액, 더 들어온 채 대조 완료면 그대로), 결제로 확인하지 않은 들어온 입금은 사장님이 남긴 금액. 같은 결제 안내에 또 들어오면 더함(확인됨에 더 들어온 입금도, SPEC-071)';
COMMENT ON COLUMN payment_requests.arrived_at IS '들어온 금액을 마지막으로 남긴 시각. 결제 확인 취소(SPEC-070)면 지움';
COMMENT ON COLUMN payment_requests.paid_at IS '확인됨이 된 시각';
COMMENT ON COLUMN payment_requests.expired_at IS '기한 지남이 된 시각';
COMMENT ON COLUMN payment_requests.closed_at IS '닫힌 시각';
COMMENT ON COLUMN payment_requests.close_reason IS '새 결제 안내·주문 취소(맞춤 주문의 새 금액을 받지 않음 포함)·변경 요청이 닫힘(차액의 새 금액을 받지 않음·변경 닫기 포함)';
COMMENT ON COLUMN payments.id IS '확인된 결제 ID';
COMMENT ON COLUMN payments.shop_id IS '가게';
COMMENT ON COLUMN payments.order_id IS '주문';
COMMENT ON COLUMN payments.payment_request_id IS '확인한 결제 안내';
COMMENT ON COLUMN payments.amount IS '확인된 금액 = 안내 금액. 받은 금액은 결제 안내의 들어온 금액으로 셈(REQ-165). 선결제(TERM-014)는 가게 계좌로 감';
COMMENT ON COLUMN payments.resolution IS '입금됨·대조 완료(TERM-085, 모자란 금액이 입금됨)·대조 완료(더 들어온 금액은 환불로 돌려줌, SPEC-047)(R15)';
COMMENT ON COLUMN payments.confirmed_at IS '사장님이 확인한 시각';
COMMENT ON COLUMN payments.voided_at IS '사장님이 잘못 누른 결제 확인을 취소한 시각(SPEC-070). 취소한 결제는 받은 금액에 들지 않음';
COMMENT ON COLUMN payments.void_reason IS '결제 확인을 취소한 사유(REQ-169). 손님 안내에는 적지 않음';
COMMENT ON COLUMN refunds.id IS '환불 ID';
COMMENT ON COLUMN refunds.shop_id IS '가게';
COMMENT ON COLUMN refunds.order_id IS '주문. 재제작 주문의 취소·보상 환불은 원래 주문에 남김(트리거 refunds_remake, SPEC-060, 4절 A31)';
COMMENT ON COLUMN refunds.cause IS '손님 취소·가게 사정 취소·금액이 내려간 변경·보상·취소 뒤 들어온 입금·더 들어온 금액(안내 금액을 넘은 몫, 기한 뒤 차액, SPEC-071)';
COMMENT ON COLUMN refunds.change_request_id IS '금액이 내려간 변경';
COMMENT ON COLUMN refunds.issue_report_id IS '보상의 문제 신고';
COMMENT ON COLUMN refunds.payment_request_id IS '돌려줄 들어온 입금의 결제 안내(취소 뒤 들어온 입금·더 들어온 금액, SPEC-071). 결제 확인 요청 중이거나 맞추는 중에 취소한 주문의 취소 환불도 그 결제 안내의 들어온 금액을 셈했으면 가짐';
COMMENT ON COLUMN refunds.counted_arrived_amount IS '이 환불이 셈한 그 결제 안내의 들어온 금액(합). 비어 있으면 트리거 refunds_unconfirmed가 지금 값으로 채움. 같은 결제 안내에 다시 들어온 입금의 환불은 앞 환불보다 크게 셈하고 계산값은 새로 들어온 몫까지(4절 A29, 설계 재검토 남은 빈 곳)';
COMMENT ON COLUMN refunds.cancelled_order_id IS '취소 환불(손님 취소·가게 사정 취소)이면 취소한 주문: 그 주문이나 그 재제작 주문(트리거 refunds_cancelled). 취소한 주문마다 환불 하나(refunds_cancelled_uq, 4절 A33, 설계 재검토 M7)';
COMMENT ON COLUMN refunds.event_key IS '같은 환불을 두 번 정하지 않음(G2). 형식 refund:{대상 ID}:{사유}, 들어온 입금의 환불은 refund:{결제 안내 ID}:{사유}:{셈한 들어온 금액}. 대상은 취소한 주문·변경 요청·문제 신고·결제 안내이고 대상마다 하나(결제 안내는 셈한 들어온 금액마다 하나)는 UNIQUE로도 막음(4절 A33)';
COMMENT ON COLUMN refunds.decision IS '전액 환불·일부 환불·환불 없이 취소(REQ-085). 금액이 내려간 변경은 차액 돌려주기라 전액 환불이 없음(refunds_change_decision_chk, SPEC-047)';
COMMENT ON COLUMN refunds.amount IS '정한 환불 금액. 주문의 환불 합은 받은 금액(결제 안내의 들어온 금액 합)을 넘지 않음(REQ-165, 앱이 주문 행을 잠그고 셈). 보상이 아니면 계산값 이상(REQ-170). 상한은 들어온 금액의 상한과 같은 1억 원';
COMMENT ON COLUMN refunds.calculated_amount IS '가게 규칙의 계산값(SPEC-016, 4절 A30). 손님 취소는 바탕(받은 금액 - 이미 정한 환불 - 따로 정할 환불)에서 취소 수수료(TERM-016)를 먼저 빼고(바탕보다 크면 0) 비율을 곱해 원 미만 버림. 가게 사정 취소는 바탕 전액, 금액이 내려간 변경은 내려간 금액, 보상은 고른 금액. 취소 뒤 들어온 입금·더 들어온 금액은 그 결제 안내에서 결제로 확인하지 않은 몫(들어온 금액 - 취소하지 않은 확인된 결제)을 넘지 않음(트리거 refunds_unconfirmed, 4절 A29)';
COMMENT ON COLUMN refunds.calc_basis IS '근거: 운영규정 버전·조문·취소 시각·맞춤 재료 주문 시각·제작 시작 시각·받은 금액의 몫(확인된 결제와 결제로 확인하지 않은 들어온 금액, REQ-084, REQ-165)';
COMMENT ON COLUMN refunds.override_reason IS '계산값과 다른 금액을 고른 사유 1~200자(SPEC-047, REQ-084). 다르면 꼭(refunds_override_chk), 보상이 아니면 높을 때만 다를 수 있음(refunds_floor_chk). 보상은 고른 금액이 계산값이라 비움';
COMMENT ON COLUMN refunds.method IS '가게 계좌에서 반환·카드 결제 취소';
COMMENT ON COLUMN refunds.refund_bank_name IS '환불받을 손님 은행(SPEC-049). 주문이 끝나고 30일 뒤 지움(SPEC-065)';
COMMENT ON COLUMN refunds.refund_account_enc IS '환불받을 손님 계좌번호를 앱이 암호화한 값(5절 E20, REQ-191). 숫자와 ''-'' 형식은 06단계 API가 봄. 그 가게 사장님 화면의 이 환불과 사유를 적고 연 운영자에게만, AI·로그 0번(R19, REQ-193). 주문이 끝나고 30일 뒤 지움(SPEC-065)';
COMMENT ON COLUMN refunds.refund_account_last4 IS '환불받을 계좌번호 끝 4자리(운영자 화면의 가린 값, SPEC-073). 주문이 끝나고 30일 뒤 지움(SPEC-065)';
COMMENT ON COLUMN refunds.refund_holder_name IS '환불받을 계좌의 예금주. 주문이 끝나고 30일 뒤 지움(SPEC-065)';
COMMENT ON COLUMN refunds.refund_account_received_at IS '손님이 환불 계좌를 말한 메시지의 수신 시각. 같은 시각 또는 이전 메시지는 계좌를 덮어쓰지 않음(SPEC-049).';
COMMENT ON COLUMN refunds.decided_at IS '정한 시각';
COMMENT ON COLUMN refunds.sent_at IS '사장님이 ''보냄''을 표시한 시각(REQ-172). 우리는 돈을 옮기지 않음(REQ-079). 그 전까지 환불 보내기 할 일이 남음(REQ-173)';
COMMENT ON COLUMN slot_holds.id IS '자리 ID';
COMMENT ON COLUMN slot_holds.shop_id IS '가게';
COMMENT ON COLUMN slot_holds.day IS '자리의 날짜(가게 시간대)';
COMMENT ON COLUMN slot_holds.order_id IS '자리를 가진 주문';
COMMENT ON COLUMN slot_holds.payment_request_id IS '잡힘이면 그 결제 안내. 그 결제 기한까지 잡고, 확인 요청됨이면 결제 기한 상한까지(R13, REQ-223). 금액이 오르는 날짜 변경의 새 날 자리는 차액 결제 안내(REQ-234)';
COMMENT ON COLUMN slot_holds.hold_key IS '같은 주문의 같은 가예약은 한 번(SPEC-015). 형식 hold:{주문 ID}:{결제 안내 ID}, 날짜 변경은 hold:{주문 ID}:{변경 요청 ID}, 재제작은 hold:{주문 ID}:remake(4절 A33)';
COMMENT ON COLUMN slot_holds.status IS '가예약됨·확정됨·해제됨·종료됨(1-4). 한 주문에 잡힌 자리와 확정된 자리는 각각 하나까지이고, 둘이 함께 있는 것은 차액을 기다리는 날짜 변경뿐(트리거 slot_holds_pair, REQ-234)';
COMMENT ON COLUMN slot_holds.overbooked IS '마감 후 추가 수락: 다 찬 날이나 휴무일에 사장님이 확인하고 받은 자리(R10, REQ-221, REQ-226). 그날은 다른 손님에게 계속 마감(REQ-045)';
COMMENT ON COLUMN slot_holds.fixed_at IS '확정 자리가 된 시각(결제 확인됨, 날짜 변경의 새 날(차액을 기다린 새 날 자리는 변경 반영 때), 재제작)';
COMMENT ON COLUMN slot_holds.released_at IS '풀린 시각';
COMMENT ON COLUMN slot_holds.release_reason IS '결제 기한 지남·주문 취소·날짜 변경의 옛 날·변경 요청이 반영되지 않고 닫혀 차액을 기다린 새 날을 풂(REQ-234)';
COMMENT ON COLUMN slot_holds.done_at IS '픽업 일시가 지나 종료된 시각';
COMMENT ON COLUMN slot_holds.created_at IS '잡은 시각';
COMMENT ON COLUMN productions.id IS '제작 ID';
COMMENT ON COLUMN productions.shop_id IS '가게';
COMMENT ON COLUMN productions.order_id IS '확정된 주문(재제작 주문 포함)';
COMMENT ON COLUMN productions.needs_custom_material IS '맞춤 재료(TERM-022)가 필요한지. 제작 목록에 보임';
COMMENT ON COLUMN productions.custom_material_ordered_at IS '맞춤 재료 주문 시각(환불 근거, REQ-089)';
COMMENT ON COLUMN productions.production_started_at IS '제작 시작 시각(환불 근거, REQ-090)';
COMMENT ON COLUMN productions.completed_at IS '완성 표시 시각';
COMMENT ON COLUMN productions.changed_after_start IS '재료 주문·제작 시작 뒤 변경이 반영됨. 제작 목록의 ''변경됨''(SPEC-045)';
COMMENT ON COLUMN productions.handed_over_at IS '인도 시각(REQ-091). 있으면 주문은 받음(4절 A27)';
COMMENT ON COLUMN productions.handover_kind IS '픽업 완료됨·퀵(TERM-024)으로 보냄';
COMMENT ON COLUMN productions.no_pickup_at IS '미수령(TERM-025) 표시 시각. 인도 시각 없이 있으면 주문은 미수령(4절 A27)';
COMMENT ON COLUMN productions.discarded_at IS '미수령 케이크 폐기 시각(REQ-094)';
COMMENT ON COLUMN productions.created_at IS '제작 목록에 오른 시각(주문 확정)';
COMMENT ON COLUMN production_undos.id IS '되돌림 ID';
COMMENT ON COLUMN production_undos.shop_id IS '가게';
COMMENT ON COLUMN production_undos.production_id IS '되돌릴 때의 제작 ID. 결제 확인 취소로 제작 행이 지워져도 보존';
COMMENT ON COLUMN production_undos.mark IS '되돌린 표시';
COMMENT ON COLUMN production_undos.marked_at IS '되돌린 원래 시각';
COMMENT ON COLUMN production_undos.undone_at IS '되돌린 시각';
COMMENT ON COLUMN production_undos.order_id IS '같은 가게의 주문';
COMMENT ON COLUMN completion_photos.id IS '완성 사진 ID';
COMMENT ON COLUMN completion_photos.shop_id IS '가게';
COMMENT ON COLUMN completion_photos.production_id IS '제작';
COMMENT ON COLUMN completion_photos.position IS '순서(5장까지, SPEC-053)';
COMMENT ON COLUMN completion_photos.storage_key IS '저장 위치';
COMMENT ON COLUMN completion_photos.content_type IS '사진 종류';
COMMENT ON COLUMN completion_photos.byte_size IS '크기(20MB까지)';
COMMENT ON COLUMN completion_photos.created_at IS '올린 시각';
COMMENT ON COLUMN completion_photos.upload_digest IS '같은 임시 완성 사진을 두 명령에서 쓰지 않게 하는 SHA-256';
COMMENT ON COLUMN reviews.id IS '후기 버전 ID';
COMMENT ON COLUMN reviews.shop_id IS '가게';
COMMENT ON COLUMN reviews.order_id IS '받은 주문(REQ-095)';
COMMENT ON COLUMN reviews.version IS '고치면 새 버전(SPEC-062)';
COMMENT ON COLUMN reviews.body IS '후기 글';
COMMENT ON COLUMN reviews.created_at IS '남긴 시각';
COMMENT ON COLUMN reviews.superseded_at IS '새 버전이 생긴 시각';
COMMENT ON COLUMN review_photos.id IS '후기 사진 ID';
COMMENT ON COLUMN review_photos.shop_id IS '가게';
COMMENT ON COLUMN review_photos.review_id IS '후기 버전';
COMMENT ON COLUMN review_photos.position IS '순서(5장까지)';
COMMENT ON COLUMN review_photos.storage_key IS '저장 위치';
COMMENT ON COLUMN review_photos.content_type IS '사진 종류';
COMMENT ON COLUMN review_photos.byte_size IS '크기(20MB까지)';
COMMENT ON COLUMN review_photos.created_at IS '올린 시각';
COMMENT ON COLUMN photo_consents.id IS '게시 동의 ID';
COMMENT ON COLUMN photo_consents.shop_id IS '가게';
COMMENT ON COLUMN photo_consents.order_id IS '주문';
COMMENT ON COLUMN photo_consents.scope IS '완성 사진 한 장의 동의(완성 사진 안내의 버튼, SPEC-053)·후기 사진 한 장의 동의(SPEC-062)';
COMMENT ON COLUMN photo_consents.completion_photo_id IS '완성 사진의 동의면 그 사진. 안내 하나의 답을 그 안내에 붙인 사진마다 남김(REQ-207)';
COMMENT ON COLUMN photo_consents.review_photo_id IS '후기 사진의 동의면 그 사진(REQ-208)';
COMMENT ON COLUMN photo_consents.consented IS '동의 여부. 기본 ''동의 안 함''(REQ-207, REQ-208)';
COMMENT ON COLUMN photo_consents.decided_at IS '답한 시각';
COMMENT ON COLUMN photo_consents.withdrawn_at IS '손님이 동의를 철회한 시각. 그 사진을 포트폴리오에서 먼저 내린 뒤 씀(REQ-098, SPEC-063)';
COMMENT ON COLUMN photo_consents.publishable IS '포트폴리오에 올릴 수 있음: 동의했고 철회하지 않은 것과 늘 같음. 올라 있는 항목이 이 값을 참조해 올린 채로는 철회를 쓰지 못함(REQ-209, 4절 A26). 잠정, 5-2 질문 6';
COMMENT ON COLUMN portfolio_items.id IS '포트폴리오 항목 ID';
COMMENT ON COLUMN portfolio_items.shop_id IS '가게';
COMMENT ON COLUMN portfolio_items.photo_consent_id IS '근거가 되는 게시 동의. 그 사진의 동의이고 동의함·철회 안 함이어야 올림(REQ-209)';
COMMENT ON COLUMN portfolio_items.review_photo_id IS '올린 후기 사진';
COMMENT ON COLUMN portfolio_items.completion_photo_id IS '올린 완성 사진(완성 사진 안내에서 받은 동의, REQ-207)';
COMMENT ON COLUMN portfolio_items.published_at IS '올린 시각';
COMMENT ON COLUMN portfolio_items.unpublished_at IS '내린 시각. 예약 링크 페이지에서 5분 안에 사라짐(SPEC-063)';
COMMENT ON COLUMN portfolio_items.unpublish_reason IS '동의 철회·사장님이 내림';
COMMENT ON COLUMN portfolio_items.consent_live IS '올라 있는 동안 참, 내리면 비움. 근거 동의의 게시 가능을 참조해 동의하고 철회하지 않은 사진만 올라 있게 함(REQ-209, 5절 E22)';
COMMENT ON COLUMN owner_tasks.id IS '할 일 ID';
COMMENT ON COLUMN owner_tasks.shop_id IS '가게';
COMMENT ON COLUMN owner_tasks.kind IS '에스컬레이션 건·맞춤 주문·변경 요청·문제 신고·결제 확인 요청·맞추는 중·결제 기한 지남·환불 결정·취소 뒤 들어온 입금·장부 다시 연결·영업 신고 보류·영업 캘린더 기준을 넘는 날·환불 보내기(REQ-173)·들어온 입금 대조(REQ-167)';
COMMENT ON COLUMN owner_tasks.event_key IS '할 일을 만든 이벤트 키. 할 일마다 한 번(G2). 형식 task:{만든 이벤트}:{대상 ID}(4절 A33)';
COMMENT ON COLUMN owner_tasks.order_id IS '관련 주문';
COMMENT ON COLUMN owner_tasks.handoff_id IS '에스컬레이션 건';
COMMENT ON COLUMN owner_tasks.change_request_id IS '변경 요청';
COMMENT ON COLUMN owner_tasks.issue_report_id IS '문제 신고';
COMMENT ON COLUMN owner_tasks.payment_request_id IS '결제 안내';
COMMENT ON COLUMN owner_tasks.refund_id IS '보낼 환불(환불 보내기, REQ-173)';
COMMENT ON COLUMN owner_tasks.wait_status IS '사장님 답 기다림(1-7): 기다림·지연(지연 안내와 다시 알림 뒤 할 일 목록에 남음)·답함·답 없어 닫힘. 에스컬레이션 건·맞춤 주문·변경 요청·문제 신고·결제 확인 요청·맞추는 중·환불 결정만(REQ-215)';
COMMENT ON COLUMN owner_tasks.wait_due_at IS '지연 안내를 보낼 시각: 기다리는 시간을 답하는 시간 안에서만 셈(REQ-259). 답 없어 닫는 때(1-7)와 다름';
COMMENT ON COLUMN owner_tasks.late_notice_at IS '손님에게 지연 안내(TERM-036)를 낸 시각(한 번, REQ-116, REQ-156, REQ-215)';
COMMENT ON COLUMN owner_tasks.realerted_at IS '사장님께 다시 알린 시각(한 번): 지연 뒤(REQ-117, REQ-215), 환불 보내기는 환불을 정하고 24시간 뒤(REQ-173)';
COMMENT ON COLUMN owner_tasks.detail IS '할 일 자료(보류 이유, 기준을 넘는 날과 주문 수 등). 내부 키 closedDaySourceIds·closedDayAvailability는 화면과 API에서 제외하고 허용한 필드만 고름. 손님 연락처·계좌·알레르기 없음. 주문이 끝나고 30일 뒤 비움(SPEC-065)';
COMMENT ON COLUMN owner_tasks.opened_at IS '생긴 시각';
COMMENT ON COLUMN owner_tasks.closed_at IS '사장님이 처리해 닫히거나 답 없어 닫힌 시각(SPEC-067, 1-7)';
COMMENT ON COLUMN owner_alerts.id IS '사장님 알림 ID';
COMMENT ON COLUMN owner_alerts.shop_id IS '가게';
COMMENT ON COLUMN owner_alerts.owner_task_id IS '알린 할 일. 상담을 지울 때 그 상담의 에스컬레이션 할 일은 지우고 이 연결만 비움(SPEC-065, 설계 재검토 H3)';
COMMENT ON COLUMN owner_alerts.kind IS '새 할 일·지연 뒤 다시 알림·새 질문 덧붙음·먹고 아프다는 신고·장부 적기 실패·영업 신고 보류·주문 취소됨(SPEC-050)·변경 반영 안 됨(SPEC-044)·결제 받을 계좌 바뀜(할 일 없이 알림만, 계좌번호 없음, SPEC-067, REQ-198)·사업자 정보 변경 반영됨·보류됨(할 일 없이 알림만, SPEC-078, REQ-245)·손님 안내 먼저 보내기 설정 오류(SPEC-066, REQ-181)';
COMMENT ON COLUMN owner_alerts.event_key IS '알림마다 한 번(SPEC-067). 형식 alert:{알린 일}:{할 일 ID나 대상 ID}, 하루 한 번까지인 다시 알림은 뒤에 :{가게 날짜}(4절 A33)';
COMMENT ON COLUMN owner_alerts.status IS '보낼 것·발송 결과 확인 중·보냄(닿음 확인)·우리 채널 친구가 아님·실패(할 일 목록에만)·다른 알림에 묶임';
COMMENT ON COLUMN owner_alerts.batched_into_id IS '1분 안 같은 종류는 하나로 묶어 보냄(SPEC-067)';
COMMENT ON COLUMN owner_alerts.attempts IS '보낸 횟수(처음과 1분·5분·30분 뒤, G4)';
COMMENT ON COLUMN owner_alerts.next_attempt_at IS '다음에 보낼 시각';
COMMENT ON COLUMN owner_alerts.sent_at IS '보낸 시각';
COMMENT ON COLUMN owner_alerts.kakao_task_id IS '카카오가 받은 Event API 요청의 taskId. 발송 결과 조회에 씀(SPEC-067, REQ-182)';
COMMENT ON COLUMN owner_alerts.requested_at IS '카카오가 Event API 요청을 받은 시각';
COMMENT ON COLUMN owner_alerts.delivery_checked_at IS '발송 결과를 마지막으로 조회한 시각(1분·5분·30분 뒤)';
COMMENT ON COLUMN owner_alerts.fail_code IS '카카오가 받지 않거나 전하지 못한 사유. unknown은 30분 뒤에도 결과를 모름(SPEC-067)';
COMMENT ON COLUMN owner_alerts.created_at IS '만든 시각';
COMMENT ON COLUMN notifications.timeline_seq IS '같은 시각의 메시지·손님 안내를 함께 정렬하는 삽입 순번(API-043, DEC-14)';
COMMENT ON COLUMN notifications.delivery_txid IS '전달 성공 시각을 정한 최상위 트랜잭션 ID. 성공 전에는 마지막 상태 변경 ID이며 API-043 첫 조회 가시성에 쓴다';
COMMENT ON COLUMN notifications.id IS '알림 ID';
COMMENT ON COLUMN notifications.shop_id IS '가게';
COMMENT ON COLUMN notifications.customer_id IS '받을 손님';
COMMENT ON COLUMN notifications.consultation_id IS '그 손님의 상담. 상담이 문의 끊김이어도 이 안내는 보내고, 못 보내면 다음 대화 때(새 상담이면 고지 뒤) 먼저 전함(REQ-122, REQ-212)';
COMMENT ON COLUMN notifications.order_id IS '관련 주문';
COMMENT ON COLUMN notifications.kind IS '사장님 답·지연 안내(TERM-036)·채널 추가 권함·맞춤 거절·결제 안내·금액 불일치·확정 안내·취소·변경 결과(반영·거절)·변경 안 됨·환불·보상·전날 안내·완성 사진·후기 부탁·환불 보냄(REQ-172)·결제 확인 정정(REQ-169)·답 없어 닫힘(맞춤 주문 요청·변경 요청·에스컬레이션 건, REQ-213, REQ-214, REQ-216)';
COMMENT ON COLUMN notifications.event_key IS '같은 주문의 같은 이벤트는 한 번(REQ-154). 형식 notice:{대상 ID}:{안내 종류}(4절 A33)';
COMMENT ON COLUMN notifications.template_key IS '서버의 정해진 템플릿. AI가 쓰지 않고 광고를 넣지 않음(REQ-111)';
COMMENT ON COLUMN notifications.body IS '보낼 글. 다른 손님 정보·내부 ID 없음(G6). 결제 안내의 가게 계좌번호는 넣지 않고 자리만 두어 안내를 보일 때 채움(SPEC-032, REQ-191). 주문이 끝나고 30일 뒤나 상담을 지울 때 행째 지움(SPEC-065)';
COMMENT ON COLUMN notifications.status IS '보낼 것·다시 보낼 것·발송 결과 확인 중·보냄(닿음 확인)·못 보냄(다음 대화 때 먼저)·다음 대화 때 전함·무의미해져 안 보냄';
COMMENT ON COLUMN notifications.scheduled_for IS '정해진 시각 안내(전날·후기)의 보낼 시각. 가게 시간 08:00~20:50 안(REQ-123)';
COMMENT ON COLUMN notifications.attempts IS '보낸 횟수(처음과 1분·5분·30분 뒤, G4)';
COMMENT ON COLUMN notifications.next_attempt_at IS '다음에 보낼 시각';
COMMENT ON COLUMN notifications.sent_at IS '보낸(전한) 시각';
COMMENT ON COLUMN notifications.kakao_task_id IS '카카오가 받은 Event API 요청의 taskId. 발송 결과 조회에 씀(SPEC-066, REQ-182)';
COMMENT ON COLUMN notifications.requested_at IS '카카오가 Event API 요청을 받은 시각';
COMMENT ON COLUMN notifications.delivery_checked_at IS '발송 결과를 마지막으로 조회한 시각(1분·5분·30분 뒤)';
COMMENT ON COLUMN notifications.fail_code IS '카카오가 받지 않거나 전하지 못한 사유. unknown은 30분 뒤에도 결과를 모름(SPEC-066)';
COMMENT ON COLUMN notifications.created_at IS '만든 시각';
COMMENT ON COLUMN notifications.reply_claim_id IS '콜백으로 전송 중인 안내의 임시 선점 표지. 업무 ID가 아니며 전달/해제 때 비움';
COMMENT ON COLUMN notifications.reply_claim_until IS '콜백 선점 기한. 이 동안 전날 안내 본문 갱신과 다른 전달은 기다림';
COMMENT ON COLUMN notifications.completion_photo_ids IS '완성 사진 안내를 만들 때 첨부한 사진 ID와 순서';
COMMENT ON COLUMN ledger_links.id IS '장부 연결 ID';
COMMENT ON COLUMN ledger_links.shop_id IS '가게';
COMMENT ON COLUMN ledger_links.provider IS '장부 종류(첫 버전은 구글 시트)';
COMMENT ON COLUMN ledger_links.spreadsheet_id IS '고른 시트 파일';
COMMENT ON COLUMN ledger_links.sheet_name IS '고른 시트 탭';
COMMENT ON COLUMN ledger_links.connected_sheet_id IS '연결할 때 확인한 구글 탭 ID. 같은 파일의 다른 탭은 되돌리기를 재개하지 않음';
COMMENT ON COLUMN ledger_links.our_columns IS '우리가 쓰는 열의 헤더와 자리. 같은 이름의 사장님 열이 있으면 오른쪽 빈 열(SPEC-009)';
COMMENT ON COLUMN ledger_links.credential_ref IS '구글 OAuth 토큰이 있는 시크릿 저장소의 이름. 토큰 자체는 두지 않음(REQ-135)';
COMMENT ON COLUMN ledger_links.status IS '연결됨·권한 해제됨·사장님이 끊음';
COMMENT ON COLUMN ledger_links.failure_alerted_at IS '24시간 실패·권한 해제됨을 사장님께 알린 시각(한 번, REQ-159)';
COMMENT ON COLUMN ledger_links.linked_at IS '연결한 시각';
COMMENT ON COLUMN ledger_links.unlinked_at IS '끊은 시각';
COMMENT ON COLUMN ledger_links.write_lease_id IS '장부 파일을 선점한 쓰기';
COMMENT ON COLUMN ledger_links.write_lease_until IS '파일 선점 만료 시각';
COMMENT ON COLUMN ledger_rows.id IS '장부 행 ID';
COMMENT ON COLUMN ledger_rows.shop_id IS '가게';
COMMENT ON COLUMN ledger_rows.order_id IS '주문. 재제작 주문의 행은 두지 않고 그 이벤트를 원래 주문 행에 적음(트리거 ledger_rows_remake, R21, SPEC-064)';
COMMENT ON COLUMN ledger_rows.confirmed_target_key IS '사장님이 확인한 장부 대상의 서명';
COMMENT ON COLUMN ledger_rows.sheet_key_version IS '장부 서명의 HMAC 키 버전';
COMMENT ON COLUMN ledger_rows.sheet_hash IS '마지막 장부 행의 앱 서명';
COMMENT ON COLUMN ledger_rows.sheet_hashes IS '대상과 기록 ID별 장부 행의 앱 서명';
COMMENT ON COLUMN ledger_rows.first_written_at IS '처음 적은 시각';
COMMENT ON COLUMN ledger_rows.last_written_at IS '마지막으로 고친 시각';
COMMENT ON COLUMN ledger_writes.id IS '장부 쓰기 ID';
COMMENT ON COLUMN ledger_writes.shop_id IS '가게';
COMMENT ON COLUMN ledger_writes.ledger_row_id IS '장부 행';
COMMENT ON COLUMN ledger_writes.event_key IS '이벤트마다 한 번(REQ-132). 형식 ledger:{대상 ID}:{이벤트 종류}, 재제작은 ledger:{대상 ID}:remake:{재제작 주문의 일}. 대상은 그 일을 만든 기록(주문 확정은 주문을 확정한 결제, 변경은 변경 요청, 환불은 환불, 4절 A33)';
COMMENT ON COLUMN ledger_writes.event_kind IS '확정·변경·취소·환불·인도·미수령·재제작(원래 주문 행에 재제작 주문의 만듦·변경·인도·미수령·취소, SPEC-060)·환불 보냄(REQ-172)·결제 확인 취소(REQ-169)';
COMMENT ON COLUMN ledger_writes.status IS '기다림·다시 적기·적힘·사장님께 알림·연결 끊김(1-8)';
COMMENT ON COLUMN ledger_writes.attempts IS '적기를 해 본 횟수';
COMMENT ON COLUMN ledger_writes.next_attempt_at IS '다음 시도(1분·5분·30분·2시간·6시간, 그 뒤 하루 한 번)';
COMMENT ON COLUMN ledger_writes.first_failed_at IS '처음 실패한 시각(24시간 실패 셈, R3)';
COMMENT ON COLUMN ledger_writes.last_error_kind IS '마지막 실패 종류(내용·시크릿 없음)';
COMMENT ON COLUMN ledger_writes.written_at IS '적힌 시각. 적을 때는 그 주문의 지금 값으로(옛 값이 새 값을 덮지 않음)';
COMMENT ON COLUMN ledger_writes.created_at IS '남긴 시각';
COMMENT ON COLUMN ledger_writes.write_uncertain IS '외부 쓰기 결과 불확실 여부';
COMMENT ON COLUMN ledger_writes.resume_needs_audit IS '재개 뒤 중복 확인 필요';
COMMENT ON COLUMN ledger_writes.write_in_flight IS '결과 기록 전 외부 쓰기 시도';
COMMENT ON COLUMN ledger_writes.audit_due_at IS '중복 정리 다음 확인 시각';
COMMENT ON COLUMN ledger_writes.audit_deadline IS '중복 정리 확인 기한';
COMMENT ON COLUMN ledger_writes.audit_checks IS '중복 정리 확인 횟수';
COMMENT ON COLUMN ledger_writes.checkpoint_hashes IS '쓰기 전 장부 행의 HMAC 비교 기준';
COMMENT ON COLUMN ledger_writes.audit_repair_link_id IS '사후 확인에서 재기록할 원래 연결';
COMMENT ON COLUMN ai_calls.id IS 'AI 호출 ID';
COMMENT ON COLUMN ai_calls.shop_id IS '가게';
COMMENT ON COLUMN ai_calls.consultation_id IS '대화 ID. 상담마다 비용 합(REQ-150)';
COMMENT ON COLUMN ai_calls.trace_id IS '요청 추적 ID: 손님 메시지 한 차례의 그래프 실행(AI-1)';
COMMENT ON COLUMN ai_calls.attempt IS '차례 안 호출 순번(1부터, 위 끝 없음). 차례마다 호출 상한(8번)은 AI-1이 호출 전에 막음';
COMMENT ON COLUMN ai_calls.call_kind IS '다시 한 종류: 처음·도구 뒤 이어 하기·다시 하기(시간 초과·429·5xx)·다시 쓰기(서버 확인을 지나지 못한 답·빈 답). 처음은 순번 1에만';
COMMENT ON COLUMN ai_calls.provider IS '모델 회사(고르는 날 정함, AI-1)';
COMMENT ON COLUMN ai_calls.model IS '모델';
COMMENT ON COLUMN ai_calls.prompt_version IS '프롬프트 버전';
COMMENT ON COLUMN ai_calls.reasoning IS '추론 설정(effort·thinking 등)';
COMMENT ON COLUMN ai_calls.sent_at IS '보낸 시각';
COMMENT ON COLUMN ai_calls.first_token_ms IS '보낸 뒤 첫 토큰까지(밀리초)';
COMMENT ON COLUMN ai_calls.total_ms IS '끝까지(밀리초)';
COMMENT ON COLUMN ai_calls.input_tokens IS '입력 토큰';
COMMENT ON COLUMN ai_calls.output_tokens IS '출력 토큰';
COMMENT ON COLUMN ai_calls.cache_read_tokens IS '캐시에서 읽은 토큰';
COMMENT ON COLUMN ai_calls.cache_write_tokens IS '캐시에 쓴 토큰';
COMMENT ON COLUMN ai_calls.cost_usd IS '비용(달러, 모델 회사 요금표)';
COMMENT ON COLUMN ai_calls.cost_krw IS '비용(원). 가게 하루 AI 비용 한도의 셈(REQ-163)';
COMMENT ON COLUMN ai_calls.cost_basis IS '요금표 버전과 환율 기준';
COMMENT ON COLUMN ai_calls.result IS '결과: 성공·실패·시간 초과·한도(가게 하루 한도나 모델 사용 한도)';
COMMENT ON COLUMN ai_calls.stop_reason IS '모델 회사가 준 멈춘 사유';
COMMENT ON COLUMN ai_calls.error_kind IS '실패 종류(내용 없이)';
COMMENT ON COLUMN ai_calls.fallback_reason IS '정해진 문장이나 에스컬레이션을 쓴 이유(AI-1의 서버 확인·실패·차례마다 호출 상한)';
COMMENT ON COLUMN ai_calls.created_at IS '남긴 시각';
COMMENT ON COLUMN ai_tool_calls.id IS '도구 호출 ID';
COMMENT ON COLUMN ai_tool_calls.shop_id IS '가게';
COMMENT ON COLUMN ai_tool_calls.ai_call_id IS '도구를 호출한 AI 호출';
COMMENT ON COLUMN ai_tool_calls.consultation_id IS '대화 ID';
COMMENT ON COLUMN ai_tool_calls.tool_name IS '읽기 도구만: 견적 계산·날짜 판정·조문 읽기·내 주문 읽기(AI-1)';
COMMENT ON COLUMN ai_tool_calls.target_id IS '대상 ID(초안·조문·주문)';
COMMENT ON COLUMN ai_tool_calls.args_masked IS '개인정보를 마스킹한 인자';
COMMENT ON COLUMN ai_tool_calls.result IS '됨·오류·거절(다른 사용자·다른 가게)';
COMMENT ON COLUMN ai_tool_calls.duration_ms IS '걸린 시간(밀리초)';
COMMENT ON COLUMN ai_tool_calls.called_at IS '호출한 시각';
COMMENT ON COLUMN request_keys.actor_kind IS '누른 쪽: 사장님·운영자';
COMMENT ON COLUMN request_keys.actor_id IS '그 사람의 ID(owners.id나 operators.id)';
COMMENT ON COLUMN request_keys.request_key IS '화면이 만든 요청 키(G2)';
COMMENT ON COLUMN request_keys.command IS '명령 이름';
COMMENT ON COLUMN request_keys.request_hash IS '요청 지문: 명령·경로의 ID·본문을 정한 차례로 이어 시크릿 저장소의 키로 만든 HMAC-SHA256(16진수 64자). 같은 키에 지문이 다르면 422 idempotency_key_reused(06 DEC-04). 본문의 값은 지문으로만 남음';
COMMENT ON COLUMN request_keys.state IS '처리 중·끝남. 처리 중에 같은 키가 오면 409 request_in_progress(06 DEC-04)';
COMMENT ON COLUMN request_keys.processing_expires_at IS '처리 중의 기한(받은 시각 + 60초). 끝나지 않고 지나면(서버가 멈춤) 같은 키·같은 지문의 다음 요청이 이 행을 이어받아 처음부터 처리함(5절 E27)';
COMMENT ON COLUMN request_keys.response_status IS '끝남: 처음 결과의 HTTP 상태 코드. 같은 키가 다시 오면 같은 코드로 돌려줌. 입력 검사 실패(422)·서버 오류(5xx)는 남기지 않고 처리 중 행을 지워 다시 보낼 수 있게 함(06 DEC-04)';
COMMENT ON COLUMN request_keys.response_code IS '끝남: 처음 결과의 종류(G7의 결과나 오류 코드)';
COMMENT ON COLUMN request_keys.response_ref IS '처음 결과가 가리킨 기록의 ID(예: 결제 안내·주문). 같은 키가 다시 오면 그 기록의 지금 상태를 다시 읽어 본문을 만듦(06 DEC-04). ID만 두고 개인정보·시크릿은 두지 않음';
COMMENT ON COLUMN request_keys.created_at IS '처음 받은 시각. 24시간이 지나면 지우기(SPEC-065)가 지움(06 DEC-04)';
COMMENT ON COLUMN request_keys.done_at IS '끝난 시각';
COMMENT ON COLUMN ops_events.id IS '운영 기록 ID';
COMMENT ON COLUMN ops_events.shop_id IS '가게. 가게와 무관하면 빈 값';
COMMENT ON COLUMN ops_events.kind IS '지난 기록 지우기·다 찬 날이라 남기지 않은 주문 요청(R11)·5분에 5번 AI 실패(운영자 알림)·손님 메시지 한도·이미 다른 가게에 묶인 채널(운영자 알림, SPEC-008)·처리방침 국외 이전 항목 빔(운영자 알림, SPEC-010)';
COMMENT ON COLUMN ops_events.count IS '건수';
COMMENT ON COLUMN ops_events.detail IS '종류별 건수 같은 숫자만(내용·개인정보·시크릿 없음)';
COMMENT ON COLUMN ops_events.created_at IS '남긴 시각';
COMMENT ON COLUMN kept_records.id IS '보관 기록 ID';
COMMENT ON COLUMN kept_records.shop_id IS '가게';
COMMENT ON COLUMN kept_records.order_id IS '보관 기록이 된 주문. 주문 내용 버전·결제·환불·문제 신고 행은 그 주문에 그대로 남음';
COMMENT ON COLUMN kept_records.customer_name IS '주문자 이름: 계약 기록에서 손님을 알아볼 정보로 주문 내용에서 옮겨 둠(REQ-185). 주문자 정보가 없는 재제작 주문은 빈 값(원래 주문의 보관 기록에 있음)';
COMMENT ON COLUMN kept_records.finished_at IS '주문이 끝난 시각(보관 기간의 셈)';
COMMENT ON COLUMN kept_records.contract_keep_until IS '계약·결제 기록을 둘 때까지: 끝난 날부터 5년(REQ-187, 잠정). 지나면 이 행을 지움(REQ-188)';
COMMENT ON COLUMN kept_records.issue_keep_until IS '문제 신고 기록을 둘 때까지: 끝난 날부터 3년(REQ-187, 잠정). 그 주문에 신고가 없으면 빈 값';
COMMENT ON COLUMN kept_records.issue_purged_at IS '문제 신고의 설명·사진을 지운 시각(REQ-188)';
COMMENT ON COLUMN kept_records.created_at IS '보관 기록으로 나눈 시각(끝나고 30일 뒤)';
COMMENT ON COLUMN access_logs.id IS '접속기록 ID';
COMMENT ON COLUMN access_logs.shop_id IS '어느 가게의 손님 기록인지';
COMMENT ON COLUMN access_logs.actor_kind IS '접속한 사람: 사장님·운영자. 손님(정보주체)·카카오 스킬·서버 작업은 남기지 않음(SPEC-074)';
COMMENT ON COLUMN access_logs.owner_id IS '접속한 사장님';
COMMENT ON COLUMN access_logs.operator_id IS '접속한 운영자';
COMMENT ON COLUMN access_logs.action IS '수행업무: 읽음·바꿈·원래 값 열기·보관 기록 열기(SPEC-073, SPEC-074)';
COMMENT ON COLUMN access_logs.api_id IS '부른 06단계 API 번호';
COMMENT ON COLUMN access_logs.request_path IS '요청 경로. ID만 담기고 쿼리 문자열은 넣지 않음(SPEC-074)';
COMMENT ON COLUMN access_logs.subject_ids IS '처리한 정보주체: 손님 ID 목록(값 없이 ID만). 손님 행은 지우지 않아 2년 동안 가리킬 수 있음';
COMMENT ON COLUMN access_logs.target_kind IS '연 대상: 대화 속 원래 값·주문자 이름과 연락처·환불 계좌·보관 기록·상담의 대화 글(SPEC-073, REQ-227)';
COMMENT ON COLUMN access_logs.target_id IS '연 대상의 ID(상담의 대화 글은 상담 ID). 대상 행이 지워져도 이 기록은 2년 남으므로 외래 키를 두지 않음';
COMMENT ON COLUMN access_logs.reason IS '운영자가 적은 사유(원래 값·보관 기록 열기, REQ-195)';
COMMENT ON COLUMN access_logs.client_ip IS '접속지: 요청한 IP';
COMMENT ON COLUMN access_logs.accessed_at IS '접속 일시. 2년이 지나면 지우기가 지움(SPEC-065, REQ-196)';
COMMENT ON COLUMN file_deletions.id IS '지울 파일 ID';
COMMENT ON COLUMN file_deletions.shop_id IS '어느 가게의 사진 파일인지';
COMMENT ON COLUMN file_deletions.storage_key IS '저장소에서 지울 사진 파일의 저장 위치. 지운 참고 사진·신고 사진 또는 바꾼 옛 영업 신고증 사진. 사진의 내용·손님 정보는 두지 않음';
COMMENT ON COLUMN file_deletions.source IS '지운 참고·신고 사진, 옛 신고증, 중단된 후기 사진 또는 초기화한 시연 완성 사진';
COMMENT ON COLUMN file_deletions.queued_at IS '사진 행을 지우거나 신고증 사진을 바꾼 트랜잭션의 시각. 그 트랜잭션에서 이 행을 넣음(5절 E24)';
COMMENT ON COLUMN file_deletions.attempts IS '저장소에서 지우려다 실패한 횟수. 지우면 이 행을 지움';
COMMENT ON COLUMN file_deletions.last_tried_at IS '마지막으로 지우려다 실패한 시각. 다음 날 지우기가 다시 지움';
COMMENT ON COLUMN handoff_questions.id IS '덧붙은 질문 ID';
COMMENT ON COLUMN handoff_questions.shop_id IS '가게';
COMMENT ON COLUMN handoff_questions.handoff_id IS '덧붙은 열린 에스컬레이션 건(마감된 날 질문 건은 아님)';
COMMENT ON COLUMN handoff_questions.message_id IS '덧붙은 손님 말: 그 건과 같은 상담의 메시지(앱이 지킴, 4절 A34). 같은 메시지는 한 번만';
COMMENT ON COLUMN handoff_questions.reason IS '덧붙은 사유(에스컬레이션 건의 사유와 같은 값). 마감된 날 질문은 덧붙이지 않고 날짜마다 따로 건을 둠(SPEC-014)';
COMMENT ON COLUMN handoff_questions.order_id IS '관련 주문(있으면)';
COMMENT ON COLUMN handoff_questions.created_at IS '덧붙은 시각. 상담을 지울 때 함께 지움(SPEC-065)';
COMMENT ON COLUMN order_draft_extras.shop_id IS '가게';
COMMENT ON COLUMN order_draft_extras.draft_id IS '주문서 초안';
COMMENT ON COLUMN order_draft_extras.price_list_id IS '초안의 가격표 버전. 초안과 같음(order_draft_extras_draft_fk)';
COMMENT ON COLUMN order_draft_extras.option_id IS '더한 옵션: 같은 가격표 버전의 ''더하는 옵션''만(order_draft_extras_option_fk)';
COMMENT ON COLUMN order_draft_extras.option_group IS '늘 ''더하는 옵션''. 옵션의 무리를 외래 키로 맞추려고 둔 값';
COMMENT ON COLUMN order_detail_extras.shop_id IS '가게';
COMMENT ON COLUMN order_detail_extras.order_detail_id IS '주문 내용 버전';
COMMENT ON COLUMN order_detail_extras.price_list_id IS '그 버전의 가격표 버전. 주문 내용과 같음(order_detail_extras_detail_fk)';
COMMENT ON COLUMN order_detail_extras.option_id IS '더한 옵션: 같은 가격표 버전의 ''더하는 옵션''만(order_detail_extras_option_fk). 이전 버전의 행도 지우지 않음(REQ-027)';
COMMENT ON COLUMN order_detail_extras.option_group IS '늘 ''더하는 옵션''. 옵션의 무리를 외래 키로 맞추려고 둔 값';
COMMENT ON COLUMN shop_identity_changes.id IS '변경 요청 ID';
COMMENT ON COLUMN shop_identity_changes.shop_id IS '바꿀 가게';
COMMENT ON COLUMN shop_identity_changes.business_name IS '새 상호(바꾸지 않으면 요청할 때의 값)';
COMMENT ON COLUMN shop_identity_changes.representative_name IS '새 대표자 성명(바꾸지 않으면 요청할 때의 값)';
COMMENT ON COLUMN shop_identity_changes.business_reg_no IS '새 사업자등록번호(검증 숫자는 앱이 봄)';
COMMENT ON COLUMN shop_identity_changes.prev_business_name IS '요청할 때 확인된 상호. 반영한 뒤에도 무엇을 바꿨는지 남음';
COMMENT ON COLUMN shop_identity_changes.prev_representative_name IS '요청할 때 확인된 대표자 성명';
COMMENT ON COLUMN shop_identity_changes.prev_business_reg_no IS '요청할 때 확인된 사업자등록번호';
COMMENT ON COLUMN shop_identity_changes.evidence_photo_key IS '증빙 사진(영업 신고증이나 사업자등록증 한 장) 저장 위치. 그 가게 사장님과 운영자만 봄(G1, G6)';
COMMENT ON COLUMN shop_identity_changes.status IS '확인 기다림·반영함·보류(SPEC-078). 반영·보류한 요청은 고치지 않음';
COMMENT ON COLUMN shop_identity_changes.hold_reason IS '보류 이유. 사장님께 한 번 알림(owner_alerts identity_change_on_hold)';
COMMENT ON COLUMN shop_identity_changes.reviewed_by IS '반영·보류한 운영자';
COMMENT ON COLUMN shop_identity_changes.reviewed_at IS '반영·보류한 시각';
COMMENT ON COLUMN shop_identity_changes.requested_at IS '요청한 시각';
COMMENT ON COLUMN shop_identity_changes.requested_order IS '같은 요청 시각에도 마지막 요청 하나를 찾는 내부 순번. 가게 잠금 뒤 새 요청마다 정함(API-009/080)';
COMMENT ON COLUMN operator_sessions.id IS '세션 ID';
COMMENT ON COLUMN operator_sessions.operator_id IS '로그인한 운영자';
COMMENT ON COLUMN operator_sessions.token_hash IS '세션 쿠키 siljang_operator 값(무작위 32바이트)의 SHA-256 소문자 16진수. 쿠키 값은 남기지 않음(REQ-135)';
COMMENT ON COLUMN operator_sessions.created_at IS '로그인한 시각';
COMMENT ON COLUMN operator_sessions.expires_at IS '끝나는 시각. 로그인한 때부터 12시간이고 쓴다고 늘지 않음(06 DEC-26)';
COMMENT ON COLUMN operator_sessions.ended_at IS '끝낸 시각: 로그아웃, 또는 운영자를 막거나 2단계 인증·Supabase 사용자를 바꿈(트리거 operators_end_sessions)';
COMMENT ON COLUMN operator_login_failures.id IS '시도 한 번';
COMMENT ON COLUMN operator_login_failures.email_hash IS '넣은 이메일(앞뒤 공백을 빼고 소문자)의 HMAC-SHA256 소문자 16진수. 이메일 글은 남기지 않음';
COMMENT ON COLUMN operator_login_failures.attempted_at IS '시도를 시작한 시각. 성공하면 그 이메일의 행을 모두 지우고, 인증 서비스가 답하지 않으면 그 행을 지움. 남은 행이 실패(06 DEC-16)';
COMMENT ON COLUMN owner_sessions.id IS '세션 ID';
COMMENT ON COLUMN owner_sessions.owner_id IS '로그인한 사장님';
COMMENT ON COLUMN owner_sessions.token_hash IS '세션 쿠키 값의 SHA-256. 원래 쿠키 값은 남기지 않음(REQ-135)';
COMMENT ON COLUMN owner_sessions.created_at IS '로그인한 시각';
COMMENT ON COLUMN owner_sessions.last_seen_at IS '마지막으로 쓴 시각. 동시에 온 요청에서 뒤로 가지 않음';
COMMENT ON COLUMN owner_sessions.expires_at IS '마지막으로 쓴 때부터 30일(2592000초, DEC-26)';
COMMENT ON COLUMN owner_sessions.ended_at IS '로그아웃한 시각. 끝난 세션은 다시 늘리지 않음';
COMMENT ON COLUMN masked_value_erasures.id IS '삭제한 마스킹 값의 ID. 원문·끝4자리·HMAC은 두지 않음';
COMMENT ON COLUMN masked_value_erasures.shop_id IS '삭제한 값이 속했던 가게';
COMMENT ON COLUMN masked_value_erasures.consultation_id IS '지운 상담. 삭제 상태와 가게 범위만 확인함';
COMMENT ON COLUMN masked_value_erasures.erased_at IS '원문 행을 삭제한 시각';
COMMENT ON COLUMN operator_demo_deposits.id IS '시연 입금 식별자';
COMMENT ON COLUMN operator_demo_deposits.shop_id IS '고정 시연 가게';
COMMENT ON COLUMN operator_demo_deposits.payment_request_id IS '같은 가게의 합성 결제 안내';
COMMENT ON COLUMN operator_demo_deposits.amount IS '대조할 시연 금액';
COMMENT ON COLUMN operator_demo_deposits.received_at IS '시연에서 입금을 입력한 시각';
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
-- ▲ 컬럼 설명 끝
