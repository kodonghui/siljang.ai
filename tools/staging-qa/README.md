# 상담 플로우 스테이징 QA

이미 준비된 주문 카드에서 모델을 부르지 않고 결제 안내를 확인할 때는 [결제 안내 시연 대본](payment-guidance.md)을 따릅니다.

모델 없이 결제 확인 카드 표시·버튼·중복·전용 입금자 입력을 확인할 때는 [결제 확인 요청 시연 대본](payment-claim.md)을 따릅니다.

모델 없이 새 금액 확인 카드의 표시·확인·거절을 확인할 때는 [새 금액 확인 시연 대본](amount-confirmation.md)을 따릅니다.

고정 합성 가게의 [운영자 시연 API 계약](../../docs/06-api/operator-demo.md)(API-085~089)만 사용합니다. Node.js 22 외 의존성은 없습니다.

## 실행

운영자 시연 화면에서 합성 자료를 준비하고 실제 AI 사용 가능 상태인지 확인합니다. 합성 주문 DEMO0001이 결제 기다림 상태여야 한도 시험을 할 수 있습니다. 실제 AI 사용료는 실행 담당자가 승인한 범위에서만 발생합니다. 다른 사람이 같은 시연 가게에서 상담 중이면 실행하지 마세요. 새 상담 명령은 해당 합성 손님의 열린 상담과 인계를 종료하므로 기존 기록을 확인하려면 먼저 확인을 마칩니다. 초기화·결제·실제 카카오 발송 명령은 실행하지 않습니다.

먼저 네트워크나 쿠키 없이 대본과 예정 호출 수를 확인합니다.

```bash
node tools/staging-qa/consultation-flows.mjs --scenario all --dry-run
```

실행 담당자가 환경에 운영자 쿠키(`SILJANG_OPERATOR_COOKIE`, 형식 `siljang_operator=<세션 값>`)를 비밀 저장소에서 설정한 뒤 실행합니다. 인수·파일·표준 출력에는 값이 남지 않습니다. `STAGING_ORIGIN`은 지정 스테이징 주소 또는 루프백 모의 서버만 허용합니다.

```bash
export STAGING_ORIGIN=https://staging.siljang.ai.corthex-hq.com
node tools/staging-qa/consultation-flows.mjs --scenario all
node tools/staging-qa/consultation-flows.mjs --scenario allergy-negation
node tools/staging-qa/consultation-flows.mjs --scenario allergy-accept
node tools/staging-qa/consultation-flows.mjs --scenario order-limit-accept
```

기본 대본은 최대 17개 실행 시나리오, 실제 AI 메시지 또는 견적 수락 최대 32차례입니다. 서울 시간에 아직 픽업이 가능한 마감일이 없으면 마감일 주문 소비 대본을 생략합니다(월요일 휴무 제외). 카드 전용 블록·인계 조회·사장님 답변·다음 대화에서 대기 안내를 받는 모의 수신은 모델을 부르지 않습니다. 다음 차례의 최대 8회까지 고려하여 관찰 호출 40회를 넘기지 않도록 중단합니다. 누적 비용 30원 이상, 비용 미산정 호출 또는 요청 결과 미확인 시에도 추가 유료 요청을 중단합니다. 마지막 차례의 실제 비용은 미리 알 수 없어 30원은 절대 상한이 아닙니다. 같은 요청 키로만 pending을 재조회하며 카드 표시와 감사 임시 결과를 재전송에 저장하지 않으므로 관찰 결과를 확인할 수 없으면 통과로 표시하지 않습니다.

출력은 시나리오, PASS/FAIL/SKIP, 관찰 상태·인계 사유·필드별 검증 결과, 호출 수와 비용을 탭으로 구분합니다. 주문 요약은 픽업 날짜와 시각, 나머지 개별 필드·버튼·채널 권유를 구분해 실패 항목의 이름만 표시합니다. 쿠키·원본 응답·시연 전용 카드 참조·전화번호를 출력하지 않습니다. 주문 요약의 전용 알레르기 답은 마스킹 표시로 확인하고 원문이 응답에 없는지도 검사합니다. FAIL 또는 실행 가능한 시나리오의 예산 중단/자료 부족은 종료 코드 1, 실행 불가능한 항목만 고르면 2, 실행한 항목 모두 통과하면 0입니다. SKIP은 수락 기준 통과가 아닙니다.

## 수락 기준별 실행 범위

| 시나리오 | 확인 기준 | 실제 응답·기록에서 확인하는 내용 |
| --- | --- | --- |
| `unknown-question` | SPEC-022 #1, SPEC-023 #1 | cannot_answer, 읽을 수 있는 질문·할 일 1건·알림, 답변 원문 1회 즉시 모의 전달 및 건·할 일 종료 |
| `allergy-positive` | SPEC-022 섭취 문의 | edibility, 손님에게 확인 안내 |
| `allergy-negation` | SPEC-020/022 | 알레르기 부정 뒤 날짜 안내, 인계와 폴백 없음 |
| `closed-day` | SPEC-022 #3, SPEC-023 #3 일부 | 기존 섭취 문의와 마감일의 별도 ID, 요청 날짜, 추가 수락 24시간과 답 안내 |
| `my-order` | SPEC-040 #4 | 본인 합성 주문 DEMO0002의 번호·상태·내용·결제·변경 기한·환불, 미완성 명령 버튼과 주문자 개인정보 없음 (모델 호출 없음) |
| `my-order-other-user` | SPEC-040 #1 | 다른 손님의 DEMO0002와 없는 ZZZZZZZZ를 조회했을 때 동일한 안내, 카드·인계 0건 (모델 호출 없음) |
| `other-user` | SPEC-022 #4 | 다른 사용자 사유 별도 ID, 합성 관련 주문 DEMO0003, 손님에게 남의 주문번호·금액 미노출 |
| `allergy-accept` | SPEC-075 #1/#4 표본/#5, SPEC-072 #1~#3, SPEC-028 #1/#5/#6 | 동의 목적·항목·열람자·삭제·거부, 답·버전·시각, 주문자 카드, 잘못된 번호 거절과 다른 합성 손님 키 거절, 적법한 합성 번호 수락, 요약·정책·두 버튼: 취소 뒤 전용 입력의 실제 모델 인수 제외 감사 |
| `allergy-decline` | SPEC-075 #2 일부, SPEC-028 #3 일부 | 답 없이 거부 시각, 주문자 정보 단계, 요약의 거부 표시·비친구 채널 추가 권유, 두 버튼 |
| `allergy-disabled` | SPEC-075 #3 | 동의 생략 설정에서 답 전용 버튼만, not_required 및 시각·답 |
| `owner-answer-nonfriend` | SPEC-022 #2, SPEC-023 #2 | 비친구 권유, 답변 보류, 다음 합성 수신 첫 표시에서 답변 원문 1회 |
| `non-friend-limit` | SPEC-022 #2/#5, SPEC-023 #5 | 비친구의 기존 섭취 문의와 별도 order_limit, 한도 도달·채널 추가, 거절 안내 1회와 주문 목록 불변 |
| `order-limit-accept` | SPEC-023 #4 일부 | 한도 수락 24시간, 미사용 상태, 수락 안내 및 다른 키의 새 요약 카드 |
| `refund-policy-question` | SPEC-028 사전 확인 | 제작 전 취소·전액 환불 규정 문의 |
| `closed-day-consume` | SPEC-023 #3 · SPEC-030 | 마감일 수락, 실제 기본 주문 1건, 결제 기다림, 같은 카드 반복·날짜 예외 소비 (픽업 15시가 아직 지나지 않은 마감일만) |
| `order-limit-consume` | SPEC-023 #4 · SPEC-029 #6 | 한도 인계·수락 새 카드, 실제 주문 1건, 같은 카드 반복·예외 소비, 다음 주문 요청의 새 한도 건 |
| `order-summary-confirm` | SPEC-028 #3 · SPEC-029 #1 | 비친구 주문 1건, 결제 확인 전 문구·채널 권유, 같은 카드 반복 시 주문 수 불변 |

중복 유료 호출을 줄이기 위해 이전 시나리오 이름도 별칭으로 받습니다: `handoff-detail`, `owner-answer`, `owner-answer-friend`는 unknown-question, `allergy-card-title`, `allergy-consent-content`, `allergy-ai-input`, `orderer-invalid-valid`, `orderer-other-user`, `order-summary`는 allergy-accept, `order-limit`, `order-limit-decline`은 non-friend-limit입니다. 전체 실행에서는 같은 대본을 한 번만 호출합니다.

### 별도 확인/미구현

| 시나리오 | 남은 기준 | SKIP 이유 |
| --- | --- | --- |
| `allergy-production-list` | SPEC-075 #2 제작 목록 | 결제 기다림까지만 가능한 API-087에는 제작 목록과 결제 확인 명령이 없음. 저장 주문 내용의 알레르기 답은 로컬 사장님 자료 읽기로 검증 |
| `allergy-ai-input-100` | SPEC-075 #4 100개 합성 대화 전체 | 유료 호출 예산 40회; 실제 호출 표본 감사 및 기존 모의 개인정보 시험만 확인 가능 |
| `order-summary-long-range` | SPEC-028 #2/#4 긴 정책과 범위 견적 | 고정 합성 자료의 정책은 짧고 고정가. 운영 설정을 변경하거나 별도 자료를 생성하지 않음 |

기존 공통 카드·답변 업무 처리기를 재사용하며 가입·사장님 세션 생성·가게 간 권한 우회는 하지 않습니다. 합성 연락처는 010-0000-0000 및 틀린 번호 1234만 사용합니다. 목록 불변은 최대 50건의 시연 API 스냅샷 결과이지 전체 DB의 미생성 증명은 아닙니다. 승인 한도 시험은 기존 합성 결제 기다림 주문이 있을 때 한도 설정을 트랜잭션 안에서 임시 변경한 뒤 복원합니다.

## 유료 호출 없는 내 주문 대본

합성 자료를 준비한 시연 서버에서 `--scenario my-order` 또는 `--scenario my-order-other-user`를 지정합니다. 실제 AI 연결은 필요하지 않습니다. `--dry-run`은 네트워크 없이 차례만 확인합니다.

## 유료 호출 없는 실행기 시험

```bash
node --test tools/staging-qa/consultation-flows.test.mjs
```

모의 HTTP 서버와 합성 응답으로 헤더·요청 키·인계/카드 전달·합성 전용 입력·판정 및 비용 집계·중단을 검사합니다. 실제 모델·스테이징에 접속하지 않습니다.
