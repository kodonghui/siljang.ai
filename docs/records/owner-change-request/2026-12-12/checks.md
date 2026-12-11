# 변경 요청 화면 · TASK-128 / SCR-024

## 범위와 설계 확인

- 바탕: PR #399, `4a821c8e125fc240156b7f6e43bc589e8b63095f`. 2026-12-12 01시대 KST 실장님이 상태·응답 표와 계약 보강 및 차액 입금 대조 연결을 확인했습니다(Orca 질문 msg_e9be21be3feb, 답변 msg_930afd7b0276).
- API-062·063 및 059의 변경 요청 응답에 필수 `baseDetails`, `isRemake`를 추가했습니다. 본 버전의 가격표 옵션 이름·메모·문구·색·픽업·퀵만 조회하고 API-045 추가 조회는 없습니다. 스테이징 권한 파일의 기존 읽기 열을 사용하고 마이그레이션과 권한 부여는 변경하지 않았습니다. 변경 응답은 계약 검사기 A13의 목록에도 등록했습니다.
- 기존 할 일의 변경 요청 경로에 화면을 연결하고 주문 상세의 열린 변경 요청에서도 이동할 수 있습니다. 감액 반영은 변경 요청 ID를 포함한 환불 결정, 차액 대기 중에는 새 금액 확인 전후 모두 입금 대조로 이동합니다. 기존 첫 결제와 다시 낸 결제의 버튼은 유지합니다.

## 상태 10개

| 상태 | 화면에서 확인한 내용 | 증거(각 360·1280) |
| --- | --- | --- |
| normal | 본 버전→요청 값, 지금 금액과 마감, 기본 선택 없음, 선택 뒤 금액 및 결과 계산 | [360](normal-360.png) · [결정 영역 360](normal-decision-360.png) · [1280](normal-1280.png) |
| loading | 골격, 결정 버튼 없음 | [360](loading-360.png) · [1280](loading-1280.png) |
| error | 필드 옆 한도와 입력 유지 | [360](error-360.png) · [1280](error-1280.png) |
| permission | 재로그인, 원 경로 복귀 정보 유지 | [360](permission-360.png) · [1280](permission-1280.png) |
| stale | 마감 뒤 읽기 전용 | [360](stale-360.png) · [1280](stale-1280.png) |
| submitting | 처리 중 표시, 다른 결정 잠금, 하단 액션에 안내가 가려지지 않음 | [360](submitting-360.png) · [1280](submitting-1280.png) |
| confirm-notify | 결정 후 안내와 결과를 확인, 돌아가면 쓰지 않음 | [360](confirm-notify-360.png) · [1280](confirm-notify-1280.png) |
| confirm | 휴무·남은 자리 없음 동시 표시, 창 취소 시 이전 버튼으로 포커스 복귀 | [360](confirm-360.png) · [1280](confirm-1280.png) |
| awaiting-payment | 확인 전 새 금액·차액·마감, 입금 대조 연결 | [360](awaiting-payment-360.png) · [1280](awaiting-payment-1280.png) |
| done | 반영 버전, 읽기 전용 결정 결과와 주문 상세 | [360](done-360.png) · [1280](done-1280.png) |

`owner-change-request-page-check.mjs`의 상태 20개 모두 page-check 통과, 가로 넘침 0, 활성 누름 영역 44px 미달 0(라디오는 전체 라벨), 콘솔 예외 0. 모달의 흐린 배경과 기본 라디오에 대한 검사기 경고·알림은 실제 화면과 누름 영역으로 확인했습니다. 360에서 처음 화면과 결정 영역을 나누어 촬영했습니다. 각 너비에서 498자 메모·50자 문구로 다시 읽어 가로 넘침이 없음을 확인했습니다. 처리 중 안내가 하단 버튼에 가려지는 것을 화면에서 확인하고 피드백을 고정 액션 위로 옮긴 뒤 다시 검사했습니다.

## 계약 응답 행 21개

| API·응답 | 상태 | 상호작용 시험 근거 |
| --- | --- | --- |
| 062 200 requested | normal | 방향 미선택 잠금, 비교 항목만 표시, 양수·정수 한도와 결과 계산 |
| 062 200 awaiting_difference | awaiting-payment | 새 금액 확인 전후의 안내와 입금 대조 |
| 062 200 closed_no_difference | done | 손님 받지 않음·기한 지남·변경 닫기의 세 응답 구별 |
| 062 200 closed_no_answer | stale | 마감 문구, 결정 버튼 없음 |
| 062 401 unauthenticated | permission | 로그인 이동 |
| 062 404 not_found | error | 찾을 수 없음, 결정 버튼 없음 |
| 062 default internal | error | 서버 실패 문구, 다시 읽기 |
| 063 200 applied | done | 반영 버전 |
| 063 200 awaiting_difference | awaiting-payment | 수락 알림, 입금 대조 |
| 063 200 rejected | done | 거절 알림, 거절 본문에 금액 필드 없음 |
| 063 401 unauthenticated | permission | 로그인 이동 |
| 063 404 not_found | error | 찾을 수 없음 |
| 063 409 version_conflict | stale | 입력 보존, 최신 revision으로 새 명령 |
| 063 409 already_decided | stale | 최신 결과, 결정 버튼 없음 |
| 063 409 order_cancelled | stale | 취소 문구, 결정 버튼 없음 |
| 063 409 invalid_state | stale | 픽업 사유 표시, 거절은 허용 |
| 063 409 confirmation_required | confirm | 두 확인을 같은 창에 표시·새 키와 두 confirm 값 |
| 063 409 request_in_progress | submitting | 1초 뒤 동일 키·본문 |
| 063 422 validation_failed | error | 필드 한도 오류 및 입력 보존 |
| 063 422 idempotency_key_reused | error | 같은 본문, 새 키 재시도 |
| 063 default internal | error | 같은 본문, 같은 키 재시도 |

`OwnerChangeRequestScreen.interaction.test.tsx`, `OwnerPayments.interaction.test.tsx`, `owner-payments-api.test.ts`, `OwnerOrderDetailScreen.interaction.test.tsx`의 관련 93개 시험 통과. 열린 확인 창에도 마감 시각이 흐르며, 마감 뒤에는 닫고 다시 읽습니다. 낡은 revision을 읽은 뒤 앞의 확인 값을 버립니다. 금액 감소·차액 반영·변경 닫기에서 환불 및 변경 요청 경로를 시험했습니다. 문자와 메모는 화면에 그대로 표시하고 저장소·주소에 넣지 않습니다. 같은 키의 응답 재생이 현재 기록을 다시 읽으므로 차액 수락 응답을 받지 못한 뒤 이미 반영된 결과를 받을 때 기존 성공 상태만 허용하면 실패했습니다. 실패 시험 1개를 추가하고 최신 반영 또는 닫힘 응답을 재생 상태에서 허용했습니다.

## 계약·서버 검사

- PostgreSQL 17.11의 독립 합성 데이터베이스에 0001~0083 마이그레이션 적용 성공. 기존 제한 서버 역할로 `customer-change.test.ts` 102개 통과(본 버전 상세, 가게 분리, 반영된 API-063 및 API-059 응답 계약 포함).
- API 검사 17개 통과, 실패·미확인 0. 계약 허용값 5,898개 및 Prism 목 서버 요청 979개 통과. A13의 필수 응답 필드 추가 두 건을 결정 기록에 넣었습니다.
- ERD 검사 15개 통과, 실패·미확인 0; 규칙 테스트 425개 통과.
- 로컬 전체 웹 시험 89파일 2,147개 통과 후 변경 화면 보강 시험을 다시 돌렸습니다. 로컬 전체 서버 시험(데이터베이스 연결 없이)은 2,374개 통과, 1개 실패, 예상 실패 5개, 2,956개 미실행이었습니다. 실패한 기존 예약 작업 오류 기록 시험은 데이터베이스 연결을 넣고 따로 재실행해 2개 통과했습니다. 전체 제한 역할 서버 검사는 PR CI를 따릅니다.
- 목업 검사 14개 통과, 실패·미확인 0. WBS 검사 19개, 오류 0.

## 재현

```bash
cd app
npm test -w web -- --run src/OwnerChangeRequestScreen.interaction.test.tsx src/OwnerPayments.interaction.test.tsx src/owner-payments-api.test.ts src/OwnerOrderDetailScreen.interaction.test.tsx
node web/scripts/owner-change-request-page-check.mjs
```

화면 시험은 Playwright와 Chromium이 설치된 환경에서 실행하며 `PLAYWRIGHT_MODULE`·`CHROMIUM_EXECUTABLE`을 필요한 경우 지정합니다. `CHANGE_SCREENSHOTS`는 화면 사진 폴더입니다. 실제 스테이징·휴대폰·발신·결제·송금·장부 쓰기·배포는 실행하지 않았고 병합 및 완료 표시는 보류합니다.
