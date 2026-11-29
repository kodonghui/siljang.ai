import { type Bindings, createApp } from "./app";
import { DEMO_SCREEN, demoEnabled, demoNamespace, demoPath } from "./demo-config";
import { createKakaoCallbackHandler } from "./kakao-callback-queue";
import { createScheduledHandler } from "./scheduled";

// Worker 진입점. /api/* 만 fetch로 오고(나머지는 정적 자산, wrangler.jsonc의 assets), Cron Trigger는 scheduled로 온다
// (서버 안의 일 실행기, TASK-023. Wrangler의 staging에 1분 Cron을 연결함, TASK-173).
const app = createApp();

export default {
  fetch(request: Request, env: Bindings, ctx?: Parameters<typeof app.fetch>[2]) {
    const path = new URL(request.url).pathname;
    if (demoNamespace(path, DEMO_SCREEN)) {
      if (!demoEnabled(env) || !demoPath(path, DEMO_SCREEN) || !env.ASSETS)
        return new Response("Not found", { status: 404, headers: { "cache-control": "no-store" } });
      return env.ASSETS.fetch(request);
    }
    return app.fetch(request, env, ctx);
  },
  scheduled: createScheduledHandler(),
  queue: createKakaoCallbackHandler(),
};
