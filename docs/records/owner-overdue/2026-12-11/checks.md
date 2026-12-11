# TASK-113 · 결제 기한 지난 주문 화면 검증

## 기준

- 선행 PR #388 head `84c861b0bd5aaeb11196972ff002a49a08109328`에서 시작했습니다.
- [화면 정의](../../../08-screens/SCR-023.md), [목업·토큰](../../../09-mockup/README.md), [WBS TASK-113](../../../10-wbs/wbs.md), API-045·047의 OpenAPI 예시와 PR #379·381·382·387의 서버 전이를 대조했습니다. 21개 응답 행과 서버의 요청·응답 형식에 충돌은 없었습니다. 늦은 확인 요청은 SPEC-033·038·039의 실제 이관과 취소 뒤 입금 대조를 기준으로 표시했습니다. 서버 및 설계 원본은 수정하지 않았습니다.
- 실제 서비스에 연결하지 않고 Vite·Chromium과 Vitest에서 합성 응답만 사용했습니다.

## 수락 조건과 시험

신규 상호작용 시험 36건 모두 통과했습니다.

| 조건 | 증거 |
| --- | --- |
| 정상·로딩·오류·권한·오래된 상태·처리 중·취소 확인·추가 확인·완료 9개 상태 | `app/web/scripts/owner-overdue-page-check.mjs`에서 360·1280 각각 9개, 18개 page-check 결과 모두 pass. 가로 넘침 0, 활성 누름 영역 44px 미달 0, 콘솔 예외 0. 09 목업의 네 상태와 08의 나머지 다섯 상태를 비교해 스크린샷을 확인했습니다. |
| 주문 요약·그날 자리·결제 안내 | API-045의 현재 버전 details, day, 최근 일반 paymentRequest의 금액·종류·상태·전달 여부·기한·상한·확인 요청 시각을 표시. 실행기가 실제 만료한 시각과 결제 기한을 구분합니다. |
| 들어오는 경로·복귀 | `OwnerOverdueDecisionScreen.interaction.test.tsx`의 주문 상세·입금 대조·할 일 진입과 상위 경로 복귀, 주문 상세의 결제 안내 링크 및 할 일 메뉴 복귀. 성공 뒤 직접 버튼 또는 3초 뒤 주문 상세로 이동합니다. |
| 손님 안내와 확인 | 연장·취소 모두 명령 전에 확인 창, 취소하면 되돌릴 수 없다는 문구, 새 금액 미확인 시 새 금액 확인 카드 먼저, 늦은 확인 요청의 이관 또는 취소 뒤 대조 안내. 확인 취소에서 명령이 발생하지 않습니다. |
| 반복·동시 변경 | 처리 중 다른 결정이 막히고, 동일 본문 재시도는 동일 키, 변경된 confirm과 키 충돌만 새 키 사용. 1초 뒤 처리 중 재시도. 409 뒤 최신 주문 조회, 동일 revision에서 invalid_state로 거절된 결정을 재노출하지 않음. |
| 실행 가능 여부 | 픽업이 지났으면 취소만, 이미 들어온 금액·다른 활성 결제 안내 등 API-045에서 명확한 불가 조건은 결정 버튼을 숨김. 최종 판정은 API-047. 자동 취소 후에는 이미 처리된 상태. |
| 접근성 | 공용 네이티브 dialog 제목·설명·돌아가기, Enter·Shift+Tab·Escape·복귀 초점 및 서버 추가 확인을 취소한 뒤 연장 버튼의 초점을 두 너비에서 확인. 로그인 리디렉션의 returnTo 유지. 처리 중 안내와 실패 뒤 재시도 버튼도 360에서 하단 액션에 가려지지 않는지 검사했습니다. 실제 화면 읽기 프로그램은 미실행. |
| SCR-029 입금자 값 정렬 | [BUG-006](../../bugs/BUG-006-payment-depositor-alignment.md)과 `app/web/scripts/owner-payments-page-check.mjs`. 변경 전 값 시작 위치 136·136·95·136·136·136·136·136px로 실패, 변경 후 모든 행 동일 시작 위치 및 30자 이름 두 줄 이하. SCR-028·029의 32개 page-check 통과. |

### 응답 행 21개

| API | 응답 | 상태/검증 |
| --- | --- | --- |
| API-045 | 200 payment_overdue | normal: 현재 주문·자리·결제 안내, 두 결정 |
| API-045 | 200 custom_requested·confirmed·changed·remake·custom_no_answer (5개) | stale: 이미 처리됨, 액션 숨김 |
| API-045 | 401 unauthenticated | permission: 로그인, 원래 경로 복귀 값 |
| API-045 | 404 not_found | error: 찾을 수 없어요, 주문 목록 링크 |
| API-045 | default internal | error: 재시도 및 추적 ID |
| API-047 | 200 waited·cancelled (2개) | done: 각 결과 문구와 상세 이동 |
| API-047 | 401 unauthenticated | permission: 로그인, 원래 경로 복귀 값 |
| API-047 | 404 not_found | error: 주문 정보 숨김 및 목록 링크 |
| API-047 | 409 version_conflict·already_decided·invalid_state (3개) | stale: 응답별 안내, 최신 상태, 불가 결정 숨김 |
| API-047 | 409 confirmation_required | confirm: overbooking·closed_day·past_cutoff를 모두 확인할 수 있음 |
| API-047 | 409 request_in_progress | submitting: 같은 키·본문으로 재시도 |
| API-047 | 422 validation_failed | error: 입력 확인 |
| API-047 | 422 idempotency_key_reused | error: 새 키 재시도 |
| API-047 | default internal | error: 같은 키 재시도 |

## 재현 명령

```sh
cd app
npm ci
npm run lint
npm run typecheck
npm test
npm run build
cd web
../node_modules/.bin/vitest run src/OwnerOverdueDecisionScreen.interaction.test.tsx
cd ..
node web/scripts/owner-overdue-page-check.mjs
node web/scripts/owner-payments-page-check.mjs
```

브라우저 시험은 Playwright 모듈 및 Chromium이 설치된 환경에서 실행합니다. 필요한 경우 `PLAYWRIGHT_MODULE`, `CHROMIUM_EXECUTABLE`로 위치를 지정합니다. `OVERDUE_SCREENSHOTS`, `PAYMENT_SCREENSHOTS`를 지정하면 화면을 임시 폴더에 저장합니다. 변경 전 미구현 경로의 정상 상태 시험 1건 실패 및 입금자 정렬 시험 실패를 확인했습니다. 처리 중 안내가 360에서 하단 액션에 가려지는 실패도 재현한 뒤 피드백을 하단 액션 안으로 옮겼습니다. 교차 주문 응답을 정상 처리하지 않는 시험도 포함했습니다.

## 로컬 검사 결과

- Node 24.22.3: `npm ci`·린트(기존 경고 13개)·타입 검사 통과. `npm run test -w web` 87파일 2,056개 통과.
- `npm test`: 서버 150파일 통과, 116파일 건너뜀, 1파일 실패(2,355 통과·5 expected fail·2,685 건너뜀·1 실패). 로컬 데이터베이스 연결 설정을 넣지 않아 기존 `error-fields.test.ts`의 예약 실행 복구 시험에서 설정 사전 조건이 빠진 실패입니다. 해당 두 시험만 모의 연결 설정과 함께 재실행해 2개 통과를 확인했습니다. 서버 소스와 시험은 건드리지 않았습니다. 실제 데이터베이스 시험은 PR CI에서 확인합니다.
- `npm run build`: 웹 check-dist 통과, Worker 두 개의 dry-run 실행 종료 성공. 배포하지 않았습니다.
- WBS 검사 19개 · 오류 0. 키 모양 값 0개. 기존 기록의 전체 원문을 보존했는지 확인: progress 7,603→7,609, fix-log 4,049→4,054, hands-on 4,127→4,132줄.

## 확인하지 않은 것

실제 스테이징 사장님 로그인·실제 서버 연장 및 취소 명령·발신·결제·장부 쓰기·실제 휴대폰과 화면 읽기 프로그램은 미실행입니다. 실제 시연 설정과 배포는 이 작업의 범위 밖이며 WBS의 완료 표시는 보류합니다.
