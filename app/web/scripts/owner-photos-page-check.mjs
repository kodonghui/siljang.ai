// API-066~069의 화면 응답을 합성 데이터와 브라우저로 확인한다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { parse } from "yaml";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const root = fileURLToPath(new URL("..", import.meta.url));
const api = parse(readFileSync(new URL("../../../api/openapi.yaml", import.meta.url), "utf8"));
const example = (path, name, method = "get", code = 200) =>
  structuredClone(Object.values(api.paths[path][method].responses[code].content)[0].examples[name].value);
const profile = example("/owner/me", "mvp");
const portfolio = "/owner/portfolio";
const reviews = "/owner/reviews";

const tests = [
  [portfolio, "portfolio", 200, "normal", "올린 사진"],
  [reviews, "reviews", 200, "normal", "게시 동의"],
];

const server = await createServer({ root, logLevel: "error", server: { host: "127.0.0.1" } });
await server.listen();
const base = new URL(server.resolvedUrls.local[0]).origin;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ["--no-sandbox"] });
let failed = 0;
try {
  for (const width of [360, 1280]) {
    for (const [apiPath, name, status, state, expected] of tests) {
      const path = apiPath === reviews ? reviews : portfolio;
      const page = await browser.newPage({
        viewport: { width, height: 800 },
        serviceWorkers: "block",
        locale: "ko-KR",
      });
      page.setDefaultTimeout(3000);
      const identifier = { apiPath, name, state, width };
      try {
        await page.route("**/api/**", (route) => {
          const url = new URL(route.request().url());
          if (url.origin !== base) return route.abort();
          if (url.pathname === "/api/owner/me") return route.fulfill({ json: profile });
          if (url.pathname === `/api${path}`) return route.fulfill({ status, json: example(apiPath, name) });
          return route.abort();
        });
        await page.goto(`${base}${path}`);
        await page.locator("main").getByText(expected, { exact: true }).first().waitFor();
        assert.equal(await page.locator(`[data-screen="${path === reviews ? "SCR-045" : "SCR-044"}"]`).count(), 1);
        console.log(JSON.stringify({ ...identifier, pass: true }));
      } catch (error) {
        failed++;
        console.error(JSON.stringify({ ...identifier, error: String(error) }));
      } finally {
        await page.close();
      }
    }
  }
} finally {
  await browser.close();
  await server.close();
}
process.exitCode = failed ? 1 : 0;
