// 로컬 Node 프로세스 CPU(user + system)를 측정합니다. Cloudflare isolate 계측값은 아닙니다.
import assert from "node:assert/strict";

const cpuStart = process.cpuUsage();
const { default: worker } = await import("../src/worker.mjs");
const cpuMs = (start) => {
  const { user, system } = process.cpuUsage(start);
  return (user + system) / 1000;
};
console.log(`module import CPU: ${cpuMs(cpuStart).toFixed(3)} ms`);

const env = {
  BMA_HMAC_KEY: "BMA public deterministic test fixture only",
  BMA_RATE_LIMITER: { async limit() { return { success: true }; } },
};
const measurements = new Map();
let id = 0;
async function call(method, params, name = method) {
  const request = new Request("http://localhost:8787/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-11-25",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
  });
  const start = process.cpuUsage();
  const response = await worker.fetch(request, env);
  const body = await response.json();
  const elapsed = cpuMs(start);
  assert.equal(response.status, 200);
  assert.ok(body.result, JSON.stringify(body.error));
  const list = measurements.get(name) ?? [];
  list.push(elapsed);
  measurements.set(name, list);
  return body.result;
}

const tool = async (name, args, label = name) => {
  const result = await call("tools/call", { name, arguments: args }, label);
  assert.notEqual(result.structuredContent?.error?.code, "INTERNAL_ERROR");
  assert.ok(result.structuredContent);
  return result.structuredContent;
};
const selection = { size: "1호", flavor: "초코", options: ["딸기 추가"], lettering: "생일 축하해" };
const pickup = { date: "2026-12-04", time: "15:00" };

// 첫 요청과 이후 100회. 날짜 마감 추천과 상태 결정 비용도 별도로 포함합니다.
for (let repeat = 0; repeat <= 100; repeat += 1) {
  await call("initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "cpu-fixture", version: "1.0.0" },
  });
  await call("tools/list", {});
  await tool("get_shop_info", {});
  assert.equal((await tool("get_quote", selection)).amount, 49500);
  assert.equal((await tool("check_date", pickup)).available, true);
  assert.equal((await tool("check_date", { ...pickup, date: "2026-12-05" }, "check_date(closed)")).status, "closed");
  const hold = await tool("hold_slot", pickup);
  assert.equal(hold.status, "held");
  const order = await tool("create_order_request", {
    hold_id: hold.id, ...selection, name: "시연 손님", contact: "010-0000-1234", excluded_ingredients: [],
  });
  assert.equal(order.status, "pending_owner");
  const handoff = await tool("escalate_to_owner", { reason: "edibility", topic: "allergy" });
  assert.equal(handoff.reason, "edibility");
  assert.equal((await tool("get_request_status", { id: order.id }, "get_request_status(pending)")).status, "pending_owner");
  assert.equal((await tool("get_request_status", { id: order.id }, "get_request_status(accepted)")).status, "accepted");
}

const percentile = (sorted, p) => sorted[Math.ceil(sorted.length * p) - 1];
console.log("operation                 first     p50     p95     max (ms; first excluded from percentiles)");
for (const [name, [first, ...rest]] of measurements) {
  const sorted = rest.sort((a, b) => a - b);
  const values = [first, percentile(sorted, 0.5), percentile(sorted, 0.95), sorted.at(-1)];
  console.log(`${name.padEnd(25)} ${values.map((ms) => ms.toFixed(3).padStart(7)).join(" ")}`);
}
