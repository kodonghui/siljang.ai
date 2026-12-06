import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const workflow = new URL("../../.github/workflows/staging-secret-sync.yml", import.meta.url);
const fixture = "synthetic fixture only % $";
const sha = "0".repeat(40);
const put = "--no-install wrangler secret put ANTHROPIC_API_KEY --name siljang-staging";
const list = "--no-install wrangler secret list --name siljang-staging --format json";
const validList = '[{"name":"ANTHROPIC_API_KEY","type":"secret_text"}]';

function simulate({ value = fixture, name = "ANTHROPIC_API_KEY", putFail = false, listFail = false, secrets = validList } = {}) {
  const yaml = readFileSync(workflow, "utf8");
  const script = yaml.match(/      - name: 스테이징 비밀 값 동기화\n[\s\S]*?        run: \|\n((?:          [^\n]*\n)+)/)?.[1];
  assert.ok(script, "동기화 단계의 셸 명령이 필요합니다.");
  const dir = mkdtempSync(join(tmpdir(), "staging-secret-sync-"));
  try {
    // Wrangler를 모의 명령으로 대체하고, 실제 자격 증명이나 네트워크를 사용하지 않는다.
    writeFileSync(join(dir, "npx"), `#!/bin/bash
printf '%s\\n' "$*" >> "$CALLS"
case "$*" in
  '${put}')
    received=$(cat)
    [[ "$received" == "$FIXTURE" ]] || exit 2
    printf '%s' "$received"
    printf '%s' "$received" >&2
    [[ "$PUT_FAIL" == 0 ]]
    ;;
  '${list}')
    [[ -z "\${VALUE-}" ]] || exit 3
    if [[ "$LIST_FAIL" == 1 ]]; then exit 1; fi
    printf '%s' "$SECRETS"
    ;;
  *) exit 4 ;;
esac
`, { mode: 0o700 });
    const result = spawnSync("bash", ["-euo", "pipefail", "-c", script], {
      cwd: dir,
      env: {
        PATH: `${dir}:${process.env.PATH}`,
        CLOUDFLARE_ACCOUNT_ID: "synthetic-account",
        CLOUDFLARE_API_TOKEN: "synthetic-token",
        FIXTURE: fixture,
        VALUE: value,
        SECRET_NAME: name,
        PUT_FAIL: String(Number(putFail)),
        LIST_FAIL: String(Number(listFail)),
        SECRETS: secrets,
        CALLS: join(dir, "calls"),
        GITHUB_SHA: sha,
        GITHUB_STEP_SUMMARY: join(dir, "summary"),
      },
      encoding: "utf8",
    });
    assert.ifError(result.error);
    const calls = existsSync(join(dir, "calls")) ? readFileSync(join(dir, "calls"), "utf8").trimEnd().split("\n") : [];
    const summary = existsSync(join(dir, "summary")) ? readFileSync(join(dir, "summary"), "utf8") : "";
    assert.ok(![result.stdout, result.stderr, summary].some((output) => output.includes(fixture)), "합성 입력 값이 출력되지 않아야 합니다.");
    return { status: result.status, calls, summary };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("수동 main 실행만 staging에서 허용하고 비밀 이름을 고정한다", () => {
  const yaml = readFileSync(workflow, "utf8");
  assert.match(yaml, /\non:\n  workflow_dispatch:\n    inputs:\n      secret_name:\n[\s\S]*?type: choice\n[\s\S]*?options:\n          - ANTHROPIC_API_KEY\n\npermissions:/);
  assert.match(yaml, /if: \$\{\{ github\.event_name == 'workflow_dispatch' && github\.ref == 'refs\/heads\/main' \}\}/);
  assert.match(yaml, /environment: staging/);
  assert.match(yaml, /group: siljang-staging-deploy/);
  assert.match(yaml, /VALUE: \$\{\{ secrets\.ANTHROPIC_API_KEY \}\}/);
  assert.match(yaml, /WRANGLER_WRITE_LOGS: "false"/);
  assert.match(yaml, /WRANGLER_LOG_SANITIZE: "true"/);
});

test("허용된 값은 고정 Worker에 표준 입력으로 전달하고 이름과 커밋만 요약한다", () => {
  const result = simulate();
  assert.equal(result.status, 0);
  assert.deepEqual(result.calls, [put, list]);
  assert.equal(result.summary, `ANTHROPIC_API_KEY: ${sha}\n`);
});

test("빈 값과 허용 목록 밖 선택은 Wrangler를 실행하지 않는다", () => {
  for (const input of [{ value: "" }, { name: "OTHER_KEY" }, { name: "ANTHROPIC_API_KEY; echo wrong" }]) {
    const result = simulate(input);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, []);
    assert.equal(result.summary, "");
  }
});

test("등록 실패는 조회와 성공 요약을 하지 않는다", () => {
  const result = simulate({ putFail: true });
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.calls, [put]);
  assert.equal(result.summary, "");
});

test("조회 실패, 빠진 이름, 잘못된 JSON은 성공 요약을 하지 않는다", () => {
  for (const input of [{ listFail: true }, { secrets: "[]" }, { secrets: "not-json" }, { secrets: "{}" }, { secrets: "[{}]" }]) {
    const result = simulate(input);
    assert.notEqual(result.status, 0);
    assert.deepEqual(result.calls, [put, list]);
    assert.equal(result.summary, "");
  }
});
