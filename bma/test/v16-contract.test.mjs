import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import worker from "../src/worker.mjs";

const protocol = "2025-11-25";
const url = process.env.BMA_TEST_URL ?? "http://localhost:8787/mcp";
const snapshot = JSON.parse(readFileSync(new URL("./metadata-snapshot.json", import.meta.url)));

test("v1.6 무서명 초기화·목록·조회와 변경 도구 fail closed", { skip: !!process.env.BMA_TEST_URL && process.env.BMA_TEST_NO_KEY !== "1" }, async () => {
  for (const bindings of [
    { BMA_LOCAL_RATE_LIMITER: "1" },
    ...(!process.env.BMA_TEST_URL ? [{ BMA_LOCAL_RATE_LIMITER: "1", BMA_HMAC_KEY: "short" }] : []),
  ]) {
    let id = 0;
    async function send(method, params = {}, headers = {}, version = protocol) {
      const req = new Request(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": version, ...headers },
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
      const listed = await send("tools/list", {}, {}, version);
      assert.equal(listed.status, 200);
      assert.deepEqual(listed.frame.result, snapshot["tools/list"].result);
      const tools = listed.frame.result.tools;
      assert.equal(tools.length, 7);
      const schema = name => tools.find(tool => tool.name === name).inputSchema.properties;
      assert.deepEqual(Object.keys(schema("escalate_to_owner")), ["reason", "topic"]);
      assert.deepEqual(Object.keys(schema("get_request_status")), ["id"]);
    }
    assert.equal((await send("ping")).status, 200);
    const deniedOrigin = await send("tools/list", {}, { Origin: "https://other.example" });
    assert.equal(deniedOrigin.status, 403);
    assert.equal(deniedOrigin.frame.error.message, "ORIGIN_FORBIDDEN");
    for (const [name, args] of [
      ["get_shop_info", {}], ["get_quote", { size: "1호", flavor: "초코" }],
      ["check_date", { date: "2026-12-04", time: "15:00" }],
    ]) {
      const response = await send("tools/call", { name, arguments: args });
      assert.equal(response.status, 200);
      assert.equal(Object.hasOwn(response.frame.result.structuredContent, "error"), false);
    }
    for (const [name, args] of [
      ["hold_slot", { date: "2026-12-04", time: "15:00" }],
      ["create_order_request", { hold_id: "req_" + "0".repeat(32) }],
      ["escalate_to_owner", { reason: "edibility" }],
      ["get_request_status", { id: "req_" + "0".repeat(32) }],
    ]) {
      const response = await send("tools/call", { name, arguments: args });
      assert.equal(response.status, 503);
      assert.deepEqual(response.frame.error, { code: -32000, message: "SIGNING_UNAVAILABLE" });
    }
  }
});
