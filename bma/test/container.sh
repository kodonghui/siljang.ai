#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
image="${1:-siljang-bma:local}"
container=""
cleanup() {
  if [[ -n "$container" ]]; then docker rm -f "$container" >/dev/null; fi
}
trap cleanup EXIT

# 실행 이미지에는 비루트 Node와 번들만 필요하며 Node 패키지 관리자는 없어야 합니다.
docker run --rm --entrypoint node "$image" -e '
  const assert = require("node:assert/strict");
  const fs = require("node:fs");
  assert.notEqual(process.getuid(), 0, "root 실행 금지");
  for (const path of [
    "/usr/local/lib/node_modules/npm", "/usr/local/lib/node_modules/corepack",
    "/usr/local/bin/npm", "/usr/local/bin/npx", "/usr/local/bin/corepack",
    "/usr/local/bin/yarn", "/usr/local/bin/yarnpkg"
  ]) {
    assert.equal(fs.lstatSync(path, { throwIfNoEntry: false }), undefined, path);
  }
  assert.equal(fs.readdirSync("/opt").some(name => name.startsWith("yarn-v")), false);
'

start() {
  local port="$1"
  shift
  container=$(docker run -d -p "127.0.0.1::${port}" "$@" "$image")
  endpoint="http://$(docker port "$container" "${port}/tcp")"
  for ((attempt=0; attempt<30; attempt++)); do
    if curl --fail --silent --max-time 2 "$endpoint/healthz" >/dev/null; then return; fi
    sleep 1
  done
  echo '컨테이너 상태 확인 실패' >&2
  return 1
}

stop() {
  docker stop --time 15 "$container" >/dev/null
  test "$(docker inspect --format '{{.State.ExitCode}}' "$container")" = "0"
  docker rm "$container" >/dev/null
  container=""
}

ping_status() {
  curl --silent --max-time 10 -o /dev/null -w '%{http_code}' \
    -H 'Host: builder.example' -H 'Content-Type: application/json' \
    -H 'Accept: application/json, text/event-stream' "$@" \
    --data '{"jsonrpc":"2.0","id":1,"method":"ping"}' "$endpoint/mcp"
}

# 키 없는 이미지에서도 공개 초기화·목록·조회는 성공하며 변경 도구는 닫힙니다.
start 8000
test "$(ping_status)" = "200"
BMA_TEST_URL="$endpoint/mcp" BMA_TEST_NO_KEY=1 ./node_modules/.bin/tsx --test test/v16-contract.test.mjs
stop

# 별도 포트·명시적 임시 키·Origin 목록 설정을 실제 이미지로 확인합니다.
start 8001 -e BMA_PORT=8001 -e BMA_GENERATE_EPHEMERAL_KEY=1 \
  -e 'BMA_ALLOWED_ORIGIN=https://builder.example, https://proxy.example'
test "$(ping_status -H 'Origin: https://builder.example')" = "200"
test "$(ping_status -H 'Origin: https://proxy.example')" = "200"
test "$(ping_status -H 'Origin: https://other.example')" = "403"
stop

# 공개 합성 시험 값으로 기존 MCP 시연과 HTTP 계약 전체를 실제 이미지에서 대조합니다.
start 8000 -e 'BMA_HMAC_KEY=BMA public deterministic test fixture only'
test "$(ping_status)" = "200"
BMA_TEST_URL="$endpoint/mcp" BMA_TEST_CONTAINER=1 ./node_modules/.bin/tsx --test test/mcp.test.mjs test/response-boundary.test.mjs
stop
echo '컨테이너 상태 확인·서명 설정·Origin 허용 목록·MCP 시험·종료 통과'
