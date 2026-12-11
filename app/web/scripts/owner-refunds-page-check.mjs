// SCR-025·026: 계약 응답으로 정의된 상태 16개 × 360·1280을 검사한다.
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
const basePreview = examples("/owner/orders/{orderId}/refund-preview").customer_cancel.value;
const decisions = examples("/owner/orders/{orderId}/refunds", "post", 201);
const details = examples("/owner/refunds/{refundId}");
const sends = examples("/owner/refunds/{refundId}/sent", "post");
const order = structuredClone(examples("/owner/orders/{orderId}").confirmed.value);
order.status = "cancelled";
order.cancelKind = "customer";
order.cancelledAt = basePreview.basis.cancelledAt;
order.refunds = [];
const traceId = "0123456789abcdef0123456789abcdef";
const server = await createServer({
  root,
  configFile: `${root}/vite.config.ts`,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 5219, strictPort: false },
});
await server.listen();
const base = server.resolvedUrls.local[0];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ["--no-sandbox"] });
const output = process.env.REFUND_SCREENSHOTS;
if (output) mkdirSync(output, { recursive: true });
let failures = 0;
try {
  for (const width of [360, 1280])
    for (const scr of ["SCR-025", "SCR-026"]) {
      const send = scr === "SCR-026";
      for (const state of [
        "normal",
        "loading",
        "error",
        "permission",
        "stale",
        "submitting",
        "done",
        send ? "empty" : "confirm-notify",
      ]) {
        const context = await browser.newContext({
          viewport: { width, height: 800 },
          locale: "ko-KR",
          serviceWorkers: "block",
        });
        const page = await context.newPage();
        page.setDefaultTimeout(6000);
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
        const preview = structuredClone(basePreview);
        if (!send && state === "normal") {
          preview.basis.clauseTitles = Array.from(
            { length: 10 },
            (_, i) => `제작 전 취소 및 맞춤 재료 주문과 기준 픽업 일시에 따른 환불 금액 정하기 ${i + 1}항`,
          );
        }
        const refund = structuredClone(state === "empty" ? details.decided.value : details.with_account.value);
        if (send && state === "normal") {
          refund.refundAccount.accountNumber = Array.from(
            { length: 16 },
            (_, i) => `${i % 10}${i < 9 ? "--" : i < 15 ? "-" : ""}`,
          ).join("");
        }
        const readOrder = structuredClone(order);
        const posts = [];
        let readCount = 0;
        if (!send && state === "done") {
          preview.calculatedAmount = 0;
          preview.minAmount = 0;
        }
        try {
          await page.route("**/api/**", async (route) => {
            const rq = route.request(),
              url = new URL(rq.url());
            const finish = (status, code) => route.fulfill({ status, json: { status, code, traceId } });
            if (url.pathname.endsWith("/me")) return route.fulfill({ json: profile });
            if (rq.method() === "POST") {
              posts.push({ body: rq.postDataJSON(), key: rq.headers()["idempotency-key"] });
              if (state === "submitting") await gate;
              if (state === "stale") {
                refund.revision = "new";
                preview.revision = "new";
                return finish(409, "version_conflict");
              }
              if (send) return route.fulfill({ json: sends.sent_deferred.value });
              if (state !== "done") return route.fulfill({ status: 201, json: decisions.decided.value });
              return route.fulfill({
                status: 201,
                json: {
                  ...decisions.decided.value,
                  customerNotice: "none",
                  refund: { ...decisions.decided.value.refund, amount: 0, calculatedAmount: 0, decision: "none" },
                },
              });
            }
            if (url.pathname.endsWith("/refund-preview") || url.pathname.includes("/owner/refunds/")) {
              if (state === "loading") await gate;
              if (state === "permission") return finish(401, "unauthenticated");
              if (state === "error") return finish(404, "not_found");
              return route.fulfill({ json: send ? refund : preview });
            }
            if (url.pathname.endsWith("/tasks"))
              return route.fulfill({
                json: {
                  items: [
                    {
                      taskId: "11111111-1111-4111-8111-111111111111",
                      kind: "refund_decision",
                      summary: "환불 결정",
                      order: basePreview.order,
                      subject: { type: "order", id: basePreview.order.orderId },
                      refundTarget: { cause: "customer_cancel", paymentRequestId: null, changeRequestId: null },
                      waitStatus: "waiting",
                      waitDueAt: null,
                      openedAt: "2026-11-13T03:00:00+09:00",
                      closedAt: null,
                    },
                  ],
                  nextCursor: null,
                  alertChannelFriend: false,
                },
              });
            if (url.pathname.includes("/owner/orders/")) {
              readCount++;
              if (state === "stale" && !send) readOrder.revision = String(readCount);
              return route.fulfill({ json: readOrder });
            }
            return finish(404, "not_found");
          });
          const path = send
            ? `owner/refunds/${refund.refundId}`
            : `owner/orders/${order.orderId}/refund-decision?cause=customer_cancel`;
          await page.goto(base + path);
          const action = page.getByRole("button", { name: send ? "보냄" : "환불 결정", exact: true });
          if (state === "permission") {
            await page.waitForURL("**/owner/login");
            await page.getByRole("status").filter({ hasText: "다시 로그인해 주세요" }).waitFor();
          } else if (state === "loading") {
            await page.getByText("환불을 불러오고 있어요").waitFor({ state: "attached" });
            if (await action.isEnabled()) throw Error("로딩 중 액션 활성");
          } else if (state === "error") {
            await page.getByRole("heading", { name: "찾을 수 없어요" }).waitFor();
            await page.getByRole("link", { name: "주문 목록으로" }).waitFor();
          } else {
            await page
              .getByText(
                send ? "환불 금액 31,000원" : `환불 계산값 ${preview.calculatedAmount.toLocaleString("ko-KR")}원`,
                { exact: true },
              )
              .waitFor();
            if (state === "empty") {
              await page.getByText("상담에서 계좌를 받는 중이에요").waitFor();
              await page.getByRole("button", { name: "내가 아는 계좌 넣기" }).click();
              await page.getByLabel("은행", { exact: true }).fill("하늘은행");
              await page.getByLabel("계좌번호", { exact: true }).fill("111-222-333333");
              await page.getByLabel("예금주", { exact: true }).fill("이하늘");
            } else if (state === "stale" && !send) {
              await page.locator(".ui-banner__text").filter({ hasText: "그 사이 바뀌었어요" }).waitFor();
              if (await action.isEnabled()) throw Error("불안정 revision에서 활성");
            } else {
              if (send) {
                await page.getByRole("radio", { name: "계좌 이체" }).check();
                if (state === "normal") {
                  const account = page.getByLabel("계좌번호", { exact: true });
                  if ((await account.inputValue()).length !== 40) throw Error("40자 계좌 표시");
                  if (width === 360 && !(await account.evaluate((el) => el.scrollWidth > el.clientWidth)))
                    throw Error("계좌 필드 내부 스크롤");
                }
              }
              if (state === "normal" || state === "confirm-notify") {
                await action.focus();
                await page.keyboard.press("Enter");
                const dialog = page.getByRole("dialog");
                await dialog.waitFor();
                const back = dialog.getByRole("button", { name: "돌아가기" });
                if (!(await back.evaluate((el) => el === document.activeElement))) throw Error("확인 창 첫 초점");
                await page.keyboard.press("Shift+Tab");
                if (
                  !(await dialog
                    .getByRole("button", { name: send ? "보냄" : "환불 결정" })
                    .evaluate((el) => el === document.activeElement))
                )
                  throw Error("확인 창 초점 순환");
                if (state === "normal") {
                  await page.keyboard.press("Escape");
                  await dialog.waitFor({ state: "hidden" });
                  if (!(await action.evaluate((el) => el === document.activeElement))) throw Error("확인 창 복귀 초점");
                  if (!send) {
                    const more = page.getByRole("button", { name: "더 보기" });
                    await more.click();
                    await page.getByRole("button", { name: "접기" }).click();
                    if (!(await more.isVisible())) throw Error("긴 조문 접기");
                  }
                }
                if (posts.length) throw Error("확인 전 요청 발생");
              } else {
                await action.click();
                await page
                  .getByRole("dialog")
                  .getByRole("button", { name: send ? "보냄" : "환불 결정" })
                  .click();
                if (state === "submitting") {
                  await page.getByRole("button", { name: "처리하고 있어요" }).waitFor();
                  await page
                    .getByRole("status")
                    .filter({ hasText: "처리하고 있어요. 잠시 뒤 다시 확인해 주세요" })
                    .waitFor();
                  if (posts.length !== 1) throw Error("처리 중 중복 요청");
                } else if (state === "done") {
                  await page
                    .locator(".ui-banner__text")
                    .filter({ hasText: send ? "보냄을 남겼어요" : "환불 없이 취소를 남겼어요" })
                    .waitFor();
                } else {
                  await page.locator(".ui-banner__text").filter({ hasText: "그 사이 바뀌었어요" }).waitFor();
                  await page.getByText("환불 금액 31,000원", { exact: true }).waitFor();
                }
              }
            }
          }
          await page.evaluate(() => document.fonts.ready);
          const result = await page.evaluate(checker);
          const dimensions = await page.evaluate(() => ({
            x: document.documentElement.scrollWidth - innerWidth,
            controls: [
              ...document.querySelectorAll(
                "button:not([disabled]),a[href],input:not([disabled]),textarea:not([disabled]),summary,select:not([disabled])",
              ),
            ]
              .filter(
                (el) => el.getClientRects().length && !el.closest("[inert],dialog:not([open]),[aria-disabled='true']"),
              )
              .map((el) => {
                const target = el.matches("input[type=radio]") ? el.closest("label") : el;
                const r = target.getBoundingClientRect();
                return {
                  label: el.getAttribute("aria-label") ?? el.textContent.trim(),
                  width: r.width,
                  height: r.height,
                };
              })
              .filter((el) => el.width < 43.5 || el.height < 43.5),
          }));
          const pass = result.pass && dimensions.x <= 0 && !dimensions.controls.length && !errors.length;
          console.log(
            JSON.stringify({
              screen: scr,
              state,
              width,
              pass,
              errors: result.issues.filter((i) => i.level === "error"),
              dimensions,
              console: errors,
            }),
          );
          if (!pass) failures++;
          if (output) {
            // 주요 액션이 모달이나 아래 고정 영역에 있다. 각 상태의 현재 브라우저 화면을 남긴다.
            if (state === "normal") await page.evaluate(() => window.scrollTo(0, 0));
            await page.screenshot({ path: `${output}/${scr}-${state}-${width}.png`, animations: "disabled" });
            if (state === "normal") {
              await page.locator(".refund-options").scrollIntoViewIfNeeded();
              await page.screenshot({ path: `${output}/${scr}-normal-form-${width}.png`, animations: "disabled" });
            }
          }
        } catch (error) {
          failures++;
          console.error(JSON.stringify({ screen: scr, state, width, error: String(error) }));
        } finally {
          release();
          if (state === "loading")
            await page
              .getByText(send ? "환불 금액 31,000원" : "환불 계산값 31,000원", { exact: true })
              .waitFor({ timeout: 3000 })
              .catch(() => {});
          if (state === "submitting")
            await page
              .locator(".ui-banner__text")
              .filter({ hasText: send ? "보냄을 남겼어요" : "환불을 정했어요" })
              .waitFor({ timeout: 3000 })
              .catch(() => {});
          await context.close();
        }
      }
    }
} finally {
  await browser.close();
  await server.close();
}
process.exitCode = failures ? 1 : 0;
