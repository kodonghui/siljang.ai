import { readJsonBody } from "./body";
import { sqlStateOf } from "./db";
import { DEMO_API_ID, DEMO_BOT_ID, DEMO_CHANNEL_ID, DEMO_MESSAGE_API_ID, DEMO_SHOP_ID } from "./demo-config";
import { isKakaoPhotoUtterance } from "./kakao-photo-inbound";
import { handleSkill } from "./kakao-skill";
import { parseKakaoSkillPayload } from "./kakao-skill-auth";
import { demoAiPending, emptyDemoAiResult, processDemoAi, readDemoAiResult, reserveDemoAi } from "./operator-demo-ai";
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
import { MissingSettingError, readRequestKey, runCommand } from "./request-key";
import { operatorDemoRoute, shopRequest, startRouteAccessLog } from "./routes";
import type { Services } from "./services";
import { createShopScope, isUuid, type ShopDb, shopDb, shopRequestDb, shopTransactionDb } from "./shop-scope";

const API = "/operator/demo";

type Action = "seed" | "clear" | "message" | "deposit" | "job" | "new-consultation";

function aiAvailable(services: Services): boolean {
  return services.aiConfigured && services.privacyPolicy !== null && services.publicAppOrigin !== null;
}

type DemoInput =
  | { readonly kind: "seed" | "clear" }
  | { readonly kind: "new-consultation"; readonly guest: number }
  | { readonly kind: "message"; readonly guest: number; readonly utterance: string; readonly realAi?: true }
  | { readonly kind: "deposit"; readonly paymentRequestId: string; readonly amount: number }
  | { readonly kind: "job"; readonly job: Job };

function inputFor(action: Action, body: unknown): DemoInput {
  if (!body || typeof body !== "object" || Array.isArray(body)) throw fieldError("/", "bad_format");
  if (action === "new-consultation") {
    const { guest } = body as Record<string, unknown>;
    if (typeof guest !== "number" || ![0, 1, 2, 3].includes(guest)) throw fieldError("/guest", "not_allowed");
    if (Object.keys(body).some((key) => key !== "guest")) throw fieldError("/", "not_allowed");
    return { kind: action, guest };
  }
  if (action === "message") {
    const { utterance, guest, realAi } = body as Record<string, unknown>;
    if (typeof guest !== "number" || ![0, 1, 2, 3].includes(guest)) throw fieldError("/guest", "not_allowed");
    if (typeof utterance !== "string" || !utterance.trim() || utterance.includes("\0")) {
      throw fieldError("/utterance", "bad_format");
    }
    if ([...utterance].length > 500) throw fieldError("/utterance", "too_long");
    if (isKakaoPhotoUtterance(utterance)) throw fieldError("/utterance", "not_allowed");
    if (realAi !== undefined && typeof realAi !== "boolean") throw fieldError("/realAi", "bad_format");
    if (Object.keys(body).some((key) => !["guest", "utterance", "realAi"].includes(key)))
      throw fieldError("/", "not_allowed");
    return { kind: action, utterance: utterance.trim(), guest, ...(realAi === true ? { realAi } : {}) } as const;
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
      const seeded = await readActive(db, operatorId);
      return { ...(await snapshot(db, seeded)), realAiAvailable: seeded && aiAvailable(c.get("services")) };
    });
    return c.json(data, 200, { "cache-control": "no-store" });
  }),
  ...(["seed", "clear", "message", "deposit", "job", "new-consultation"] as const).map((action) =>
    operatorDemoRoute("POST", `${API}/${action}`, async (c, { operatorId }) => {
      const actor = { kind: "operator", id: operatorId } as const;
      const scope = createShopScope(DEMO_SHOP_ID, { kind: "operator", operatorId });
      const input = inputFor(action, await readJsonBody(c));
      const services = c.get("services");
      const realAi = input.kind === "message" && input.realAi === true;
      const canUseAi = aiAvailable(services);
      if (realAi && !canUseAi) throw new ApiError("not_found");
      // 기존 시뮬레이션의 요청 키 지문을 유지합니다.
      const apiId = realAi ? DEMO_MESSAGE_API_ID : DEMO_API_ID;
      const recorder = startRouteAccessLog(c, actor, apiId);
      let pending: { messageId: string; deadline: number } | undefined;
      const view = async (db: ShopDb, seeded: boolean) => ({
        ...(await snapshot(db, seeded)),
        realAiAvailable: seeded && canUseAi,
      });
      const response = await runCommand(c, {
        command: apiId,
        actor,
        pathIds: [DEMO_SHOP_ID],
        body: input,
        async execute(tx) {
          const db = shopDb(scope, tx);
          let seeded = await active(db, operatorId);
          const now = services.now();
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
            if (input.kind === "new-consultation") {
              if (await demoAiPending(db)) throw new ApiError("invalid_state");
              const customers = await demoSubjects(db, `siljang-demo-guest-${input.guest}`);
              if (customers.length !== 1) throw new ApiError("not_found");
              try {
                await db.run("SELECT public.operator_demo_new_consultation($2,$1,$3)", [operatorId, input.guest]);
              } catch (error) {
                if (sqlStateOf(error) === "55000") throw new ApiError("invalid_state");
                throw error;
              }
              subjects = customers;
            } else if (input.kind === "message") {
              const secret = c.get("settings").secrets.REQUEST_HASH_KEY;
              if (secret === null) throw new MissingSettingError("REQUEST_HASH_KEY is not set");
              const customerScope = createShopScope(DEMO_SHOP_ID, { kind: "customer", channelId: DEMO_CHANNEL_ID });
              const userId = `siljang-demo-guest-${input.guest}`;
              const payload = parseKakaoSkillPayload({
                bot: { id: DEMO_BOT_ID, name: "Siljang Test" },
                userRequest: {
                  user: { id: userId, type: "botUserKey", properties: { isFriend: true } },
                  block: { id: `demo-message-${operatorId}-${readRequestKey(c.req.raw.headers)}` },
                  utterance: input.utterance,
                },
                action: { id: "demo-message", params: {}, clientExtra: {} },
              });
              const customerDb = shopTransactionDb(customerScope, tx);
              const kakaoSkill = {
                scope: customerScope,
                status: "linked",
                channelId: DEMO_CHANNEL_ID,
                receivedAt: now,
                payload,
                requestKeySecret: secret,
              } as const;
              const demoRequest = { ...shopRequest(c, customerScope), db: customerDb, kakaoSkill };
              if (input.realAi) {
                if (await demoAiPending(db)) throw new ApiError("invalid_state");
                const reservation = await reserveDemoAi(demoRequest);
                subjects = await demoSubjects(db, userId);
                await recorder.record(db, { action: "change", subjects });
                if (reservation.status === "pending") pending = reservation;
                const messageId = "messageId" in reservation ? reservation.messageId : undefined;
                const ai =
                  messageId === undefined || reservation.status === "pending"
                    ? emptyDemoAiResult(reservation.status)
                    : await readDemoAiResult(db, messageId);
                return {
                  status: 200,
                  code: reservation.status,
                  ref: messageId === undefined ? {} : { messageId },
                  body: { ...(await view(db, seeded)), result: { ai } },
                };
              }
              const simulated = await handleSkill(demoRequest, "message", true);
              const outcome = simulated.headers.get("Siljang-Outcome");
              if (!simulated.ok || outcome === "server_error") throw new ApiError("internal");
              subjects = await demoSubjects(db, userId);
              result = { outcome, card: await simulated.json() };
            } else if (input.kind === "deposit") {
              await recordDeposit(db, input.paymentRequestId, input.amount, now);
            } else if (input.kind === "job") {
              result = await runJob(db, input.job, now);
            }
          }
          await recorder.record(db, { action: "change", subjects });
          return { status: 200, code: "demo_action", ref: {}, body: { ...(await view(db, seeded)), result } };
        },
        async render(tx, stored) {
          const db = shopDb(scope, tx);
          const seeded = await active(db, operatorId);
          const subjects =
            ((realAi && input.kind === "message") || input.kind === "new-consultation") && seeded
              ? await demoSubjects(db, `siljang-demo-guest-${input.guest}`)
              : [];
          await recorder.record(db, { action: "read", subjects }, { replay: true });
          const state = { ...(await view(db, seeded)), replayed: true };
          if (!realAi) return state;
          const messageId = stored.ref.messageId;
          const ai =
            seeded && isUuid(messageId)
              ? await readDemoAiResult(db, messageId)
              : emptyDemoAiResult(stored.code === "cost_limit" ? "cost_limit" : "not_received");
          return { ...state, result: { ai } };
        },
      });
      recorder.markCommitted();
      recorder.assertLogged(response.status);
      if (pending !== undefined && input.kind === "message") {
        const { messageId, deadline } = pending;
        const connection = c.get("db");
        const customerScope = createShopScope(DEMO_SHOP_ID, { kind: "customer", channelId: DEMO_CHANNEL_ID });
        await processDemoAi(shopRequestDb(customerScope, connection), messageId, deadline, input.utterance, services);
        const result = await connection.transaction(async (tx) => {
          const db = shopDb(scope, tx);
          const seeded = await readActive(db, operatorId);
          const ai = seeded ? await readDemoAiResult(db, messageId) : emptyDemoAiResult("no_reply");
          return { ...(await view(db, seeded)), result: { ai } };
        });
        return c.json(result, 200, { "cache-control": "no-store" });
      }
      return response;
    }),
  ),
];
