// SCR-030·031의 상태를 실제 경로에서 합성 API 응답으로 확인한다.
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
const shop = examples("/owner/shop").verified.value;
const fixture = examples("/owner/production-days/{day}").day.value;
const day = fixture.day;
const date = new Date(`${day}T06:02:00Z`).toUTCString();
const orderPath = "/owner/orders/{orderId}";
const output = process.env.WORK_SCREENSHOTS;
const states = ["normal", "empty", "loading", "error", "permission", "stale", "submitting", "done"];
const server = await createServer({ root, logLevel: "error", server: { host: "127.0.0.1", port: 5227 } });
await server.listen();
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ["--no-sandbox"] });
let failures = 0;

try {
  for (const [path, screen] of [
    ["production", "SCR-030"],
    ["pickups", "SCR-031"],
  ]) {
    const production = path === "production";
    const title = production ? "제작 목록" : "픽업 목록";
    const action = production ? "제작 시작" : "픽업 완료";
    const cases = production ? states : [...states, "confirm-notify", "confirm"];
    for (const width of [360, 768, 1024, 1259, 1260, 1280])
      for (const state of width === 360 || width === 1280 ? cases : ["normal"]) {
        const context = await browser.newContext({
          viewport: { width, height: 800 },
          locale: "ko-KR",
          serviceWorkers: "block",
        });
        const page = await context.newPage();
        page.setDefaultTimeout(8000);
        const errors = [];
        page.on("pageerror", (error) => errors.push(error.message));
        page.on("console", (message) => {
          if (message.type() === "error" && !message.text().startsWith("Failed to load resource:"))
            errors.push(message.text());
        });
        const item = structuredClone(fixture.items[0]);
        item.pickupAt = `${day}T14:00:00+09:00`;
        item.summary.lettering = "생일 축하해요!";
        item.production = {
          ...item.production,
          needsCustomMaterial: true,
          customMaterialOrderedAt: null,
          productionStartedAt: state === "normal" && production ? `${day}T15:01:00+09:00` : null,
          changedAfterStart: state === "normal" && production,
          completedAt: null,
          completionPhotos: [],
          undoableUntil: state === "normal" && production ? `${day}T15:06:00+09:00` : null,
          handedOverAt: null,
          noPickupAt: null,
          discardedAt: null,
        };
        const response = (route, json, status = 200) => route.fulfill({ json, status, headers: { date } });
        const problem = (route, status, code, extra = {}) =>
          response(route, { status, code, traceId: "0123456789abcdef0123456789abcdef", ...extra }, status);
        let release;
        let changed = false;
        let posts = 0;
        const gate = new Promise((resolve) => {
          release = resolve;
        });
        try {
          await page.route("**/api/owner/**", async (route) => {
            const request = route.request();
            const pathname = new URL(request.url()).pathname;
            if (pathname.endsWith("/me")) return response(route, profile);
            if (pathname.endsWith("/shop")) return response(route, shop);
            if (request.method() === "POST") {
              posts++;
              if (state === "submitting") await gate;
              if (state === "stale") {
                changed = true;
                item.production.revision = "11.2";
                return problem(route, 409, "version_conflict");
              }
              if (state === "confirm")
                return problem(route, 409, "confirmation_required", { confirm: [{ kind: "not_pickup_day", day }] });
              if (production)
                return response(route, {
                  outcome: "done",
                  completionPhotoNotice: null,
                  production: {
                    ...item.production,
                    productionStartedAt: `${day}T15:02:00+09:00`,
                    undoableUntil: `${day}T15:07:00+09:00`,
                  },
                });
              const value = structuredClone(examples(`${orderPath}/handover`, "post").received.value);
              value.order.orderId = item.order.orderId;
              value.order.pickupAt = item.pickupAt;
              value.order.paymentRequests = [];
              return response(route, value);
            }
            if (state === "loading") await gate;
            if (state === "permission") return problem(route, 401, "unauthenticated");
            if (state === "error") return problem(route, 500, "internal");
            if (changed) item.summary.lettering = "문구를 바꿨어요";
            return response(route, { day, items: state === "empty" ? [] : [item] });
          });
          const url = new URL(`/owner/${path}?day=${day}`, server.resolvedUrls.local[0]).href;
          await page.goto(url);
          const button = page.getByRole("button", { name: action, exact: true });
          if (state === "permission") {
            await page.waitForURL("**/owner/login");
            await page.getByRole("status").filter({ hasText: "다시 로그인해 주세요" }).waitFor();
          } else if (state === "loading") {
            await page.getByText(`${title}을 불러오고 있어요`).waitFor({ state: "attached" });
            if (await button.count()) throw new Error("읽는 중 쓰기 버튼 노출");
          } else if (state === "empty") {
            await page.getByText(production ? "이날 만들 주문이 없어요" : "이날 픽업할 주문이 없어요").waitFor();
          } else if (state === "error") {
            await page.getByRole("heading", { name: "문제가 생겼어요. 다시 시도해 주세요" }).waitFor();
          } else if (state === "normal") {
            await page.getByText(item.order.orderNo, { exact: true }).waitFor();
            if (production) {
              await page.getByText("변경됨", { exact: true }).waitFor();
              await page.getByRole("button", { name: "제작 시작 실행 취소" }).waitFor();
            }
          } else {
            await button.click();
            if (!production && state !== "confirm-notify")
              await page.getByRole("dialog").getByRole("button", { name: action }).click();
            if (state === "stale") await page.getByRole("button", { name: `${action} 다시 확인` }).waitFor();
            if (state === "done")
              await page.getByText(production ? "제작 시작을 남겼어요" : "인도를 남겼어요").waitFor();
            if (state === "submitting") await page.getByText("처리하고 있어요").waitFor();
            if (state === "confirm")
              await page.getByText("오늘이 픽업 날이 아니에요. 그래도 인도를 기록할까요?").waitFor();
            if (state === "confirm-notify") await page.getByText(/후기 부탁 대상이면/).waitFor();
          }

          await page.evaluate(() => document.fonts.ready);
          if (state === "normal") {
            const columns = await page
              .locator(".work-row")
              .first()
              .evaluate((row) => getComputedStyle(row).gridTemplateColumns.split(" ").length);
            const wide = await page.locator(".ui-layout__side").isVisible();
            if (wide !== width >= 1260 || columns !== (wide ? 3 : 1))
              throw new Error(`메뉴 ${wide ? "넓은 화면" : "좁은 화면"} · 주문 행 ${columns}열`);
          }
          const { pass: checkerPass, issues } = await page.evaluate(checker);
          const dimensions = await page.evaluate(() => ({
            x: document.documentElement.scrollWidth - innerWidth,
            small: [...document.querySelectorAll("button:not([disabled]),a[href],input:not([disabled]),summary")]
              .filter((el) => el.getClientRects().length && !el.closest("[inert],dialog:not([open])"))
              .map((el) => {
                const { width, height } = el.getBoundingClientRect();
                return { label: el.getAttribute("aria-label") ?? el.textContent.trim(), width, height };
              })
              .filter(({ width, height }) => width < 43.5 || height < 43.5),
          }));
          const pass = checkerPass && dimensions.x <= 0 && dimensions.small.length === 0 && errors.length === 0;
          console.log(JSON.stringify({ screen, width, state, pass, dimensions, errors, issues }));
          if (!pass) failures++;
          if (output) {
            mkdirSync(output, { recursive: true });
            await page.screenshot({ path: `${output}/${screen}-${state}-${width}.png` });
          }

          if (state === "stale" && !production) {
            await page.getByRole("button", { name: `${action} 다시 확인` }).click();
            await page.getByRole("dialog").getByRole("button", { name: action }).waitFor();
            await page.keyboard.press("Escape");
          }
          if (state === "confirm-notify" || state === "confirm") {
            const dialog = page.getByRole("dialog");
            const back = dialog.getByRole("button", { name: "돌아가기" });
            if (!(await back.evaluate((el) => el === document.activeElement))) throw new Error("첫 초점");
            await page.keyboard.press("Shift+Tab");
            const confirmation = dialog.getByRole("button", { name: state === "confirm" ? "인도 기록하기" : action });
            if (!(await confirmation.evaluate((el) => el === document.activeElement))) throw new Error("초점 순환");
            await page.keyboard.press("Escape");
            await dialog.waitFor({ state: "hidden" });
            if (!(await button.evaluate((el) => el === document.activeElement))) throw new Error("복귀 초점");
            if (posts !== (state === "confirm" ? 1 : 0)) throw new Error("확인 창 취소 뒤 요청");
          }
          if (state === "normal" && production) {
            item.summary.lettering = `<문구>${"가".repeat(46)}`;
            item.summary.designNotes = "상세설명".repeat(125);
            await page.reload();
            await page.getByText(item.summary.lettering, { exact: false }).waitFor();
            await page.getByText("주문 내용 더 보기").click();
            await page.getByText(item.summary.designNotes, { exact: true }).waitFor();
            if (await page.evaluate(() => document.documentElement.scrollWidth > innerWidth))
              throw new Error("긴 문구 가로 넘침");
          }
        } catch (error) {
          failures++;
          console.error(JSON.stringify({ screen, width, state, pass: false, error: error.message, errors }));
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
if (failures) process.exitCode = 1;
