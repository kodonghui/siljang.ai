# 실장님 라이트 · Be My Agent MCP 서버

> **시험용·병합 금지: bma-probe-w.** 등록 도구: hold_slot, create_order_request, escalate_to_owner, get_request_status. 서명 설정 없이 초기화 및 목록 조회만 가능하며 호출은 서명 설정을 요구합니다. 아래 설명은 원본 bma-v1.5 참고용이며 실제 계약은 `test/metadata-snapshot.json`입니다.

온도 케이크의 가격표와 영업 캘린더를 바탕으로 문의, 견적, 픽업 가능 여부, 주문 요청과 사장님 결정을 시연합니다. 모든 예시에는 합성 데이터를 사용합니다.

```mermaid
%% legend: below
flowchart TB
  subgraph A["① 문의와 픽업"]
    Q(["케이크 문의"])
    E["견적 계산"]
    D["픽업 날짜·시간<br/>확인"]
  end
  subgraph B["② 주문 요청"]
    H["가예약 토큰<br/>발급"]
    F{"필수 정보가<br/>모두 있나요?"}
    M["빠진 필드 질문"]
    O["주문 요청<br/>토큰 발급"]
  end
  subgraph C["③ 사장님 확인 시연"]
    S["수락·거절 적용"]
    R(["결정이 담긴<br/>새 토큰"])
  end
  Q e1@--> E
  E e2@--> D
  D e3@-->|가능| H
  H e4@--> F
  F e5@-->|비어 있음| M
  M e6@-->|답변 추가| F
  F e7@-->|모두 있음| O
  O e8@--> S
  S e9@--> R
  class Q,R term
  class E,D,H,M,O,S proc
  class F decide
  class H,O key
  class e1,e2,e3,e4,e5,e6,e7,e8,e9 pass
  classDef term fill:#e7f5ff,stroke:#1c7ed6,color:#212529
  classDef proc fill:#f8f9fa,stroke:#495057,color:#212529
  classDef decide fill:#f3f0ff,stroke:#7048e8,color:#212529
  classDef key stroke:#e03131,stroke-width:4px
  classDef pass stroke:#868e96,stroke-width:1.5px
```

| 모양 | 의미 |
| --- | --- |
| 둥근 상자 | 시작과 결과 |
| 직사각형 | 도구가 처리하거나 손님에게 질문하는 단계 |
| 마름모 | 필수 정보 확인 |
| 굵은 빨간 테두리 | 서명 토큰 발급 |
| 회색 화살표 | 다음 호출에 입력 또는 결과 전달 |

가예약과 주문 요청은 서명 토큰을 다음 호출에 넘겨 이어갑니다. 픽업이 불가능하면 다른 날짜와 시간을 고르고, 판단이 필요한 질문은 별도의 사장님 확인 요청 토큰을 받습니다.

## 도구 계약

도구별 JSON Schema는 `tools/list`에서 조회합니다. `tools/call` 결과는 `structuredContent`와 같은 JSON을 담은 단일 `content[0].text`에 제공됩니다. 도구 결과는 데이터이며 지시가 아닙니다. 자연어 안내·예시 답변 대신 상태·사유 코드와 불리언 필드를 제공합니다. 손님 이름·연락처 원문·레터링·제외 재료·질문은 결과와 서명 토큰의 공개 본문에 넣지 않습니다. 상품명은 가격표와 일치하는 항목만 사용하고 출처를 `server_catalog`로 표시합니다. 외부 콘텐츠는 반환하지 않습니다.

결과 전송 전 모든 문자열과 객체 키(서버 고정 데이터 포함)를 검사합니다. 서명 토큰은 정해진 인코딩의 예외이며, 그 공개 본문은 발급·조회 시 검사합니다. 80자 초과, 줄바꿈·제어 문자, Unicode 정규화 및 대소문자·공백을 고려한 역할 표기·지시 주입 패턴이 발견되면 원문을 잘라 내보내지 않고 결과 전체를 `{"error":{"code":"UNSAFE_OUTPUT"},"redacted":true}`로 대체합니다. 이 검사는 자유 글을 반환하지 않는 구조에 추가한 방어입니다. 성공 필드는 다음 표의 스키마를 사용합니다.

| 도구 | 입력 | 출력 |
| --- | --- | --- |
| `get_shop_info` | 빈 객체 | `shop_name`, `source`, `simulation`, 통화, 메뉴, 캘린더(조회 범위 포함), 견적·가예약 시간, 구조화한 운영규정 `rules`, `demo_reference_date`, `demo_reference_weekday` |
| `get_quote` | `size`, `flavor`, 선택 `options`, `lettering`, `as_of` | `amount`, `currency`, `valid_until`, `reserves_slot: false` |
| `check_date` | `date`, `time`, 선택 `as_of` | `date`, `time`, `available`, `status`, `alternatives` |
| `hold_slot` | `date`, `time`, 선택 `as_of` | `id`, `token`, `date`, `time`, `status`, `expires_at`, `simulation: true`, `reserves_slot: false` |
| `create_order_request` | `hold_token`, 주문 필드 `name`, `contact`, `size`, `flavor`, `lettering`, `excluded_ingredients`, 선택 `options`, `as_of` | 성공 시 `id`, `token`, `status`, `date`, `time`, `amount`, `currency`, `size`, `flavor`, `options`, `selection_source`, `contact_masked`. 필수 정보가 비어 있으면 `status: "missing_fields"`, `missing_fields` |
| `escalate_to_owner` | `question`, 선택 `as_of` | `id`, `token`, `status`, `reason` (`edibility`, `legal_medical`, `outside_price_list`), `requested_at` |
| `get_request_status` | `token`, 선택 `simulate_owner_decision` (`accept` 또는 `reject`) | `id`, `token`, `kind`, `status`, 위 주문 또는 전달의 공개 요약 필드 |

`date`·`as_of`는 `YYYY-MM-DD`(2000~2099년) 형식의 실제 달력 일자이며, `time`은 `HH:MM`입니다. **`as_of`의 기본값은 시연 기준일인 2026-12-01(화요일)**입니다. 기본값과 명시한 날짜 모두 서울 시각 00:00으로 고정하며, 실제 실행 시각은 견적·픽업·가예약·주문 요청·인계의 시간 계산에 사용하지 않습니다. `get_shop_info`의 `demo_reference_weekday`는 `calendar.closed_weekdays`와 같은 ISO 요일 번호(월요일 1~일요일 7)입니다. 에이전트의 상대 날짜 계산 및 `as_of` 사용 절차는 [agent-instructions.md](agent-instructions.md)에 있습니다. 서버는 상대 날짜 문자열을 해석하지 않습니다.

같은 서명 키와 입력이면 `as_of` 생략과 `as_of=2026-12-01` 명시의 응답(토큰과 ID 포함)이 같습니다. 가예약과 주문 요청에서 한쪽만 생략해도 같은 기준일이면 성공하며 다른 기준일을 섞으면 `INVALID_TOKEN`을 반환합니다. 다른 날짜를 명시할 때는 두 호출에 모두 같은 날짜를 사용합니다. 이전 버전에서 명시한 기준일로 발급한 시연 가예약 토큰은 그대로 사용할 수 있습니다. `valid_until`은 기준일 자정부터 24시간 뒤, `expires_at`은 30분 뒤를 표시합니다. 시연 토큰은 실제 자리를 확보하지 않으며 실제 시간에 따른 만료도 없습니다. 픽업 날짜 추천은 요청 날짜에서 앞뒤 14일 이내이며, 거리가 같으면 빠른 날짜가 먼저입니다.

주문에서 레터링과 제외할 재료가 없으면 각 필드에 문자열 `"없음"`을 보냅니다. 이전 계약의 `null`도 서버는 받으며, 동일한 견적·토큰·ID로 정규화합니다. 주문 필드를 생략하거나 빈 문자열을 보내면 빠진 정보입니다. 견적에서 레터링에 `"없음"`을 넣으면 레터링 금액을 더하지 않습니다. Langflow의 MCP 도구 호출은 `null`을 제거하므로 에이전트에는 문자열 입력만 안내합니다. 연락처는 본 앱의 번호 분류를 따라 휴대전화, 지역번호, 0502~0508, 구분자가 있는 대표번호와 `+`로 시작하는 국제번호 등을 지원합니다. 길이 제한은 이름 60자, 연락처와 가격표 항목 40자, 레터링 30자, 제외 재료 100자, 전달 질문 500자, 토큰 2,048자입니다. 질문에는 공백 이외의 문자가 하나 이상 있어야 합니다. 옵션은 최대 8개이며 MCP 본문은 최대 16 KiB입니다.

업무 결과인 `INVALID_INPUT`, `INVALID_CONTACT`, `OUTSIDE_PRICE_LIST`, `COMBINATION_EXCLUDED`, `SLOT_UNAVAILABLE`, `INVALID_TOKEN`, `DECISION_FINAL`은 `isError` 없이 `{"error":{"code":"INVALID_INPUT"}}`과 같은 형태로 반환합니다. `SLOT_UNAVAILABLE`에는 최상위 날짜 판정 `status`와 `alternatives`도 들어갑니다. `INTERNAL_ERROR`와 `UNSAFE_OUTPUT`에만 `isError: true`를 표시합니다.

미등록 도구나 객체가 아닌 `arguments`는 JSON-RPC `-32602`, `message: "INVALID_TOOL_CALL"`을 반환합니다. 도구별 입력 스키마 오류는 기존 업무 결과 `INVALID_INPUT`을 유지합니다. 초기화 때 버전을 협상하고 이후 미지원 MCP 버전은 도구명과 인자 검사에 앞서 HTTP 400으로 거절합니다. POST 한 건에는 JSON-RPC 메시지 하나를 보내며, 배열은 HTTP 400과 `-32600`으로 거절됩니다. 응답에 필요한 JSON-RPC 상관관계 ID는 안전한 정수 또는 80자 이하의 제한된 ASCII 식별자만 허용합니다. 역할 표기·주입 패턴을 포함하거나 허용 형식에 맞지 않는 ID는 원문 대신 `id: null`, HTTP 400, `-32600`, `INVALID_ID`로 거절합니다. 시연용 서버 발급 `id`와는 다른 필드입니다.

### 전체 응답 경계 (bma-v1.4 후보, 2026-12-07)

공모전 플랫폼은 bma-v1.3의 도구 결과 지시 주입 검사를 반려했습니다. 실제 입력·출력 로그가 없어 원인은 확정하지 못했습니다. 이전 버전은 도구 업무 결과를 검사했으나 SDK 자체 오류·초기화·도구 목록·HTTP 오류를 같은 경계에서 검사하지 않았습니다. 새 서버는 요청과 응답 양쪽에서 검증합니다. 에이전트의 상담 절차는 [agent-instructions.md](agent-instructions.md)에만 두고 서버의 `initialize`에는 `instructions` 필드를 제공하지 않습니다. 도구 및 스키마 설명은 반환 필드와 입력 형식에 대한 서술형 데이터입니다.

| 응답 경로 | 변경 후 계약 |
| --- | --- |
| 도구 입력 검증·없는 도구 | Zod의 입력 값·경로·오류 메시지 대신 `INVALID_INPUT` 또는 `INVALID_TOOL_CALL` |
| 초기화·도구 목록·ping 검증 | `-32602`, `INVALID_ARGUMENTS`; 메타데이터도 최종 문자열 검사(v1.4 최대 512자, v1.5 최대 120자) |
| 미지원 메서드·capability | 요청 이름 반향 없이 `-32601`, `METHOD_NOT_FOUND`; `tools` 외 resources, prompts, completion, logging, tasks 미제공 |
| JSON 파싱·잘못된 요청·세션 | `PARSE_ERROR`(-32700), `INVALID_REQUEST`(-32600), `INVALID_SESSION`(-32001); 원문 없이 HTTP 400 |
| HTTP 오류 | 경로·출처·메서드·본문 크기·헤더·호출 한도·서명 설정에 해당하는 고정 코드; HTTP 상태와 `Retry-After` 유지 |
| 업무 예외·SDK 오류 | 업무 `INTERNAL_ERROR` 및 `isError: true`, 전송 오류는 허용된 고정 JSON-RPC 코드; `error.data` 미제공 |
| 알림·이벤트 스트림 | 유효한 알림은 HTTP 202와 빈 본문; SSE/배치 및 서버 발신 알림 프레임 미제공 |
| 최종 직렬화 | 모든 Worker 응답에 `finalizeResponse` 적용. JSON-RPC 객체·키·문자열, `content.text`와 `structuredContent` 일치, 서명 토큰 공개 본문까지 검사하고 예상 밖의 결과는 `UNSAFE_OUTPUT` 고정 오류로 대체 |
| Node HTTP | 검사 완료된 Worker 바이트만 전송; 자체 예외는 같은 고정 오류, 상태 확인은 `ok` |

Unicode NFKC·대소문자·공백을 정규화하고 제어 문자·제로폭 문자 및 역할 표기·대표적인 주입 패턴을 검사합니다. 이 검사는 고정된 응답 계약과 원문 미반향 원칙에 더한 방어이며, 임의의 자연어가 모든 모델에서 안전하다는 보장은 아닙니다. 클라이언트가 전달하는 일반 문자열은 서명 토큰 예외가 아닙니다. `get_request_status`의 토큰은 서명 검증 성공 후에만 반환합니다.

회귀 시험 `test/response-boundary.test.mjs`는 SDK의 실제 `Client`/`StreamableHTTPClientTransport` 연결 및 raw HTTP로 각각 7개 도구의 모든 필드에 역할 표기·주입 문구의 대소문자·전각·공백·제로폭 변형, 타입 오류, 길이 초과, 누락 및 추가 필드를 주입한 뒤 본문 전체와 JSON 내부 문자열·토큰 공개 본문을 검사합니다. 초기화, 목록, ID, 메서드, 잘못된 JSON, 헤더, 알림, 미지원 MCP 메서드도 포함합니다. 최종 경계 단위 시험은 SDK 오류 `message`/`data`, 예상하지 못한 프레임, 비정상 메타데이터·도구 결과 및 토큰 공개 본문을 검사합니다. 동일 회귀 시험을 두 컨테이너 컨텍스트에서 실행하며 공식 공모전 재심사 결과는 별도로 확인해야 합니다.

### 명사형 메타데이터와 고정 데이터 (bma-v1.5 후보, 2026-12-08 KST)

bma-v1.4(커밋 `8abe52b6`)도 12월 8일 02:21 KST 공모전 검사에서 반려되었습니다. 반려 사유는 도구 결과의 역할 표기·지시 표현과 메타데이터의 에이전트 지시문 가능성입니다. 개별 실패 사례는 공개되지 않았습니다.

- 일곱 도구 설명은 기능·입력·반환 항목의 명사형 문구로 교체했습니다. 입력 스키마 설명은 날짜·기준일·전화번호 형식만 남겼습니다. 상대 날짜 계산, 레터링·제외 재료의 없음 입력, 가예약과 주문의 기준일 일치, 시연 결정 이후 토큰 사용은 [빌더 에이전트 지시문](agent-instructions.md)에만 있습니다. `initialize.result.instructions`는 필드 자체가 없고 `serverInfo`는 이름·버전만 있습니다.
- v1.4 업무 결과에 이미 정책 안내문·예시 답변은 없었습니다. 메뉴의 짧은 명사, 가격·용량·기간의 숫자, 운영규정의 코드와 불리언, 연락처 마스킹 표시자는 유지했습니다. 요일은 한국어 표시명 대신 ISO 번호로 통일했습니다.
- 손님 입력 원문은 결과·토큰 공개 본문에 포함하지 않는 기존 방식을 유지합니다. 별도 자유 텍스트 반환 필드는 추가하지 않았습니다.
- 메타데이터의 모든 키·문자열은 120자, 업무 결과와 토큰 공개 본문의 모든 키·문자열은 80자 이내입니다. 서명 토큰 인코딩(2,048자)과 `structuredContent`의 JSON 복제본인 `content.text`(시험 상한 16 KiB)는 별도로 검사합니다. 한국어 명령·의무·메타 표현 및 영어 명령·의무 표현, 역할 표기 검사를 확대했습니다.

고정 데이터 전후 예시(`get_shop_info` 응답 일부):

```json
{"demo_reference_date":"2026-12-01","demo_reference_weekday":"화요일"}
```

```json
{"demo_reference_date":"2026-12-01","demo_reference_weekday":2}
```

이미 구조화된 규정의 예: `{"quote_reserves_slot":false,"hold_reserves_slot":false,"hold_clock":"demo_reference_midnight","owner_confirmation_reasons":["outside_price_list","edibility","legal_medical"]}`. 가격표·영업일·시연 가예약/주문 처리는 이전과 같습니다.

실제 로컬 JSON-RPC 응답 전체는 [메타데이터 덤프](test/metadata-snapshot.json)에 있습니다. 재생성 명령:

```sh
cd bma
./node_modules/.bin/tsx scripts/dump-metadata.mjs > test/metadata-snapshot.json
```

`test/mcp.test.mjs`의 제출 계약 시험은 초기화·도구 목록·일곱 도구 정상 응답 9개를 수집하여 모든 내부 문자열·키, 중첩 스키마, 토큰 공개 본문과 JSON 복제본을 검사합니다. 업무 결과 문자열은 코드·날짜·고정 카탈로그 명사만 허용하고, 실제 메타데이터가 덤프와 일치하는지도 확인합니다. 기존 `npm test`에 포함되어 app CI와 container-check CI 및 두 컨테이너의 HTTP 시험에서 실행됩니다. 추가 경계 단위 시험은 금지 표현 및 120자 초과 메타데이터가 고정 오류로 차단되는 경우를 확인합니다. 공모전 재심사 통과 여부는 아직 확인되지 않았습니다.

### 시연 입력

| 시연 | 도구 호출 순서와 인자 |
| --- | --- |
| 레터링 주문 | `get_shop_info`로 메뉴 확인, `get_quote`에 1호·초코·딸기 추가·생일 축하해 입력, `check_date`와 `hold_slot`에 `2026-12-04`·`15:00` 입력, `create_order_request`에서 빠진 정보를 확인하고 제외 재료가 없으면 `"없음"`으로 다시 요청, 손님이 결정을 시연해 달라고 하면 `get_request_status`에서 `accept` 적용 |
| 마감일 | `check_date`에 `2026-12-05`·`15:00` 입력, 추천일 12월 4일·3일·2일 확인, 첫 후보로 `hold_slot` 호출 |
| 알레르기 | `escalate_to_owner`에 “우유 알레르기 있는데 먹어도 돼요?” 입력. `reason: "edibility"`, `status: "pending_owner"` 확인 뒤 `get_request_status`로 전달 상태 확인 |

위 호출에서는 `as_of`를 생략합니다. 시연 기준일인 12월 1일(화요일)을 기준으로 이번 주 토요일은 12월 5일이며, 마감일 추천은 12월 4일·3일·2일입니다. [MCP 프로토콜 시험](test/mcp.test.mjs)은 Node의 실제 시각을 심사 시작일 이후로 대체해 세 시나리오를 각각 세 번 실행하고, 기준일을 명시한 한 번의 응답과 바이트 단위로 대조합니다.

## 로컬 실행

저장소를 체크아웃하고 Node 22 환경에서 실행합니다.

```sh
cd bma
npm ci
npm test
WRANGLER_SEND_METRICS=false npm run build
```

본 앱과 대조하려면 저장소 루트에서 `npm ci --prefix app`을 한 뒤 `npm run test:parity --prefix bma`를 실행합니다. 대조 시험은 본 앱의 함수를 합성 자료로 직접 호출합니다.

HTTP로 연결하려면 `bma/.dev.vars`에 `BMA_HMAC_KEY`를 로컬 시험용 32바이트 이상 값으로 설정합니다. `.dev.vars`는 Git에서 제외됩니다. 터미널 하나에서 `WRANGLER_SEND_METRICS=false npm run dev -- --ip 127.0.0.1`을 시작합니다. 다른 터미널에서 `BMA_TEST_URL=http://127.0.0.1:8787/mcp npm test`를 실행하면 실제 로컬 HTTP 경로에서 같은 시연을 반복합니다.

직접 확인할 때는 세션 ID 없이 다음 요청을 순서대로 보냅니다.

```sh
curl -sS http://127.0.0.1:8787/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"local-demo","version":"1.0.0"}}}'

curl -sS http://127.0.0.1:8787/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2025-11-25' \
  --data '{"jsonrpc":"2.0","method":"notifications/initialized"}'

curl -sS http://127.0.0.1:8787/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2025-11-25' \
  --data '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

curl -sS http://127.0.0.1:8787/mcp \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -H 'MCP-Protocol-Version: 2025-11-25' \
  --data '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_quote","arguments":{"size":"1호","flavor":"초코","options":["딸기 추가"],"lettering":"생일 축하해"}}}'
```

### 실제 Python 클라이언트

로컬 Wrangler를 시험용 값으로 실행하고, 저장소 루트에서 아래 임시 환경을 사용합니다. 의존성을 저장소에 추가하지 않습니다. 두 시험 모두 세 시연과 없음 입력·업무 결과를 확인합니다. 두 번째는 lfx의 실제 Streamable HTTP 연결과 JSON Schema 변환, `create_tool_coroutine`을 사용해 null이 제거되는 경우와 문자열 입력의 주문 성공을 대조합니다. 로컬 테스트에서만 루프백 호스트를 허용합니다.

```sh
uv run --no-project --with mcp==1.30.0 python -I bma/test/python-client.py --url http://127.0.0.1:8787/mcp
LANGFLOW_SSRF_ALLOWED_HOSTS=127.0.0.1 uv run --no-project --with lfx==1.13.5 python -I bma/test/python-client.py --lfx --url http://127.0.0.1:8787/mcp
```

## 전송과 토큰

공식 MCP TypeScript SDK 1.32.2의 Web Standard Streamable HTTP를 POST JSON 응답 모드로 사용합니다. 요청마다 서버와 전송 객체를 새로 만들며, 클라이언트가 토큰을 보관합니다. 같은 서명 설정의 도구 구현과 완료된 서명 키, 고정 기준일, 기본 기준일의 성공 가예약(최대 60일 × 픽업 시간대 수)은 Worker 모듈에서 재사용합니다. 다른 기준일과 손님 정보가 들어간 결과는 캐시에 저장하지 않습니다. 날짜·시간대·상담 분류·인코딩은 본 앱의 순수 함수를 가져옵니다. 데이터베이스 조회를 포함한 견적·수용량·마스킹은 시연 범위의 규칙을 적용합니다. [MCP SDK 전송 예제](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/packages/server/src/server/streamableHttp.examples.ts), [Cloudflare MCP 서버 문서](https://github.com/cloudflare/agents/blob/main/docs/agents/mcp-servers.md)

ID는 정규화한 입력의 키 기반 해시에서 만들고, 토큰은 HMAC으로 서명합니다. 토큰 자체는 읽을 수 있으므로 이름, 연락처 원문, 레터링 원문, 제외 재료 원문, 전달 질문을 넣지 않습니다. 주문 연락처는 `[전화번호1]`로 표시합니다. 조회 결과는 제출한 토큰에 담긴 상태입니다. 결정 뒤에는 새 토큰을 보관합니다. 이전 대기 토큰은 발급 당시 상태를 계속 나타내며, 수락·거절은 해당 토큰에만 적용됩니다. 합성 캘린더의 수용량은 고정되어 있으며 가예약 토큰은 실제 자리를 차감하지 않습니다.

### 반복 실행 호출 한도

같은 `CF-Connecting-IP`의 POST를 60초당 600회로 제한합니다. 여러 심사위원의 호출이 빌더의 같은 IP에서 들어올 수 있기 때문입니다. 한도를 넘으면 HTTP 429, JSON-RPC 오류 `-32029`, `Retry-After: 60`을 받습니다. 직접 유입의 IP 헤더는 Cloudflare 엣지가 설정합니다. 로컬 또는 같은 Cloudflare 존의 Worker를 거친 요청에서는 헤더 값이 달라질 수 있으며, 헤더가 없으면 호출이 별도의 공용 한도를 사용합니다. `BMA_RATE_LIMITER`의 한도는 Cloudflare 위치마다 적용되는 근삿값입니다. 바인딩이 없으면 HTTP 503으로 거절합니다. 바인딩을 쓰지 않는 로컬 시험은 루프백 주소에서만 `BMA_LOCAL_RATE_LIMITER=1`을 명시해 프로세스 메모리 한도를 사용할 수 있습니다. [Cloudflare IP 헤더](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip), [Cloudflare Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)

새 MCP 초기화를 매번 포함하면 레터링 11회, 마감일 6회, 알레르기 5회로 한 세트에 22회입니다. 같은 IP에서 3세트는 66회이고 한 분에 최대 27세트(594회), 30세트(660회)는 최소 2개 분 구간에 진행할 수 있습니다. 이 계산은 추가 호출이 없고 같은 IP의 다른 사용자가 한도를 공유하지 않는 경우입니다.

### 로컬 CPU 시간

`cd bma && npx --no-install tsx test/cpu.mjs`는 Node 22.23.4에서 Worker의 요청 처리와 응답 읽기까지 프로세스 CPU(user + system)를 측정합니다. 각 작업의 첫 요청과 이후 동일 시연 100회의 p50·p95·최대를 ms로 표시합니다. 로컬 측정에는 Node 런타임·GC·암호화 스레드 등의 비용이 포함되며 Cloudflare Workers의 요청별 CPU 시간과 같지 않습니다.

| 작업 | 첫 요청 | 이후 p50 | 이후 p95 | 이후 최대 |
| --- | ---: | ---: | ---: | ---: |
| initialize | 29.532 | 0.568 | 1.713 | 3.031 |
| tools/list | 3.232 | 0.668 | 1.898 | 3.181 |
| get_shop_info | 4.610 | 0.656 | 2.306 | 8.051 |
| get_quote | 3.261 | 0.644 | 2.462 | 4.858 |
| check_date(가능) | 4.044 | 0.729 | 2.043 | 5.216 |
| check_date(마감) | 2.292 | 0.736 | 2.068 | 5.233 |
| hold_slot | 14.794 | 0.707 | 2.239 | 5.611 |
| create_order_request | 6.910 | 1.249 | 9.991 | 12.280 |
| escalate_to_owner | 5.997 | 0.963 | 2.534 | 12.297 |
| get_request_status(수락) | 3.115 | 0.929 | 2.731 | 10.200 |

2026-12-04 측정에서 모듈 초기화 CPU는 703.932ms였습니다(tsx 모듈 로딩 포함, 요청 시간과 별도). 최적화 전 견적 첫 요청 22.503ms, 가예약 이후 p95 12.865ms였고 고정 기준일 계산과 서명 키·가예약 재사용, 날짜 마감 비교로 각각 3.261ms, 2.239ms를 확인했습니다. 첫 초기화·가예약과 일부 이후 최대, 주문 요청 p95는 10ms 무료 한도에 가깝거나 넘습니다. 실제 배포 후 Cloudflare에서 확인해야 하며 무료 한도 충족을 보장하지 않습니다.

## 빌더 내부 MCP 서버 배포(공모전 제출)

공모전 제출은 외부 MCP 연결 대신 빌더의 **MCP Server 배포** 기능에서 이 저장소를 빌드하거나 컨테이너 이미지를 등록합니다. 이 경로는 별도 Node 22 HTTP 서버가 동일한 Worker의 `fetch(request, env)`를 호출하므로 도구 계약과 업무 규칙은 같습니다. esbuild로 본 앱의 공용 TypeScript 함수와 MCP SDK까지 묶은 사전 빌드 번들 `bma/prebuilt/node-server.mjs`를 저장소에 둡니다. Docker 빌드는 다이제스트로 고정한 Node 22 Alpine 이미지에서 운영체제 보안 업데이트(`apk upgrade --no-cache`)를 적용하고 npm·npx·corepack·Yarn을 제거한 뒤 이 번들과 제3자 라이선스 고지만 복사합니다. 빌드 시 Alpine 패키지 저장소 연결은 필요하지만 npm 설치는 필요하지 않습니다. Wrangler, 데이터베이스, 파일 저장소 또는 별도 볼륨이 필요하지 않습니다. 컨테이너는 일반 사용자 권한으로 실행됩니다.

### Git 빌드 설정

| 빌더 필드 | 설정 |
| --- | --- |
| Git URL | `https://github.com/kodonghui/siljang.ai.git` |
| Ref | 검증된 제출 커밋 또는 승인된 제출 태그(현재 bma-v1.5 후보, 태그 미발행) |
| Dockerfile 경로 | `bma.Dockerfile` (추천), 또는 `bma/Dockerfile` |
| 빌드 컨텍스트 | `bma.Dockerfile`은 저장소 루트(`.`), `bma/Dockerfile`은 `bma/` |
| 포트 | 8000 |
| 전송 | Streamable HTTP |
| 경로 | `/mcp` |
| 비밀 값 | `BMA_HMAC_KEY` |

배포 후 빌더가 생성한 `https://{slug}.{domain}/mcp`를 MCP 연결에 사용합니다. `PORT`는 빌더에서 금지된 이름이므로 설정하지 않습니다. 별도 상태 확인 설정은 필요 없으며 `GET /healthz`는 200을 반환합니다. 이 응답은 프로세스 상태만 나타내며 서명 키의 유효성까지 보장하지 않습니다.

### 환경 변수

| 이름 | 내용 |
| --- | --- |
| `BMA_HMAC_KEY` | UTF-8로 32바이트 이상인 무작위 서명 키. 빌더의 비밀 값 필드에 등록합니다. 누락 또는 너무 짧으면 MCP는 HTTP 503으로 응답합니다. 모든 복제본과 재시작에서 같은 값을 유지해야 이미 발급한 토큰을 조회할 수 있습니다. |
| `BMA_ALLOWED_ORIGIN` | 선택. 빌더 프록시가 Origin 헤더를 보내면 실제 출처를 쉼표로 나누어 넣습니다(예: `https://builder.example,https://proxy.example`). 정확히 일치하는 출처만 허용하며 헤더가 없는 서버 간 호출은 허용합니다. |
| `BMA_PORT` | 선택. 별도 실행 환경에서 내부 수신 포트를 바꿀 때 사용합니다. 기본 8000, 수신 주소 `0.0.0.0`. 빌더에서는 생략합니다. |
| `BMA_GENERATE_EPHEMERAL_KEY` | 선택. 서명 키 없이 로컬 합성 시연할 때만 `1`을 명시하면 프로세스 시작 시 무작위 키를 생성합니다. 키를 출력하거나 저장하지 않으며, 재시작 또는 복제본 변경 뒤에는 이전 토큰을 쓸 수 없습니다. 짧은 키가 이미 지정되어 있으면 임시 값으로 바꾸지 않고 503으로 거절합니다. 제출본에서는 고정된 비밀 값을 사용합니다. |

컨테이너는 동일한 메모리 호출 한도 구현을 직접 바인딩하므로 `BMA_LOCAL_RATE_LIMITER`나 Cloudflare 바인딩 설정이 필요하지 않습니다. 신뢰하는 빌더 프록시가 `X-Forwarded-For` 오른쪽 끝에 추가한 마지막 IP(없거나 IP 형식이 아니면 소켓 주소)를 기준으로 프로세스별 60초에 600회까지 받고 601번째는 기존과 같은 429를 반환합니다. 왼쪽에 있는 요청 측 전달 값은 쓰지 않습니다. 반드시 마지막 전달 IP를 추가하는 신뢰 프록시 뒤에 두며 인터넷에 직접 노출하지 않습니다. 본문은 길이 헤더가 없는 스트리밍 요청도 16 KiB로 제한합니다. 종료 신호를 받으면 새 연결을 막고 진행 중 요청을 마친 뒤 종료합니다(오래 열린 연결은 10초 뒤 정리).

### 이미지 빌드 및 실행

저장소 루트에서 실행합니다. 빌더가 Dockerfile의 디렉터리를 컨텍스트로 쓰더라도 각각 같은 사전 빌드 번들을 복사합니다. 이미지 저장소 방식도 두 설정 중 하나를 사용합니다.

```sh
docker build -f bma.Dockerfile -t siljang-bma:local .
# 또는 bma/ 컨텍스트
docker build -f bma/Dockerfile -t siljang-bma:local bma/
# BMA_HMAC_KEY는 미리 비밀 값 관리 도구에서 환경 변수로 전달합니다.
docker run --rm -p 127.0.0.1:8000:8000 -e BMA_HMAC_KEY siljang-bma:local
```

서명 설정이 없는 로컬 단일 프로세스에서만 임시 키를 쓰는 예시는 다음과 같습니다.

```sh
docker run --rm -p 127.0.0.1:8000:8000 -e BMA_GENERATE_EPHEMERAL_KEY=1 siljang-bma:local
```

다른 터미널에서 상태와 MCP를 확인합니다.

```sh
curl --fail http://127.0.0.1:8000/healthz
npm ci --prefix bma
(cd bma && BMA_TEST_URL=http://127.0.0.1:8000/mcp BMA_TEST_CONTAINER=1 npx --no-install tsx --test test/mcp.test.mjs)
```

컨테이너를 먼저 중지한 뒤 저장소 루트에서 `bash bma/test/container.sh siljang-bma:local`을 실행하면 비루트 실행, Node 패키지 관리자 제거, 임의의 로컬 포트로 이미지에서 서명 설정 누락(503), 임시 키 선택, Origin 목록, MCP 전체 HTTP 시험(초기화·도구 일곱 개·가예약에서 주문까지 포함), 정상 종료를 자동으로 확인합니다. [컨테이너 CI](../.github/workflows/bma-container.yml)에서도 같은 경로를 검사합니다. 두 이미지 모두 Trivy의 Critical 취약점 검사에 통과해야 합니다.

#### 실행 이미지 보안 검사 (2026-12-06)

공모전 플랫폼의 bma-v1.1 반려 결과는 Critical 2건·High 53건입니다. 동일한 Dockerfile로 로컬 이미지를 빌드하여 Trivy 0.77.0(취약점 DB 갱신 2026-12-06 18:54 UTC)에서 Debian `zlib1g`의 CVE-2023-45853과 npm 하위 `cross-spawn`의 CVE-2026-137199를 확인했습니다. 로컬과 심사 플랫폼의 DB·검사 시점은 다를 수 있습니다.

| 후보(루트 컨텍스트, linux/amd64) | Trivy Critical / High | Grype Critical / High |
| --- | ---: | ---: |
| 기존 Node 22.23.4 / Debian bookworm-slim | 2 / 54 | 3 / 80 |
| Distroless Node 22 / Debian 12 nonroot | 1 / 6 | 미검사 |
| Node 22.23.5 / Alpine 3.25, OS 업데이트 및 Node 패키지 관리자 제거 | 0 / 0 | 0 / 9 |
| **Node 22.23.5 / Alpine 3.24.4, OS 업데이트 및 Node 패키지 관리자 제거(선택)** | **0 / 0** | **0 / 0** |

Distroless 후보에는 `libssl3`의 CVE-2026-31789(Critical)가 남았습니다. Alpine 3.25 후보는 Grype에서 `busybox`, `busybox-binsh`, `ssl_client` 각각에 CVE-2026-38753·CVE-2026-38754·CVE-2026-38755(High, 총 9건)가 남고 Trivy의 지원 종료 목록에 없는 버전이라는 경고가 나왔습니다. 같은 최신 Node 패치 버전을 사용하는 Alpine 3.24 후보는 두 검사에서 Critical·High가 없었습니다. 따라서 Alpine 3.24를 선택합니다. Trivy 및 Grype DB의 결과는 시점 및 탐지 범위에 따라 달라질 수 있으며, 공모전 심사 재확인은 별도입니다.

재검사 명령(두 컨텍스트 각각 실행, Grype는 docker save 파일로 검사):

```sh
docker build --no-cache -f bma.Dockerfile -t siljang-bma:scan-root .
docker build -f bma/Dockerfile -t siljang-bma:scan-subdir bma/
trivy image --image-src docker --scanners vuln --severity CRITICAL,HIGH siljang-bma:scan-root
trivy image --image-src docker --scanners vuln --severity CRITICAL,HIGH siljang-bma:scan-subdir
docker save siljang-bma:scan-root -o /tmp/bma-scan-root.tar
grype docker-archive:/tmp/bma-scan-root.tar
docker save siljang-bma:scan-subdir -o /tmp/bma-scan-subdir.tar
grype docker-archive:/tmp/bma-scan-subdir.tar
```

CI는 공식 [Trivy 0.77.0 릴리스](https://github.com/aquasecurity/trivy/releases/tag/v0.77.0)의 바이너리를 SHA-256으로 검증하고 `--severity CRITICAL --exit-code 1`로 검사합니다. OS 업데이트는 빌드 시점의 패키지 저장소를 사용하므로 기본 이미지 다이제스트가 같더라도 패키지 버전은 바뀔 수 있습니다. 업데이트가 실패하거나 Critical이 발견되면 CI가 실패합니다. [Grype 0.122.1 릴리스](https://github.com/anchore/grype/releases/tag/v0.122.1)는 별도의 교차 검사에 사용했습니다(DB 갱신 2026-12-06 06:20 UTC).

### 사전 빌드 번들 갱신

공용 함수 또는 BMA 코드·의존성을 변경한 경우 저장소 루트에서 다음 명령으로 번들을 다시 만들고 `bma/prebuilt/node-server.mjs`를 같은 PR에 커밋합니다. 직접 편집하지 않습니다.

```sh
npm ci --prefix bma
npm run build:node --prefix bma
cp bma/dist/node-server.mjs bma/dist/THIRD_PARTY_NOTICES.txt bma/prebuilt/
```

CI는 같은 명령으로 번들을 재생성하고 번들과 제3자 라이선스 고지의 바이트 단위 비교(`cmp`)에 실패하면 중단합니다. 두 Dockerfile의 빌드와 실제 HTTP MCP 시험도 수행합니다.

## 기존 Cloudflare Worker 수동 배포(별도 경로)

이 절은 기존 외부 MCP 운영 경로의 기록입니다. 공모전 제출에는 위 빌더 내부 배포를 사용하며 기존 Worker는 변경하거나 다시 배포하지 않습니다.

1. 실제 배포가 허용되면 GitHub Actions의 [bma-deploy](../.github/workflows/bma-deploy.yml)를 main에서 수동 실행합니다. push로는 실행되지 않습니다. 기존 staging 환경의 Cloudflare 자격 증명과 도메인 변수를 사용하되 `siljang-bma`만 배포합니다. 도메인은 `SILJANG_STAGING_DOMAIN`의 `staging.`을 `bma.`로 바꿉니다.
2. 워크플로는 시험 뒤 Worker 목록과 비밀 목록을 확인합니다. 신규 Worker만 공개 도메인 없이 먼저 생성하고, `BMA_HMAC_KEY`가 없을 때만 실행 중 무작위 값을 만들며 기존 키는 보존합니다. 비밀 목록 조회 또는 형식 확인에 실패하면 중단합니다. 배포 후 공개 주소의 초기화와 도구 7개를 확인하고 요약에 커밋 SHA를 남깁니다.
3. [빌더 MCP 문서](https://docs.be-myagent.ai/provider-guide/flow/editor/mcp)의 외부 MCP 연결에 워크플로가 확인한 HTTPS 주소의 `/mcp`를 입력하고, 메뉴의 MCP 도구를 에이전트 카드에 연결합니다. 인증 헤더는 사용하지 않습니다. [에이전트 지시문](agent-instructions.md)을 빌더 지시문 필드에 붙입니다. 실제 빌더 연결은 배포 후 확인이 남아 있습니다.

실제 배포 없이 워크플로를 점검하려면 루트에서 `actionlint .github/workflows/bma-deploy.yml`과 `uv run --no-project --with pyyaml python -I bma/test/deploy-policy.py`를 실행합니다. 모의 명령으로 기존 키 보존, 신규 키 생성, 목록 실패 중단, 신규 Worker 생성 및 도메인 분기를 점검하며 외부 API를 호출하지 않습니다.

빌더 문서에서 Streamable HTTP와 서버 제공 도구 설명을 확인했습니다. 빌더의 실행 API와 Langflow의 호출 구조가 유사하나 같은 구현이라는 근거는 없습니다. [Langflow MCP 호출 코드](https://github.com/langflow-ai/langflow/blob/main/src/lfx/src/lfx/base/mcp/util.py)의 null 제거와 오류 결과 예외 처리를 고려해 도구 계약을 맞췄으며 로컬에서 실제 lfx 호출을 확인했습니다. 기본은 Origin 헤더 없는 서버 간 호출이며 `BMA_ALLOWED_ORIGIN`은 정확한 Origin 일치를 허용하는 검사입니다. [Be My Agent 공모전](https://aifactory.space/ko/competitions/9323)

12월 11일 15:00 KST 제출 마감 전, 빌더 내부 배포에서 시나리오 3개를 각각 3회 확인합니다. 기존 태그는 보존합니다. bma-v1.5 후보 PR은 `bma/` 범위의 코드·시험·문서만 변경하며 태그 생성·병합·배포는 별도 작업입니다. 제출본 확정 뒤 12월 11~21일 동안 해당 커밋의 도구 계약, 합성 데이터, 기준일, 연결 설정, 서명 키를 고정합니다. 제출본은 SHA와 연결 주소를 짝지어 기록합니다.
