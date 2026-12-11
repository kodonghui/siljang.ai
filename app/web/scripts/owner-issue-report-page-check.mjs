// 합성 API 응답으로 SCR-027의 9개 상태와 SCR-017의 신고 전환을 검사한다.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { parse } from "yaml";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const root = fileURLToPath(new URL("..", import.meta.url));
const api = parse(readFileSync(new URL("../../../api/openapi.yaml", import.meta.url), "utf8"));
const checker = readFileSync(new URL("../../../tools/corthex/page-check.js", import.meta.url), "utf8");
const issue = "/owner/issue-reports/{issueReportId}";
const handoff = "/owner/handoffs/{handoffId}";
const compensation = `${issue}/compensation`;
const conversion = `${handoff}/issue-report`;
const example = (path, name, method = "get", code = 200) =>
  structuredClone(Object.values(api.paths[path][method].responses[code].content)[0].examples[name].value);
const profile = example("/owner/me", "mvp");
const rootOrder = example("/owner/orders/{orderId}", "confirmed");
const beforeReport = example(issue, "reported");
const beforeHandoff = { ...example(handoff, "other_user_reported"), issueReport: null };
const traceId = "0123456789abcdef0123456789abcdef";
const write = (name) => example(compensation, name, "post");
const error = (status, code, extra = {}) => ({ status, code, traceId, ...extra });
const reportAction = "이 주문의 문제 신고로 남기기";
const approve = "보상 정하기";
const closedDay = { kind: "closed_day", day: "2027-01-12" };
const overbooking = { kind: "overbooking", day: "2027-01-12" };
const risk = { kind: "no_compensation_standard" };
// API-064/065의 08 응답 행과 추가 계약 예시, API-083의 08 응답 행.
const issueRead = [
  ["reported", "normal", "보상"],
  ["remake_decided", "done", "재제작 주문 보기"],
  ["other_compensation", "done", "그 밖의 보상을 남겼어요"],
  ["from_handoff", "normal", "에스컬레이션 건 보기"],
  ["on_remake", "normal", "원래 주문 보기"],
  ["linked", "done", "첫 신고 보기"],
  ["unauthenticated", "permission", "다시 로그인해 주세요", 401],
  ["not_found", "error", "찾을 수 없어요", 404],
  ["internal", "error", "문제가 생겼어요. 다시 시도해 주세요", 500],
  ["loading", "loading", "문제 신고를 불러오고 있어요"],
];
const issueWrite = [
  ["remake", "done", "재제작 주문 보기", 200, "재제작"],
  ["partial_refund", "done", "일부 환불을 정했어요", 200, "일부 환불"],
  ["full_refund", "done", "전액 환불을 정했어요", 200, "전액 환불"],
  ["none_with_reason", "done", "보상 없이 닫았어요", 200, "보상 없음", [risk]],
  ["other_compensation", "done", "그 밖의 보상을 남겼어요", 200, "그 밖의 보상"],
  ["unauthenticated", "permission", "다시 로그인해 주세요", 401],
  ["not_found", "error", "찾을 수 없어요", 404],
  ["version_conflict", "stale", "다른 곳에서 바뀌었어요. 새로 불러올게요", 409],
  ["already_decided", "stale", "이미 처리됐어요", 409],
  ["confirmation_required", "confirm", "저장하기 전에 확인해 주세요", 409, "재제작", [closedDay, overbooking]],
  ["request_in_progress", "submitting", "처리하고 있어요. 잠시 뒤 다시 확인해 주세요", 409],
  ["validation_failed", "error", "입력한 내용을 확인해 주세요", 422, "일부 환불"],
  ["idempotency_key_reused", "error", "다시 시도해 주세요", 422],
  ["internal", "error", "문제가 생겼어요. 다시 시도해 주세요", 500],
  ["confirm-notify", "confirm-notify", "보상을 정하면 되돌릴 수 없어요."],
];
const handoffWrite = [
  ["created", "normal", "문제 신고로 남겼어요", 201],
  ["unchanged", "normal", "이미 문제 신고로 남겼어요", 200],
  ["unauthenticated", "permission", "다시 로그인해 주세요", 401],
  ["not_found", "error", "찾을 수 없어요", 404],
  ["version_conflict", "stale", "그 사이 바뀌었어요. 지금 상태를 확인해 주세요", 409],
  ["invalid_state", "stale", "지금 상태에서는 할 수 없어요", 409],
  ["request_in_progress", "submitting", "처리하고 있어요. 잠시 뒤 다시 확인해 주세요", 409],
  ["validation_failed", "error", "입력한 내용을 확인해 주세요", 422],
  ["idempotency_key_reused", "error", "다시 시도해 주세요", 422],
  ["internal", "error", "문제가 생겼어요. 다시 시도해 주세요", 500],
  ["confirm", "confirm", "이 주문의 문제 신고로 남길까요?"],
];
const photos = (base, values) =>
  values.map((_, i) => ({
    url: `${base}api/files/v1/photo-${i}?exp=2147483647&sig=${"a".repeat(64)}`,
  }));
const testImage =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="silver"/></svg>';
const server = await createServer({
  root,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 5219, strictPort: false },
});
await server.listen();
const base = server.resolvedUrls.local[0];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ["--no-sandbox"] });
const output = process.env.ISSUE_SCREENSHOTS;
if (output) mkdirSync(output, { recursive: true });
const scenarios = [
  ...issueRead.map((row) => [issue, ...row]),
  ...issueWrite.map((row) => [compensation, ...row]),
  ...handoffWrite.map((row) => [conversion, ...row]),
];
const selection = process.env.ISSUE_CHECK_FILTER ? new RegExp(process.env.ISSUE_CHECK_FILTER) : null;
let failures = 0;
try {
  for (const width of [360, 1280]) {
    for (const [path, name, state, expected, status, choice = "보상 없음", confirm] of scenarios) {
      const isHandoff = path === conversion;
      const identifier = {
        screen: isHandoff ? "SCR-017" : "SCR-027",
        api: isHandoff ? "API-083" : path === issue ? "API-064" : "API-065",
        name,
        state,
        width,
      };
      if (selection && !selection.test(`${identifier.api}/${name}/${width}`)) continue;
      const context = await browser.newContext({
        viewport: { width, height: 800 },
        locale: "ko-KR",
        serviceWorkers: "block",
      });
      const page = await context.newPage();
      page.setDefaultTimeout(4500);
      const consoleErrors = [];
      page.on("pageerror", (err) => consoleErrors.push(err.message));
      page.on("console", (msg) => {
        if (
          msg.type() === "error" &&
          !/^(Failed to load resource|\{"event":"client_bug","code":"idempotency_key_reused")/.test(msg.text())
        )
          consoleErrors.push(msg.text());
      });
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      const fixture =
        path === issue && !status && name !== "loading" ? example(issue, name) : structuredClone(beforeReport);
      fixture.photos = photos(base, fixture.photos);
      const posts = [];
      try {
        const current = isHandoff ? beforeHandoff : fixture;
        const button = (text) => page.getByRole("button", { name: text, exact: true });
        const visible = (text) => page.locator("main").getByText(text, { exact: true }).first().waitFor();
        const dialog = page.getByRole("dialog");
        const confirmButton = (text) => dialog.getByRole("button", { name: text, exact: true });
        const stale = state === "stale";
        const refund = path === compensation && name.includes("refund") ? write("partial_refund").refund : null;
        const decision =
          choice === "재제작"
            ? "remake"
            : choice === "일부 환불"
              ? "partial_refund"
              : choice === "전액 환불"
                ? "full_refund"
                : choice === "그 밖의 보상"
                  ? "other_compensation"
                  : "none";
        await page.route("**/*", async (route) => {
          const req = route.request();
          const url = new URL(req.url());
          if (url.origin !== new URL(base).origin) return route.abort();
          if (url.pathname.startsWith("/api/files/"))
            return route.fulfill({ body: testImage, contentType: "image/svg+xml" });
          if (!url.pathname.startsWith("/api/owner/")) return route.continue();
          if (url.pathname.endsWith("/me")) return route.fulfill({ json: profile });
          if (url.pathname === "/api/owner/shop")
            return route.fulfill({ json: { shopId: profile.shop.shopId, timeZone: "Asia/Seoul" } });
          if (url.pathname.includes("/orders/"))
            return route.fulfill({
              json: {
                ...rootOrder,
                orderId: current.order.orderId,
                status: isHandoff ? "received" : rootOrder.status,
                paymentRequests: [],
              },
            });
          if (refund && url.pathname.endsWith(refund.refundId))
            return route.fulfill({ json: name === "full_refund" ? { ...refund, decision: "full" } : refund });
          if (req.method() === "POST") {
            posts.push({ body: req.postDataJSON(), key: req.headers()["idempotency-key"] });
            if (name === "request_in_progress") {
              if (posts.length === 2) await gate;
              return route.fulfill({ status: 409, json: error(409, name) });
            }
            if (posts.length === 1 && confirm)
              return route.fulfill({ status: 409, json: error(409, "confirmation_required", { confirm }) });
            if (name === "confirmation_required")
              return route.fulfill({
                json: {
                  ...write("remake"),
                  issueReport: {
                    ...write("remake").issueReport,
                    issueReportId: fixture.issueReportId,
                    order: fixture.order,
                  },
                },
              });
            if (status >= 400) {
              const errors =
                name === "validation_failed"
                  ? [
                      {
                        field: isHandoff ? "/description" : "/refundAmount",
                        code: isHandoff ? "too_long" : "exceeds_received",
                      },
                    ]
                  : undefined;
              return route.fulfill({ status, json: error(status, name, { errors }) });
            }
            if (isHandoff) return route.fulfill({ status, json: example(conversion, name, "post", status) });
            const sample = write(name === "full_refund" ? "partial_refund" : name);
            return route.fulfill({
              status,
              json: {
                ...sample,
                issueReport: {
                  ...sample.issueReport,
                  issueReportId: fixture.issueReportId,
                  order: fixture.order,
                  compensation: decision,
                  refund:
                    name === "full_refund"
                      ? { ...sample.issueReport.refund, decision: "full" }
                      : sample.issueReport.refund,
                },
              },
            });
          }
          if (path === issue && status) return route.fulfill({ status, json: error(status, name) });
          if (name === "loading") await gate;
          if (stale && posts.length > 0) {
            if (name === "already_decided")
              return route.fulfill({
                json: {
                  ...example(issue, "other_compensation"),
                  issueReportId: fixture.issueReportId,
                  order: fixture.order,
                },
              });
            return route.fulfill({
              json: {
                ...current,
                revision: "synthetic-refresh",
                ...(name === "invalid_state" && isHandoff
                  ? { status: "closed_no_answer", closedAt: "2026-11-25T18:00:00+09:00" }
                  : {}),
              },
            });
          }
          return route.fulfill({ json: current });
        });

        await page.goto(
          `${base}owner/${isHandoff ? `handoffs/${current.handoffId}` : `issue-reports/${fixture.issueReportId}`}`,
        );
        if (path === compensation) {
          const kind = name === "none_with_reason" ? "상함·변질" : name === "other_compensation" ? "이물" : "그 밖";
          await page.getByRole("radio", { name: kind, exact: true }).check();
          await page.getByRole("radio", { name: choice, exact: true }).check();
          if (choice === "재제작") {
            const pickup = new Intl.DateTimeFormat("sv-SE", {
              timeZone: "Asia/Seoul",
              dateStyle: "short",
              timeStyle: "short",
            })
              .format(Date.now() + 86_400_000)
              .replace(" ", "T");
            await page.getByLabel("새 픽업 일시").fill(pickup);
          }
          if (choice === "일부 환불") {
            await page.getByLabel("환불 금액(원)").fill("3000");
            assert.equal(await page.getByLabel("환불 금액(원)").inputValue(), "3000");
          }
          if (choice === "그 밖의 보상") {
            await page.getByLabel("한 일").fill("진료비를 직접 보내 드렸어요");
            await page.getByLabel("보상 금액(원, 선택)").fill("30000");
          }
          await button(approve).click();
          assert.equal(posts.length, 0);
          if (name !== "confirm-notify") await confirmButton(approve).click();
          if (name === "none_with_reason") {
            await dialog.getByLabel("보상 없음 사유").fill("보관 상태를 확인하고 사유를 설명했어요");
            await confirmButton("그래도 보상 없이 닫기").click();
            assert.deepEqual(posts[1].body.confirm, ["no_compensation_standard"]);
            assert.notEqual(posts[0].key, posts[1].key);
          }
        } else if (isHandoff) {
          await button(reportAction).click();
          const field = dialog.getByLabel("신고 설명");
          assert.ok((await field.inputValue()).includes(beforeHandoff.customerLines[0].text));
          if (name !== "confirm") await field.fill("선물로 받은 케이크에 이물이 있었어요");
          assert.equal(posts.length, 0);
          if (name !== "confirm") await confirmButton("문제 신고로 남기기").click();
          if (status === 200 || status === 201) {
            await page.getByRole("link", { name: "문제 신고 보기" }).waitFor();
            await page.getByLabel("답", { exact: true }).waitFor();
          }
        }

        if (state === "permission") {
          await page.waitForURL("**/owner/login");
          await page.getByRole("status").filter({ hasText: expected }).waitFor();
        } else if (state === "loading") {
          await page.getByText(expected, { exact: true }).waitFor({ state: "attached" });
        } else await visible(expected);
        if (name === "version_conflict" || name === "already_decided" || name === "invalid_state")
          await page.waitForFunction(() => !document.querySelector("[aria-busy=true]"));
        if (name === "already_decided") await visible("그 밖의 보상을 남겼어요");
        if (name === "confirmation_required") {
          await visible("휴무일이에요. 이날로 정할까요?");
          await visible("주문이 마감됐거나 남은 자리가 없어요. 추가로 받을까요?");
        }
        if (name === "validation_failed") {
          const field = isHandoff ? dialog.getByLabel("신고 설명") : page.getByLabel("환불 금액(원)");
          assert.equal(await field.getAttribute("aria-invalid"), "true");
          assert.equal(await field.inputValue(), isHandoff ? "선물로 받은 케이크에 이물이 있었어요" : "3000");
        }
        if (name === "internal")
          await page
            .getByText(/추적 ID/)
            .first()
            .waitFor();
        if (name === "not_found")
          await page.getByRole("link", { name: isHandoff ? "할 일 목록으로" : "주문 목록으로" }).waitFor();
        if (name === "confirm" || name === "confirm-notify" || name === "confirmation_required") {
          assert.equal(await confirmButton("돌아가기").evaluate((el) => el === document.activeElement), true);
        }

        const result = await page.evaluate(checker);
        const dimensions = await page.evaluate(() => ({
          overflow: document.documentElement.scrollWidth - innerWidth,
          small: [
            ...document.querySelectorAll(
              "button:not([disabled]),a[href],input:not(:disabled),textarea:not(:disabled),summary",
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
            .filter((box) => box.width < 43.5 || box.height < 43.5),
        }));
        const pass = result.pass && dimensions.overflow <= 0 && !dimensions.small.length && !consoleErrors.length;
        console.log(
          JSON.stringify({
            ...identifier,
            pass,
            dimensions,
            consoleErrors,
            counts: result.counts,
            errors: result.issues.filter(({ level }) => level === "error"),
          }),
        );
        if (!pass) failures++;
        if (output && ["reported", "confirm-notify", "confirmation_required", "created"].includes(name))
          await page.screenshot({ path: `${output}/${identifier.api}-${name}-${width}.png` });

        if (name === "confirmation_required") {
          await confirmButton("추가로 받기").click();
          await visible("재제작 주문 보기");
          assert.deepEqual(posts[1].body.confirm, ["closed_day", "overbooking"]);
          assert.notEqual(posts[0].key, posts[1].key);
        }
        if (name === "confirm" || name === "confirm-notify") {
          await page.keyboard.press("Escape");
          await dialog.waitFor({ state: "hidden" });
          assert.equal(posts.length, 0);
          assert.equal(
            await button(isHandoff ? reportAction : approve).evaluate((el) => el === document.activeElement),
            true,
          );
        }
        if (name === "request_in_progress") {
          release();
          await button("다시 시도").waitFor();
          assert.equal(posts.length, 2);
          assert.equal(posts[0].key, posts[1].key);
          await button("다시 시도").click();
          await button("다시 시도").waitFor();
          assert.equal(posts.length, 3);
          assert.equal(posts[0].key, posts[2].key);
        }
        if (name === "idempotency_key_reused") {
          await button("다시 시도").click();
          await button("다시 시도").waitFor();
          assert.notEqual(posts[0].key, posts[1].key);
        }
        if (name === "reported") {
          assert.equal(await page.locator("a[download]").count(), 0);
          assert.ok((await page.locator(".issue-photos img").count()) > 0);
        }
      } catch (err) {
        failures++;
        console.error(JSON.stringify({ ...identifier, error: String(err) }));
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
