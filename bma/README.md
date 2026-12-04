# 실장님 라이트 · Be My Agent MCP 서버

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

도구별 JSON Schema는 `tools/list`에서 조회합니다. `tools/call` 결과는 `structuredContent`와 같은 JSON을 담은 `content[0].text`에 제공됩니다. 성공 필드는 다음 표의 스키마를 사용합니다.

| 도구 | 입력 | 출력 |
| --- | --- | --- |
| `get_shop_info` | 빈 객체 | 가게명, 소개, 통화, 메뉴, 캘린더, 견적·가예약 시간, 운영규정, `demo_reference_date`, `demo_reference_weekday` |
| `get_quote` | `size`, `flavor`, 선택 `options`, `lettering`, `as_of` | `amount`, `currency`, `valid_until`, `message` |
| `check_date` | `date`, `time`, 선택 `as_of` | `date`, `time`, `available`, `status`, `alternatives`, `message` |
| `hold_slot` | `date`, `time`, 선택 `as_of` | `id`, `token`, `date`, `time`, `status`, `expires_at`, `message` |
| `create_order_request` | `hold_token`, 주문 필드 `name`, `contact`, `size`, `flavor`, `lettering`, `excluded_ingredients`, 선택 `options`, `as_of` | 성공 시 `id`, `token`, `status`, `date`, `time`, `amount`, `currency`, `size`, `flavor`, `options`, `contact_masked`, `message`. 필수 정보가 비어 있으면 `status`가 `missing_fields`이며, `missing_fields`와 `message`를 반환 |
| `escalate_to_owner` | `question`, 선택 `as_of` | `id`, `token`, `status`, `reason`, `requested_at`, `message`, `example_owner_reply` |
| `get_request_status` | `token`, 선택 `simulate_owner_decision` (`accept` 또는 `reject`) | `id`, `token`, `kind`, `status`, `message`, 서명된 주문 또는 전달 요약 |

`date`·`as_of`는 `YYYY-MM-DD`(2000~2099년) 형식의 실제 달력 일자이며, `time`은 `HH:MM`입니다. **`as_of`의 기본값은 시연 기준일인 2026-12-01(화요일)**입니다. 기본값과 명시한 날짜 모두 서울 시각 00:00으로 고정하며, 실제 실행 시각은 견적·픽업·가예약·주문 요청·인계의 시간 계산에 사용하지 않습니다. 에이전트는 `get_shop_info`의 `demo_reference_date`와 `demo_reference_weekday`를 보고 "오늘", "이번 주 토요일" 같은 상대 날짜를 계산해 `check_date`와 `hold_slot`의 `date` 필드에 `YYYY-MM-DD`로 입력합니다. 시연에서는 `as_of`를 생략하며 실제 오늘 날짜나 픽업 날짜는 `as_of`에 넣지 않습니다. 서버는 상대 날짜 문자열을 해석하지 않습니다.

같은 서명 키와 입력이면 `as_of` 생략과 `as_of=2026-12-01` 명시의 응답(토큰과 ID 포함)이 같습니다. 가예약과 주문 요청에서 한쪽만 생략해도 같은 기준일이면 성공하며 다른 기준일을 섞으면 `INVALID_TOKEN`을 반환합니다. 다른 날짜를 명시할 때는 두 호출에 모두 같은 날짜를 사용합니다. 이전 버전에서 명시한 기준일로 발급한 시연 가예약 토큰은 그대로 사용할 수 있습니다. `valid_until`은 기준일 자정부터 24시간 뒤, `expires_at`은 30분 뒤를 표시합니다. 시연 토큰은 실제 자리를 확보하지 않으며 실제 시간에 따른 만료도 없습니다. 픽업 날짜 추천은 요청 날짜에서 앞뒤 14일 이내이며, 거리가 같으면 빠른 날짜가 먼저입니다.

주문에서 레터링과 제외할 재료가 없으면 각 필드에 `null`을 보냅니다. 연락처는 본 앱의 번호 분류를 따라 휴대전화, 지역번호, 0502~0508, 구분자가 있는 대표번호와 `+`로 시작하는 국제번호 등을 지원합니다. 길이 제한은 이름 60자, 연락처와 가격표 항목 40자, 레터링 30자, 제외 재료 100자, 전달 질문 500자, 토큰 2,048자입니다. 질문에는 공백 이외의 문자가 하나 이상 있어야 합니다. 옵션은 최대 8개이며 MCP 본문은 최대 16 KiB입니다.

도구 오류는 `isError: true`와 함께 `code`, 한국어 `message`를 반환합니다. 가능한 코드는 `INVALID_INPUT`, `INVALID_CONTACT`, `OUTSIDE_PRICE_LIST`, `COMBINATION_EXCLUDED`, `SLOT_UNAVAILABLE`, `INVALID_TOKEN`, `DECISION_FINAL`, `INTERNAL_ERROR`입니다. `SLOT_UNAVAILABLE`에는 날짜 판정 `status`와 `alternatives`도 들어갑니다.

미등록 도구나 객체가 아닌 `arguments`는 JSON-RPC `-32602`를 반환합니다. 초기화 때 버전을 협상하고 이후 미지원 MCP 버전은 도구명과 인자 검사에 앞서 HTTP 400으로 거절합니다. POST 한 건에는 JSON-RPC 메시지 하나를 보내며, 배열은 HTTP 400과 `-32600`으로 거절됩니다.

### 시연 입력

| 시연 | 도구 호출 순서와 인자 |
| --- | --- |
| 레터링 주문 | `get_shop_info`로 메뉴 확인, `get_quote`에 1호·초코·딸기 추가·생일 축하해 입력, `check_date`와 `hold_slot`에 `2026-12-04`·`15:00` 입력, `create_order_request`에서 빠진 정보를 확인하고 다시 요청, `get_request_status`에서 `accept` 적용 |
| 마감일 | `check_date`에 `2026-12-05`·`15:00` 입력, 추천일 12월 4일·3일·2일 확인, 첫 후보로 `hold_slot` 호출 |
| 알레르기 | `escalate_to_owner`에 “우유 알레르기 있는데 먹어도 돼요?” 입력. 안내 문구와 예시 답변 확인 뒤 `get_request_status`로 전달 상태 확인 |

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

## 전송과 토큰

공식 MCP TypeScript SDK 1.32.2의 Web Standard Streamable HTTP를 POST JSON 응답 모드로 사용합니다. 요청마다 서버와 전송 객체를 새로 만들며, 클라이언트가 토큰을 보관합니다. Cloudflare Agents의 무상태 처리기도 후보였으며, 현재 계약은 SDK와 Wrangler만으로 재현할 수 있습니다. 날짜·시간대·상담 분류·인코딩은 본 앱의 순수 함수를 가져옵니다. 데이터베이스 조회를 포함한 견적·수용량·마스킹은 시연 범위의 규칙을 적용합니다. [MCP SDK 전송 예제](https://github.com/modelcontextprotocol/typescript-sdk/blob/main/packages/server/src/server/streamableHttp.examples.ts), [Cloudflare MCP 서버 문서](https://github.com/cloudflare/agents/blob/main/docs/agents/mcp-servers.md)

ID는 정규화한 입력의 키 기반 해시에서 만들고, 토큰은 HMAC으로 서명합니다. 토큰 자체는 읽을 수 있으므로 이름, 연락처 원문, 레터링 원문, 제외 재료 원문, 전달 질문을 넣지 않습니다. 주문 연락처는 `[전화번호1]`로 표시합니다. 조회 결과는 제출한 토큰에 담긴 상태입니다. 결정 뒤에는 새 토큰을 보관합니다. 이전 대기 토큰은 발급 당시 상태를 계속 나타내며, 수락·거절은 해당 토큰에만 적용됩니다. 합성 캘린더의 수용량은 고정되어 있으며 가예약 토큰은 실제 자리를 차감하지 않습니다.

### 반복 실행 호출 한도

같은 `CF-Connecting-IP`의 POST를 60초당 60회로 제한합니다. 한도를 넘으면 HTTP 429, JSON-RPC 오류 `-32029`, `Retry-After: 60`을 받습니다. 직접 유입의 IP 헤더는 Cloudflare 엣지가 설정합니다. 로컬 또는 같은 Cloudflare 존의 Worker를 거친 요청에서는 헤더 값이 달라질 수 있으며, 헤더가 없으면 호출이 별도의 공용 한도를 사용합니다. `BMA_RATE_LIMITER`의 한도는 Cloudflare 위치마다 적용되는 근삿값입니다. 바인딩이 없으면 HTTP 503으로 거절합니다. 바인딩을 쓰지 않는 로컬 시험은 루프백 주소에서만 `BMA_LOCAL_RATE_LIMITER=1`을 명시해 프로세스 메모리 한도를 사용할 수 있습니다. [Cloudflare IP 헤더](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip), [Cloudflare Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)

새 MCP 초기화를 매번 포함하면 레터링 11회, 마감일 6회, 알레르기 5회로 한 세트에 22회입니다. 같은 IP에서 3세트를 한꺼번에 실행하면 66회여서 한도를 넘습니다. 한 분에 2세트(44회)씩 실행하면 3세트는 2개 분 구간, 30세트(660회)는 15개 분 구간에 진행할 수 있습니다. 이 계산은 추가 호출이 없고 같은 IP의 다른 사용자가 한도를 공유하지 않는 경우입니다.

## 배포 절차와 빌더 연결

1. 실제 배포가 허용된 뒤 `bma/`에서 위 시험과 로컬 HTTP 시연을 실행합니다.
2. Cloudflare Workers의 `siljang-bma`에 `BMA_HMAC_KEY` 바인딩을 비밀 값으로 지정합니다. Wrangler를 사용할 경우 대상 이름을 확인한 뒤 `npx --no-install wrangler secret put BMA_HMAC_KEY`로 입력합니다. 이 명령은 Worker가 없으면 생성할 수 있으므로 배포 시점에만 실행합니다.
3. 같은 폴더에서 `npx --no-install wrangler deploy`로 배포하고, 발급된 HTTPS 주소의 `/mcp`에 합성 입력으로 연결을 확인합니다. DB와 Durable Object 바인딩은 필요 없습니다.

12월 4일 공개되는 빌더 문서에서 MCP 버전·전송 방식, 등록 주소 형식, 인증 및 Origin 정책, 구조화 응답 사용 여부를 확인합니다. 전송에 차이가 있으면 [Worker 진입점](src/worker.mjs)과 [프로토콜 시험](test/mcp.test.mjs)을 갱신합니다. 브라우저 직접 연결이 필요하면 문서가 정한 출처와 CORS preflight를 적용합니다. 현재 기본은 Origin 헤더 없는 서버 간 호출이며, `BMA_ALLOWED_ORIGIN`은 정확한 Origin 일치를 허용하는 서버 검사입니다. 도구 스키마나 설명에 빌더 제약이 있으면 [도구 정의](src/tools.mjs)와 예시를 함께 갱신합니다. [Be My Agent 공모전](https://aifactory.space/ko/competitions/9323)

12월 11일 15:00 KST 제출 마감 전, 빌더에서 시나리오 3개를 각각 3회 확인합니다. 제출에 사용한 커밋에 `bma-v1` 태그를 붙이고 12월 11~21일 동안 해당 커밋의 도구 계약, 합성 데이터, 기준일, 연결 설정, 서명 키를 고정합니다. 제출본은 태그의 SHA와 연결 주소를 짝지어 기록합니다.
