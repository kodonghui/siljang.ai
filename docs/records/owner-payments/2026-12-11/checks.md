# 입금 대조 화면 — TASK-114·115

2026-12-11 16:53 KST · 합성 API 응답과 Chromium으로 확인했습니다.

## 구현 전 상태별 대조

| 화면 상태 | 필요한 응답 | 공용 컴포넌트 | 추가할 것 |
| --- | --- | --- | --- |
| SCR-028 normal·empty | API-057 200 | ListView, EmptyState | 상태 탭, 결제 안내 행 |
| SCR-028 loading | 조회 대기 | Skeleton | 액션 잠금 |
| SCR-028 error | 422·default | Banner, LoadFailure | 처음부터 보기, 페이지 재시도 |
| SCR-028 permission | 401·404 | OwnerArea, OwnerLogin | 로그인·가게 등록 이동 |
| SCR-028 stale | 재조회 | Banner | 기준 시각과 새로 고침 |
| SCR-029 normal·mismatch·expired | API-058 200 | InfoRows, Button | 금액·기한·상태별 액션 |
| SCR-029 loading·permission·error | 조회 대기·401·404·422·default | Skeleton, LoadFailure, Field | 오류 필드와 입력 유지 |
| SCR-029 stale | API-059 409 | Banner, useCommand | 현재 상태 재조회, 이전 입력 유지 |
| SCR-029 confirm-notify·submitting | API-059 | ConfirmDialog, useCommand | 결정별 안내, 처리 중 동일 키 |
| SCR-029 done | API-059 200 | InfoRows, CommandStatus | 결정 결과, 금액 합계 및 후속 경로 |

## 서버와 화면 정의의 차이

실장님 답변(msg_096c37239772, 2026-12-11)을 적용했습니다.

- API-057의 전체 목록 정렬은 결제 기한 순(새 금액 확인 대기는 뒤)입니다. SCR-028의 기본은 확인 요청됨 탭으로 두고, 전체 탭은 여러 페이지를 통틀어 서버 순서를 유지합니다. 모든 페이지에서 확인 요청을 앞세우는 서버 정렬은 후속입니다.
- API-058에는 제작 시작·변경·환불 상태가 없습니다. 확인됨 안내만 API-045를 보조 조회하여 취소 가능 여부를 계산합니다. 판단 불가이면 이유와 막힌 버튼을 표시하며 최종 판단은 API-059의 409에 따릅니다. 닫힘·기한 지남의 미입금은 열린 입금 대조 할 일을 API-040으로 확인한 경우만 표시합니다.
- API-059의 200 예시 이름(confirmed·mismatch 등)은 outcome 값이 아닙니다. 계약의 실제 값 done·unchanged·paid_after_cancel과 요청 결정, 결제 안내 상태로 결과 문구를 구분합니다.
- PR #387의 차액 결제 결정은 아직 지원되지 않습니다. 차액 안내는 상태·자료·주문 상세 경로만 보이고, 계약 응답 예시의 변경 반영·변경 닫기는 별도로 시험했습니다. 취소된 안내는 들어옴 및 열린 입금 대조 할 일의 미입금만 사용합니다. 일반 만료 안내는 결제 기한 연장으로 이동합니다. 만료 상태만으로 취소 여부를 구분할 수 없으므로 열린 대조 할 일이나 기존 들어온 금액이 없는 만료 안내에서는 들어옴을 제공하지 않습니다. 확인 요청 전 열림 상태의 미입금은 서버가 받지 않아 표시하지 않습니다. 기한 뒤 확인 요청 상태에서 자리가 이미 풀렸으면 미입금과 결제 기한 연장 경로만 제공합니다. 해당 결정의 서버 범위와 SCR-023·025의 후속 구현은 남습니다.

## 수락 조건과 증거

| 작업 | 수락 조건 | 결과 |
| --- | --- | --- |
| TASK-114 | SCR-028의 6개 상태 × 360·1280 | 12/12 page-check 통과 |
| TASK-114 | API-057의 응답 6행 | 목록, 빈 응답, 인증·가게 누락, 입력 오류·기타 실패 시험 |
| TASK-115 | SCR-029의 10개 상태 × 360·1280 | 20/20 page-check 통과 |
| TASK-115 | API-058·059의 응답 26행 | 058 7행, 059 200 예시 9행과 오류 10행을 합성 시험으로 확인. 차액·취소 직후 입금됨 응답은 계약 시험으로만 확인 |
| 공통 | 키보드, 스크린 리더 이름, 액션 44px | 확인 창의 처음 초점과 Shift+Tab·Tab 순환, 전체 32건의 가로 넘침·활성 액션 44px 미달 0. 입금자 30자는 목록 한 줄 말줄임·상세 두 줄 이내 |
| 공통 | 요청 키·개인정보 | 확인 전 전송 없음, 제출 중 반복 무시, 처리 중·500 재시도 키 유지, 키 충돌 뒤 새 키, 추가 입금 새 revision·새 키. 입금자 이름과 금액은 조회/명령의 메모리 및 화면에서만 사용하며 주소·브라우저 저장소·로그에 넣지 않음 |

실패 시험 12건은 화면 구현 전 모두 실패했습니다(커밋 `c059163d`). 최종 신규 시험 2파일 45건 통과. 전체 웹 시험은 보강 전 86파일 2,014건 통과, 마지막 보강 뒤 신규 파일만 재시험했습니다. 로컬 Node 24.22.3의 린트·타입 검사·빌드(Worker dry-run 포함) 통과. 로컬 전체 서버 시험은 데이터베이스 연결 설정이 없어 2,355건 통과·1건 실패·2,685건 생략·기대 실패 5건입니다. 기존 error-fields.test.ts가 빈 연결 설정일 때 콜백 복구를 생략하는 반례로 확인했으며, 모의 연결 설정을 준 같은 시험은 2/2 통과했습니다. 정식 Node 22 및 데이터베이스 전체 시험은 PR CI로 확인합니다. 기존 기록 4파일의 병합 과정에서 일부 뒤쪽 문단이 누락된 것을 WBS 검사로 발견했고, PR 387의 원본 전체와 PR 377의 신규 문단을 함께 복원해 네 파일의 기존 행 보존 및 WBS 19개 검사 오류 0을 확인했습니다.

[page-check 원본](page-check.jsonl) · [스크린샷 목록](#스크린샷)

## 스크린샷

| 화면 | 360 | 1280 |
| --- | --- | --- |
| 목록 | [normal](SCR-028-normal-360.png) | [normal](SCR-028-normal-1280.png) |
| 빈 목록 | [empty](SCR-028-empty-360.png) | [empty](SCR-028-empty-1280.png) |
| 목록 오류 | [error](SCR-028-error-360.png) | [error](SCR-028-error-1280.png) |
| 목록 기준 시각 | [stale](SCR-028-stale-360.png) | [stale](SCR-028-stale-1280.png) |
| 상세 | [normal](SCR-029-normal-360.png) | [normal](SCR-029-normal-1280.png) |
| 상세 오류 | [error](SCR-029-error-360.png) | [error](SCR-029-error-1280.png) |
| 동시 변경 | [stale](SCR-029-stale-360.png) | [stale](SCR-029-stale-1280.png) |
| 확인 창 | [confirm-notify](SCR-029-confirm-notify-360.png) | [confirm-notify](SCR-029-confirm-notify-1280.png) |
| 맞추는 중 | [mismatch](SCR-029-mismatch-360.png) | [mismatch](SCR-029-mismatch-1280.png) |
| 기한 지남 | [expired](SCR-029-expired-360.png) | [expired](SCR-029-expired-1280.png) |
| 완료 | [done](SCR-029-done-360.png) | [done](SCR-029-done-1280.png) |

## 시연 환경

로컬 Vite에서 사장님 경로를 실제로 열어 확인했습니다. HTTP 응답은 계약의 합성 응답이며 실제 사장님 세션 및 결제 명령은 아닙니다. 스테이징 배포는 main `d7ecffc6efca8bbaed71f9216c83215195285ba0`의 [app 실행 48711808232](https://github.com/kodonghui/siljang.ai/actions/runs/48711808232)에서 성공했으며, 해당 SHA에는 이 화면 코드가 없습니다. PR #387의 배포는 건너뛰었습니다. 이번 작업은 배포하지 않으므로 실제 스테이징 시연 사장님 세션으로 확인하지 못했습니다. API-087의 운영자 시연 전용 합성 입금 기록은 일반 입금 대조 명령과 연결되지 않으며, 사장님 인증 세션이 별도로 필요합니다. 실제 카카오 발신·결제·유료 모델 호출·배포·병합은 하지 않았습니다.
