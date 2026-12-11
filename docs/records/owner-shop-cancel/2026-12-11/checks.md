# 가게 사정 취소 화면과 환불 대상 계약 (TASK-131)

## 범위와 결정

PR #393의 `354ee3a4854d1a9d87d75490e05bde2d8c7e34b4`에서 시작했다. 실장님 확인(질문 `msg_336e5aa4d5e5`, 답 `msg_391a97b94634`)에 따라 기존 응답 필드의 뜻과 요청 계약을 유지하고 선택 필드만 더했다. 0078은 손님 안내를 다음 대화 때 전달할 상태로 남기므로 실제로 보냈다고 표시하지 않는다. 열린 해당 환불 결정 업무가 없으면 계산 미리보기가 있어도 환불 결정을 안내하지 않는다. 이미 결정했거나 따로 결정할 환불이 있는 주문에서 전액을 계산값으로 단정하지 않는다.

## 계약

| API | 새 필드와 값 | 예시 및 값이 없을 때 |
| --- | --- | --- |
| 040 `OwnerTask` | `refundTarget` 객체: `cause`, `paymentRequestId`, `changeRequestId` | 원인과 가게·주문 참조를 확인한 환불 결정 업무만. 가게 취소: `{"cause":"shop_cancel","paymentRequestId":null,"changeRequestId":null}`. 더 들어온 입금이면 그 결제 안내 ID, 감액 변경이면 그 변경 요청 ID. 해당 없음·원인 미지원·참조 불일치는 null. 기존 응답에 없어도 주문 상세로만 연결 |
| 045 `RefundSummary` | `paymentRequestId`, `changeRequestId`, `cancelledOrderId` (각 UUID 또는 null) | 재제작 취소의 `cancelledOrderId`는 재제작 주문 ID, 돈과 환불은 원래 주문. 일반 취소는 실제 취소 주문 ID. 결제 안내·변경 요청과 관련 없으면 각 null. 기존 요약의 필드가 없어도 표시 |
| 049 `RefundPreview` | `revision` | 계산과 같은 주문 잠금에 있는 경로 주문의 revision(예: `"1"`). 재제작 취소는 원래 주문의 계산값과 재제작 주문의 revision. 048의 포함된 미리보기에도 적용. 예전 응답에 없으면 그 계산값으로 결정하지 않음 |
| 050 `Problem` | `refundId` | 409 already_decided의 정확히 하나인 같은 가게·주문의 실제 중복 환불 ID. 그 밖 및 옛 요청 키 오류 재응답에는 생략. 양수이고 045 요약의 ID·원인·대상이 일치할 때만 송금 화면 |

API-040은 동일한 원인의 열린 업무가 여럿이어도 있는 그대로 반환한다. 화면은 열린 목록의 모든 페이지를 확인하며, 그 원인을 자동 결정 대상으로 사용하지 않는다. 첫 화면의 목록이 일부 페이지만 보인 상태에서 누르면 나머지 페이지도 확인한 뒤 같은 원인 중복이면 주문 상세로 이동한다. 040의 대상 값으로 할 일·주문 상세·입금 대조의 경로를 만든다. 049의 숫자와 revision을 한 쌍으로 사용하며 045→049→045 추정은 제거했다. 050은 이미 처리된 정확한 환불 ID를 사용할 때만 045로 같은 대상의 요약을 확인한다. 050의 오류 저장 방식을 유지하기 위해 요청 키 재응답에는 확장 필드를 넣지 않았다. 추가 응답 값에는 손님 이름·연락처·계좌·사유를 포함하지 않는다.

## 수락 기준과 API-048의 응답 행

| 응답 또는 조건 | 화면과 시험 근거 |
| --- | --- |
| 정상·입력·확인 창 | 요청·결제 기다림·결제 기한 지남·확정 주문만 하단의 가게 사정 취소 버튼 표시; 받은 주문·픽업 없음·거절·취소 주문에는 없음. 사유 1~200자, 공백·한도 검사, 돌아가면 요청 0건. 되돌릴 수 없음과 손님 안내·환불 별도 결정 표시. 정확한 계산값·해당 업무·기존 환불을 확인한 때만 전액 계산 문장 표시 |
| 200 cancelled_paid | 취소 결과 주문과 실제 열린 shop_cancel 업무 확인 뒤 '취소했어요. 받은 금액의 환불을 정해 주세요' 및 정확한 SCR-025 링크. 업무가 없으면 안내 예정 결과만 표시 |
| 200 cancelled_unpaid | '취소했어요. 손님에게 안내를 전할게요', 가게 사정으로 취소됨 |
| 200 unchanged | 이미 가게 사정으로 취소된 주문 문구, 쓰기 액션 없음 |
| 401 unauthenticated | 세션 다시 확인·로그인 복귀, 이전 주문 정보 숨김 |
| 404 not_found | 같은 찾을 수 없음·주문 목록 링크·기존 주문 내용 숨김 |
| 409 version_conflict | 현재 주문 재조회, 기존 입력 사유를 보존, 새 revision으로 새 결정을 요청 |
| 409 invalid_state | 지금 상태에서 불가와 재조회, 사유 보존 |
| 409 already_decided | 이미 처리됐어요와 재조회, 사유 보존 |
| 409 request_in_progress | 처리 상태, 다른 액션 잠금, 1초 뒤 같은 요청 키·같은 본문. 두 번 눌러도 명령 1건 |
| 422 validation_failed | 필드 옆 오류 및 문구, 입력 유지 |
| 422 idempotency_key_reused | 다시 시도, 새 요청 키·같은 본문 |
| default internal | 표준 오류·추적 ID·같은 키로 재시도 |
| 개인정보·가게 격리 | 취소 사유는 화면 메모리 및 명령 요청 본문에만, 주소·브라우저 저장소·로그에 미포함. 040은 다른 가게의 업무 및 detail의 자유 입력과 다른 가게 ID를 돌려주지 않음. 같은 가게의 다른 주문 참조 및 재제작의 취소 외 원인도 null. 045·050은 다른 가게 주문에서 같은 404, 환불 ID 없음. 049의 다른 가게 주문·참조 차단 유지. 권한·이행 파일 변경 없음 |

위 상태의 상호작용 시험은 `app/web/src/OwnerOrderDetailScreen.interaction.test.tsx`에 포함했다. 정확한 원인·대상 경로, 중복 업무, 049 revision 없음, 050 refundId 없음·일치·불일치, 감액 변경·재제작·반복 입금은 `OwnerRefunds.interaction.test.tsx`, `owner-tasks-api.test.ts`, `OwnerPayments.interaction.test.tsx`에 있다. 서버 `shop-cancel.test.ts`, `owner-tasks.test.ts`, `refund-decision.test.ts`, `refund-preview.test.ts`, `refund-preview-privilege.test.ts`로 실제 PostgreSQL 17 합성 기록 및 제한 역할을 확인했다.

## 화면 확인

Chromium 실제 앱의 합성 계약 응답: 360·1280에서 각 10개 상태(08의 8개와 200 결과 3종), 20/20 통과. 가로 넘침 0, 활성 누름 영역 44px 미달 0, 콘솔 예외 0. 확인 창 첫 초점과 Escape 뒤 복귀 초점, 결과 배너가 화면 안에 나타남을 확인했다. 정상과 하단 취소 버튼, 확인 창, 완료 화면을 직접 보았다. [검사 원본](page-check.jsonl). SCR-025·026 회귀 화면도 32/32 통과. [환불 화면 검사 원본](refund-page-check.jsonl).

- [360 정상](SCR-021-normal-360.png) · [1280 정상](SCR-021-normal-1280.png) · [360 취소 버튼](SCR-021-normal-action-360.png) · [1280 취소 버튼](SCR-021-normal-action-1280.png)
- [360 확인](SCR-021-confirm-360.png) · [1280 확인](SCR-021-confirm-1280.png) · [360 완료](SCR-021-done-360.png) · [1280 완료](SCR-021-done-1280.png)
- [360 미입금 완료](SCR-021-done-unpaid-360.png) · [1280 미입금 완료](SCR-021-done-unpaid-1280.png) · [360 이미 취소](SCR-021-done-unchanged-360.png) · [1280 이미 취소](SCR-021-done-unchanged-1280.png). 같은 폴더에 로딩·권한·오류·처리 중·오래된 상태도 남겼다.

## 검사

- 변경 전 웹 2건·서버 3건 실패(커밋 `187e2aed`). 뒤의 다른 목록 페이지 중복 업무와 재제작의 취소 외 원인 실패도 재현했다. 구현 뒤 관련 서버 5파일 100건 통과, 정확한 재제작 대상 ID·중복 원인 행의 추가 검증 2파일 39건 통과. PostgreSQL 17.11의 78개 이행 파일을 빈 합성 데이터베이스에 적용했다.
- 웹 전체 88파일 2,141건 통과. 앞선 전체 실행에서 중복 접근성 제목으로 기존 결제 기한 지난 주문 시험이 실패해 상태 영역을 별도로 포커스하는 구조로 고쳤다. 웹 관련 4파일 179건 및 기한 지난 주문·취소 2파일 71건, 할 일 3파일 43건 통과.
- Node 24.22.3: `npm ci`, lint(기존 경고 13개, 오류 0), 타입 검사, 앱 빌드(Worker dry-run) 통과. 로컬 전체 `npm test` 서버 269파일 5,118건 통과·예상 실패 7건, 웹 88파일 2,141건 통과. 전체 서버 실행 뒤 마지막으로 수정한 할 일·환불 결정 파일은 39건을 별도로 다시 확인했다. 정식 Node 22 및 PostgreSQL 16 결과는 PR CI에서 판정한다. 기존 문서 전체 용어 검사에는 이전 기록의 후보가 남아 있어 새로 더한 본문만 별도로 검사했다.
- 단계 검사: prd·flows 문제·금지어 0, SPEC 오류 0, ERD 15/15, API 17/17(D1 허용 값 5,898개, M1 목 서버 요청 980개, A13 기존 계약 대비 깨지는 변화 0), sitemap 17/17, screens 15/15, mockup 14/14(전체 113개 아트보드), WBS 19개 오류 0. 공용 Prism 실행과 겹치지 않도록 단계 검사에는 `--no-api`를 쓰고 개별 API 검사를 별도 로컬 포트로 실행했다. 브라우저 기본 경로가 설치 버전과 달라 C11 첫 실행 실패 뒤 기존 Chromium을 연결해 모형 검사를 전부 마쳤다.

## 재현 및 미확인 범위

```sh
cd app
npm ci
npm run lint
npm run typecheck
npm test
npm run build
node web/scripts/owner-shop-cancel-page-check.mjs
node web/scripts/owner-refunds-page-check.mjs
```

화면 시험은 Playwright·Chromium 설치가 필요하다. `PLAYWRIGHT_MODULE`, `CHROMIUM_EXECUTABLE` 및 `SHOP_CANCEL_SCREENSHOTS`로 실행 파일·저장 위치를 지정할 수 있다. 실제 사장님 세션·카카오 발신·결제·송금·장부 전송·배포·휴대폰·화면 읽기 프로그램은 확인하지 않았다. 병합하지 않았고 WBS 완료 표시는 보류한다.
