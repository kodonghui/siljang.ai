import { readJsonBody } from "./body";
import { DEMO_API_ID, DEMO_BOT_ID, DEMO_CHANNEL_ID, DEMO_SHOP_ID } from "./demo-config";
import { isKakaoPhotoUtterance } from "./kakao-photo-inbound";
import { handleSkill } from "./kakao-skill";
import { parseKakaoSkillPayload } from "./kakao-skill-auth";
import {
  active,
  changeFixtures,
  clearFixtures,
  demoSubjects,
  hasDemoAnchor,
  type Job,
  readActive,
  recordDeposit,
  runJob,
  snapshot,
} from "./operator-demo-store";
import { ApiError, fieldError } from "./problem";
import { MissingSettingError, runCommand } from "./request-key";
import { operatorDemoRoute, shopRequest, startRouteAccessLog } from "./routes";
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

export const operatorDemoRoutes = [
  operatorDemoRoute("GET", API, async (c, { operatorId }) => {
    const scope = createShopScope(DEMO_SHOP_ID, { kind: "operator", operatorId });
    const data = await c.get("db").transaction(async (tx) => {
      // 읽기 전체에 한 스냅샷을 사용해 생성·삭제 명령과 별도 잠금 없이 일관성을 유지한다.
      await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      const db = shopDb(scope, tx);
      return snapshot(db, await readActive(db, operatorId));
    });
    return c.json(data, 200, { "cache-control": "no-store" });
  }),
  ...(["seed", "clear", "message", "deposit", "job"] as const).map((action) =>
    operatorDemoRoute("POST", `${API}/${action}`, async (c, { operatorId }) => {
      const actor = { kind: "operator", id: operatorId } as const;
      const scope = createShopScope(DEMO_SHOP_ID, { kind: "operator", operatorId });
      const input = inputFor(action, await readJsonBody(c));
      const recorder = startRouteAccessLog(c, actor, DEMO_API_ID);
      const response = await runCommand(c, {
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
            if (input.kind === "clear" && !(await hasDemoAnchor(db))) throw new ApiError("not_found");
            const account =
              input.kind === "seed" && !seeded
                ? await c.get("services").fieldCrypto().seal("000000000000", {
                    purpose: "payment_accounts.account_number",
                    shopId: DEMO_SHOP_ID,
                  })
                : null;
            seeded =
              input.kind === "clear"
                ? await clearFixtures(db, operatorId, now)
                : await changeFixtures(db, operatorId, account, now, false);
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
      recorder.markCommitted();
      recorder.assertLogged(response.status);
      return response;
    }),
  ),
];
