// SCR-023: 합성 계약 응답을 연결한 화면 9상태 × 360·1280, 키보드 및 액션 검사.
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { parse } from "yaml";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const root = fileURLToPath(new URL("..", import.meta.url));
const api = parse(readFileSync(new URL("../../../api/openapi.yaml", import.meta.url), "utf8"));
const checker = readFileSync(new URL("../../../tools/corthex/page-check.js", import.meta.url), "utf8");
const examples = (path, method = "get") => api.paths[path][method].responses[200].content["application/json"].examples;
const profile = examples("/owner/me").mvp.value;
const writes = examples("/owner/orders/{orderId}/overdue-decision", "post");
const fresh = () => {
  const o = structuredClone(writes.cancelled.value.order);
  const pickupAt = new Date(Date.now() + 86400000).toISOString();
  return {
    ...o,
    status: "payment_overdue",
    revision: "overdue",
    cancelledAt: null,
    cancelKind: null,
    pickupAt,
    pickupDay: new Date(pickupAt).toLocaleDateString("sv-SE", { timeZone: "Asia/Seoul" }),
    details: o.details.map((d) => ({ ...d, pickupAt })),
  };
};
const traceId = "0123456789abcdef0123456789abcdef";
const server = await createServer({
  root,
  configFile: `${root}/vite.config.ts`,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 5208, strictPort: false },
});
await server.listen();
const base = server.resolvedUrls.local[0];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ["--no-sandbox"] });
const output = process.env.OVERDUE_SCREENSHOTS;
if (output) mkdirSync(output, { recursive: true });
let failures = 0;
try {
  for (const width of [360, 1280]) {
    for (const state of [
      "normal",
      "loading",
      "error",
      "permission",
      "stale",
      "submitting",
      "confirm-notify",
      "confirm",
      "done",
    ]) {
      const context = await browser.newContext({
        viewport: { width, height: 800 },
        locale: "ko-KR",
        serviceWorkers: "block",
      });
      const page = await context.newPage();
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("console", (message) => {
        if (message.type() === "error" && !message.text().startsWith("Failed to load resource:"))
          errors.push(message.text());
      });
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      const order = fresh();
      const path = `/owner/orders/${order.orderId}/overdue-decision`;
      // 정상 상태는 기한 뒤 확인 요청이 있는 경우도 포함한다.
      if (state === "normal") {
        order.paymentRequests[0].status = "claimed";
        order.paymentRequests[0].claimedAt = order.paymentRequests[0].expiredAt;
        order.paymentRequests[0].depositorName = "이하늘";
      }
      const posts = [];
      const finish = (route, status, code, extra = {}) =>
        route.fulfill({ status, json: { status, code, traceId, ...extra } });
      try {
        await page.route("**/api/owner/**", async (route) => {
          const request = route.request();
          const pathname = new URL(request.url()).pathname;
          if (pathname.endsWith("/me")) return route.fulfill({ json: profile });
          if (request.method() === "POST") {
            posts.push({ body: request.postDataJSON(), key: request.headers()["idempotency-key"] });
            if (state === "submitting") await gate;
            if (state === "normal") return finish(route, 500, "internal");
            if (state === "confirm" && posts.length === 1)
              return finish(route, 409, "confirmation_required", {
                confirm: [
                  { kind: "overbooking", day: order.pickupDay },
                  { kind: "closed_day", day: order.pickupDay },
                  { kind: "past_cutoff", day: order.pickupDay },
                ],
              });
            return route.fulfill({ json: writes.waited.value });
          }
          if (state === "loading") await gate;
          if (state === "permission") return finish(route, 401, "unauthenticated");
          if (state === "error") return finish(route, 404, "not_found");
          return route.fulfill({
            json:
              state === "stale"
                ? writes.cancelled.value.order
                : state === "done" && posts.length
                  ? writes.waited.value.order
                  : order,
          });
        });
        await page.goto(`${base}${path.slice(1)}`);
        if (state === "permission") {
          await page.waitForURL("**/owner/login");
          await page.getByRole("status").filter({ hasText: "다시 로그인해 주세요" }).waitFor();
        } else if (state === "loading") {
          await page.getByText("주문을 불러오고 있어요").waitFor({ state: "attached" });
          if (await page.getByRole("button", { name: "결제 기한 연장" }).isEnabled())
            throw new Error("로딩 중 액션 활성");
        } else if (state === "error") {
          await page.getByRole("heading", { name: "찾을 수 없어요" }).waitFor();
          await page.getByRole("link", { name: "주문 목록으로" }).waitFor();
        } else if (state === "stale") {
          await page.getByText("이미 처리됐어요", { exact: true }).waitFor();
          if (await page.getByRole("button", { name: "결제 기한 연장" }).count())
            throw new Error("처리된 주문 연장 노출");
        } else {
          await page.getByText(/결제 기한.*지나 자리가 풀렸어요/).waitFor();
          const wait = page.getByRole("button", { name: "결제 기한 연장", exact: true });
          const cancel = page.getByRole("button", { name: "주문 취소", exact: true });
          if (state === "normal") {
            await page.getByText(/손님이 결제 기한 뒤에 입금했다고 알렸어요/).waitFor();
            await wait.focus();
            await page.keyboard.press("Enter");
            const dialog = page.getByRole("dialog");
            await dialog.waitFor();
            if (
              !(await dialog.getByRole("button", { name: "돌아가기" }).evaluate((el) => el === document.activeElement))
            )
              throw new Error("확인 창 첫 초점");
            await page.keyboard.press("Shift+Tab");
            if (
              !(await dialog
                .getByRole("button", { name: "결제 기한 연장하기" })
                .evaluate((el) => el === document.activeElement))
            )
              throw new Error("확인 창 초점 순환");
            await page.keyboard.press("Escape");
            await dialog.waitFor({ state: "hidden" });
            if (!(await wait.evaluate((el) => el === document.activeElement))) throw new Error("확인 창 복귀 초점");
            if (posts.length) throw new Error("돌아가기에 POST 발생");
          } else if (state === "confirm-notify") {
            await cancel.click();
            await page.getByRole("dialog", { name: "주문을 취소할까요?" }).waitFor();
            await page.getByText(/손님에게 주문 취소 안내가 가요/).waitFor();
            if (posts.length) throw new Error("확인 창에서 먼저 POST 발생");
          } else {
            await wait.click();
            await page.getByRole("dialog").getByRole("button", { name: "결제 기한 연장하기" }).click();
            if (state === "confirm") {
              await page.getByRole("dialog", { name: "저장하기 전에 확인해 주세요" }).waitFor();
              await page.getByText(/주문 마감이 지난 날이에요/).waitFor();
            } else if (state === "submitting") {
              await page.getByRole("button", { name: "처리하고 있어요" }).waitFor();
              if (await cancel.isEnabled()) throw new Error("처리 중 다른 결정 활성");
              const status = page
                .getByRole("status")
                .filter({ hasText: "처리하고 있어요. 잠시 뒤 다시 확인해 주세요" });
              if (
                !(await status.evaluate((el) => {
                  const rect = el.getBoundingClientRect();
                  return (
                    rect.bottom <= innerHeight &&
                    rect.top >= 0 &&
                    el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
                  );
                }))
              )
                throw new Error("처리 중 안내가 화면 하단 액션에 가려짐");
            } else await page.locator(".ui-banner__text").filter({ hasText: "결제 기한을 연장했어요" }).waitFor();
          }
        }
        await page.evaluate(() => document.fonts.ready);
        const result = await page.evaluate(checker);
        const dimensions = await page.evaluate(() => ({
          x: document.documentElement.scrollWidth - innerWidth,
          controls: [...document.querySelectorAll("button:not([disabled]),a[href],input:not([disabled])")]
            .filter((el) => el.getClientRects().length && !el.closest("[inert],dialog:not([open])"))
            .map((el) => ({
              label: el.getAttribute("aria-label") ?? el.textContent.trim(),
              width: el.getBoundingClientRect().width,
              height: el.getBoundingClientRect().height,
            }))
            .filter((el) => el.width < 43.5 || el.height < 43.5),
          edges:
            innerWidth < 1260
              ? [...document.querySelectorAll(".owner-overdue-decision > *")]
                  .filter((el) => el.getClientRects().length && !el.matches("dialog"))
                  .map((el) => ({
                    left: el.getBoundingClientRect().left,
                    right: innerWidth - el.getBoundingClientRect().right,
                  }))
                  .filter((el) => el.left < 15.5 || el.right < 15.5)
              : [],
        }));
        const pass =
          result.pass && dimensions.x <= 0 && !dimensions.controls.length && !dimensions.edges.length && !errors.length;
        console.log(
          JSON.stringify({
            screen: "SCR-023",
            state,
            width,
            pass,
            errors: result.issues.filter((i) => i.level === "error"),
            dimensions,
            console: errors,
          }),
        );
        if (!pass) failures++;
        if (output) await page.screenshot({ path: `${output}/SCR-023-${state}-${width}.png`, animations: "disabled" });
        if (state === "normal") {
          await page.getByRole("button", { name: "결제 기한 연장", exact: true }).click();
          await page.getByRole("dialog").getByRole("button", { name: "결제 기한 연장하기" }).click();
          await page.locator(".ui-banner__text").filter({ hasText: "문제가 생겼어요. 다시 시도해 주세요" }).waitFor();
          const retry = page.getByRole("button", { name: "다시 시도", exact: true });
          if (
            width === 360 &&
            !(await retry.evaluate((el) => {
              const rect = el.getBoundingClientRect();
              return (
                rect.bottom <= innerHeight &&
                rect.top >= 0 &&
                el.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))
              );
            }))
          )
            throw new Error("명령 실패 뒤 재시도 버튼이 하단 액션에 가려짐");
          if (posts.length !== 1) throw new Error("명령 실패 전에 중복 POST 발생");
        }
        if (state === "confirm") {
          await page.getByRole("dialog").getByRole("button", { name: "돌아가기" }).click();
          await page.getByRole("dialog").waitFor({ state: "hidden" });
          if (posts.length !== 1) throw new Error("확인 취소에 POST 발생");
          await page.waitForFunction(() => document.activeElement?.textContent === "결제 기한 연장");
        }
        if (state === "done") {
          await page.waitForURL(`**/owner/orders/${order.orderId}`);
          await page.getByRole("heading", { name: "주문 상세" }).waitFor();
          await page.getByText("결제 기다림", { exact: true }).first().waitFor();
        }
      } catch (error) {
        failures++;
        console.error(JSON.stringify({ screen: "SCR-023", state, width, error: String(error) }));
      } finally {
        release();
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
  await server.close();
}
process.exitCode = failures ? 1 : 0;
