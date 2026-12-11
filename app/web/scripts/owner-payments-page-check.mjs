// TASK-114·115: 계약의 합성 응답으로 실제 웹의 16개 화면 상태 × 두 너비를 확인.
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
const examples = (p, method = "get") => api.paths[p][method].responses[200].content["application/json"].examples;
const profile = examples("/owner/me").mvp.value;
const list = examples("/owner/payment-requests");
const detail = examples("/owner/payment-requests/{paymentRequestId}");
const commands = examples("/owner/payment-requests/{paymentRequestId}/reconciliation", "post");
const traceId = "0123456789abcdef0123456789abcdef";
const server = await createServer({
  root,
  configFile: `${root}/vite.config.ts`,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 5207, strictPort: false },
});
await server.listen();
const base = server.resolvedUrls.local[0];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ["--no-sandbox"] });
const output = process.env.PAYMENT_SCREENSHOTS;
if (output) mkdirSync(output, { recursive: true });
let failed = 0;
async function snap(page, screen, state, width) {
  await page.evaluate(() => document.fonts.ready);
  const result = await page.evaluate(checker);
  const dimensions = await page.evaluate(() => ({
    x: document.documentElement.scrollWidth - innerWidth,
    edge:
      innerWidth < 1260
        ? [...document.querySelectorAll(".owner-payments > *")]
            .filter((el) => el.getClientRects().length && !el.matches("dialog"))
            .map((el) => ({
              tag: el.tagName,
              left: el.getBoundingClientRect().left,
              right: innerWidth - el.getBoundingClientRect().right,
            }))
            .filter((el) => el.left < 15.5 || el.right < 15.5)
        : [],
    controls: [
      ...document.querySelectorAll(
        "button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled])",
      ),
    ]
      .filter((el) => el.getClientRects().length && !el.closest("[inert],dialog:not([open])"))
      .map((el) => ({
        label: el.getAttribute("aria-label") ?? el.textContent.trim(),
        width: el.getBoundingClientRect().width,
        height: el.getBoundingClientRect().height,
      }))
      .filter((el) => el.width < 43.5 || el.height < 43.5),
  }));
  const errors = result.issues.filter((i) => i.level === "error");
  const pass = result.pass && dimensions.x <= 0 && dimensions.controls.length === 0 && dimensions.edge.length === 0;
  console.log(JSON.stringify({ screen, state, width, pass, errors, dimensions }));
  if (!pass) failed++;
  if (output && ["normal", "empty", "error", "stale", "confirm-notify", "expired", "mismatch", "done"].includes(state))
    await page.screenshot({
      path: `${output}/${screen}-${state}-${width}.png`,
      animations: "disabled",
      fullPage: true,
    });
}
try {
  for (const width of [360, 1280]) {
    for (const state of ["normal", "loading", "empty", "error", "permission", "stale"]) {
      const context = await browser.newContext({
        viewport: { width, height: 800 },
        locale: "ko-KR",
        serviceWorkers: "block",
      });
      const page = await context.newPage();
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      try {
        const fixture = structuredClone(list.claimed.value);
        // 시연 시점의 기한을 사용해 1시간 라벨도 확인.
        if (state !== "stale") fixture.items = fixture.items.filter((p) => p.status === "claimed");
        if (state === "stale") fixture.items[0].depositorName = "가".repeat(30);
        fixture.items[0].dueAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
        fixture.items[0].dueCapAt = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
        await page.route("**/api/owner/**", async (route) => {
          const path = new URL(route.request().url()).pathname;
          if (path.endsWith("/me")) return route.fulfill({ json: profile });
          if (state === "loading") await gate;
          if (state === "permission")
            return route.fulfill({ status: 401, json: { status: 401, code: "unauthenticated", traceId } });
          if (state === "error")
            return route.fulfill({ status: 422, json: { status: 422, code: "validation_failed", traceId } });
          return route.fulfill({ json: state === "empty" ? list.empty.value : fixture });
        });
        await page.goto(`${base}owner/payment-requests${state === "stale" ? "?status=all" : ""}`);
        if (state === "permission") {
          await page.waitForURL("**/owner/login");
          await page.getByRole("status").filter({ hasText: "다시 로그인해 주세요" }).waitFor();
        } else if (state === "loading")
          await page.getByText("결제 안내를 불러오고 있어요").waitFor({ state: "attached" });
        else if (state === "error") await page.getByText("입력한 내용을 확인해 주세요").waitFor();
        else if (state === "empty") await page.getByText("대조할 결제 안내가 없어요").waitFor();
        else {
          await page
            .getByRole("link", { name: new RegExp(fixture.items[0].order.orderNo) })
            .first()
            .waitFor();
          await page.getByText("곧 기한").first().waitFor({ state: "attached" });
          if (state === "stale") await page.getByRole("button", { name: "새로 고침" }).waitFor();
        }
        await snap(page, "SCR-028", state, width);
      } finally {
        release();
        await context.close();
      }
    }
    for (const state of [
      "normal",
      "loading",
      "error",
      "permission",
      "stale",
      "confirm-notify",
      "submitting",
      "mismatch",
      "expired",
      "done",
    ]) {
      const context = await browser.newContext({
        viewport: { width, height: 800 },
        locale: "ko-KR",
        serviceWorkers: "block",
      });
      const page = await context.newPage();
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      const fixture = structuredClone(
        state === "expired"
          ? detail.expired.value
          : state === "mismatch"
            ? detail.mismatch.value
            : detail.claimed.value,
      );
      if (state === "normal") fixture.depositorName = "가".repeat(30);
      let reads = 0;
      try {
        await page.route("**/api/owner/**", async (route) => {
          const request = route.request();
          const path = new URL(request.url()).pathname;
          if (path.endsWith("/me")) return route.fulfill({ json: profile });
          if (request.method() === "POST") {
            if (state === "submitting") await gate;
            if (state === "stale")
              return route.fulfill({ status: 409, json: { status: 409, code: "version_conflict", traceId } });
            return route.fulfill({ json: commands.confirmed.value });
          }
          if (state === "loading") await gate;
          if (state === "permission")
            return route.fulfill({ status: 401, json: { status: 401, code: "unauthenticated", traceId } });
          if (state === "error")
            return route.fulfill({ status: 404, json: { status: 404, code: "not_found", traceId } });
          reads++;
          return route.fulfill({ json: state === "stale" && reads > 1 ? { ...fixture, revision: "fresh" } : fixture });
        });
        await page.goto(`${base}owner/payment-requests/${fixture.paymentRequestId}`);
        if (state === "permission") {
          await page.waitForURL("**/owner/login");
          await page.getByRole("status").filter({ hasText: "다시 로그인해 주세요" }).waitFor();
        } else if (state === "loading")
          await page.getByText("결제 안내를 불러오고 있어요").waitFor({ state: "attached" });
        else if (state === "error") await page.getByRole("heading", { name: "찾을 수 없어요" }).waitFor();
        else if (state === "expired") await page.getByText("결제 기한이 지나 자리가 풀린 안내예요").waitFor();
        else if (state === "mismatch") await page.getByRole("button", { name: "대조 완료", exact: true }).waitFor();
        else {
          const button = page.getByRole("button", { name: "입금됨", exact: true });
          await button.waitFor();
          if (state !== "normal") {
            await button.click();
            await page.getByRole("dialog").getByText("손님에게 주문 확정 안내가 가요").waitFor();
            if (state !== "confirm-notify") {
              await page.getByRole("dialog").getByRole("button", { name: "입금됨으로 남기기" }).click();
              if (state === "stale") await page.getByRole("button", { name: "지금 상태에서 다시 결정하기" }).waitFor();
              if (state === "submitting") await page.getByText("처리하고 있어요. 잠시 뒤 다시 확인해 주세요").waitFor();
              if (state === "done") await page.getByText("입금됨을 남겼어요. 주문이 확정됐어요").first().waitFor();
            } else {
              // 모달 첫 초점 및 Tab 순환: 취소 뒤의 원래 버튼으로 복귀한다.
              if (
                !(await page
                  .getByRole("dialog")
                  .getByRole("button", { name: "돌아가기" })
                  .evaluate((el) => el === document.activeElement))
              )
                throw new Error("확인 창 첫 초점");
              await page.keyboard.press("Shift+Tab");
              if (
                !(await page
                  .getByRole("dialog")
                  .getByRole("button", { name: "입금됨으로 남기기" })
                  .evaluate((el) => el === document.activeElement))
              )
                throw new Error("확인 창 초점 순환");
              await page.keyboard.press("Tab");
            }
          }
        }
        if (state === "normal") {
          const lines = await page.locator(".payment-depositor").evaluate((el) => {
            const range = document.createRange();
            range.selectNodeContents(el);
            return new Set([...range.getClientRects()].filter((rect) => rect.width > 0).map((rect) => rect.top)).size;
          });
          if (lines > 2) throw new Error(`입금자 30자: ${lines}줄`);
          const starts = await page
            .locator(".payment-info .order-info dd")
            .evaluateAll((cells) => cells.map((cell) => Math.round(cell.getBoundingClientRect().left)));
          if (new Set(starts).size !== 1) throw new Error(`입금 대조 값의 시작 위치 불일치: ${starts.join(",")}`);
        }
        await snap(page, "SCR-029", state, width);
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
process.exitCode = failed === 0 ? 0 : 1;
