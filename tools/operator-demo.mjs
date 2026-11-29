import { randomUUID } from "node:crypto";
import { text } from "node:stream/consumers";

const staging = "https://staging.siljang.ai.corthex-hq.com";
const action = process.argv[2];

if (process.env.APP_ENV !== "staging" || process.env.ENABLE_OPERATOR_DEMO !== "true") {
  process.stderr.write("404 Not Found\n");
  process.exitCode = 1;
} else if (action !== "seed" && action !== "clear") {
  process.stderr.write("시연 명령을 seed 또는 clear로 지정해 주세요.\n");
  process.exitCode = 1;
} else {
  await command();
}

async function command() {
  try {
    const cookie = (await text(process.stdin)).trim();
    if (!/^siljang_operator=[A-Za-z0-9_-]+$/.test(cookie)) {
      process.stderr.write("운영자 세션을 읽을 수 없어요.\n");
      process.exitCode = 1;
      return;
    }
    const response = await fetch(`${staging}/api/operator/demo/${action}`, {
      method: "POST",
      headers: {
        cookie,
        origin: staging,
        "content-type": "application/json",
        "Idempotency-Key": randomUUID(),
      },
      body: "{}",
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) {
      process.stderr.write(`HTTP ${response.status}\n`);
      process.exitCode = 1;
      return;
    }
    const { seeded } = await response.json();
    if (seeded !== (action === "seed")) throw new Error("unexpected fixture state");
    process.stdout.write(seeded ? "시연 자료를 준비했습니다.\n" : "시연 자료를 지웠습니다.\n");
  } catch {
    process.stderr.write("시연 명령의 응답을 확인할 수 없어요. 같은 명령을 다시 실행할 수 있어요.\n");
    process.exitCode = 1;
  }
}
