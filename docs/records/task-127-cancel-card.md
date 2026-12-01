# TASK-127 취소 카드 대조

기존 TASK-081 공통 카드의 사용자 확인·30분·한 번 실행·트랜잭션을 재사용합니다. TASK-121 원장 제공자의 금액과 조문으로 표시하며, 실제 취소 명령은 TASK-122 범위입니다. 합성 결과만 시험하고 실제 카카오 발신은 하지 않습니다.

| 상태 | 기존 기능과 추가한 표시 |
| --- | --- |
| normal | 공통 카드 생성에 서버 환불·픽업과 지정 버튼 추가 |
| done | 공통 명령 결과를 쓰고 재사용에는 처음 문구만 표시 |
| stale | 주문 버전 판정에 환불 표시 값 변경을 더해 새 카드 표시; 불가한 상태는 사유 표시 |
| expired | 공통 30분 판정과 새 카드에 정해진 안내 표시 |
| permission | 기존 수신자 검증과 연결되지 않은 채널 안내 재사용 |
| error | 기존 트랜잭션 실패와 스킬 공통 오류 응답 재사용 |

## 응답별 대조

| API 응답 | SCR-009 상태 |
| --- | --- |
| API-071#200:allergy_saved | 나오지 않음 |
| API-071#200:allergy_declined | 나오지 않음 |
| API-071#200:orderer_saved | 나오지 않음 |
| API-071#200:order_requested | 나오지 않음 |
| API-071#200:payment_claimed | 나오지 않음 |
| API-071#200:amount_confirmed | 나오지 않음 |
| API-071#200:amount_declined | 나오지 않음 |
| API-071#200:change_requested | 나오지 않음 |
| API-071#200:order_cancelled | done |
| API-071#200:issue_reported | 나오지 않음 |
| API-071#200:photo_consent_saved | 나오지 않음 |
| API-071#200:consent_withdrawn | 나오지 않음 |
| API-071#200:declined | done |
| API-071#200:input_invalid | 나오지 않음 |
| API-071#200:card_stale | stale |
| API-071#200:card_expired | expired |
| API-071#200:card_not_yours | permission |
| API-071#200:card_used | done |
| API-071#200:day_full | 나오지 않음 |
| API-071#200:order_limit_reached | 나오지 않음 |
| API-071#200:retry_needed | error |
| API-071#200:not_allowed_now | stale |
| API-071#200:block_verified | 나오지 않음 |
| API-071#200:channel_linked | 나오지 않음 |
| API-071#200:not_accepting | permission |
| API-071#200:server_error | error |
| API-071#401:skill_key_invalid | error |
| API-071#422:validation_failed | error |
| API-071#default:internal | error |

29행은 `kakao-cancel-card-contract.test.ts`에서 화면 정의와 비교합니다. 다른 카드의 결과 16개는 취소 명령의 성공으로 저장되지 않는지 합성 DB 시험으로 확인하며, DB 시험의 통과 여부는 CI 결과로 판정합니다.

## 후속 확인

- TASK-122에서 취소 실행기 결과를 SCR-009 완료 문구와 연결하고, 결제 유무별 완료·첫 결과 재전송과 401·422·default를 실제 스킬 진입점으로 시험합니다.
- 재제작 연결의 원래 주문이 같은 손님의 주문인지 현재 원장은 가게와 주문 ID만으로 확인합니다. 잘못 연결된 데이터에서 다른 손님의 금액이 표시되지 않도록 재제작 생성·원장 조회 경계를 후속으로 보강해야 합니다.
