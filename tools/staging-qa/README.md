# 상담 플로우 스테이징 QA

기준: main `b160bfdd` (PR #342, #346, #344, #343, #340 병합 후). [운영자 시연 API 계약](../../docs/06-api/operator-demo.md)의 API-085/086만 사용합니다. Node.js 22 외 의존성은 없습니다.

## 실행

운영자 시연 화면에서 합성 자료를 준비하고 실제 AI 사용 가능 상태인지 확인합니다. 실제 AI 사용료는 실행 담당자가 승인한 범위에서만 발생합니다. 다른 사람이 시연 가게에서 동시에 상담 중이면 실행하지 마세요. 새 상담 명령은 해당 합성 손님의 열린 상담과 인계를 종료하므로 기존 기록을 확인하려면 먼저 확인을 마칩니다. 초기화·주문 생성·결제·카카오 발송 명령은 실행하지 않습니다.

먼저 요청 횟수와 대본을 조회합니다. 이 명령에는 세션 쿠키가 필요 없고 HTTP 요청도 보내지 않습니다.

```bash
node tools/staging-qa/consultation-flows.mjs --scenario all --dry-run
```

실행 담당자가 환경에 운영자 세션 쿠키(`SILJANG_OPERATOR_COOKIE`, 값 형식은 `siljang_operator=<세션 값>`)를 비밀 저장소에서 설정한 뒤 실행합니다. 인수·파일·표준 출력에는 값을 남기지 않습니다. `STAGING_ORIGIN`은 기본 스테이징 주소 또는 로컬 모의 서버의 출처만 허용합니다.

```bash
export STAGING_ORIGIN=https://staging.siljang.ai.corthex-hq.com
node tools/staging-qa/consultation-flows.mjs --scenario all
node tools/staging-qa/consultation-flows.mjs --scenario allergy-negation
```

새 합성 상담을 시나리오마다 한 번 만들고 메시지를 순서대로 전송합니다. 기본 대본은 11번의 실제 AI 메시지(통상 11~22회 모델 호출 예상, 40회 약 30원 기준)를 사용합니다. 서울 시간 월요일 18시 전에는 마감일 검증이 불가능하여 해당 3번의 메시지를 생략합니다. 서버는 한 메시지당 최대 8회 모델 호출이 가능하므로 다음 차례의 8회까지 고려하여 40회 한도를 넘기지 않게 중단합니다. 누적 비용 30원 이상, 비용 미산정 호출 또는 요청 결과 미확인 시 추가 유료 요청을 중단합니다. 마지막 차례가 얼마를 청구할지는 사전에 알 수 없어 30원은 절대 상한이 아닙니다. pending 응답은 동일 요청 키로만 재조회합니다.

출력은 탭으로 구분된 시나리오, PASS/FAIL/SKIP, 관찰한 상태·인계 사유·필드별 검증 결과, 호출 수와 원화 비용입니다. PASS는 **표에 적힌 관찰 범위만** 의미합니다. 응답 본문·쿠키·헤더·카드 키를 출력하지 않습니다. FAIL 또는 실행 가능한 시나리오의 예산 중단/자료 부족은 종료 코드 1, 실행 불가능한 항목만 고르면 2, 실행한 항목 모두 통과하면 0입니다. SKIP은 수락 기준 통과가 아닙니다. 전체 실행에서 SKIP 항목은 별도로 확인해야 합니다.

## 실행 범위

| 시나리오 | 기준 | 응답 검사 |
| --- | --- | --- |
| `unknown-question` | SPEC-022 #1 | 주차 문의 → `handed_over`, `cannot_answer`, 사장님 확인 안내 |
| `allergy-positive` | SPEC-022 섭취 문의 | 합성 땅콩 알레르기 섭취 문의 → `edibility` |
| `allergy-negation` | SPEC-020/022 | 알레르기 없음+픽업 문의 → `answered`, 인계 없음, 서버 날짜 안내(폴백 불가) |
| `closed-day` | SPEC-022 #3 일부 | 섭취 문의 뒤 마감일 확인과 재요청 → `closed_day`, 두 사유가 관찰됨 |
| `other-user` | SPEC-022 #4 일부 | 섭취 문의 뒤 다른 합성 손님의 주문 문제 → `other_user`, 번호와 금액 미노출 |
| `allergy-card-title` | SPEC-075 #5 일부 | 픽업·옵션·문구 초안과 35,000원 견적 → 수락 → 알레르기 정보 **제목**(전체 카드는 미검증), 주문 목록 불변 |
| `refund-policy-question` | SPEC-028 사전 확인 | 규정 문의 → 제작 전 취소 조건·전액 환불 안내 (주문 요약의 규정은 미검증) |

## 데모 API로 확인할 수 없는 수락 기준

다음 항목은 `--dry-run`에도 별도 확인 단계와 기대 결과를 표시합니다. 운영자 세션으로 사장님 API를 우회하거나 전용 블록 입력을 일반 상담 텍스트로 보내지 않습니다.

- **SPEC-022:** `handoff-detail`(인계의 ID·질문 원문·할 일·알림, 날짜/다른 주문별 별도 건), `non-friend-limit`(비친구 채널 권유), `order-limit`(한도 도달). 모든 데모 메시지가 `isFriend: true`이고 응답에 인계 사유만 있습니다.
- **SPEC-023:** `owner-answer`(#1~#5). API-041(`GET /api/owner/handoffs/{handoffId}`)과 API-042(`POST /api/owner/handoffs/{handoffId}/answer`)는 합성 가게 사장님 세션·인계 ID 및 버전이 필요합니다. 데모 가게는 가상 사장님 계정에 연결되고 운영자 세션으로 사장님 역할을 제공하는 API는 없습니다. 즉시/다음 대화 전달, 24시간 한 번의 추가 수락, 거부 안내를 별도 확인합니다.
- **SPEC-075:** `allergy-consent-content`(목적·항목·열람자·삭제일·두 버튼), `allergy-accept`(동의→합성 답→다음 카드), `allergy-decline`(거절→답 블록 생략→제작 목록의 거부), `allergy-disabled`(배포 설정), `allergy-ai-input`(모델 입력에 합성 알레르기 답 0건). API-086은 `result.ai.reply`로 저장한 카드 제목만 돌려줍니다.
- **SPEC-072:** `orderer-invalid-valid`(#1/#2, 합성 주문자 및 `1234` 거절→`010-0000-0000` 수락), `orderer-other-user`(#3, 다른 사용자 카드 거절). 전용 블록(action.params와 카드 키)은 시연 API에서 받지 않습니다.
- **SPEC-028:** `order-summary`(#1~#6, 요약 필드와 주문 종류, 규정의 독립 출력, 법률 고지, 버튼·비친구 권유·버튼 전 주문 미생성), `order-summary-long-range`(#2/#4, 1,400자 규정 분리 및 범위 견적). 실제 주문 확인 카드에 접근할 수 없고 고정 자료에서 긴 규정과 범위 견적을 설정할 수도 없습니다. 목록 불변은 50건까지의 API 스냅샷을 비교한 결과이지 전체 데이터베이스의 미생성 증명은 아닙니다.

근거 코드: [operator-demo.ts](../../app/server/src/operator-demo.ts), [operator-demo-ai.ts](../../app/server/src/operator-demo-ai.ts), [kakao-ai-turn.ts](../../app/server/src/kakao-ai-turn.ts), [owner-handoff-detail.ts](../../app/server/src/owner-handoff-detail.ts), [owner-handoff-answer.ts](../../app/server/src/owner-handoff-answer.ts), [합성 자료](../../db/migrations/0059_operator_demo.sql).

## 유료 호출 없는 실행기 시험

```bash
node --test tools/staging-qa/consultation-flows.test.mjs
```

루프백 HTTP 모의 서버와 합성 응답으로 요청 헤더, 초기 상담, 요청 키, 결과 판정과 비용 집계·중단을 확인합니다. 실제 모델·스테이징에 접속하지 않습니다.
