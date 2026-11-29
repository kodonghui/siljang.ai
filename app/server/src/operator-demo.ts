import type { Context, Hono } from "hono";
import { AccessRecorder } from "./access-log";
import type { HonoEnv } from "./app";
import { readJsonBody } from "./body";
import { DEMO_API_ID, DEMO_BOT_ID, DEMO_CHANNEL_ID, DEMO_SHOP_ID } from "./demo-config";
import { isKakaoPhotoUtterance } from "./kakao-photo-inbound";
import { handleSkill } from "./kakao-skill";
import { parseKakaoSkillPayload } from "./kakao-skill-auth";
import { active, changeFixtures, demoSubjects, type Job, recordDeposit, runJob, snapshot } from "./operator-demo-store";
import { isOperatorScope } from "./operator-scope";
import { ApiError, fieldError } from "./problem";
import { MissingSettingError, runCommand } from "./request-key";
import { type OperatorResolver, shopRequest } from "./routes";
import { createShopScope, isUuid, shopDb, shopTransactionDb } from "./shop-scope";

const API = "/operator/demo";

type Action = "seed" | "clear" | "message" | "deposit" | "job";

type DemoInput =
  | { readonly kind: "seed" | "clear" }
  | { readonly kind: "message"; readonly guest: number; readonly utterance: string }
  | { readonly kind: "deposit"; readonly paymentRequestId: string; readonly amount: number }
  | { readonly kind: "job"; readonly job: Job };

function inputFor(action: Action, body: unknown): DemoInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw fieldError("/", "bad_format");
  if (action === "message") {
    const { utterance, guest } = body as Record<string, unknown>;
    if (typeof guest !== "number" || ![0, 1, 2, 3].includes(guest)) throw fieldError("/guest", "not_allowed");
    if (typeof utterance !== "string" || !utterance.trim() || utterance.includes("\0")) {
      throw fieldError("/utterance", "bad_format");
    }
    if ([...utterance].length > 500) throw fieldError("/utterance", "too_long");
    if (isKakaoPhotoUtterance(utterance)) throw fieldError("/utterance", "not_allowed");
    return { kind: action, utterance: utterance.trim(), guest } as const;
  }
  if (action === "deposit") {
    const { paymentRequestId, amount } = body as Record<string, unknown>;
    if (!isUuid(paymentRequestId)) throw fieldError("/paymentRequestId", "bad_format");
    if (typeof amount !== "number" || !Number.isInteger(amount) || amount < 1 || amount > 100000000) {
      throw fieldError("/amount", "not_allowed");
    }
    return { kind: action, paymentRequestId, amount } as const;
  }
  if (action === "job") {
    const { job } = body as Record<string, unknown>;
    if (job !== "day_before_notice" && job !== "payment_due") throw fieldError("/job", "not_allowed");
    return { kind: action, job } as const;
  }
  return { kind: action } as const;
}

async function operator(c: Context<HonoEnv>, resolve: OperatorResolver) {
  const scope = await resolve(c);
  if (!isOperatorScope(scope)) throw new ApiError("unauthenticated");
  return scope;
}

export function mountOperatorDemo(app: Hono<HonoEnv>, resolve: OperatorResolver): void {
  app.get(API, async (c) => {
    const { operatorId } = await operator(c, resolve);
    const scope = createShopScope(DEMO_SHOP_ID, { kind: "operator", operatorId });
    const data = await shopRequest(c, scope).db.transaction(async (db) => snapshot(db, await active(db, operatorId)));
    return c.json(data, 200, { "cache-control": "no-store" });
  });
  for (const action of ["seed", "clear", "message", "deposit", "job"] as const) {
    app.post(`${API}/${action}`, async (c) => {
      const { operatorId } = await operator(c, resolve);
      const actor = { kind: "operator", id: operatorId } as const;
      const scope = createShopScope(DEMO_SHOP_ID, { kind: "operator", operatorId });
      const input = inputFor(action, await readJsonBody(c));
      const recorder = AccessRecorder.start(
        { actor, api: DEMO_API_ID, url: c.req.url, headers: c.req.raw.headers },
        c.get("log"),
        c.get("traceId"),
      );
      return runCommand(c, {
        command: DEMO_API_ID,
        actor,
        pathIds: [DEMO_SHOP_ID],
        body: input,
        async execute(tx) {
          const db = shopDb(scope, tx);
          let seeded = await active(db, operatorId);
          const now = c.get("services").now();
          let result: unknown;
          let subjects: string[] = [];
          if (input.kind === "seed" || input.kind === "clear") {
            const account =
              input.kind === "seed" && !seeded
                ? await c.get("services").fieldCrypto().seal("000000000000", {
                    purpose: "payment_accounts.account_number",
                    shopId: DEMO_SHOP_ID,
                  })
                : null;
            seeded = await changeFixtures(db, operatorId, account, now, input.kind === "clear");
          } else {
            if (!seeded) throw new ApiError("not_found");
            if (input.kind === "message") {
              const secret = c.get("settings").secrets.REQUEST_HASH_KEY;
              if (secret === null) throw new MissingSettingError("REQUEST_HASH_KEY is not set");
              const customerScope = createShopScope(DEMO_SHOP_ID, { kind: "customer", channelId: DEMO_CHANNEL_ID });
              const userId = `siljang-demo-guest-${input.guest}`;
              const payload = parseKakaoSkillPayload({
                bot: { id: DEMO_BOT_ID, name: "Siljang Test" },
                userRequest: {
                  user: { id: userId, type: "botUserKey", properties: { isFriend: true } },
                  block: { id: "demo-message" },
                  utterance: input.utterance,
                },
                action: { id: "demo-message", params: {}, clientExtra: {} },
              });
              const response = await handleSkill(
                {
                  ...shopRequest(c, customerScope),
                  db: shopTransactionDb(customerScope, tx),
                  kakaoSkill: {
                    scope: customerScope,
                    status: "linked",
                    channelId: DEMO_CHANNEL_ID,
                    receivedAt: now,
                    payload,
                    requestKeySecret: secret,
                  },
                },
                "message",
                true,
              );
              const outcome = response.headers.get("Siljang-Outcome");
              if (!response.ok || outcome === "server_error") throw new ApiError("internal");
              subjects = await demoSubjects(db, userId);
              result = { outcome, card: await response.json() };
            } else if (input.kind === "deposit") {
              await recordDeposit(db, input.paymentRequestId, input.amount, now);
            } else if (input.kind === "job") {
              result = await runJob(db, input.job, now);
            }
          }
          await recorder.record(db, { action: "change", subjects });
          return { status: 200, code: "demo_action", ref: {}, body: { ...(await snapshot(db, seeded)), result } };
        },
        async render(tx) {
          const db = shopDb(scope, tx);
          const seeded = await active(db, operatorId);
          await recorder.record(db, { action: "read", subjects: [] }, { replay: true });
          return { ...(await snapshot(db, seeded)), replayed: true };
        },
      });
    });
  }
}
