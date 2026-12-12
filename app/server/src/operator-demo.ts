import { readJsonBody } from "./body";
import { sqlStateOf } from "./db";
import {
  DEMO_ANSWER_API_ID,
  DEMO_API_ID,
  DEMO_BOT_ID,
  DEMO_CARD_API_ID,
  DEMO_CHANNEL_ID,
  DEMO_HANDOFF_API_ID,
  DEMO_MESSAGE_API_ID,
  DEMO_OWNER_ID,
  DEMO_SHOP_ID,
  demoPaidAiEnabled,
} from "./demo-config";
import { type KakaoMessageOutput, type KakaoQuickReply, kakaoMessageOutputs } from "./kakao-message-content";
import { isKakaoPhotoUtterance } from "./kakao-photo-inbound";
import { handleSkill } from "./kakao-skill";
import { parseKakaoSkillPayload } from "./kakao-skill-auth";
import { myOrderIntent } from "./my-orders";
import { demoAiPending, emptyDemoAiResult, processDemoAi, readDemoAiResult, reserveDemoAi } from "./operator-demo-ai";
import {
  type DemoAnswerInput,
  type DemoCardInput,
  demoAnswer,
  demoAnswerInput,
  demoCardInput,
  demoCardPayload,
  demoGuest,
  demoGuestState,
  demoHandoffDetail,
  demoHandoffs,
  demoOutbound,
  demoPresentation,
  demoShowAmountConfirmation,
  demoShowPaymentClaim,
  guestKey,
  setDemoFriend,
  withDemoLimitFixture,
} from "./operator-demo-consultation";
import {
  active,
  changeFixtures,
  clearFixtures,
  demoDepositSubjects,
  demoSubjects,
  hasDemoAnchor,
  isDemoJob,
  type Job,
  readActive,
  reconcileDemoDeposit,
  recordDeposit,
  runJob,
  snapshot,
} from "./operator-demo-store";
import { ApiError, fieldError } from "./problem";
import { DEMO_QA_RATE } from "./rate-limit";
import { MissingSettingError, readRequestKey, runCommand } from "./request-key";
import { operatorDemoRoute, shopRequest, startRouteAccessLog } from "./routes";
import type { Services } from "./services";
import { createShopScope, isUuid, type ShopDb, shopDb, shopRequestDb, shopTransactionDb } from "./shop-scope";

const API = "/operator/demo";

async function limitDemoQa(services: Services, operatorId: string) {
  if (!(await services.limiter(DEMO_QA_RATE).limit(`operator-demo-qa:${operatorId}`)))
    throw new ApiError("rate_limited", { retryAfterSeconds: DEMO_QA_RATE.periodSeconds });
}

const ACTIONS = [
  "seed",
  "clear",
  "message",
  "deposit",
  "reconcile",
  "job",
  "new-consultation",
  "card-action",
  "owner-answer",
] as const;
type Action = (typeof ACTIONS)[number];

function aiAvailable(services: Services, env: Readonly<Record<string, unknown>>): boolean {
  return (
    demoPaidAiEnabled(env) &&
    services.aiConfigured &&
    services.privacyPolicy !== null &&
    services.publicAppOrigin !== null
  );
}

function requireDemoShop(id: unknown) {
  if (id !== undefined && id !== DEMO_SHOP_ID) throw new ApiError("not_found");
}

type DemoInput =
  | { readonly kind: "seed" | "clear" }
  | { readonly kind: "new-consultation"; readonly guest: number; readonly isFriend?: boolean }
  | {
      readonly kind: "message";
      readonly guest: number;
      readonly utterance: string;
      readonly realAi?: true;
      readonly isFriend?: boolean;
      readonly allergyConsentRequired?: boolean;
      readonly privacyAudit?: true;
    }
  | { readonly kind: "deposit"; readonly paymentRequestId: string; readonly amount: number }
  | { readonly kind: "reconcile"; readonly depositId: string }
  | { readonly kind: "job"; readonly job: Job }
  | DemoCardInput
  | DemoAnswerInput;

function inputFor(action: Action, raw: unknown): DemoInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw fieldError("/", "bad_format");
  const { shopId, ...body } = raw as Record<string, unknown>;
  if (shopId !== undefined && !isUuid(shopId)) throw fieldError("/shopId", "bad_format");
  requireDemoShop(shopId);
  if (action === "card-action") return demoCardInput(body);
  if (action === "owner-answer") return demoAnswerInput(body);
  if (action === "new-consultation") {
    const { guest, isFriend } = body;
    if (typeof guest !== "number" || ![0, 1, 2, 3].includes(guest)) throw fieldError("/guest", "not_allowed");
    if (isFriend !== undefined && typeof isFriend !== "boolean") throw fieldError("/isFriend", "bad_format");
    if (Object.keys(body).some((key) => key !== "guest" && key !== "isFriend")) throw fieldError("/", "not_allowed");
    return { kind: action, guest, ...(isFriend === undefined ? {} : { isFriend }) };
  }
  if (action === "message") {
    const { utterance, guest, realAi, isFriend, allergyConsentRequired, privacyAudit } = body;
    if (typeof guest !== "number" || ![0, 1, 2, 3].includes(guest)) throw fieldError("/guest", "not_allowed");
    if (typeof utterance !== "string" || !utterance.trim() || utterance.includes("\0")) {
      throw fieldError("/utterance", "bad_format");
    }
    if ([...utterance].length > 500) throw fieldError("/utterance", "too_long");
    if (isKakaoPhotoUtterance(utterance)) throw fieldError("/utterance", "not_allowed");
    if (realAi !== undefined && typeof realAi !== "boolean") throw fieldError("/realAi", "bad_format");
    if (isFriend !== undefined && typeof isFriend !== "boolean") throw fieldError("/isFriend", "bad_format");
    if (allergyConsentRequired !== undefined && typeof allergyConsentRequired !== "boolean")
      throw fieldError("/allergyConsentRequired", "bad_format");
    if (privacyAudit !== undefined && (privacyAudit !== true || realAi !== true))
      throw fieldError("/privacyAudit", "not_allowed");
    if (
      Object.keys(body).some(
        (key) => !["guest", "utterance", "realAi", "isFriend", "allergyConsentRequired", "privacyAudit"].includes(key),
      )
    )
      throw fieldError("/", "not_allowed");
    return {
      kind: action,
      utterance: utterance.trim(),
      guest,
      ...(realAi === true ? { realAi } : {}),
      ...(isFriend === undefined ? {} : { isFriend }),
      ...(allergyConsentRequired === undefined ? {} : { allergyConsentRequired }),
      ...(privacyAudit === true ? { privacyAudit } : {}),
    } as const;
  }
  if (action === "deposit") {
    const { paymentRequestId, amount } = body;
    if (Object.keys(body).some((key) => key !== "paymentRequestId" && key !== "amount"))
      throw fieldError("/", "not_allowed");
    if (!isUuid(paymentRequestId)) throw fieldError("/paymentRequestId", "bad_format");
    if (typeof amount !== "number" || !Number.isInteger(amount) || amount < 1 || amount > 100000000) {
      throw fieldError("/amount", "not_allowed");
    }
    return { kind: action, paymentRequestId, amount } as const;
  }
  if (action === "reconcile") {
    const { depositId } = body;
    if (Object.keys(body).some((key) => key !== "depositId")) throw fieldError("/", "not_allowed");
    if (!isUuid(depositId)) throw fieldError("/depositId", "bad_format");
    return { kind: action, depositId };
  }
  if (action === "job") {
    const { job } = body;
    if (Object.keys(body).some((key) => key !== "job")) throw fieldError("/", "not_allowed");
    if (!isDemoJob(job)) throw fieldError("/job", "not_allowed");
    return { kind: action, job } as const;
  }
  if (Object.keys(body).length !== 0) throw fieldError("/", "not_allowed");
  return { kind: action } as const;
}

export const operatorDemoRoutes = [
  operatorDemoRoute("GET", API, async (c, { operatorId }) => {
    requireDemoShop(c.req.query("shopId"));
    const scope = createShopScope(DEMO_SHOP_ID, { kind: "operator", operatorId });
    const data = await c.get("db").transaction(async (tx) => {
      // 읽기 전체에 한 스냅샷을 사용해 생성·삭제 명령과 별도 잠금 없이 일관성을 유지한다.
      await tx.query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY");
      const db = shopDb(scope, tx);
      const seeded = await readActive(db, operatorId);
      return {
        ...(await snapshot(db, seeded)),
        realAiAvailable: seeded && aiAvailable(c.get("services"), c.env ?? {}),
      };
    });
    return c.json(data, 200, { "cache-control": "no-store" });
  }),
  operatorDemoRoute("GET", `${API}/handoffs`, async (c, { operatorId }) => {
    requireDemoShop(c.req.query("shopId"));
    await limitDemoQa(c.get("services"), operatorId);
    const raw = c.req.query("guest");
    if (raw === undefined || !/^[0-3]$/.test(raw)) throw fieldError("/guest", "bad_format");
    const scope = createShopScope(DEMO_SHOP_ID, { kind: "operator", operatorId });
    const recorder = startRouteAccessLog(c, { kind: "operator", id: operatorId }, DEMO_HANDOFF_API_ID);
    const data = await c.get("db").transaction(async (tx) => {
      const db = shopDb(scope, tx);
      if (!(await active(db, operatorId))) throw new ApiError("not_found");
      const result = await demoHandoffs(db, { scope, req: c.req, services: c.get("services") }, Number(raw));
      await recorder.record(db, { action: "read", subjects: result.subjects });
      return result.body;
    });
    recorder.markCommitted();
    recorder.assertLogged(200);
    return c.json(data, 200, { "cache-control": "no-store" });
  }),
  ...ACTIONS.map(
    // 생성과 수신·대조·작업에서 같은 운영자 인증과 요청 키를 사용한다.
    (action) =>
      operatorDemoRoute("POST", `${API}/${action}`, async (c, { operatorId }) => {
        const actor = { kind: "operator", id: operatorId } as const;
        const scope = createShopScope(DEMO_SHOP_ID, { kind: "operator", operatorId });
        if (action === "card-action" || action === "owner-answer") await limitDemoQa(c.get("services"), operatorId);
        const input = inputFor(action, await readJsonBody(c));
        const services =
          (input.kind === "message" || input.kind === "card-action") && input.allergyConsentRequired !== undefined
            ? { ...c.get("services"), allergyConsentRequired: input.allergyConsentRequired }
            : c.get("services");
        const message = input.kind === "message" || (input.kind === "card-action" && input.action === "quote_accept");
        const requestedAi =
          (input.kind === "message" && input.realAi === true) ||
          (input.kind === "card-action" && input.action === "quote_accept");
        const utterance = input.kind === "message" ? input.utterance : "이 금액으로 주문할게요.";
        // 서버에서 직접 답하는 내 주문은 realAi를 요청했더라도 모델에 보내지 않는다.
        const realAi = requestedAi && !(input.kind === "message" && myOrderIntent(utterance) !== null);
        const canUseAi = aiAvailable(services, c.env ?? {});
        if (realAi && !canUseAi) throw new ApiError("not_found");
        // 기존 시뮬레이션의 요청 키 지문을 유지합니다.
        const apiId =
          input.kind === "card-action"
            ? DEMO_CARD_API_ID
            : input.kind === "owner-answer"
              ? DEMO_ANSWER_API_ID
              : requestedAi
                ? DEMO_MESSAGE_API_ID
                : DEMO_API_ID;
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
            let observation: Record<string, unknown> = {};
            let resultCode = "demo_action";
            let resultRef: Record<string, string | number | null> = {};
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
                await setDemoFriend(db, input.guest, input.isFriend ?? true);
                subjects = customers;
                observation = { guestState: await demoGuestState(db, input.guest) };
              } else if (
                input.kind === "card-action" &&
                (input.action === "payment_claim_show" || input.action === "amount_confirm_show")
              ) {
                if (await demoAiPending(db)) throw new ApiError("invalid_state");
                const shown = await (input.action === "amount_confirm_show"
                  ? demoShowAmountConfirmation(db, input, now)
                  : demoShowPaymentClaim(db, input, now));
                subjects = await demoSubjects(db, guestKey(input.guest));
                result = { outcome: shown.outcome };
                resultCode = shown.outcome;
                resultRef = { guest: input.guest };
                observation = { guestState: await demoGuestState(db, input.guest), outbound: shown.outbound };
              } else if (message || input.kind === "card-action") {
                if (await demoAiPending(db)) throw new ApiError("invalid_state");
                const secret = c.get("settings").secrets.REQUEST_HASH_KEY;
                if (secret === null) throw new MissingSettingError("REQUEST_HASH_KEY is not set");
                const customerScope = createShopScope(DEMO_SHOP_ID, { kind: "customer", channelId: DEMO_CHANNEL_ID });
                const userId = guestKey(input.guest);
                const guest = await demoGuest(db, input.guest);
                const card =
                  input.kind === "card-action" && input.action !== "quote_accept"
                    ? await demoCardPayload(db, input)
                    : undefined;
                const payload = parseKakaoSkillPayload({
                  bot: { id: DEMO_BOT_ID, name: "Siljang Test" },
                  userRequest: {
                    user: {
                      id: userId,
                      type: "botUserKey",
                      properties: {
                        isFriend:
                          input.kind === "message" ? (input.isFriend ?? guest.channel_friend) : guest.channel_friend,
                      },
                    },
                    block: { id: card?.blockId ?? `demo-message-${operatorId}-${readRequestKey(c.req.raw.headers)}` },
                    utterance: card ? "" : utterance,
                  },
                  action: {
                    id: card ? "demo-card" : "demo-message",
                    params: card?.params ?? {},
                    clientExtra: card ? { cardKey: card.cardKey, choice: card.choice } : {},
                  },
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
                const demoRequest = { ...shopRequest(c, customerScope), services, db: customerDb, kakaoSkill };
                if (realAi) {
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
                    body: {
                      ...(await view(db, seeded)),
                      result: { ai },
                      guestState: await demoGuestState(db, input.guest),
                    },
                  };
                }
                const run = () => handleSkill(demoRequest, card ? "card" : "message", true);
                const simulated =
                  input.kind === "card-action" && input.limitFixture && card
                    ? await withDemoLimitFixture(db, card.customerId, run)
                    : await run();
                const outcome = simulated.headers.get("Siljang-Outcome");
                if (!simulated.ok || outcome === "server_error") throw new ApiError("internal");
                subjects = await demoSubjects(db, userId);
                const response = (await simulated.json()) as {
                  template?: { outputs?: KakaoMessageOutput[]; quickReplies?: KakaoQuickReply[] };
                };
                const orderChoices =
                  input.kind === "message" && myOrderIntent(utterance) !== null
                    ? response.template?.quickReplies?.filter(
                        (reply) =>
                          reply.action === "message" &&
                          /^[0-9A-Z]{6,12}(?: \d{2}\/\d{2})?$/.test(reply.label) &&
                          /^(?:주문번호 )?[0-9A-Z]{6,12} 내 주문$/.test(reply.messageText),
                      )
                    : undefined;
                const presentation = await demoPresentation(db, response.template?.outputs ?? []);
                observation = {
                  guestState: await demoGuestState(db, input.guest),
                  outbound: presentation.outbound,
                };
                // 기존 시뮬레이션 응답은 호환성을 유지한다. 전용 카드의 민감한 본문은 마스킹 관찰만 반환한다.
                result = card
                  ? { outcome }
                  : {
                      outcome,
                      card:
                        response.template?.outputs === undefined
                          ? response
                          : {
                              version: "2.0",
                              template: {
                                outputs: presentation.outputs,
                                ...(orderChoices?.length ? { quickReplies: orderChoices } : {}),
                              },
                            },
                    };
                if (card) {
                  resultCode = outcome ?? "demo_action";
                  resultRef = { guest: input.guest };
                }
              } else if (input.kind === "owner-answer") {
                if (await demoAiPending(db)) throw new ApiError("invalid_state");
                const answered = await demoAnswer(db, { scope, req: c.req, services }, input);
                subjects = [...answered.subjects];
                result = { handoff: answered.handoff, delivery: answered.delivery, simulated: true };
                observation = { outbound: answered.outbound };
                resultCode = "done";
                resultRef = { handoffId: answered.handoffId, delivery: answered.delivery };
              } else if (input.kind === "deposit") {
                await recordDeposit(db, input.paymentRequestId, input.amount, now);
              } else if (input.kind === "reconcile") {
                const ownerDb = shopDb(createShopScope(DEMO_SHOP_ID, { kind: "owner", ownerId: DEMO_OWNER_ID }), tx);
                const reconciled = await reconcileDemoDeposit(ownerDb, input.depositId, now);
                result = { reconciliation: reconciled.reconciliation };
                subjects = [reconciled.customerId];
              } else if (input.kind === "job") {
                result = await runJob(db, input.job, now);
              }
            }
            await recorder.record(db, { action: "change", subjects });
            return {
              status: 200,
              code: resultCode,
              ref: resultRef,
              body: { ...(await view(db, seeded)), result, ...observation },
            };
          },
          async render(tx, stored) {
            const db = shopDb(scope, tx);
            const seeded = await active(db, operatorId);
            let subjects =
              "guest" in input && seeded ? await demoSubjects(db, `siljang-demo-guest-${input.guest}`) : [];
            if (seeded && input.kind === "reconcile") subjects = await demoDepositSubjects(db, input.depositId);
            const answered =
              seeded && input.kind === "owner-answer" && isUuid(stored.ref.handoffId)
                ? await demoHandoffDetail(db, { scope, req: c.req, services }, stored.ref.handoffId)
                : null;
            if (answered) subjects = [...answered.subjects];
            await recorder.record(db, { action: "read", subjects }, { replay: true });
            const state = { ...(await view(db, seeded)), replayed: true };
            if (!realAi)
              return answered
                ? {
                    ...state,
                    result: { handoff: answered.body, delivery: stored.ref.delivery, simulated: true },
                    outbound: [],
                  }
                : seeded && input.kind === "card-action"
                  ? {
                      ...state,
                      result: { outcome: stored.code },
                      guestState: await demoGuestState(db, input.guest),
                      outbound: [],
                    }
                  : state;
            const messageId = stored.ref.messageId;
            const ai =
              seeded && isUuid(messageId)
                ? await readDemoAiResult(db, messageId)
                : emptyDemoAiResult(stored.code === "cost_limit" ? "cost_limit" : "not_received");
            return {
              ...state,
              result: { ai },
              ...(seeded && "guest" in input ? { guestState: await demoGuestState(db, input.guest) } : {}),
            };
          },
        });
        recorder.markCommitted();
        recorder.assertLogged(response.status);
        if (pending !== undefined && "guest" in input) {
          const { messageId, deadline } = pending;
          const connection = c.get("db");
          const customerScope = createShopScope(DEMO_SHOP_ID, { kind: "customer", channelId: DEMO_CHANNEL_ID });
          const presentation = await processDemoAi(
            shopRequestDb(customerScope, connection),
            messageId,
            deadline,
            utterance,
            services,
            input.kind === "message" && input.privacyAudit === true,
          );
          const result = await connection.transaction(async (tx) => {
            const db = shopDb(scope, tx);
            const seeded = await readActive(db, operatorId);
            const ai = seeded ? await readDemoAiResult(db, messageId) : emptyDemoAiResult("no_reply");
            return {
              ...(await view(db, seeded)),
              result: { ai },
              ...(seeded ? { guestState: await demoGuestState(db, input.guest) } : {}),
              ...presentation,
              outbound: presentation?.outbound.length
                ? presentation.outbound
                : ai.reply
                  ? await demoOutbound(db, kakaoMessageOutputs([ai.reply]))
                  : [],
            };
          });
          return c.json(result, 200, { "cache-control": "no-store" });
        }
        return response;
      }),
  ),
];
