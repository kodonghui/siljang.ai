# 환불 결정·송금 화면 (TASK-129·130)

## 구현 전 상태와 계약 대조

| 화면·상태 | 필요한 API 응답 | 기존 컴포넌트·처리 | 빠진 값·처리 |
| --- | --- | --- | --- |
| 025 normal | 049 계산값·근거·최소/최대, 045 주문 revision, 040 열린 업무 | OwnerLayout, InfoRows, Button | 049 필수 cause와 대상 ID를 040에서 식별할 수 없음. 049에는 revision 없음 |
| 025 loading | 045·040·049 대기 | Skeleton | 없음 |
| 025 error | 049·050 404·422·500 | LoadFailure, 필드 오류 | 없음 |
| 025 permission | 049·050 401 | OwnerArea 세션 만료 처리 | 라우터 연결 |
| 025 stale | 050 409, 049 새 계산값 | Banner, useCommand | already_decided에 정확한 refundId 없음(045 요약은 원인만, 같은 원인이 여러 건 가능) |
| 025 confirm-notify | 049 계산값·선택 | ConfirmDialog | 없음 |
| 025 submitting | 050 409 request_in_progress | useCommand | 없음 |
| 025 done | 050 201 RefundResult | CommandStatus, 화면 이동 | 없음 |
| 026 normal | 060 Refund with_account | OwnerLayout, InfoRows, CopyValue | method는 보냄 전 null(보낸 방법 선택으로 표시) |
| 026 loading | 060 대기 | Skeleton | 없음 |
| 026 empty | 060 refundAccount null | Banner, 입력 컴포넌트 | 없음 |
| 026 error | 060·061 404·422·500 | LoadFailure, 필드 오류 | 없음 |
| 026 permission | 060·061 401 | OwnerArea 세션 만료 처리 | 라우터 연결 |
| 026 stale | 061 409, 060 재조회 | Banner, useCommand | 없음 |
| 026 submitting | 061 409 request_in_progress | useCommand | 없음 |
| 026 done | 060 sentAt, 061 RefundResult | CommandStatus, InfoRows | 없음 |

구현 전 확인 요청: API-040의 환불 결정 업무는 subject가 order이며 detail.cause 및 paymentRequestId·changeRequestId를 반환하지 않는다. API-049는 이 값들을 요청에 요구하고 revision을 반환하지 않는다. API-045는 주문 revision을 제공하지만 환불 요약에 결제 안내·변경 요청·재제작 주문 ID가 없어 050의 already_decided를 정확한 송금으로 연결할 수 없다. API-049의 미리보기와 주문 revision을 짝지으려면 045→049→045로 확인해야 하다.


## 구현 범위 (실장님 답변 msg_aed53aa8a46c)

- 취소된 주문의 cancelKind와 열린 환불 결정 업무를 함께 확인한다. 같은 주문에 열린 결정 업무가 여러 건이거나 원인을 정할 수 없으면 주문 상세에서 환불 정하기를 보이지 않는다. 할 일 목록(SCR-016)은 이미 구현되어 있어 기존 링크와 연결한다.
- 입금 대조에서 확실한 원인과 결제 안내 ID를 함께 넘긴다. 확인된 안내에서 더 들어온 금액 및 결제 없어서 취소된 주문의 첫 별도 입금은 새 계산값이 있는지 다시 확인한다. 계약 응답에서 구별할 수 없는 취소 전 확인 요청·이전 환불의 대상은 주문 상세로 돌아간다.
- 045 → 049 → 045 순서로 조회한다. 두 번의 주문 revision이 같아야 활성화한다. 다르면 한 차례 재조회하고 다시 바뀌면 현재 계산값을 보여 주되 명령은 막는다.
- 050의 이미 처리됨에서 다시 조회한 요약에 동일 원인 환불이 한 건뿐이고 양수일 때 송금 링크, 아니면 주문 상세 링크. 감액 변경·재제작의 실명령 경로와 보상·취소 버튼은 추가하지 않는다. 명시된 원인과 ID로 직접 화면에 온 감액·재제작은 합성 응답으로 검사한다.
- 두 명령은 확인 창 뒤에만 보낸다. 새 결정마다 요청 키 하나, 연결 실패·처리 중 재시도에는 같은 키, 키 충돌에는 새 키. 409의 재조회에서 직접 입력한 금액·사유·계좌를 덮어쓰지 않는다.
- 원본 계좌는 API-060에서만 받아 이 화면에 표시하고 050·061 응답에서는 제거한다. 화면의 상태와 요청 본문 외에는 사유·은행·계좌번호·예금주를 보관하지 않는다. 가게 및 화면이 바뀌면 그 화면 상태를 버린다. 세션 재확인 중 내용을 가리고 같은 가게 확인 후 다시 읽는다. 오류 자유 서술은 전달하지 않으며 표준 코드와 추적 ID만 사용한다.

## 수락 기준과 화면 상태

| API | 응답 예시·코드 (08의 응답 행) | 상태와 검증 |
| --- | --- | --- |
| 049 | customer_cancel, shop_cancel, over_received, over_received_again, after_start, remake_cancel | normal: 계산값·근거와 원인·계좌 없는 데이터, 원래 주문, 이전에 셈한 입금 표시 (6행) |
| 049 | 401, 404, 422, default | permission, error: 복귀 주소·같은 찾을 수 없음·필드 오류·추적 ID (4행) |
| 050 | 201 decided, deferred_notice | done: 결과·송금 이동, 안내 다음 대화. 0원은 주문 상세 (2행) |
| 050 | 401, 404 | permission, error (2행) |
| 050 | 409 version_conflict, already_decided, invalid_state | stale: 다시 읽은 값·이미 처리됨과 확실한 링크·현재 불가 (3행) |
| 050 | 409 request_in_progress | submitting: 같은 키·본문과 1초 뒤 재시도 (1행) |
| 050 | 422 validation_failed, idempotency_key_reused, default | error: 필드와 기존 입력·새 키·같은 키·추적 ID (3행) |
| 060 | decided, with_account, sent | empty, normal, done: 계좌 없이 카드 취소·직접 입력·복사·읽기 전용 (3행) |
| 060 | 401, 404, default | permission, error (3행) |
| 061 | 200 sent, sent_deferred, unchanged | done: 보낸 시각과 방법·안내·중복 안내 없음 (3행) |
| 061 | 401, 404 | permission, error (2행) |
| 061 | 409 version_conflict, invalid_state | stale: 새 계좌와 보존한 입력·현재 불가 (2행) |
| 061 | 409 request_in_progress | submitting: 같은 키·본문과 1초 뒤 재시도 (1행) |
| 061 | 422 validation_failed, idempotency_key_reused, default | error: 필드와 기존 입력·새 키·같은 키·추적 ID (3행) |

- TASK-129: SCR-025의 8개 상태 × 두 너비, API-049·050의 21개 응답 행(표), 감액 전액 숨김·최소/최대·사유·0원·재제작·반복 입금과 revision.
- TASK-130: SCR-026의 8개 상태 × 두 너비, API-060·061의 17개 응답 행(표), 계좌 입력·복사 실패 시 선택·계좌 없는 카드 취소·보냄 재시도와 읽기 전용.
- 구현 전 실패 시험 9건 (커밋 `cf2c7158`). 신규 상호작용 시험 56건(`OwnerRefunds.interaction.test.tsx`)과 입금 대조 37건에서 위 응답과 경로를 검증했다. 기존 주문 상세·복사 회귀도 통과했다.
- Chromium 360·1280 각 16개 상태, 총 32/32 page-check 통과. 가로 넘침 0, 활성 액션 및 연결된 라디오 라벨 44px 미달 0, 콘솔 예외 0. 확인 창 첫 초점·Shift+Tab 순환·Escape 및 복귀 초점, 조문 이름 10개 접기/펼치기, 40자 계좌의 360 입력 필드 내부 가로 스크롤도 확인했다. [원본](page-check.jsonl).
- [SCR-025 360 정상](SCR-025-normal-360.png) · [1280 정상](SCR-025-normal-1280.png) · [360 확인 창](SCR-025-confirm-notify-360.png) · [1280 확인 창](SCR-025-confirm-notify-1280.png).
- [SCR-026 360 정상](SCR-026-normal-360.png) · [1280 정상](SCR-026-normal-1280.png) · [360 계좌 없음](SCR-026-empty-360.png) · [1280 계좌 없음](SCR-026-empty-1280.png). [025 360 선택](SCR-025-normal-form-360.png) · [1280 선택](SCR-025-normal-form-1280.png) · [026 360 보낸 방법](SCR-026-normal-form-360.png) · [1280 보낸 방법](SCR-026-normal-form-1280.png). 같은 폴더에 두 화면의 오류·로딩·권한·오래된 상태·처리 중·완료 화면도 남긴다.

## 후속 서버 계약

1. API-040 환불 결정 업무의 subject에 원인과 결제 안내·변경 요청 ID를 식별할 수 있는 값 추가.
2. API-045 환불 요약에 해당 환불의 대상 ID 추가.
3. API-049 계산 근거와 같은 시점의 주문 revision 제공.
4. API-050 already_decided 응답에서 정확한 refundId 제공.

이번 PR은 실장님 확인에 따라 서버, API 및 설계 원본, 이행을 고치지 않는다. 불확실한 경로는 추측하지 않으며 위 네 가지를 다음 서버 작업에서 다룬다.

## 로컬 검사 결과

- Node 24.22.3에서 `npm ci`, lint(기존 경고 13개, 오류 0), 타입 검사, 빌드(check-dist 통과·두 Worker dry-run 성공).
- 신규 시험 56건과 입금 대조 37건 모두 통과. 웹 전체 첫 실행 중 기존 상담 사진의 추가 페이지 갱신 시험이 시간 초과됐으나 해당 파일을 포함한 6파일 141건과 이후 웹 전체 88파일 2,113건이 통과했다. 후속 실행에서 이전 기한 지난 주문 시험이 주문 상세 제목만 보고 로딩 중인 메뉴를 눌렀다. 본문 조회 완료 액션을 기다리도록 해당 시험을 고친 뒤 웹 전체 88파일 2,113건을 재확인했다.
- 로컬 `npm test` 서버: 150파일 통과, 117파일 건너뜀, 1파일 실패(2,358 통과·5 expected fail·2,709 건너뜀·1 실패). 기존 `error-fields.test.ts`의 데이터베이스 설정 없는 예약 실행 콜백 복구 시험 실패를 환경 조건으로 확인했다. 모의 연결 설정으로 해당 두 시험만 재실행해 2/2 통과. 실제 PostgreSQL·정식 Node 22 시험은 PR CI 결과로 판정한다.
- WBS 검사 19개 · 오류 0. 키 모양 값 0개. 용어 검사 후보 없음.

## 재현 및 미확인 범위

```sh
cd app
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm run test -w web
node web/scripts/owner-refunds-page-check.mjs
```

page-check에는 Playwright 및 Chromium 설치가 필요하다. `PLAYWRIGHT_MODULE`, `CHROMIUM_EXECUTABLE`로 위치를 지정할 수 있고 `REFUND_SCREENSHOTS`를 지정하면 PNG를 저장한다. 로컬 사장님 화면의 계약 응답을 합성 값으로 재현했다. 실제 스테이징 사장님 세션, 계좌 수신과 송금, 손님 안내 발신, 장부 전송, 실제 휴대폰과 화면 읽기 프로그램은 확인하지 않았다. 배포나 병합을 하지 않았으며 WBS의 완료 표시는 보류한다.
