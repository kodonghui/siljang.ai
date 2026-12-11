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

구현 전 확인 요청: API-040의 환불 결정 업무는 subject가 order이며 detail.cause 및 paymentRequestId·changeRequestId를 반환하지 않는다. API-049는 이 값들을 요청에 요구하고 revision을 반환하지 않는다. API-045는 주문 revision을 제공하지만 환불 요약에 결제 안내·변경 요청·재제작 주문 ID가 없어 050의 already_decided를 정확한 송금으로 연결할 수 없다. API-049의 미리보기와 주문 revision을 짝지으려면 045→049→045로 확인해야 하며, 재제작 원래 주문의 동시 변경은 서버 명령의 현재 검증 범위 밖이다.
