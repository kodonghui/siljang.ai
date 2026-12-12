// SCR-017의 API-041·042 응답, 액션과 조작 영역을 실제 웹 경로에서 검사한다.
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { parse } from "yaml";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const api = parse(readFileSync(new URL("../../../api/openapi.yaml", import.meta.url), "utf8"));
const checker = readFileSync(new URL("../../../tools/corthex/page-check.js", import.meta.url), "utf8");
const handoff = "/owner/handoffs/{handoffId}";
const answer = `${handoff}/answer`;
const example = (path, name, method = "get") =>
  structuredClone(api.paths[path][method].responses[200].content["application/json"].examples[name].value);
const profile = example("/owner/me", "mvp");
const traceId = "0123456789abcdef0123456789abcdef";
const draft = "주문을 확인했어요.";
const quote = "주문 내용과 견적을 다시 확인해야 해요. 손님이 새 견적을 받은 뒤 같은 건에서 다시 답해 주세요.";
const change = "그 사이 바뀌었어요. 지금 상태를 확인해 주세요";
const paymentOrdersHeading = "이 손님의 결제 기다림 주문";
const fromRead = [
  ["edibility", "normal", "먹어도 되는지 묻는 질문"],
  ["closed_day", "normal", "원한 날짜"],
  ["closed_no_answer", "stale", "답이 없어 닫혔어요"],
  ["other_user_reported", "normal", "문제 신고 보기"],
  ["order_limit", "normal", paymentOrdersHeading],
  ["order_limit_empty", "normal", "이 손님이 지금 결제를 기다리는 주문은 없어요.", 200, "order_limit"],
  ["unauthenticated", "permission", "다시 로그인해 주세요", 401],
  ["not_found", "error", "찾을 수 없어요", 404],
  ["internal", "error", "문제가 생겼어요. 다시 시도해 주세요", 500],
  ["loading", "loading", "에스컬레이션 건을 불러오고 있어요"],
  ["pre_receipt_issue", "normal", "받기 전 문제"],
];
const fromAnswer = [
  ["sent", "done", "손님에게 전해요", 200, "edibility"],
  ["deferred", "done", "다음 대화 때 먼저 전해요", 200, "closed_day"],
  ["limit_accepted", "done", "한도를 넘겨 받는 기한", 200, "order_limit"],
  ["unauthenticated", "permission", "다시 로그인해 주세요", 401],
  ["not_found", "error", "찾을 수 없어요", 404],
  ["version_conflict", "stale", change, 409],
  ["already_decided", "stale", "이미 처리됐어요", 409],
  ["invalid_state", "stale", "답이 없어 닫혔어요", 409],
  ["request_in_progress", "submitting", "처리하고 있어요. 잠시 뒤 다시 확인해 주세요", 409],
  ["validation_failed", "error", "입력한 내용을 확인해 주세요", 422, "closed_day"],
  ["idempotency_key_reused", "error", "다시 시도해 주세요", 422],
  ["internal", "error", "문제가 생겼어요. 다시 시도해 주세요", 500],
  ["limit_quote_expired", "stale", quote, 409, "order_limit"],
  ["day_declined", "done", "받지 않음", 200, "closed_day"],
  ["limit_declined", "done", "받지 않음", 200, "order_limit"],
];
const running = await createServer({
  root: fileURLToPath(new URL("..", import.meta.url)),
  host: "127.0.0.1",
  logLevel: "error",
  server: { host: "127.0.0.1", port: 0 },
});
await running.listen();
const base = running.resolvedUrls.local[0];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ["--no-sandbox"] });
const output = process.env.HANDOFF_SCREENSHOTS;
if (output) mkdirSync(output, { recursive: true });
const filter = new RegExp(process.env.HANDOFF_CHECK_FILTER ?? "");
const scenarios = [...fromRead.map((row) => ["API-041", ...row]), ...fromAnswer.map((row) => ["API-042", ...row])];
let failures = 0;
try {
  for (const width of [360, 1280]) {
    for (const [apiId, name, state, expected, status = 200, initial = "edibility"] of scenarios) {
      if (!filter.test([apiId, name, width].join("/"))) continue;
      const id = { screen: "SCR-017", api: apiId, name, state, width };
      const isRead = apiId === "API-041";
      const context = await browser.newContext({ viewport: { width, height: 800 }, serviceWorkers: "block" });
      const page = await context.newPage();
      page.setDefaultTimeout(5500);
      const errors = [];
      page.on("pageerror", (err) => errors.push(err.message));
      page.on("console", (message) => {
        if (
          message.type() === "error" &&
          !/^(Failed to load resource|\{"event":"client_bug","code":"idempotency_key_reused")/.test(message.text())
        )
          errors.push(message.text());
      });
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      try {
        const orderLimitEmpty = isRead && name === "order_limit_empty";
        const fixture = example(
          handoff,
          isRead && name !== "pre_receipt_issue" && !orderLimitEmpty && status === 200 && state !== "loading"
            ? name
            : initial,
        );
        const shopOrders = orderLimitEmpty ? example("/owner/orders", "orders") : null;
        if (shopOrders) {
          const otherCustomerOrder = shopOrders.items[0];
          shopOrders.items = [
            {
              ...otherCustomerOrder,
              orderId: "7af993ad-5b37-47dd-b1a1-05c84b74da08",
              orderNo: "TEST8888",
              status: "awaiting_payment",
              paymentNotice: { ...otherCustomerOrder.paymentNotice, status: "open" },
            },
          ];
          fixture.awaitingPaymentOrders = [];
        }
        const direct = `/owner/handoffs/${fixture.handoffId}`;
        const button = (label) => page.getByRole("button", { name: label, exact: true });
        const visible = (label) => page.getByText(label, { exact: true }).first().waitFor();
        const form = page.getByLabel("답", { exact: true });
        const dialog = page.getByRole("dialog", { name: "손님에게 보낼까요?" });
        const posts = [];
        let latest = fixture;
        let reads = 0;
        let retryRead = false;
        const declined = name.endsWith("_declined");
        const decision = declined ? "declined" : "accepted";
        const decisionField = initial === "closed_day" ? "dayDecision" : "limitDecision";
        const testDay = initial === "closed_day";
        const testLimit = initial === "order_limit";
        const reply = { baseRevision: fixture.revision };
        if (testDay || testLimit) reply[decisionField] = decision;
        if (!testLimit) reply.text = draft;

        if (name === "edibility" && isRead) {
          fixture.waitStatus = "waiting";
          fixture.waitDueAt = "2030-01-01T14:40:00+09:00";
          fixture.omittedQuestionCount = 2;
          fixture.customerLines[0].photos = [
            { url: `${base}api/files/v1/handoff-photo?exp=2147483647&sig=${"a".repeat(64)}` },
          ];
          fixture.customerLines[0].text += `\n${"말을 확인해 주세요.\n".repeat(20)}`;
          fixture.customerLines.push({ ...fixture.customerLines[0], text: "덧붙은 질문", photos: [] });
        }
        if (name === "pre_receipt_issue") {
          fixture.reason = "pre_receipt_issue";
          fixture.customerLines[0].reason = "pre_receipt_issue";
          fixture.order = example(handoff, "other_user_reported").order;
        }
        await page.route("**/*", async (route) => {
          const request = route.request();
          const url = new URL(request.url());
          if (url.origin !== new URL(base).origin) return route.abort();
          if (url.pathname.startsWith("/api/files/"))
            return route.fulfill({
              contentType: "image/svg+xml",
              body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect width="16" height="16" fill="silver"/></svg>',
            });
          if (!url.pathname.startsWith("/api/")) return route.continue();
          if (url.pathname === "/api/owner/me") return route.fulfill({ json: profile });
          if (url.pathname === "/api/owner/orders" && shopOrders) return route.fulfill({ json: shopOrders });
          if (url.pathname === "/api/owner/tasks")
            return route.fulfill({
              json: {
                alertChannelFriend: true,
                nextCursor: null,
                items: [
                  {
                    taskId: fixture.handoffId,
                    kind: "handoff",
                    subject: { type: "handoff", id: fixture.handoffId },
                    order: null,
                    summary: "에스컬레이션 건",
                    openedAt: fixture.createdAt,
                    closedAt: null,
                    waitStatus: "waiting",
                    waitDueAt: fixture.waitDueAt ?? null,
                  },
                ],
              },
            });
          if (url.pathname !== `/api${direct}` && url.pathname !== `/api${direct}/answer`)
            return route.fulfill({ status: 404, json: { status: 404, code: "not_found", traceId } });
          assert.equal(request.headers()["x-expected-shop-id"], profile.shop.shopId);
          if (request.method() === "GET") {
            reads++;
            if (state === "loading") await gate;
            if (isRead && status >= 400 && !retryRead)
              return route.fulfill({ status, json: { status, code: name, traceId } });
            return route.fulfill({ json: latest });
          }
          const key = request.headers()["idempotency-key"];
          const body = request.postDataJSON();
          posts.push({ key, body, at: Date.now() });
          if (name === "request_in_progress" && posts.length === 2) await gate;
          if (status >= 400 && posts.length === 1) {
            if (name === "version_conflict")
              latest = {
                ...fixture,
                customerLines: [...fixture.customerLines, { ...fixture.customerLines[0], text: "새로 온 질문" }],
                revision: "new-question",
              };
            if (name === "already_decided") latest = example(answer, "sent", "post").handoff;
            if (name === "invalid_state") latest = example(handoff, "closed_no_answer");
            const validation = [
              { field: "/dayDecision", code: "not_allowed" },
              { field: "/text", code: "too_long" },
            ];
            return route.fulfill({
              status,
              json: {
                status,
                traceId,
                code: name === "limit_quote_expired" ? "invalid_state" : name,
                ...(name === "limit_quote_expired" ? { detail: quote } : {}),
                ...(name === "validation_failed" ? { errors: validation } : {}),
              },
            });
          }
          const response = example(answer, testDay ? "deferred" : testLimit ? "limit_accepted" : "sent", "post");
          latest = { ...response.handoff, answerText: body.text ?? null };
          if (declined) {
            latest[decisionField] = "declined";
            latest[testDay ? "dayAcceptExpiresAt" : "limitAcceptExpiresAt"] = null;
          }
          return route.fulfill({ json: { ...response, handoff: latest } });
        });

        if (name === "edibility" && isRead) {
          await page.goto(`${base}owner`);
          await page.getByRole("link", { name: "에스컬레이션 건", exact: true }).click();
          await page.waitForURL(`**${direct}`);
        } else {
          if (shopOrders) {
            await page.goto(new URL("/owner/orders", base).href);
            await page.getByRole("link", { name: shopOrders.items[0].orderNo, exact: true }).waitFor();
            await page.locator(".order-status:visible", { hasText: /^결제 기다림$/ }).waitFor();
          }
          await page.goto(new URL(direct, base).href);
        }

        if (!isRead) {
          if (testDay || testLimit) {
            await form.waitFor();
            assert.ok(await button("보내기").isDisabled());
            await page
              .getByRole("radio", { name: declined ? "받지 않음" : testDay ? "추가 수락" : "한도를 넘겨 받기" })
              .check();
          }
          if (reply.text) await form.fill(reply.text);
          await button("보내기").click();
          await dialog.waitFor();
          const cancel = dialog.getByRole("button", { name: "돌아가기" });
          assert.equal(await cancel.evaluate((el) => el === document.activeElement), true);
          await page.keyboard.press("Escape");
          await dialog.waitFor({ state: "hidden" });
          assert.equal(posts.length, 0);
          assert.equal(await button("보내기").evaluate((el) => el === document.activeElement), true);
          await button("보내기").click();
          await dialog.getByRole("button", { name: "보내기" }).click();
        }
        if (state === "permission") {
          await page.waitForURL("**/owner/login");
          await visible(expected);
          assert.equal(await page.evaluate(() => history.state.usr.returnTo), direct);
          assert.equal(await page.getByRole("heading", { name: "손님 말" }).count(), 0);
        } else if (state === "loading") {
          await page.getByText(expected, { exact: true }).waitFor({ state: "attached" });
          assert.equal(await button("보내기").count(), 0);
        } else await visible(expected);

        if (!isRead) {
          assert.ok(posts[0].key);
          assert.deepEqual(posts[0].body, reply);
        }
        if (name === "not_found") await page.getByRole("link", { name: "할 일 목록으로" }).waitFor();
        if (name === "internal")
          await page
            .getByText(/추적 ID/)
            .first()
            .waitFor();
        if (name === "edibility" && isRead) {
          await visible("2개 질문은 생략됐어요");
          await visible("기다림");
          assert.equal(await page.getByRole("img", { name: "손님 사진 1" }).count(), 1);
          assert.equal(await page.locator("a[download]").count(), 0);
          await button("더 보기").click();
          assert.equal(await button("접기").getAttribute("aria-expanded"), "true");
          await button("접기").click();
          const actionPosition = await button("보내기").evaluate((el) => getComputedStyle(el.parentElement).position);
          assert.equal(actionPosition, width === 360 ? "fixed" : "static");
          await form.fill("가".repeat(1001));
          assert.equal((await form.inputValue()).length, 1000);
          await visible("남은 글자 0자");
          await form.clear();
          assert.ok(await button("보내기").isDisabled());
        }
        if (isRead && (name === "order_limit" || orderLimitEmpty)) {
          await page.getByRole("heading", { name: paymentOrdersHeading, exact: true }).waitFor();
          const links = page.getByRole("link", { name: /^주문 / });
          assert.deepEqual(
            await links.allTextContents(),
            fixture.awaitingPaymentOrders.map(({ orderNo }) => `주문 ${orderNo}`),
          );
          for (const [i, order] of fixture.awaitingPaymentOrders.entries())
            assert.equal(await links.nth(i).getAttribute("href"), `/owner/orders/${order.orderId}`);
        }
        if (name === "pre_receipt_issue") {
          await page.getByRole("link", { name: `주문 ${fixture.order.orderNo}` }).waitFor();
          await form.waitFor();
          assert.equal(await button("이 주문의 문제 신고로 남기기").count(), 0);
        }
        if (isRead && ["edibility", "closed_day", "other_user_reported", "order_limit"].includes(name))
          await form.waitFor();
        if (name === "closed_no_answer") assert.equal(await form.count(), 0);
        if (name === "version_conflict") {
          await visible("새로 온 질문");
          assert.equal(await form.inputValue(), draft);
        }
        if (name === "already_decided" || name === "invalid_state") {
          await visible("쓰던 답");
          await visible(draft);
          assert.equal(await form.count(), 0);
        }
        if (name === "limit_quote_expired")
          assert.ok(await page.getByRole("radio", { name: "한도를 넘겨 받기" }).isChecked());
        if (name === "validation_failed") {
          assert.equal(await form.getAttribute("aria-invalid"), "true");
          assert.equal(await form.inputValue(), draft);
          const decisionGroup = page.getByRole("group", { name: "마감된 날 주문" });
          assert.equal(await decisionGroup.getAttribute("aria-invalid"), "true");
          assert.ok(await decisionGroup.getByRole("radio", { name: "추가 수락" }).isChecked());
        }
        if (name === "request_in_progress") {
          await page.getByRole("button", { name: "처리하고 있어요", exact: true }).waitFor();
          assert.equal(await form.isDisabled(), true);
        }
        if (state === "done") {
          await visible("답한 시각");
          if (name === "deferred") await visible("추가 수락 기한");
          assert.equal(await form.count(), 0);
          assert.equal(await page.getByText("기다림", { exact: true }).count(), 0);
          assert.equal(posts.length, 1);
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
            .filter(({ width, height }) => width < 44 || height < 44),
        }));
        if (
          output &&
          [
            "edibility",
            "order_limit",
            "order_limit_empty",
            "not_found",
            "limit_accepted",
            "request_in_progress",
          ].includes(name)
        ) {
          await page.evaluate(() => window.scrollTo(0, 0));
          await page.screenshot({ path: [output, `${[apiId, name, width].join("-")}.png`].join("/") });
        }

        if (name === "request_in_progress") {
          release();
          await visible("손님에게 전해요");
          assert.equal(posts.length, 2);
          assert.deepEqual(posts[0].body, posts[1].body);
          assert.equal(posts[0].key, posts[1].key);
          assert.ok(posts[1].at - posts[0].at >= 950);
        }
        if (name === "idempotency_key_reused" || (!isRead && name === "internal")) {
          await button("다시 시도").click();
          await visible("손님에게 전해요");
          assert.deepEqual(posts[0].body, posts[1].body);
          if (name === "idempotency_key_reused") assert.notEqual(posts[0].key, posts[1].key);
          else assert.equal(posts[0].key, posts[1].key);
        }
        if (isRead && name === "internal") {
          const attemptedReads = reads;
          retryRead = true;
          await button("다시 시도").click();
          await form.waitFor();
          assert.equal(reads, attemptedReads + 1);
        }
        if (isRead && name === "edibility") {
          await page.getByRole("link", { name: "뒤로" }).click();
          await page.waitForURL("**/owner");
        }
        if (state === "done") {
          if (name === "deferred") latest.dayUsedOrder = example(handoff, "other_user_reported").order;
          if (name === "limit_accepted") latest.limitUsedOrder = fixture.awaitingPaymentOrders[0];
          await page.reload();
          await visible("답한 시각");
          assert.equal(await page.getByText("손님에게 전해요", { exact: true }).count(), 0);
          assert.equal(await page.getByText("다음 대화 때 먼저 전해요", { exact: true }).count(), 0);
          if (name === "deferred" || name === "limit_accepted") {
            await visible("주문 요청에 씀");
            const used = latest.dayUsedOrder ?? latest.limitUsedOrder;
            await page
              .locator("dd")
              .getByRole("link", { name: `주문 ${used.orderNo}`, exact: true })
              .waitFor();
          }
        }
        const pass = result.pass && dimensions.overflow <= 0 && !dimensions.small.length && !errors.length;
        console.log(
          JSON.stringify({
            ...id,
            pass,
            dimensions,
            consoleErrors: errors,
            errors: result.issues.filter(({ level }) => level === "error"),
          }),
        );
        if (!pass) failures++;
      } catch (error) {
        failures++;
        console.error(JSON.stringify({ ...id, pass: false, error: String(error) }));
      } finally {
        release();
        await context.close();
      }
    }
  }
} finally {
  await browser.close();
  await running.close();
}
process.exitCode = failures ? 1 : 0;
