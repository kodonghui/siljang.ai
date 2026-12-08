# bma-v1.6 도구 계약

공모전 환경에서 읽기 전용 3개 도구는 안전성 검수를 통과했으나 전체 7개 도구는 반려되었다. 개별 실패 응답은 비공개이므로 원인은 단정하지 않는다. v1.6은 원문 전달·응답 경로 자체를 줄이고 코드 단위로 상태를 처리한다.

| 도구 | 입력 | 결과 |
| --- | --- | --- |
| get_shop_info | 빈 객체 | 고정 가격표와 영업 캘린더, 재료 코드 목록 |
| get_quote | size, flavor, options?, lettering?, as_of? | 금액, 통화, 유효기한, 차감 여부, 레터링 길이·포함 여부 |
| check_date | date, time, as_of? | 날짜·시간, 가능 여부, 상태, 대체 날짜 |
| hold_slot | date, time, as_of? | 불투명 id, 날짜·시간, held, 유효기한, 시연 여부, 차감 여부 |
| create_order_request | hold_id, name?, contact?, size?, flavor?, options?, lettering?, excluded_ingredients?, as_of? | 누락 필드 또는 불투명 id, pending_owner, 고정 가격표·날짜·금액 요약, 레터링 길이·포함 여부, 제외 재료 수 |
| escalate_to_owner | reason, topic? | 불투명 id, pending_owner, reason, topic? |
| get_request_status | id | id, kind, status, decision, answer_code |

name은 한글·영문·공백 1~20자(공백만 불가), contact는 전화번호 형식, lettering은 한글·영문·숫자·공백·!~.,♥ 30자 이내. 레터링 없음은 null 또는 "없음"; 제외 재료 없음은 빈 배열. 재료 코드는 고정 가격표의 목록과 일치해야 한다. 미등록 재료는 INVALID_INGREDIENT와 edibility 코드로 거절한다. 이름·연락처·레터링 원문은 응답 또는 저장소에 넣지 않는다.

reason은 outside_price_list, edibility, legal_medical이고 topic은 allergy, custom_design, large_order, other이다. 외부 질문·사장님 답변 문자열은 받거나 반환하지 않는다. 첫 번째 상태 조회는 pending_owner, 두 번째부터는 서버의 고정 결정표를 따른다.

| 종류/사유 | status | answer_code |
| --- | --- | --- |
| order | accepted | ORDER_ACCEPTED |
| outside_price_list | accepted | QUOTE_REVIEW_ACCEPTED |
| edibility | declined | ALLERGY_CHECK_REQUIRED |
| legal_medical | declined | PROFESSIONAL_REVIEW_REQUIRED |

대기 응답의 decision은 pending, answer_code는 PENDING_OWNER. 결정 뒤에는 같은 id의 결정이 바뀌지 않는다. 시연 요청 id는 랜덤 128비트의 16진수에 req_를 붙인 36자이며 상태·원문을 인코딩하지 않는다. 단일 런타임의 유한 메모리(8,192개, 실제 60분 TTL)에 코드와 필요한 업무 데이터만 저장한다. 서명 설정 변경·프로세스 종료·복제본 전환 후에는 이전 id를 사용할 수 없다. 새 요청은 새 id를 발급하며 실제 예약·주문·사장님 연락이나 영구 저장은 없다. 용량 초과는 REQUEST_LIMIT, 조회할 수 없는 id는 INVALID_REQUEST_ID다. 이전 읽을 수 있는 서명 토큰과 강제 결정 입력은 호환하지 않는다.

초기화·목록·ping·조회 3개는 서명 설정 없이 가능하다. 변경·전달·상태 4개 호출은 기존 32바이트 이상 BMA_HMAC_KEY 설정을 요구한다. Origin, 호출 한도, 고정 오류, 최종 JSON 직렬화 검증은 유지한다. 업무 문자열은 고정 카탈로그·코드와 날짜·시간·ID 형식만 허용한다. 도구 메타데이터에는 명사형 설명만 있고 instructions 필드와 한글 enum은 없다.

시연: 견적→가능 확인→가예약→주문 요약, 마감 날짜와 대안 3개, 코드 전달→동일 id 두 차례 조회→고정 answer_code. 실제 플랫폼의 검수 결과는 별도 확인한다.
