import assert from "node:assert/strict";
import test from "node:test";
import worker from "../src/worker.mjs";
import { readFileSync } from "node:fs";

const names = ["get_shop_info", "get_quote", "check_date"];
const protocol = "2025-11-25";
const url = process.env.BMA_TEST_URL ?? "http://localhost:8787/mcp";
const snapshot = JSON.parse(readFileSync(new URL("./metadata-snapshot.json", import.meta.url)));

test("서명 키 없는 MCP 초기화·목록과 도구별 서명 요구", async () => {
  for (const bindings of [
    { BMA_LOCAL_RATE_LIMITER: "1" },
    ...(!process.env.BMA_TEST_URL ? [{ BMA_LOCAL_RATE_LIMITER: "1", BMA_HMAC_KEY: "short" }] : []),
  ]) {
    let id = 0;
    async function send(method, params = {}, extra = {}, version = protocol) {
      const req = new Request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": version, ...extra },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      });
      const response = process.env.BMA_TEST_URL ? await fetch(req) : await worker.fetch(req, bindings);
      assert.equal(response.headers.get("content-type"), "application/json");
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("mcp-session-id"), null);
      return { status: response.status, frame: await response.json() };
    }
    for (const version of [protocol, "2025-03-26", "2025-06-18"]) {
      const init = await send("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "fixture", version: "1" } }, {}, version);
      assert.equal(init.status, 200);
      assert.deepEqual(init.frame.result, { ...snapshot.initialize.result, protocolVersion: version });
      const list = await send("tools/list", {}, {}, version);
      assert.equal(list.status, 200);
      assert.deepEqual(list.frame.result, snapshot["tools/list"].result);
      assert.deepEqual(list.frame.result.tools.map(tool => tool.name), names);
    }
    assert.equal((await send("ping")).status, 200);
    const rejectedOrigin = await send("tools/list", {}, { Origin: "https://other.example" });
    assert.equal(rejectedOrigin.status, 403);
    assert.equal(rejectedOrigin.frame.error.message, "ORIGIN_FORBIDDEN");
    const unknown = await send("tools/call", { name: "unknown", arguments: {} });
    assert.equal(unknown.frame.error.message, "INVALID_TOOL_CALL");
    for (const [name, args] of [
      ["get_shop_info", {}],
      ["get_quote", { size: "1호", flavor: "초코", options: ["딸기 추가"] }],
      ["check_date", { date: "2026-12-04", time: "15:00" }],
    ]) {
      const response = await send("tools/call", { name, arguments: args });
      assert.equal(response.status, 200);
      assert.equal(Object.hasOwn(response.frame.result.structuredContent, "error"), false);
    }
  }
});
