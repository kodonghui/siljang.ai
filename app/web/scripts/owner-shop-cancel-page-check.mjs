// SCR-021: 계약의 합성 응답만으로 360·1280에서 화면과 확인 창을 검사한다.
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
const examples = (path, method = "get", status = 200) =>
  api.paths[path][method].responses[status].content["application/json"].examples;
const profile = examples("/owner/me").mvp.value;
const source = examples("/owner/orders/{orderId}").confirmed.value;
const preview = examples("/owner/orders/{orderId}/refund-preview").shop_cancel.value;
const results = examples("/owner/orders/{orderId}/shop-cancel", "post");
const traceId = "0123456789abcdef0123456789abcdef";
const server = await createServer({
  root,
  configFile: `${root}/vite.config.ts`,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 5220, strictPort: false },
});
await server.listen();
const base = server.resolvedUrls.local[0];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ["--no-sandbox"] });
const output = process.env.SHOP_CANCEL_SCREENSHOTS;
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
      "confirm",
      "submitting",
      "done",
      "done-unpaid",
      "done-unchanged",
    ]) {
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
      const posts = [];
      let order = structuredClone(source);
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      try {
        await page.route("https://files.siljang.example/**", (route) =>
          route.fulfill({
            contentType: "image/svg+xml",
            body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" fill="#eee"/></svg>',
          }),
        );
        await page.route("**/api/**", async (route) => {
          const rq = route.request(),
            url = new URL(rq.url());
          const fail = (status, code) => route.fulfill({ status, json: { status, code, traceId } });
          if (url.pathname.endsWith("/me")) return route.fulfill({ json: profile });
          if (url.pathname.endsWith("/tasks"))
            return route.fulfill({
              json: {
                items:
                  state === "done" && order.status === "cancelled"
                    ? [
                        {
                          taskId: "11111111-1111-4111-8111-111111111111",
                          kind: "refund_decision",
                          summary: "환불 결정",
                          order: { orderId: order.orderId, orderNo: order.orderNo },
                          subject: { type: "order", id: order.orderId },
                          refundTarget: { cause: "shop_cancel", paymentRequestId: null, changeRequestId: null },
                          waitStatus: "waiting",
                          waitDueAt: null,
                          openedAt: "2026-11-13T03:00:00+09:00",
                          closedAt: null,
                        },
                      ]
                    : [],
                nextCursor: null,
                alertChannelFriend: false,
              },
            });
          if (url.pathname.endsWith("/refund-preview"))
            return route.fulfill({ json: { ...preview, revision: order.revision } });
          if (rq.method() === "POST" && url.pathname.endsWith("/shop-cancel")) {
            posts.push({ body: rq.postDataJSON(), key: rq.headers()["idempotency-key"] });
            if (state === "submitting") await gate;
            if (state === "stale") {
              order = { ...order, revision: "new-revision" };
              return fail(409, "version_conflict");
            }
            const answer = structuredClone(
              results[
                state === "done-unpaid"
                  ? "cancelled_unpaid"
                  : state === "done-unchanged"
                    ? "unchanged"
                    : "cancelled_paid"
              ].value,
            );
            order = answer.order;
            return route.fulfill({ json: answer });
          }
          if (url.pathname.includes("/owner/orders/")) {
            if (state === "loading") await gate;
            if (state === "error") return fail(404, "not_found");
            if (state === "permission") return fail(401, "unauthenticated");
            return route.fulfill({ json: order });
          }
          return fail(404, "not_found");
        });
        await page.goto(`${base}owner/orders/${order.orderId}`);
        const action = page.getByRole("button", { name: "가게 사정 취소", exact: true });
        if (state === "loading")
          await page.getByText("주문을 불러오고 있어요", { exact: true }).waitFor({ state: "attached" });
        else if (state === "error") await page.getByRole("heading", { name: "찾을 수 없어요" }).waitFor();
        else if (state === "permission") await page.waitForURL("**/owner/login");
        else {
          await action.waitFor();
          if (state !== "normal") {
            await action.click();
            const dialog = page.getByRole("dialog");
            await dialog.waitFor();
            if (
              !(await dialog.getByRole("button", { name: "돌아가기" }).evaluate((el) => document.activeElement === el))
            )
              throw Error("확인 창 첫 포커스");
            await dialog.getByText(/전액 환불 계산값/).waitFor();
            await dialog.getByLabel("사유").fill("오븐이 고장 나 그날 만들 수 없어요");
            if (state === "confirm") {
              await page.keyboard.press("Escape");
              if (posts.length !== 0) throw Error("돌아가기에서 요청");
              await action.waitFor();
              if (!(await action.evaluate((el) => document.activeElement === el))) throw Error("확인 창 복귀 포커스");
              await action.click();
              await dialog.waitFor();
              await dialog.getByText(/전액 환불 계산값/).waitFor();
            } else {
              await dialog.getByRole("button", { name: "취소하기" }).click();
              if (state === "submitting") await page.getByText("처리하고 있어요. 잠시 뒤 다시 확인해 주세요").waitFor();
              else if (state === "stale") {
                await page
                  .getByText("그 사이 바뀌었어요. 지금 상태를 확인해 주세요", { exact: true })
                  .first()
                  .waitFor();
                await action.waitFor();
              } else {
                const text =
                  state === "done"
                    ? "취소했어요. 받은 금액의 환불을 정해 주세요"
                    : state === "done-unpaid"
                      ? "취소했어요. 손님에게 안내를 전할게요"
                      : "이미 가게 사정으로 취소된 주문이에요";
                const resultBanner = page.locator(".ui-banner__text").filter({ hasText: text });
                await resultBanner.waitFor();
                if (
                  !(await resultBanner.evaluate((el) => {
                    const rect = el.getBoundingClientRect();
                    return rect.top >= 0 && rect.bottom <= innerHeight;
                  }))
                )
                  throw Error("취소 결과 배너가 화면 밖");
                if (state === "done") await page.getByRole("button", { name: "환불 결정", exact: true }).waitFor();
              }
              if (posts.length !== 1 || !posts[0].key || posts[0].body.reason !== "오븐이 고장 나 그날 만들 수 없어요")
                throw Error("취소 요청 기록 불일치");
            }
          }
        }
        await page.evaluate(() => document.fonts.ready);
        const result = await page.evaluate(checker);
        const dimensions = await page.evaluate(() => ({
          x: document.documentElement.scrollWidth - innerWidth,
          smallControls: [
            ...document.querySelectorAll(
              "button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),summary",
            ),
          ]
            .filter(
              (el) =>
                el.getClientRects().length &&
                el.getBoundingClientRect().width > 0 &&
                !el.closest("[inert],dialog:not([open])") &&
                (!document.querySelector("dialog[open]") || el.closest("dialog[open]")),
            )
            .filter((el) => el.getBoundingClientRect().width < 43.5 || el.getBoundingClientRect().height < 43.5)
            .map((el) => ({
              label: el.getAttribute("aria-label") ?? el.textContent.trim(),
              width: el.getBoundingClientRect().width,
              height: el.getBoundingClientRect().height,
            })),
        }));
        const pass = result.pass && dimensions.x <= 0 && dimensions.smallControls.length === 0 && errors.length === 0;
        console.log(
          JSON.stringify({
            screen: "SCR-021",
            state,
            width,
            pass,
            dimensions,
            errors,
            issues: result.issues.filter((i) => i.level === "error"),
          }),
        );
        if (!pass) failures++;
        if (output) {
          await page.screenshot({ path: `${output}/SCR-021-${state}-${width}.png`, animations: "disabled" });
          if (state === "normal") {
            await action.scrollIntoViewIfNeeded();
            await page.screenshot({ path: `${output}/SCR-021-normal-action-${width}.png`, animations: "disabled" });
          }
        }
      } catch (error) {
        failures++;
        console.log(
          JSON.stringify({ screen: "SCR-021", state, width, pass: false, errors: [...errors, String(error)] }),
        );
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
