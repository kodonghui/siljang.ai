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
    H["가예약 ID<br/>발급"]
    F{"필수 정보가<br/>모두 있나요?"}
    M["빠진 필드 질문"]
    O["주문 요청<br/>ID 발급"]
  end
  subgraph C["③ 사장님 확인 시연"]
    S["두 번째 상태 조회"]
    R(["결정·응답 코드"])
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
| 굵은 빨간 테두리 | 불투명 요청 ID 발급 |
| 회색 화살표 | 다음 호출에 입력 또는 결과 전달 |

가예약과 주문 요청은 불투명 요청 ID로 이어갑니다. 상담 원문과 사장님 답변은 도구 계약에 없습니다. 실제 주문·예약·사장님 연락은 하지 않습니다.

## 도구 계약 (bma-v1.6 후보)

[전체 도구 계약과 결정 코드](contract-v16.md)를 참고합니다. 초기화와 일곱 도구의 실제 메타데이터는 [JSON-RPC 덤프](test/metadata-snapshot.json)입니다. 도구·스키마의 설명은 명사형 문구이며 initialize에 instructions 필드가 없습니다. 한글 enum 대신 기존 문자열 형식과 서버 검증을 사용합니다.

v1.5에서는 읽을 수 있는 서명 토큰, 전달 질문, 명시적 사장님 결정 입력을 사용했습니다. v1.6은 외부 원문 경로를 제거합니다. 이름·전화번호·레터링은 형식 검증과 파생 길이 계산에만 쓰고 결과·요청 저장소에는 넣지 않습니다. 제외 재료는 고정 코드 배열, 전달은 사유·주제 코드, 조회는 요청 ID만 받습니다. 상태의 두 번째 조회부터 고정 결정과 answer_code를 반환하며 실제 안내 문구는 [빌더 에이전트 지시문](agent-instructions.md)에만 있습니다.

| 시연 | 도구 호출 순서 |
| --- | --- |
| 레터링 주문 | get_quote → check_date → hold_slot → create_order_request(hold_id는 가예약 id, excluded_ingredients는 []) → 주문 요약 |
| 마감일 | check_date(2026-12-05, 15:00) → 대안 12월 4일·3일·2일 확인 |
| 알레르기 | escalate_to_owner(reason=edibility, topic=allergy) → get_request_status(id) 두 번 → declined / ALLERGY_CHECK_REQUIRED |

JSON-RPC 응답은 고정 코드, 안전한 상관관계 ID, 구조화한 업무 데이터만 제공합니다. SDK 오류 원문·오류 data를 제거하고 최종 직렬화 전과 후에 모두 검사합니다. 업무 데이터 문자열은 최대 80자, 메타데이터는 최대 120자이며 토큰 예외가 없습니다. 업무 문자열은 고정 코드·카탈로그 값과 정해진 날짜·시간·ID 형식만 허용합니다. 역할 표기·금지 표현·제어 문자가 발견되면 원문을 전달하지 않고 고정 오류로 대체합니다. Origin, 본문 16 KiB 제한, 호출 한도, stateless Streamable HTTP 요청 검증은 유지합니다. 외부 플랫폼에서 공모전 검수 결과는 별도로 확인해야 합니다.

메타데이터 재생성:

```sh
cd bma
./node_modules/.bin/tsx scripts/dump-metadata.mjs > test/metadata-snapshot.json
```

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

로컬 Wrangler를 시험용 값으로 실행하고, 저장소 루트에서 아래 임시 환경을 사용합니다. 의존성을 저장소에 추가하지 않습니다. 두 시험 모두 세 시연과 없음 입력·업무 결과를 확인합니다. 두 번째는 lfx의 실제 Streamable HTTP 연결과 JSON Schema 변환, `create_tool_coroutine`을 사용합니다. 로컬 테스트에서만 루프백 호스트를 허용합니다.

```sh
uv run --no-project --with mcp==1.30.0 python -I bma/test/python-client.py --url http://127.0.0.1:8787/mcp
LANGFLOW_SSRF_ALLOWED_HOSTS=127.0.0.1 uv run --no-project --with lfx==1.13.5 python -I bma/test/python-client.py --lfx --url http://127.0.0.1:8787/mcp
```

## 전송과 요청 ID

기존 MCP TypeScript SDK 1.32.2 Web Standard Streamable HTTP POST JSON 응답 모드를 유지합니다. 요청마다 MCP 전송 객체를 새로 만들지만, 시연 요청 상태는 같은 런타임의 유한 메모리에 둡니다. ID는 랜덤 128비트의 16진수(36자 전체)이고 외부 텍스트나 JSON을 인코딩하지 않습니다. 저장하는 항목은 가예약의 날짜·시간·기준일, 주문 종류, 전달 사유와 조회 횟수뿐입니다. 한 런타임당 최대 8,192개, 실제 60분 TTL이며 용량 초과 시 REQUEST_LIMIT을 반환합니다. 서명 설정 변경·프로세스 재시작·복제본 전환에서는 이전 ID를 잃습니다. 이전 서명 토큰과 결정 강제 입력은 지원하지 않습니다. 같은 입력을 다시 제출해도 새로운 ID를 발급합니다. 실제 예약 또는 영구 저장소와 연결하지 않습니다.

### 반복 실행 호출 한도

같은 `CF-Connecting-IP`의 POST를 60초당 600회로 제한합니다. 여러 심사위원의 호출이 빌더의 같은 IP에서 들어올 수 있기 때문입니다. 한도를 넘으면 HTTP 429, JSON-RPC 오류 `-32029`, `Retry-After: 60`을 받습니다. 직접 유입의 IP 헤더는 Cloudflare 엣지가 설정합니다. 로컬 또는 같은 Cloudflare 존의 Worker를 거친 요청에서는 헤더 값이 달라질 수 있으며, 헤더가 없으면 호출이 별도의 공용 한도를 사용합니다. `BMA_RATE_LIMITER`의 한도는 Cloudflare 위치마다 적용되는 근삿값입니다. 바인딩이 없으면 HTTP 503으로 거절합니다. 바인딩을 쓰지 않는 로컬 시험은 루프백 주소에서만 `BMA_LOCAL_RATE_LIMITER=1`을 명시해 프로세스 메모리 한도를 사용할 수 있습니다. [Cloudflare IP 헤더](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip), [Cloudflare Rate Limiting](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)

동일 IP에서 여러 시연을 반복하면 호출 한도가 공유됩니다. v1.6의 조회 결정 전이와 로컬 상태 저장 방식은 기존 토큰 방식과 달라 이전 CPU 측정치를 그대로 적용하지 않습니다. `cd bma && npx --no-install tsx test/cpu.mjs`로 재측정할 수 있습니다.

## 빌더 내부 MCP 서버 배포(공모전 제출)

공모전 제출은 외부 MCP 연결 대신 빌더의 **MCP Server 배포** 기능에서 이 저장소를 빌드하거나 컨테이너 이미지를 등록합니다. 이 경로는 별도 Node 22 HTTP 서버가 동일한 Worker의 `fetch(request, env)`를 호출하므로 도구 계약과 업무 규칙은 같습니다. esbuild로 본 앱의 공용 TypeScript 함수와 MCP SDK까지 묶은 사전 빌드 번들 `bma/prebuilt/node-server.mjs`를 저장소에 둡니다. Docker 빌드는 다이제스트로 고정한 Node 22 Alpine 이미지에서 운영체제 보안 업데이트(`apk upgrade --no-cache`)를 적용하고 npm·npx·corepack·Yarn을 제거한 뒤 이 번들과 제3자 라이선스 고지만 복사합니다. 빌드 시 Alpine 패키지 저장소 연결은 필요하지만 npm 설치는 필요하지 않습니다. Wrangler, 데이터베이스, 파일 저장소 또는 별도 볼륨이 필요하지 않습니다. 컨테이너는 일반 사용자 권한으로 실행됩니다.

### Git 빌드 설정

| 빌더 필드 | 설정 |
| --- | --- |
| Git URL | `https://github.com/kodonghui/siljang.ai.git` |
| Ref | 검증된 제출 커밋 또는 승인된 제출 태그(현재 bma-v1.6 후보, 태그 미발행) |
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
| `BMA_HMAC_KEY` | 기존 변수명 유지: UTF-8로 32바이트 이상인 상태 도구 실행 설정 값. 사용자 인증이나 영구 저장소의 서명 키는 아닙니다. 빌더의 비밀 값 필드에 등록합니다. 누락 또는 너무 짧으면 변경·전달·상태 도구 호출은 HTTP 503으로 응답합니다. 공개 초기화·목록·조회는 정상 응답합니다. 요청 ID는 단일 런타임에서만 유지합니다. |
| `BMA_ALLOWED_ORIGIN` | 선택. 빌더 프록시가 Origin 헤더를 보내면 실제 출처를 쉼표로 나누어 넣습니다(예: `https://builder.example,https://proxy.example`). 정확히 일치하는 출처만 허용하며 헤더가 없는 서버 간 호출은 허용합니다. |
| `BMA_PORT` | 선택. 별도 실행 환경에서 내부 수신 포트를 바꿀 때 사용합니다. 기본 8000, 수신 주소 `0.0.0.0`. 빌더에서는 생략합니다. |
| `BMA_GENERATE_EPHEMERAL_KEY` | 선택. 서명 키 없이 로컬 합성 시연할 때만 `1`을 명시하면 프로세스 시작 시 무작위 키를 생성합니다. 키를 출력하거나 저장하지 않으며, 재시작 또는 복제본 변경 뒤에는 이전 ID를 쓸 수 없습니다. 짧은 키가 이미 지정되어 있으면 임시 값으로 바꾸지 않고 503으로 거절합니다. 제출본에서는 고정된 비밀 값을 사용합니다. |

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

컨테이너를 먼저 중지한 뒤 저장소 루트에서 `bash bma/test/container.sh siljang-bma:local`을 실행하면 비루트 실행, Node 패키지 관리자 제거, 임의의 로컬 포트로 이미지에서 서명 설정 없는 초기화·목록·조회와 변경 도구 503, 임시 키 선택, Origin 목록, MCP 전체 HTTP 시험(초기화·도구 일곱 개·세 시연 장면 포함), 정상 종료를 자동으로 확인합니다. [컨테이너 CI](../.github/workflows/bma-container.yml)에서도 같은 경로를 검사합니다. 두 이미지 모두 Trivy의 Critical 취약점 검사에 통과해야 합니다.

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

외부 접속을 내리려면 GitHub Actions의 [bma-teardown](../.github/workflows/bma-teardown.yml)을 `main`에서 수동 실행합니다. `siljang-bma`의 사용자 지정 도메인 연결만 끊습니다.
복구하려면 [bma-deploy](../.github/workflows/bma-deploy.yml)를 `main`에서 다시 실행해 같은 도메인을 연결합니다.

1. 별도 배포 검토에서 단일 프로세스 상태 유지 조건을 확인하고 실제 배포가 허용되면 GitHub Actions의 [bma-deploy](../.github/workflows/bma-deploy.yml)를 main에서 수동 실행합니다. push로는 실행되지 않습니다. 기존 staging 환경의 Cloudflare 자격 증명과 도메인 변수를 사용하되 `siljang-bma`만 배포합니다. 도메인은 `SILJANG_STAGING_DOMAIN`의 `staging.`을 `bma.`로 바꿉니다.
2. 워크플로는 시험 뒤 Worker 목록과 비밀 목록을 확인합니다. 신규 Worker만 공개 도메인 없이 먼저 생성하고, `BMA_HMAC_KEY`가 없을 때만 실행 중 무작위 값을 만들며 기존 키는 보존합니다. 비밀 목록 조회 또는 형식 확인에 실패하면 중단합니다. 배포 후 공개 주소의 초기화와 도구 7개를 확인하고 요약에 커밋 SHA를 남깁니다.
3. [빌더 MCP 문서](https://docs.be-myagent.ai/provider-guide/flow/editor/mcp)의 외부 MCP 연결에 워크플로가 확인한 HTTPS 주소의 `/mcp`를 입력하고, 메뉴의 MCP 도구를 에이전트 카드에 연결합니다. 인증 헤더는 사용하지 않습니다. 새 단일 런타임 시연 상태는 Worker 복제본 또는 isolate 전환에 걸쳐 유지되지 않습니다. [에이전트 지시문](agent-instructions.md)을 빌더 지시문 필드에 붙입니다. 실제 빌더 연결은 배포 후 확인이 남아 있습니다.

실제 배포 없이 워크플로를 점검하려면 루트에서 `actionlint .github/workflows/bma-deploy.yml`과 `uv run --no-project --with pyyaml python -I bma/test/deploy-policy.py`를 실행합니다. 모의 명령으로 기존 키 보존, 신규 키 생성, 목록 실패 중단, 신규 Worker 생성 및 도메인 분기를 점검하며 외부 API를 호출하지 않습니다.

빌더 문서에서 Streamable HTTP와 서버 제공 도구 설명을 확인했습니다. 빌더의 실행 API와 Langflow의 호출 구조가 유사하나 같은 구현이라는 근거는 없습니다. [Langflow MCP 호출 코드](https://github.com/langflow-ai/langflow/blob/main/src/lfx/src/lfx/base/mcp/util.py)의 null 제거와 오류 결과 예외 처리를 고려해 도구 계약을 맞췄으며 로컬에서 실제 lfx 호출을 확인했습니다. 기본은 Origin 헤더 없는 서버 간 호출이며 `BMA_ALLOWED_ORIGIN`은 정확한 Origin 일치를 허용하는 검사입니다. [Be My Agent 공모전](https://aifactory.space/ko/competitions/9323)

12월 11일 15:00 KST 제출 마감 전, 빌더 내부 배포에서 시나리오 3개를 각각 3회 확인합니다. 기존 태그는 보존합니다. bma-v1.6 후보 PR은 `bma/` 범위의 코드·시험·문서만 변경하며 태그 생성·병합·배포는 별도 작업입니다. 제출본 확정 뒤 12월 11~21일 동안 해당 커밋의 도구 계약, 합성 데이터, 기준일, 연결 설정, 서명 키를 고정합니다. 제출본은 SHA와 연결 주소를 짝지어 기록합니다.
