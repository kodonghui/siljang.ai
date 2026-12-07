import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { isIP } from "node:net";
import { pathToFileURL } from "node:url";
import { createMemoryRateLimiter } from "./rate-limit.mjs";
import { rpcError } from "./response-boundary.mjs";
import worker from "./worker.mjs";

// Worker가 본문을 거절해도 소켓을 먼저 닫지 않아 413 등의 응답을 보낼 수 있게 합니다.
function requestBody(req) {
  const iterator = req.iterator({ destroyOnReturn: false });
  return new ReadableStream({
    async pull(controller) {
      const { done, value } = await iterator.next();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel() {
      await iterator.return();
    },
  }, { highWaterMark: 0 });
}

// 플랫폼 프록시가 오른쪽에 추가한 IP만 신뢰합니다. 유효하지 않으면 왼쪽 값 대신 소켓 주소를 씁니다.
export function rateLimitIp(forwardedFor, socketAddress) {
  const proxyHop = forwardedFor?.split(",").at(-1)?.trim();
  return proxyHop && isIP(proxyHop) ? proxyHop : socketAddress || "unknown";
}

export function createNodeServer(settings = process.env) {
  const secret = settings.BMA_HMAC_KEY || (settings.BMA_GENERATE_EPHEMERAL_KEY === "1"
    ? randomBytes(32).toString("base64url") : undefined);
  const allowedOrigins = new Set((settings.BMA_ALLOWED_ORIGIN ?? "").split(",").map((origin) => origin.trim()).filter(Boolean));
  const env = {
    BMA_HMAC_KEY: secret,
    // 컨테이너에서는 루프백 전용 대체 설정 대신 Worker와 같은 limit 인터페이스를 직접 제공합니다.
    BMA_RATE_LIMITER: createMemoryRateLimiter(),
  };

  return createServer(async (req, res) => {
    req.on("error", () => {}); // 읽던 중 연결이 끊어지는 경우에도 비밀 값이나 본문을 기록하지 않습니다.
    let request;
    try {
      // 호스트 헤더는 URL 구성에 사용하지 않습니다. 컨테이너는 모든 호스트에서 같은 경로를 제공합니다.
      const url = new URL(`http://container${req.url?.startsWith("/") ? req.url : "/"}`);
      if (req.method === "GET" && url.pathname === "/healthz") {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
        res.end("ok\n");
        return;
      }
      const headers = new Headers();
      for (let i = 0; i < req.rawHeaders.length; i += 2)
        headers.append(req.rawHeaders[i], req.rawHeaders[i + 1]);
      // 외부의 CF 헤더는 받지 않고 플랫폼 프록시가 추가한 마지막 IP를 전달합니다.
      headers.set("CF-Connecting-IP", rateLimitIp(headers.get("X-Forwarded-For"), req.socket.remoteAddress));
      // Worker는 POST 여부만 검사합니다. Fetch가 허용하지 않는 HTTP 메서드도 같은 비-POST 경로로 넘깁니다.
      const method = req.method === "POST" ? "POST" : "GET";
      request = new Request(url, {
        method, headers,
        ...(method === "POST" && { body: requestBody(req), duplex: "half" }),
      });
      const origin = headers.get("Origin");
      // 기존 Worker의 정확한 단일 Origin 검사에 허용 목록과 일치한 값만 전달합니다.
      const response = await worker.fetch(request, {
        ...env, BMA_ALLOWED_ORIGIN: allowedOrigins.has(origin) ? origin : undefined,
      });
      // Worker의 최종 경계가 만든 유한한 JSON/빈 응답을 그대로 전송합니다.
      // 바이트 읽기에 실패하면 헤더 전송 전에 고정 500 응답으로 전환할 수 있습니다.
      const bytes = req.method === "HEAD" ? undefined : Buffer.from(await response.arrayBuffer());
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(bytes);
    } catch {
      if (res.headersSent || res.destroyed) res.destroy();
      else {
        const response = rpcError("INTERNAL_ERROR");
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
      }
    } finally {
      // Worker가 헤더만 보고 거절한 경우에도 본문을 메모리에 모으지 않고 버립니다.
      if (request?.body && !request.body.locked) await request.body.cancel().catch(() => {});
      req.resume();
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.BMA_PORT || "8000");
  const server = createNodeServer();
  server.listen(port, "0.0.0.0");

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    // 새 연결을 막고 진행 중인 요청은 마치되 오래 열린 연결은 제한 시간 뒤 정리합니다.
    const deadline = setTimeout(() => server.closeAllConnections(), 10_000);
    deadline.unref();
    server.close(() => clearTimeout(deadline));
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
