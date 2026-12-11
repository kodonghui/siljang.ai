// SCR-024: 합성 계약 응답을 연결한 상태 10개 × 360·1280.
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
const path = "/owner/change-requests/{changeRequestId}";
const reads = examples(path);
const writes = examples(`${path}/decision`, "post");
const fresh = () => ({
  ...structuredClone(reads.requested.value),
  changeDeadlineAt: new Date(Date.now() + 11 * 3600000).toISOString().replace("Z", "+09:00"),
  needsOwnerDay: true,
  newPickupAt: "2027-01-12T14:00:00+09:00",
  changes: { lettering: "생일 축하해요!", colors: "분홍색", pickupAt: "2027-01-12T14:00:00+09:00" },
});
const server = await createServer({
  root,
  configFile: `${root}/vite.config.ts`,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 5218, strictPort: false },
});
await server.listen();
const base = server.resolvedUrls.local[0];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ["--no-sandbox"] });
const output = process.env.CHANGE_SCREENSHOTS;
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
      "awaiting-payment",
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
      page.on("console", (m) => {
        if (m.type() === "error" && !m.text().startsWith("Failed to load resource:")) errors.push(m.text());
      });
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      const change = fresh();
      if (state === "awaiting-payment") Object.assign(change, reads.awaiting_difference.value);
      if (state === "stale") Object.assign(change, reads.closed_no_answer.value);
      const url = `/owner/change-requests/${change.changeRequestId}`;
      const posts = [];
      const problem = (route, status, code, extra = {}) =>
        route.fulfill({ status, json: { status, code, traceId: "0123456789abcdef0123456789abcdef", ...extra } });
      try {
        await page.route("**/api/owner/**", async (route) => {
          const request = route.request();
          if (new URL(request.url()).pathname.endsWith("/me")) return route.fulfill({ json: profile });
          if (request.method() === "POST") {
            posts.push({ body: request.postDataJSON(), key: request.headers()["idempotency-key"] });
            if (state === "submitting") await gate;
            if (state === "confirm")
              return problem(route, 409, "confirmation_required", {
                confirm: [
                  { kind: "closed_day", day: "2027-01-12" },
                  { kind: "overbooking", day: "2027-01-12" },
                ],
              });
            if (state === "error")
              return problem(route, 422, "validation_failed", {
                errors: [{ field: "/amountDifference", code: "out_of_range" }],
              });
            return route.fulfill({ json: writes.applied.value });
          }
          if (state === "loading") await gate;
          if (state === "permission") return problem(route, 401, "unauthenticated");
          return route.fulfill({ json: change });
        });
        await page.goto(`${base}${url.slice(1)}`);
        if (state === "permission") {
          await page.waitForURL("**/owner/login");
          await page.getByRole("status").filter({ hasText: "다시 로그인해 주세요" }).waitFor();
        } else if (state === "loading") {
          await page.getByText("변경 요청을 불러오고 있어요").waitFor({ state: "attached" });
          if (await page.getByRole("button", { name: "수락", exact: true }).count())
            throw new Error("로딩 중 결정 노출");
        } else if (state === "stale") {
          await page
            .getByText(/변경 마감까지 답이 없어 닫혔어요/)
            .first()
            .waitFor();
          if (await page.getByRole("button", { name: "수락", exact: true }).count())
            throw new Error("마감 이후 결정 노출");
        } else if (state === "awaiting-payment") {
          await page.getByRole("heading", { name: "손님이 새 금액을 확인하기를 기다리고 있어요" }).waitFor();
          if (await page.getByRole("button", { name: "수락", exact: true }).count())
            throw new Error("차액 대기 중 결정 노출");
        } else {
          const accept = page.getByRole("button", { name: "수락", exact: true });
          await accept.waitFor();
          if (await accept.isEnabled()) throw new Error("금액 방향 기본 선택");
          if (state === "error") {
            await page.getByRole("radio", { name: "내려감" }).check();
            await page.getByLabel("차이 금액(원)").fill("3000");
          } else if (state === "normal") {
            await page.getByRole("radio", { name: "올라감" }).check();
            await page.getByLabel("차이 금액(원)").fill("20000");
          } else await page.getByRole("radio", { name: "그대로" }).check();
          if (state === "normal") {
            await accept.focus();
            await page.keyboard.press("Enter");
            const dialog = page.getByRole("dialog");
            await dialog.waitFor();
            const back = dialog.getByRole("button", { name: "돌아가기" });
            if (!(await back.evaluate((el) => el === document.activeElement))) throw new Error("첫 초점");
            await page.keyboard.press("Shift+Tab");
            if (
              !(await dialog.getByRole("button", { name: "수락하기" }).evaluate((el) => el === document.activeElement))
            )
              throw new Error("초점 순환");
            await page.keyboard.press("Escape");
            await dialog.waitFor({ state: "hidden" });
            if (!(await accept.evaluate((el) => el === document.activeElement))) throw new Error("복귀 초점");
            if (posts.length) throw new Error("취소 뒤 POST");
            await page.getByRole("heading", { name: "바꾸려는 내용" }).scrollIntoViewIfNeeded();
          } else {
            await accept.click();
            const dialog = page.getByRole("dialog");
            await dialog.waitFor();
            if (state !== "confirm-notify") {
              await dialog.getByRole("button", { name: "수락하기" }).click();
              if (state === "submitting") {
                const processing = page.getByRole("button", { name: "처리하고 있어요" });
                await processing.waitFor();
                await processing.scrollIntoViewIfNeeded();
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
                  throw new Error("처리 중 안내가 하단 액션에 가려짐");
              } else if (state === "confirm") {
                await page.getByRole("dialog", { name: "저장하기 전에 확인해 주세요" }).waitFor();
                await page.getByText(/남은 자리/).waitFor();
                await page.getByText(/휴무일/).waitFor();
              } else if (state === "error")
                await page.getByText("지금 금액 36,000원보다 많이 내릴 수 없어요").waitFor();
              else await page.getByText("수락해 반영했어요(버전 2)").waitFor();
            }
          }
        }
        await page.evaluate(() => document.fonts.ready);
        const result = await page.evaluate(checker);
        const dimensions = await page.evaluate(() => ({
          x: document.documentElement.scrollWidth - innerWidth,
          controls: [
            ...document.querySelectorAll(
              "button:not([disabled]),a[href],input:not([disabled]),textarea:not([disabled])",
            ),
          ]
            .filter((el) => el.getClientRects().length && !el.closest("[inert],dialog:not([open])"))
            .map((el) => {
              const box = (el.matches("input[type=radio]") ? (el.closest("label") ?? el) : el).getBoundingClientRect();
              return {
                label: el.getAttribute("aria-label") ?? el.textContent.trim(),
                width: box.width,
                height: box.height,
              };
            })
            .filter((r) => r.width < 43.5 || r.height < 43.5),
        }));
        const pass = result.pass && dimensions.x <= 0 && !dimensions.controls.length && !errors.length;
        console.log(
          JSON.stringify({ screen: "SCR-024", state, width, pass, dimensions, errors, issues: result.issues }),
        );
        if (!pass) failures++;
        if (output) {
          const fullPage =
            ["awaiting-payment", "done"].includes(state) || (width === 1280 && ["normal", "error"].includes(state));
          if (fullPage || state === "normal") await page.evaluate(() => window.scrollTo(0, 0));
          await page.screenshot({ path: `${output}/${state}-${width}.png`, fullPage });
          if (width === 360 && state === "normal") {
            await page
              .getByRole("heading", { name: "결정", exact: true })
              .evaluate((el) => el.scrollIntoView({ block: "start" }));
            await page.screenshot({ path: `${output}/normal-decision-360.png` });
          }
        }
        if (state === "confirm") {
          await page.getByRole("dialog").getByRole("button", { name: "돌아가기" }).click();
          await page.getByRole("dialog").waitFor({ state: "hidden" });
          if (posts.length !== 1) throw new Error("추가 확인 취소 뒤 POST");
          await page.waitForFunction(() => document.activeElement?.textContent === "수락");
        }
        if (state === "normal") {
          change.changes.designNotes = "긴메모".repeat(166);
          change.changes.lettering = `<문구>${"가".repeat(46)}`;
          await page.reload();
          await page.getByText(change.changes.designNotes, { exact: true }).waitFor();
          const overflow = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
          if (overflow > 0) throw new Error("긴 도안 메모 가로 넘침");
        }
      } catch (error) {
        failures++;
        console.error(JSON.stringify({ screen: "SCR-024", state, width, error: String(error) }));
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
