// TASK-110~112: 실제 화면과 API 계약의 합성 응답만 사용하는 브라우저 검사.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { parse } from "yaml";

const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const WEB = fileURLToPath(new URL("..", import.meta.url));
const api = parse(readFileSync(new URL("../../../api/openapi.yaml", import.meta.url), "utf8"));
const checker = readFileSync(new URL("../../../tools/corthex/page-check.js", import.meta.url), "utf8");
const profile = api.paths["/owner/me"].get.responses[200].content["application/json"].examples.mvp.value;
const list = api.paths["/owner/orders"].get.responses[200].content["application/json"].examples;
const details = api.paths["/owner/orders/{orderId}"].get.responses[200].content["application/json"].examples;
const traceId = "0123456789abcdef0123456789abcdef";
const server = await createServer({
  root: WEB,
  configFile: `${WEB}/vite.config.ts`,
  logLevel: "error",
  server: { host: "127.0.0.1", port: 5199, strictPort: false },
});
await server.listen();
const base = server.resolvedUrls.local[0];
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ["--no-sandbox"] });
let failed = 0;
async function snap(page, state, width) {
  const result = await page.evaluate(checker);
  const dimensions = await page.evaluate(() => ({
    x: document.documentElement.scrollWidth - innerWidth,
    edge:
      innerWidth < 1260
        ? [...document.querySelectorAll(".owner-orders > *")]
            .filter((el) => el.getClientRects().length && !el.matches("dialog") && !el.closest("dialog"))
            .map((el) => ({
              label: el.tagName,
              left: el.getBoundingClientRect().left,
              right: innerWidth - el.getBoundingClientRect().right,
            }))
            .filter((el) => el.left < 15.5 || el.right < 15.5)
        : [],
    controls: [
      ...document.querySelectorAll(
        "button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),textarea:not([disabled]),summary",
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
  console.log(JSON.stringify({ state, width, pass, errors, dimensions }));
  if (!pass) failed++;
}
try {
  if (process.argv.includes("--custom")) {
    const responses = api.paths["/owner/orders/{orderId}/custom-decision"].post.responses;
    for (const width of [360, 1280]) {
      for (const state of [
        "normal",
        "error",
        "loading",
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
        const order = structuredClone(
          state === "stale" ? details.custom_no_answer.value : details.custom_requested.value,
        );
        for (const photo of order.referencePhotos) {
          const url = new URL(photo.url);
          url.searchParams.set("exp", String(Math.floor(Date.now() / 1000) + 900));
          photo.url = url.href;
        }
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
          await page.route("**/api/owner/**", async (route) => {
            const request = route.request();
            const path = new URL(request.url()).pathname;
            if (path.endsWith("/me")) return route.fulfill({ json: profile });
            if (request.method() === "POST") {
              if (state === "submitting") await gate;
              if (state === "confirm")
                return route.fulfill({
                  status: 409,
                  json: { status: 409, code: "confirmation_required", traceId, confirm: [{ kind: "overbooking" }] },
                });
              return route.fulfill({ json: responses[200].content["application/json"].examples.accepted.value });
            }
            if (state === "loading") await gate;
            if (state === "error" || state === "permission") {
              const status = state === "error" ? 404 : 401;
              return route.fulfill({
                status,
                json: { status, code: status === 404 ? "not_found" : "unauthenticated", traceId },
              });
            }
            return route.fulfill({ json: order });
          });
          await page.goto(`${base}owner/orders/${order.orderId}/custom-decision`);
          if (state === "permission") await page.waitForURL("**/owner/login");
          else if (state === "loading") await page.getByText("주문을 불러오고 있어요").waitFor({ state: "attached" });
          else if (state === "error") await page.getByRole("heading", { name: "찾을 수 없어요" }).waitFor();
          else if (state === "stale") await page.getByText("답이 없어 닫혔어요. 손님에게 알렸어요").waitFor();
          else {
            await page.getByLabel("최종 금액").fill("75000");
            await page.getByLabel("금액 변경 사유").fill("장식 추가");
            if (state !== "normal") {
              await page.getByRole("button", { name: "금액 변경 수락", exact: true }).click();
              await page.getByRole("dialog").getByText("손님에게 정한 금액과 사유가 가요.", { exact: false }).waitFor();
              if (state !== "confirm-notify") {
                await page.getByRole("dialog").getByRole("button", { name: "수락하기" }).click();
                if (state === "submitting")
                  await page.getByText("처리하고 있어요. 잠시 뒤 다시 확인해 주세요").waitFor();
                if (state === "confirm")
                  await page.getByRole("dialog").getByText("그날 남은 자리가 없어요. 추가로 받을까요?").waitFor();
                if (state === "done")
                  await page.getByText("수락했어요. 손님이 새 금액을 확인하면 결제 안내가 가요").waitFor();
              }
            }
          }
          await snap(page, `SCR-022#${state}`, width);
        } finally {
          release();
          await context.close();
        }
      }
    }
  } else if (process.argv.includes("--detail")) {
    for (const width of [360, 1280]) {
      for (const state of ["normal", "error", "loading", "permission", "stale"]) {
        const context = await browser.newContext({
          viewport: { width, height: 800 },
          locale: "ko-KR",
          serviceWorkers: "block",
        });
        const page = await context.newPage();
        const order = structuredClone(details.custom_requested.value);
        if (state !== "stale")
          for (const photo of order.referencePhotos) {
            const url = new URL(photo.url);
            url.searchParams.set("exp", String(Math.floor(Date.now() / 1000) + 900));
            photo.url = url.href;
          }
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
          await page.route("**/api/owner/**", async (route) => {
            const path = new URL(route.request().url()).pathname;
            if (path.endsWith("/me")) return route.fulfill({ json: profile });
            if (state === "loading") await gate;
            if (state === "error" || state === "permission") {
              const status = state === "error" ? 404 : 401;
              return route.fulfill({
                status,
                json: { status, code: status === 404 ? "not_found" : "unauthenticated", traceId },
              });
            }
            return route.fulfill({ json: order });
          });
          await page.goto(`${base}owner/orders/${order.orderId}`);
          if (state === "permission") await page.waitForURL("**/owner/login");
          else if (state === "loading") await page.getByText("주문을 불러오고 있어요").waitFor({ state: "attached" });
          else if (state === "error")
            await page.getByRole("heading", { name: "찾을 수 없어요", exact: true }).waitFor();
          else if (state === "stale") await page.getByRole("button", { name: "다시 불러오기" }).waitFor();
          else await page.getByRole("heading", { name: order.orderNo }).waitFor();
          await snap(page, `SCR-021#${state}`, width);
          if (state === "normal" && width === 1280) {
            for (const label of ["결제", "제작", "변경·신고·환불"]) {
              const tab = page.getByRole("tab", { name: label, exact: true });
              await tab.click();
              assert.equal(await tab.getAttribute("aria-selected"), "true");
              await page.getByRole("tabpanel", { name: label }).waitFor();
              await snap(page, `SCR-021#normal/${label}`, width);
            }
          }
        } finally {
          release();
          await context.close();
        }
      }
    }
  } else {
    for (const width of [360, 1280]) {
      for (const state of ["normal", "empty", "error", "loading", "permission", "stale"]) {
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
          await page.route("**/api/owner/**", async (route) => {
            const path = new URL(route.request().url()).pathname;
            if (path.endsWith("/me")) return route.fulfill({ json: profile });
            if (state === "loading") await gate;
            if (state === "error" || state === "permission") {
              const status = state === "error" ? 500 : 401;
              return route.fulfill({
                status,
                json: { status, code: status === 500 ? "internal" : "unauthenticated", traceId },
              });
            }
            return route.fulfill({ json: list[state === "empty" ? "empty" : "orders"].value });
          });
          await page.goto(`${base}owner/orders`);
          if (state === "permission") await page.waitForURL("**/owner/login");
          else if (state === "loading") await page.locator(".owner-orders .ui-skeleton").waitFor();
          else if (state === "empty") await page.getByText("조건에 맞는 주문이 없어요").waitFor();
          else if (state === "error")
            await page.getByText("문제가 생겼어요. 다시 시도해 주세요", { exact: true }).first().waitFor();
          else await page.getByRole("link", { name: "K7Q3M9", exact: true }).first().waitFor({ state: "attached" });
          if (state === "normal" && width === 360)
            await page.getByRole("button", { name: "필터", exact: true }).click();
          await snap(page, `SCR-020#${state}`, width);
        } finally {
          release();
          await context.close();
        }
      }
    }
  }
} finally {
  await browser.close();
  await server.close();
}
assert.equal(failed, 0);
