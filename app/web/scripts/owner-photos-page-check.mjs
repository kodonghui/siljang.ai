// 합성 API 응답으로 SCR-044·045의 상태와 액션을 360·1280에서 확인한다.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { parse } from "yaml";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE ?? "playwright");
const root = fileURLToPath(new URL("..", import.meta.url));
const api = parse(readFileSync(new URL("../../../api/openapi.yaml", import.meta.url), "utf8"));
const checker = readFileSync(new URL("../../../tools/corthex/page-check.js", import.meta.url), "utf8");
const portfolio = "/owner/portfolio";
const reviews = "/owner/reviews";
const add = `${portfolio}/items`;
const remove = `${add}/{portfolioItemId}`;
const example = (path, name, method = "get", status = 200) =>
  structuredClone(
    Object.values(api.paths[path][method].responses[status === 500 ? "default" : status].content)[0].examples[name]
      .value,
  );
const profile = example("/owner/me", "mvp");
const login = ["unauthenticated", 401, "permission", "다시 로그인해 주세요"];
const missing = ["shop_not_registered", 404, "permission", "가게를 먼저 등록해 주세요"];
const internal = ["internal", 500, "error", "문제가 생겼어요. 다시 시도해 주세요"];
const invalid = ["validation_failed", 422, "error", "입력한 내용을 확인해 주세요"];
const reused = ["idempotency_key_reused", 422, "error", "다시 시도해 주세요"];
const pending = ["request_in_progress", 409, "submitting", "처리하고 있어요. 잠시 뒤 다시 확인해 주세요"];
const removed = "내렸어요. 예약 링크 페이지에서 5분 안에 사라져요";
const cases = [
  [reviews, "reviews", 200, "normal", "게시 동의"],
  [reviews, "empty", 200, "empty", "아직 받은 후기가 없어요"],
  [reviews, ...login],
  [reviews, ...missing],
  [reviews, ...invalid],
  [reviews, ...internal],
  [reviews, "loading", 200, "loading", "후기를 불러오고 있어요"],
  [reviews, "as_of", 200, "stale", "새로 고침"],
  [portfolio, "portfolio", 200, "normal", "완성 사진"],
  [portfolio, "empty", 200, "empty", "포트폴리오에 올린 사진이 없어요"],
  [portfolio, ...login],
  [portfolio, ...missing],
  [portfolio, ...internal],
  [portfolio, "loading", 200, "loading", "포트폴리오를 불러오고 있어요"],
  [portfolio, "limit", 200, "normal", "최근 200장만 보여요"],
  [add, "added", 201, "done", "포트폴리오에 올렸어요"],
  [add, "unchanged", 200, "done", "이미 올린 사진이에요"],
  [add, ...login],
  [add, "photo_consent_missing", 409, "stale", "손님이 게시에 동의한 사진만 올릴 수 있어요"],
  [add, ...pending],
  [add, ...invalid],
  [add, "missing_idempotency_key", 422, "error", "입력한 내용을 확인해 주세요"],
  [add, ...reused],
  [add, ...internal],
  [remove, "removed", 200, "done", removed],
  [remove, "unchanged", 200, "done", "이미 내린 사진이에요"],
  [remove, ...login],
  [remove, "not_found", 404, "error", "찾을 수 없어요"],
  [remove, ...pending],
  [remove, ...invalid],
  [remove, ...reused],
  [remove, ...internal],
  [remove, "confirm", 200, "confirm", "포트폴리오에서 내릴까요?"],
];

const server = await createServer({ root, logLevel: "error", server: { host: "127.0.0.1" } });
await server.listen();
const base = new URL(server.resolvedUrls.local[0]).origin;
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE, args: ["--no-sandbox"] });
const testImage =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="tan"/></svg>';
const photoUrl = (index) => `${base}/api/files/v1/photo-${index}?exp=2147483647&sig=${"a".repeat(64)}`;
const fixtureId = (index) => `550e8400-e29b-41d4-a716-${String(index).padStart(12, "0")}`;
const cursor = "v1_synthetic_page";
const literal = "<strong>좋았어요</strong>\n  글씨가 정말 예쁘고 케이크가 맛있었어요!";
const privateText = "hidden-person@example.org";
const filter = process.env.PHOTO_CHECK_FILTER ? new RegExp(process.env.PHOTO_CHECK_FILTER) : null;
const screenshots = process.env.PHOTO_SCREENSHOTS;
let failed = 0;

try {
  for (const width of [360, 1280]) {
    for (const test of cases) {
      const [path, name, , state] = test;
      const apiId = api.paths[path][path === add ? "post" : path === remove ? "delete" : "get"]["x-corthex"].id;
      if (filter && !filter.test(`${apiId}/${name}/${width}`)) continue;
      const identifier = { apiId, name, state, width };
      const page = await browser.newPage({
        viewport: { width, height: 800 },
        locale: "ko-KR",
        serviceWorkers: "block",
      });
      page.setDefaultTimeout(4500);
      try {
        await verify(page, test, identifier);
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

async function verify(page, [apiPath, name, status, state, expected], identifier) {
  const isReview = apiPath === reviews;
  const isWrite = apiPath === add || apiPath === remove;
  const isRemove = apiPath === remove;
  const path = isReview ? reviews : portfolio;
  const method = isRemove ? "delete" : isWrite ? "post" : "get";
  const browserErrors = [];
  page.on("pageerror", (error) => browserErrors.push(error.message));
  page.on("console", (message) => {
    if (
      message.type() === "error" &&
      !/^(Failed to load resource|\{"event":"client_bug","code":"idempotency_key_reused")/.test(message.text())
    )
      browserErrors.push(message.text());
  });

  const gallery = example(portfolio, "portfolio");
  gallery.items[0] = { ...gallery.items[0], url: photoUrl(0), source: "completion_photo", photoId: fixtureId(9) };
  gallery.candidates.forEach((photo, index) => {
    photo.url = photoUrl(index + 1);
  });
  gallery.candidates[0].order = null;
  gallery.candidates.push({ ...gallery.candidates[1], consent: "withdrawn", photoId: fixtureId(7), order: null });
  const firstReview = example(reviews, "reviews").items[0];
  firstReview.version = 2;
  firstReview.body = literal.repeat(12);
  firstReview.customerEmail = privateText;
  firstReview.photos.forEach((photo, index) => {
    photo.url = photoUrl(index + 11);
  });
  firstReview.photos.push({
    ...firstReview.photos[0],
    photoId: fixtureId(12),
    url: photoUrl(15),
    consent: "withdrawn",
  });
  const secondReview = { ...firstReview, reviewId: fixtureId(13), body: "다음 후기예요", photos: [] };

  const button = (label) => page.getByRole("button", { name: label, exact: true });
  const visible = (text) => page.locator("main").getByText(text, { exact: true }).filter({ visible: true }).first();
  const scope = page.locator(`[data-screen="${isReview ? "SCR-045" : "SCR-044"}"]`);
  const writes = [];
  let reads = 0;
  let moreReads = 0;
  let removedItem = false;
  let refreshReview = false;
  let shopMissing = false;
  let publishedItem;
  const { promise: gate, resolve: release } = Promise.withResolvers();
  await page.route("**/*", async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== base) return route.abort();
    if (url.pathname.startsWith("/api/files/")) return route.fulfill({ contentType: "image/svg+xml", body: testImage });
    if (!url.pathname.startsWith("/api/")) return route.continue();
    if (url.pathname === "/api/owner/me") {
      return route.fulfill({
        json: shopMissing ? { ...profile, shop: null } : profile,
      });
    }
    assert.equal(request.headers()["x-expected-shop-id"], profile.shop.shopId);
    if (request.method() !== "GET") {
      const body = request.postData() ? request.postDataJSON() : null;
      writes.push({ body, path: url.pathname, key: request.headers()["idempotency-key"], sentAt: Date.now() });
      const retried = writes.length > 1 && name === "request_in_progress";
      if (retried) await gate;
      const writeStatus = retried ? (isRemove ? 200 : 201) : status;
      const writeName = retried ? (isRemove ? "removed" : "added") : name;
      const value = example(apiPath, writeName, method, writeStatus);
      if (writeStatus < 300) {
        if (isRemove) {
          value.item = gallery.items[0];
          removedItem = true;
        } else {
          const photo = gallery.candidates.find(({ photoId }) => photoId === body.photoId);
          assert.ok(photo);
          value.item = {
            ...value.item,
            source: photo.source,
            photoId: photo.photoId,
            url: photo.url,
            portfolioItemId: fixtureId(11),
          };
          publishedItem = value.item;
        }
      }
      return route.fulfill({ status: writeStatus, json: value });
    }
    if (url.pathname !== `/api${path}`) return route.abort();
    reads++;
    if (name === "loading") await gate;
    if (!isWrite && status >= 400 && (name !== "validation_failed" || url.searchParams.has("limit"))) {
      if (name === "shop_not_registered") shopMissing = true;
      return route.fulfill({ status, json: example(apiPath, name, "get", status) });
    }
    if (name === "empty") return route.fulfill({ json: example(path, "empty") });
    if (isReview) {
      if (url.searchParams.has("cursor")) {
        assert.equal(url.searchParams.get("cursor"), cursor);
        moreReads++;
        if (moreReads === 1) return route.fulfill({ status: 500, json: example(reviews, "internal", "get", 500) });
        return route.fulfill({ json: { items: [firstReview, secondReview], nextCursor: null } });
      }
      const updated = {
        ...firstReview,
        photos: firstReview.photos.map((photo) => ({ ...photo, consent: "withdrawn", inPortfolio: false })),
      };
      return route.fulfill({
        json: { items: [refreshReview ? updated : firstReview], nextCursor: cursor },
      });
    }
    if (name === "limit") {
      return route.fulfill({
        json: {
          ...gallery,
          items: Array.from({ length: 200 }, (_, i) => ({
            ...gallery.items[0],
            portfolioItemId: fixtureId(i + 20),
            photoId: fixtureId(i + 220),
          })),
        },
      });
    }
    if (name === "photo_consent_missing" && writes.length > 0) {
      await gate;
      gallery.candidates[0].consent = "withdrawn";
    }
    const items = removedItem ? [] : gallery.items;
    return route.fulfill({ json: { ...gallery, items: publishedItem ? [publishedItem, ...items] : items } });
  });

  try {
    const useQuery = isReview && name === "validation_failed";
    await page.goto(`${base}${path}${useQuery ? "?limit=101" : ""}`);
    if (apiPath === add) {
      await button("올릴 수 있는 사진").click();
      await button("올리기").first().click();
    }
    if (isRemove) {
      await button("내리기").click();
      await page.getByRole("dialog").waitFor();
      assert.equal(writes.length, 0);
      if (name !== "confirm") await page.getByRole("dialog").getByRole("button", { name: "내리기" }).click();
    }
    if (name === "shop_not_registered") {
      await page.waitForURL("**/owner/shop/new");
      await page.getByRole("status").filter({ hasText: expected }).waitFor();
    } else if (state === "permission") {
      await page.waitForURL("**/owner/login");
      await page.getByRole("status").filter({ hasText: expected }).waitFor();
    } else if (state === "loading") {
      await scope.getByText(expected, { exact: true }).waitFor({ state: "attached" });
    } else if (name === "as_of") {
      await scope.locator('[data-state="stale"]').getByRole("button", { name: expected, exact: true }).waitFor();
    } else await visible(expected).waitFor();

    if (state !== "confirm" && state !== "permission" && name !== "as_of")
      assert.equal(await scope.getAttribute("data-state"), state);

    if (name === "photo_consent_missing") {
      const publish = button("올리기");
      assert.equal(await publish.count(), 2);
      assert.ok(await publish.first().isDisabled());
      assert.ok(await publish.last().isEnabled());
    }
    if (name === "request_in_progress") {
      assert.ok(await button("올린 사진").isDisabled());
      await page.waitForFunction(() => document.querySelector('[data-state="submitting"]') !== null);
    }
    if (name === "internal")
      await page
        .locator("main")
        .getByText(/추적 ID/)
        .waitFor();
    if (name === "not_found") await button("포트폴리오 다시 불러오기").waitFor();
    await page.evaluate(() => document.fonts.ready);
    const measurements = await page.evaluate((registration) => {
      // 가게 등록 양식은 SCR-015의 검증 범위다. 여기서는 전환 메시지와 레이아웃을 검사한다.
      const targets = registration
        ? []
        : [...document.querySelectorAll("button:not([disabled]),a[href],input:not(:disabled)")].filter(
            (element) => element.getClientRects().length && !element.closest("[inert],dialog:not([open])"),
          );
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        small: targets
          .map((element) => {
            const { width, height } = element.getBoundingClientRect();
            return { name: element.getAttribute("aria-label") ?? element.textContent.trim(), width, height };
          })
          .filter(({ width, height }) => width < 44 || height < 44),
      };
    }, name === "shop_not_registered");
    const report = await page.evaluate(checker);
    assert.equal(report.counts.error, 0, JSON.stringify(report.issues.filter(({ level }) => level === "error")));
    assert.equal(report.pass, true, JSON.stringify(report.counts));
    assert.deepEqual(measurements, { overflow: 0, small: [] });
    assert.deepEqual(browserErrors, []);
    if (screenshots && ["portfolio", "reviews", "empty", "internal", "as_of", "confirm"].includes(name))
      await page.screenshot({ path: `${screenshots}/${identifier.apiId}-${name}-${identifier.width}.png` });

    if (name === "portfolio") {
      const grid = scope.locator(".owner-photo-grid");
      const columns = await grid.evaluate((el) => getComputedStyle(el).gridTemplateColumns.split(" ").length);
      assert.equal(columns, identifier.width === 360 ? 2 : 4);
      await button("올릴 수 있는 사진").click();
      for (const text of ["게시 동의 없음 · 동의 안 함", "게시 동의 없음 · 철회"]) await visible(text).waitFor();
      assert.equal(await button("올리기").count(), 2);
      assert.equal(await scope.getByRole("link", { name: /^주문 보기/ }).count(), 2);
      assert.equal(await scope.locator("a[download], a[href*='/api/files/']").count(), 0);
    }
    if (name === "confirm") {
      await page.keyboard.press("Escape");
      await page.getByRole("dialog").waitFor({ state: "hidden" });
      assert.ok(await button("내리기").evaluate((element) => document.activeElement === element));
      assert.equal(writes.length, 0);
    }
    if (isWrite && name !== "confirm") {
      assert.match(writes[0].key, /^ui-[0-9a-f]{32}$/);
      if (isRemove) {
        assert.equal(writes[0].body, null);
        assert.equal(writes[0].path, `/api${add}/${gallery.items[0].portfolioItemId}`);
      } else {
        const { source, photoId } = gallery.candidates[0];
        assert.deepEqual(writes[0].body, { source, photoId });
      }
    }
    if (name === "request_in_progress") {
      release();
      await visible(isRemove ? removed : "포트폴리오에 올렸어요").waitFor();
      assert.equal(writes.length, 2);
      assert.equal(writes[0].key, writes[1].key);
      assert.ok(writes[1].sentAt - writes[0].sentAt >= 950);
    }
    if (name === "photo_consent_missing") {
      release();
      await visible("게시 동의 없음 · 철회").last().waitFor();
      await page.waitForFunction(
        () => [...document.querySelectorAll("button")].filter((b) => b.textContent === "올리기").length === 1,
      );
      assert.ok(await button("올리기").isEnabled());
    }
    if (isWrite && ["idempotency_key_reused", "internal"].includes(name)) {
      await button("다시 시도").click();
      await visible(expected).waitFor();
      assert.equal(writes.length, 2);
      assert.equal(writes[0].key === writes[1].key, name === "internal");
    }
    if (name === "not_found") {
      const readsBeforeReload = reads;
      await button("포트폴리오 다시 불러오기").click();
      await button("내리기").waitFor();
      assert.ok(reads > readsBeforeReload);
    }
    if (isWrite && status < 300 && name !== "confirm") {
      if (isRemove) await visible("포트폴리오에 올린 사진이 없어요").waitFor();
      else await scope.locator(".owner-photo-card").getByText("올린 사진", { exact: true }).waitFor();
    }
    if (name === "as_of") {
      refreshReview = true;
      await button("새로 고침").click();
      await visible("철회").waitFor();
      assert.equal(await visible("게시 동의").count(), 0);
    }
    if (useQuery) {
      await page.getByRole("link", { name: "처음부터 보기" }).click();
      await visible("게시 동의").waitFor();
      assert.equal(new URL(page.url()).search, "");
    }
    if (name === "reviews") {
      const expandable = page.locator("button[aria-expanded=false]").filter({ hasText: "더 보기", visible: true });
      await expandable.click();
      const text = scope.locator('.owner-review-text[data-expanded="true"]').filter({ visible: true });
      assert.equal(await text.textContent(), firstReview.body);
      assert.equal(await text.locator("strong").count(), 0);
      assert.equal(await scope.getByText(privateText).count(), 0);
      for (const label of ["버전 2", "동의 안 함", "철회", "포트폴리오에 올림"]) await visible(label).waitFor();
      await button("더 보기").click();
      await button("다시 시도").click();
      await visible(secondReview.body).waitFor();
      assert.equal(await scope.locator(".owner-review-text").filter({ visible: true }).count(), 2);
    }
    console.log(
      JSON.stringify({ ...identifier, pass: true, overflow: measurements.overflow, targetsUnder44: 0, errors: 0 }),
    );
  } finally {
    release();
  }
}
