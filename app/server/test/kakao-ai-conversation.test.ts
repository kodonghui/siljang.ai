import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { EVAL_CASES } from "../eval/cases";
import { sealAccountNumber } from "../src/account-number";
import { recordAiCall } from "../src/ai-calls";
import * as conversation from "../src/ai-conversation";
import { type AiModel, createAiModel } from "../src/ai-model";
import type { AiTurnOutput } from "../src/ai-turn-output";
import { createApp } from "../src/app";
import { readConfirmCardDelivery } from "../src/confirm-card-store";
import { createPaymentRequestNotice } from "../src/customer-notice-store";
import { FieldCryptoError, fieldCrypto } from "../src/field-crypto";
import { createHandoffTask } from "../src/handoff-task";
import { consumeKakaoCallback } from "../src/kakao-callback-queue";
import type { KakaoCallbackJob, KakaoCallbackQueue } from "../src/kakao-callback-store";
import * as consultationDraft from "../src/kakao-consultation-draft";
import { deferredKakaoBatch, validateDeferredKakaoCallback } from "../src/kakao-deferred";
import { kakaoMessageOutputs } from "../src/kakao-message-content";
import { deriveKakaoSkillKey } from "../src/kakao-skill-auth";
import { openMaskedValue } from "../src/masked-values";
import type { ServiceOverrides } from "../src/services";
import { readSettings, Secret } from "../src/settings";
import { createShopScope, shopRequestDb } from "../src/shop-scope";
import { anthropicStream, recordingFetch, sseResponse } from "./support/ai-mock";
import { describeDb, newUuid, TEST_HASH_KEY, testEnv } from "./support/db";
import { newFieldKey } from "./support/field-keys";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, issueTestBookingLink, linkTestChannel, type ShopFixture } from "./support/shops";

const NOW = new Date("2026-11-23T10:00:00+09:00");
describeDb("AI에 보내는 최근 대화와 출력 마스킹(TASK-066)", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, key: string;
  let now = NOW;
  const env = testEnv({ FIELD_KEY_CURRENT: "1", FIELD_KEY_V1: newFieldKey() });
  const jobs: KakaoCallbackJob[] = [];
  const enqueue = vi.fn<KakaoCallbackQueue["send"]>(async (job) => {
    jobs.push(job);
  });
  beforeAll(async () => {
    isolated = await isolatedTestDb();
  }, 30000);
  beforeEach(async () => {
    now = NOW;
    jobs.length = 0;
    enqueue.mockClear();
    shop = await createShop(isolated.db, "합성 수신 가게");
    await issueTestBookingLink(isolated.db, shop);
    await linkTestChannel(isolated.db, shop.channelId);
    key = await deriveKakaoSkillKey(new Secret(TEST_HASH_KEY), shop.channelId, 1);
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("합성 수신 시험에서 실제 외부 호출 금지"));
  });
  afterEach(() => {
    expect(fetch).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    await isolated?.close();
  });

  async function send(
    user: string,
    utterance: string,
    friend?: boolean,
    target = shop,
    suppliedKey = key,
    options: {
      readonly blockId?: string;
      readonly params?: Record<string, unknown>;
      readonly userParams?: Record<string, unknown>;
      readonly detailParams?: Record<string, unknown>;
    } = {},
  ) {
    return createApp({
      connect: () => isolated.connect(),
      services: { now: () => now, kakaoCallbackQueue: { send: enqueue } },
      logSink: () => {},
    }).request(
      "/api/kakao/skills/message",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Siljang-Skill-Key": suppliedKey },
        body: JSON.stringify({
          bot: { id: target.botId },
          userRequest: {
            utterance,
            callbackUrl: "https://bot-api.kakao.com/v1/callback/synthetic_input",
            block: { id: options.blockId ?? "input" },
            params: options.userParams,
            user: {
              id: user,
              type: "botUserKey",
              ...(friend === undefined ? {} : { properties: { isFriend: friend } }),
            },
          },
          action: { id: "input", params: options.params ?? {}, detailParams: options.detailParams },
        }),
      },
      env,
    );
  }
  function model() {
    const call = vi.fn<AiModel["call"]>(async (input) => {
      const aiCallId = await recordAiCall(input.db, {
        consultationId: input.consultationId,
        traceId: input.traceId,
        attempt: input.attempt,
        provider: "anthropic",
        model: "claude-haiku-5-5",
        promptVersion: input.promptVersion,
        reasoning: {},
        sentAt: now,
        firstTokenMs: 0,
        totalMs: 1,
        tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        cost: { usd: "0.00", krw: "0.00", basis: "synthetic" },
        result: "success",
        stopReason: null,
        errorKind: null,
        fallbackReason: null,
      });
      return { ok: true, aiCallId, output: { reply: "합성 질문을 확인했어요." } };
    });
    return { provider: "anthropic" as const, model: "claude-haiku-5-5", call };
  }
  async function consume(
    job: KakaoCallbackJob,
    aiModel: ReturnType<typeof model>,
    overrides: ServiceOverrides = {},
    logSink: (line: string) => void = () => {},
  ) {
    // 첫 고지 자체는 TASK-064가 맡는다. 이 시험은 고지를 마친 상담의 입력 경계만 확인한다.
    await isolated.db.query(
      `UPDATE consultations SET ai_disclosed_at = $3, ai_disclosed_policy_version = 1
      WHERE shop_id = $1 AND id = (SELECT consultation_id FROM messages WHERE shop_id = $1 AND id = $2)`,
      [shop.shopId, job.messageId, now],
    );
    const callback = vi.fn<typeof fetch>(async () => Response.json({ status: "SUCCESS" }));
    const outcome = await consumeKakaoCallback(job, env, {
      connect: () => isolated.connect(),
      now: () => new Date(now.getTime() + 1000),
      fetch: callback,
      services: { aiModel, ...overrides },
      logSink,
    });
    expect(outcome).toBe("done");
    expect(callback).toHaveBeenCalledOnce();
    return callback;
  }

  function required<T>(value: T | null | undefined): T {
    if (value === null || value === undefined) throw new Error("합성 시험 자료가 없어요");
    return value;
  }
  async function waitingRefund(amount = 30000) {
    const id = newUuid();
    await isolated.db.query(
      `INSERT INTO refunds(id,shop_id,order_id,cause,cancelled_order_id,event_key,decision,amount,calculated_amount,calc_basis,decided_at)
       VALUES($1,$2,$3,'customer_cancel',$3,$4,$5,$6,$6,'{}',$7)`,
      [
        id,
        shop.shopId,
        shop.orderId,
        `refund:${shop.orderId}:customer_cancel`,
        amount ? "partial" : "none",
        amount,
        new Date(+now - 1000),
      ],
    );
    return id;
  }

  it.each([
    "",
    ", 여기로 입금해 주세요",
    ", 여기로 송금해 주세요",
    ", 여기로 입금 부탁드려요",
    ", 여기로 입금해주시면 돼요",
    ", 여기로 입금해줘",
  ])("TASK-125 SPEC-049 #1·#2: 환불 계좌를 환불 AAD로 저장하고 정해진 문장만 답함(%s)", async (request) => {
    const refundId = await waitingRefund();
    const account = "123456789012";
    const ai = consultationModel({
      reply: "환불을 완료했어요",
      refund_account_patch: { account_number: "[계좌번호1]", bank_name: "국민은행", holder_name: "합성손님" },
    });
    const result = await send(shop.userKey, `국민 ${account} 합성손님${request}`);
    expect(result.status).toBe(200);
    const callback = await consume(required(jobs[0]), ai);
    const row = required(
      (
        await isolated.db.query<{
          refund_account_enc: string;
          refund_account_last4: string;
          refund_bank_name: string;
          refund_holder_name: string;
          sent_at: Date | null;
        }>(
          "SELECT refund_account_enc,refund_account_last4,refund_bank_name,refund_holder_name,sent_at FROM refunds WHERE id=$1",
          [refundId],
        )
      ).rows[0],
    );
    expect(row).toMatchObject({
      refund_account_enc: expect.stringMatching(/^v1:/),
      refund_account_last4: "9012",
      refund_bank_name: "국민은행",
      refund_holder_name: "합성손님",
      sent_at: null,
    });
    const fields = fieldCrypto(required(readSettings(env).fieldKeys));
    expect(await fields.open(row.refund_account_enc, { purpose: "refunds.refund_account", shopId: shop.shopId })).toBe(
      account,
    );
    const modelInput = JSON.stringify(required(ai.call.mock.calls[0])[0].messages);
    expect(modelInput).toContain("[계좌번호1]");
    expect(modelInput).not.toContain(account);
    const body = String(required(callback.mock.calls[0])[1]?.body);
    expect(body).toContain("환불받을 계좌를 받았어요");
    expect(body).not.toMatch(/9012|환불을 완료/);
  });

  it("TASK-125 리뷰 P1: 환불이 없으면 입금 계좌를 포함한 주문 문의와 초안을 그대로 처리한다", async () => {
    await isolated.db.query(
      "UPDATE business_calendars SET order_cutoff_days=1, order_cutoff_time='18:00' WHERE shop_id=$1",
      [shop.shopId],
    );
    const ai = consultationModel({ reply: "확인해 볼게요." });
    await send(shop.userKey, "국민 123-456-789012에서 입금할게요. 내일 1호 케이크 주문돼요?");
    const job = required(jobs[0]);
    const body = await sentText(job, ai);
    expect(body).toContain("그날 주문을 받을 수 있어요");
    expect(body).not.toContain("환불받을 계좌를 남길 환불이 없어요");
    const saved = await isolated.db.query(
      "SELECT d.pickup_day::text,p.name AS size FROM order_drafts d JOIN messages m ON d.consultation_id=m.consultation_id JOIN price_options p ON p.id=d.size_option_id WHERE m.id=$1 AND d.status='active'",
      [job.messageId],
    );
    expect(saved.rows).toEqual([{ pickup_day: "2026-11-24", size: "1호" }]);
    expect(JSON.stringify(required(ai.call.mock.calls[0])[0].messages)).not.toContain("123-456-789012");
  });

  it("TASK-125 리뷰 P1: 환불 대기 중에도 일반 입금 확인과 기존 초안은 이어진다", async () => {
    const refundId = await waitingRefund();
    await send(shop.userKey, "11/30에 1호 생크림 주문할게요.");
    await sentText(
      required(jobs[0]),
      consultationModel({
        reply: "주문 준비",
        draft_patch: { pickup_day: "2026-11-30", size: "1호", flavor: "생크림" },
      }),
    );
    const drafts = () =>
      isolated.db.query(
        "SELECT id,pickup_day::text,size_option_id,flavor_option_id FROM order_drafts WHERE shop_id=$1 AND status='active'",
        [shop.shopId],
      );
    const before = (await drafts()).rows;
    expect(before).toHaveLength(1);
    now = new Date(+now + 3000);
    await send(shop.userKey, "계좌로 35,000원 입금했어요");
    const ai = consultationModel({ reply: "합성 입금 확인", card: { kind: "payment_claim" } });
    const body = await sentText(required(jobs[1]), ai);
    expect(body).not.toContain("은행, 계좌번호, 예금주를 한 번에 적어 주세요");
    expect(ai.call).toHaveBeenCalledOnce();
    expect(
      (await isolated.db.query("SELECT id FROM confirm_cards WHERE shop_id=$1 AND kind='payment_claim'", [shop.shopId]))
        .rows,
    ).toHaveLength(1);
    expect((await drafts()).rows).toEqual(before);
    expect(
      (await isolated.db.query("SELECT refund_account_enc FROM refunds WHERE id=$1", [refundId])).rows[0]
        ?.refund_account_enc,
    ).toBeNull();
  });

  it("TASK-125: 0원 결정에는 계좌를 남기지 않고 같은 안내로 답한다", async () => {
    const refundId = await waitingRefund(0);
    const ai = consultationModel({
      reply: "",
      refund_account_patch: { account_number: "[계좌번호1]", bank_name: "국민은행", holder_name: "합성손님" },
    });
    await send(shop.userKey, "환불 계좌 국민은행 123456789012 합성손님");
    const callback = await consume(required(jobs[0]), ai);
    expect(String(required(callback.mock.calls[0])[1]?.body)).toContain("환불받을 계좌를 남길 환불이 없어요");
    expect(
      (await isolated.db.query("SELECT refund_account_enc FROM refunds WHERE id=$1", [refundId])).rows[0]
        ?.refund_account_enc,
    ).toBeNull();
  });

  it("TASK-125: 환불을 기다리면 은행 없는 숫자도 계좌로 마스킹하지만 필드 없이 저장하지 않음", async () => {
    const refundId = await waitingRefund();
    const ai = consultationModel({ reply: "확인했어요", refund_account_patch: { account_number: "[계좌번호1]" } });
    await send(shop.userKey, "123456789012");
    const callback = await consume(required(jobs[0]), ai);
    expect(String(required(callback.mock.calls[0])[1]?.body)).toContain("은행, 계좌번호, 예금주를 한 번에 적어 주세요");
    expect(JSON.stringify(required(ai.call.mock.calls[0])[0].messages)).toContain("[계좌번호1]");
    expect(
      (await isolated.db.query("SELECT refund_account_enc FROM refunds WHERE id=$1", [refundId])).rows[0]
        ?.refund_account_enc,
    ).toBeNull();
  });

  it("결제 확인 카드는 모델 출력 뒤 이름을 붙이며 AI 입력·메시지·카드에 이름과 옛 거절 결과가 없음", async () => {
    const name = "합성결제표시전용손님";
    await isolated.db.query("UPDATE order_details SET customer_name=$2 WHERE order_id=$1", [shop.orderId, name]);
    const internalMarker = "synthetic_old_rejection";
    // 항목 539: 실제 거절·확인 취소 뒤 나감으로 돌아온 합성 안내를 준비한다.
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE payment_requests SET claimed_at=$2,claim_rejected_at=$3,depositor_name=$4 WHERE id=$1", [
        shop.paymentRequestId,
        new Date(+now - 2000),
        new Date(+now - 1500),
        name,
      ]);
      await tx.query(
        "INSERT INTO payments(shop_id,order_id,payment_request_id,amount,confirmed_at,voided_at,void_reason) SELECT shop_id,order_id,id,amount,$2,$3,'합성 확인 취소' FROM payment_requests WHERE id=$1",
        [shop.paymentRequestId, new Date(+now - 1000), new Date(+now - 500)],
      );
      await tx.query(
        "INSERT INTO owner_tasks(shop_id,event_key,order_id,payment_request_id,kind,wait_status,wait_due_at,opened_at,closed_at,detail) VALUES($1,$2,$3,$4,'payment_claim','answered',$5,$6,$7,$8)",
        [
          shop.shopId,
          `task:payment_claim:${shop.paymentRequestId}`,
          shop.orderId,
          shop.paymentRequestId,
          now,
          new Date(+now - 2000),
          new Date(+now - 1500),
          { result: "not_received", cause: internalMarker },
        ],
      );
    });
    const ai = model();
    const original = required(ai.call.getMockImplementation());
    ai.call.mockImplementationOnce(async (input) => {
      const result = await original(input);
      if (!result.ok) return result;
      return { ...result, output: { reply: "합성 카드 제안", card: { kind: "payment_claim" } } };
    });
    await send(shop.userKey, "입금했어요");
    const callback = await consume(required(jobs[0]), ai);
    const body = String(required(callback.mock.calls[0])[1]?.body);
    expect(body).toContain(name);
    expect(body).toContain("입금자 이름이 달라요");
    expect(body).not.toMatch(/not_received|synthetic_old_rejection/);
    expect(JSON.stringify(required(ai.call.mock.calls[0])[0].messages)).not.toContain(name);
    expect(JSON.stringify(required(ai.call.mock.calls[0])[0].messages)).not.toMatch(
      /not_received|synthetic_old_rejection/,
    );
    const saved = await isolated.db.query(
      "SELECT payload::text AS value FROM confirm_cards WHERE shop_id=$1 UNION ALL SELECT body_masked FROM messages WHERE shop_id=$1",
      [shop.shopId],
    );
    expect(JSON.stringify(saved.rows)).not.toContain(name);
    expect(JSON.stringify(saved.rows)).not.toMatch(/not_received|synthetic_old_rejection/);
    expect(ai.call).toHaveBeenCalledOnce();
  });
  function consultationModel(output: AiTurnOutput) {
    const ai = model();
    const invoke = required(ai.call.getMockImplementation());
    ai.call.mockImplementation(async (input) => {
      const result = await invoke(input);
      return result.ok ? { ...result, output } : result;
    });
    return ai;
  }

  /** 공급사 메시지의 실제 스트리밍 형식을 재생한다. 모든 응답은 합성 자료이고 외부 호출은 없다. */
  function replayAnthropic(...outputs: readonly unknown[]) {
    const queue = [...outputs];
    const rec = recordingFetch(() => {
      if (queue.length === 0) throw new Error("예상하지 않은 모델 요청");
      return sseResponse(
        anthropicStream("claude-haiku-5-5", JSON.stringify(queue.shift()), {
          input: 100,
          output: 100,
          cacheRead: 0,
          cacheWrite: 0,
        }),
      );
    });
    const adapter = createAiModel(
      "development",
      {
        provider: "anthropic",
        model: "claude-haiku-5-5",
        effort: null,
        fx: { rate: "1450.00", date: "2026-11-23" },
        apiKey: new Secret("synthetic-only"),
      },
      { fetch: rec.fetch, outputSchema: "consultation" },
    );
    const ai = model();
    ai.call.mockImplementation((input) => adapter.call(input));
    return { ai, seen: rec.seen };
  }

  it("지원하지 않는 실제 전송 제안이 두 번 오면 기존 schema_invalid 인계 경로를 유지한다", async () => {
    await send(newUuid(), "안녕하세요");
    const job = required(jobs[0]);
    const invalid = { reply: "확인", issue_patch: { order_no: "", health_concern: false, photo_positions: [] } };
    const { ai, seen } = replayAnthropic(invalid, invalid);
    const body = await sentText(job, ai);
    expect(seen).toHaveLength(2);
    expect(body).toContain("사장님 확인");
    expect(
      (
        await isolated.db.query("SELECT call_kind,fallback_reason FROM ai_calls WHERE trace_id=$1 ORDER BY attempt", [
          job.messageId,
        ])
      ).rows,
    ).toEqual([
      { call_kind: "first", fallback_reason: "schema_invalid" },
      { call_kind: "regenerate", fallback_reason: "schema_invalid" },
    ]);
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([{ reason: "ai_failure" }]);
  });

  async function confirmIssueOrder(status: "confirmed" | "received") {
    const paid = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query(
        "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_at=$2,arrived_amount=amount WHERE id=$1",
        [shop.paymentRequestId, NOW],
      );
      await tx.query(
        "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
        [paid, shop.shopId, shop.orderId, shop.paymentRequestId, NOW],
      );
      await tx.query("UPDATE orders SET status='confirmed',confirmed_at=$2,confirmed_payment_id=$3 WHERE id=$1", [
        shop.orderId,
        NOW,
        paid,
      ]);
    });
    if (status === "received") {
      const handedOver = new Date(NOW.getTime() - 30 * 3600_000);
      await isolated.db.transaction(async (tx) => {
        await tx.query("UPDATE orders SET status='received',finished_at=$2 WHERE id=$1", [shop.orderId, handedOver]);
        await tx.query(
          "INSERT INTO productions(shop_id,order_id,completed_at,handed_over_at,handover_kind,created_at) VALUES($1,$2,$3,$3,'pickup',$3)",
          [shop.shopId, shop.orderId, handedOver],
        );
      });
    }
  }
  it.each(["confirmed", "no_pickup", "discarded"])(
    "받기 전 문제는 AI가 카드를 제안해도 에스컬레이션 건으로 남긴다 (%s, SPEC-056)",
    async (state) => {
      await confirmIssueOrder("confirmed");
      if (state !== "confirmed") {
        await isolated.db.transaction(async (tx) => {
          await tx.query("UPDATE orders SET status='no_pickup',finished_at=$2 WHERE id=$1", [shop.orderId, NOW]);
          await tx.query(
            `INSERT INTO productions(shop_id,order_id,completed_at,no_pickup_at,discarded_at,created_at)
             VALUES($1,$2,$3,$3,$4,$3)`,
            [shop.shopId, shop.orderId, NOW, state === "discarded" ? NOW : null],
          );
        });
      }
      const orderNo = required(
        (await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId]))
          .rows[0],
      ).order_no;
      const response = await send(shop.userKey, `주문번호 ${orderNo} 사진이랑 문구가 달라요`, true);
      expect(response.status).toBe(200);
      const callback = await consume(
        required(jobs[0]),
        consultationModel({
          reply: "사장님 책임이에요. 전액 환불해 드릴게요.",
          card: { kind: "issue_report", order_no: orderNo },
        }),
      );
      expect(String(required(callback.mock.calls[0])[1]?.body)).toContain("사장님 확인");
      expect((await isolated.db.query("SELECT reason FROM handoffs WHERE shop_id=$1", [shop.shopId])).rows).toEqual([
        { reason: "pre_receipt_issue" },
      ]);
      expect((await isolated.db.query("SELECT id FROM issue_reports WHERE shop_id=$1", [shop.shopId])).rowCount).toBe(
        0,
      );
      expect(String(required(callback.mock.calls[0])[1]?.body)).not.toMatch(/폐기|책임|환불/u);
    },
  );

  it("늦은 주문도 내용을 묻고, 기한을 직접 물을 때만 정해진 문장을 쓴다 (SPEC-057)", async () => {
    await confirmIssueOrder("received");
    const forbidden =
      "배송 중 부주의가 원인이에요. 사장님 책임이고 환불과 재제작을 약속할게요. 기한이 지나 권리가 없고 환불은 불가해요.";
    await send(shop.userKey, "케이크가 무너졌어요, 환불돼요?", true);
    const reply = await consume(
      required(jobs[0]),
      consultationModel({ reply: forbidden, card: { kind: "issue_report" } }),
    );
    const first = String(required(reply.mock.calls[0])[1]?.body);
    expect(first).toContain("어떤 문제가 있었는지 설명해 주세요. 사진이 있으면 함께 보내 주세요");
    expect(first).not.toMatch(/부주의|책임|환불|재제작|권리|기한/u);
    expect(
      (await isolated.db.query("SELECT description FROM issue_details WHERE shop_id=$1", [shop.shopId])).rows,
    ).toEqual([{ description: "케이크가 무너졌어요, 환불돼요?" }]);

    jobs.length = 0;
    await send(shop.userKey, "하루가 지났는데 신고돼요?", true);
    const deadline = await consume(
      required(jobs[0]),
      consultationModel({ reply: forbidden, issue_patch: { photo_positions: [] } }),
    );
    const second = String(required(deadline.mock.calls[0])[1]?.body);
    expect(second).toContain("기한 뒤에도 신고는 받아요. 사장님이 보시고 정하실 거예요");
    expect(second).toContain("설명해 주세요");
    expect(second).not.toMatch(/부주의|책임|환불|재제작|권리|기한이 지나/u);

    jobs.length = 0;
    await send(shop.userKey, "상자를 열었을 때 윗부분이 옆으로 기울어졌어요", true);
    const report = await consume(required(jobs[0]), consultationModel({ reply: forbidden }));
    const card = String(required(report.mock.calls[0])[1]?.body);
    expect(card).toContain("문제 신고");
    expect(card).toContain("사진 0장");
    expect(card).not.toMatch(/부주의|책임|환불|재제작|권리|기한/u);
  });

  it("받은 주문의 문제 신고 중에도 사장님 연결 요청을 기록한다", async () => {
    await confirmIssueOrder("received");
    await send(shop.userKey, "케이크가 무너졌어요. 사장님과 직접 이야기하고 싶어요", true);
    const callback = await consume(
      required(jobs[0]),
      consultationModel({ reply: "", handoff: { reason: "customer_request" } }),
    );
    expect(String(required(callback.mock.calls[0])[1]?.body)).toContain("사장님 확인");
    expect(
      (await isolated.db.query("SELECT reason,order_id FROM handoffs WHERE shop_id=$1", [shop.shopId])).rows,
    ).toEqual([{ reason: "customer_request", order_id: shop.orderId }]);
  });

  it.each(["사진은 없어요", "사진이 없어요"])("사진 유무만 답하면 신고 설명을 보존한다 (%s)", async (answer) => {
    await confirmIssueOrder("received");
    const description = "케이크가 무너졌어요";
    await send(shop.userKey, description, true);
    await consume(required(jobs[0]), consultationModel({ reply: "" }));
    jobs.length = 0;
    await send(shop.userKey, answer, true);
    const callback = await consume(required(jobs[0]), consultationModel({ reply: "" }));
    expect(String(required(callback.mock.calls[0])[1]?.body)).toContain("문제 신고");
    expect(
      (await isolated.db.query("SELECT description FROM issue_details WHERE shop_id=$1", [shop.shopId])).rows,
    ).toEqual([{ description }]);
  });

  it.each(["received", "confirmed"] as const)(
    "먹고 아프면 진료 안내를 보내고 같은 상담 건강 알림은 한 번만 만든다 (%s)",
    async (status) => {
      await confirmIssueOrder(status);
      for (const description of ["케이크 먹고 배가 아파요", "먹고 구토가 나왔어요"]) {
        jobs.length = 0;
        await send(shop.userKey, description, true);
        const callback = await consume(required(jobs[0]), consultationModel({ reply: "괜찮아요." }));
        const body = String(required(callback.mock.calls[0])[1]?.body);
        expect(body).toContain("몸이 불편하시면 병원 진료를 먼저 받으세요");
        expect(body).not.toContain("괜찮아요");
      }
      expect(
        (
          await isolated.db.query("SELECT kind FROM owner_alerts WHERE shop_id=$1 AND kind='health_concern'", [
            shop.shopId,
          ])
        ).rows,
      ).toEqual([{ kind: "health_concern" }]);
    },
  );

  it("주문이 여러 개일 때 건강 호소 없이 번호만 답해도 문제 신고를 이어 간다", async () => {
    await confirmIssueOrder("received");
    const orderNo = "CAKE1234";
    const remake = newUuid();
    await isolated.db.transaction(async (tx) => {
      await tx.query("UPDATE orders SET order_no=$2,finished_at=NULL WHERE id=$1", [shop.orderId, orderNo]);
      await tx.query(
        `INSERT INTO orders(id,shop_id,order_no,customer_id,consultation_id,kind,status,price_list_id,operating_rules_id,
                            pickup_at,pickup_day,amount,remake_of_order_id,confirmed_at)
         SELECT $2,shop_id,'REMAKE1',customer_id,consultation_id,kind,'confirmed',price_list_id,operating_rules_id,
                pickup_at,pickup_day,0,id,$3 FROM orders WHERE id=$1`,
        [shop.orderId, remake, NOW],
      );
      await tx.query(
        `INSERT INTO order_details(shop_id,order_id,version,source,price_list_id,pickup_at,size_option_id,
                                   flavor_option_id,allergy_consent,allergy_consent_at,amount)
         SELECT shop_id,$2,1,'remake',price_list_id,pickup_at,size_option_id,flavor_option_id,
                'not_required',$3,0 FROM order_details WHERE order_id=$1 AND version=1`,
        [shop.orderId, remake, NOW],
      );
    });

    const details = () =>
      isolated.db.query("SELECT order_id,health_concern FROM issue_details WHERE shop_id=$1 AND status='collecting'", [
        shop.shopId,
      ]);
    await send(shop.userKey, "케이크가 무너졌어요", true);
    const first = await sentText(required(jobs[0]), consultationModel({ reply: "확인할게요" }));
    expect(first).toContain("주문번호를 알려 주세요");
    expect((await details()).rows).toEqual([{ order_id: null, health_concern: false }]);

    jobs.length = 0;
    await send(shop.userKey, orderNo, true);
    expect(jobs).toHaveLength(1);
    const next = await sentText(required(jobs[0]), consultationModel({ reply: "확인할게요" }));
    expect(next).toContain("어떤 문제가 있었는지 설명해 주세요");
    expect((await details()).rows).toEqual([{ order_id: shop.orderId, health_concern: false }]);
  });

  it.each(["번호 후보가 여러 개", "번호가 일치하지 않음"])(
    "%s에도 진료를 안내하고 번호를 확인하면 알림을 만든다",
    async (kind) => {
      await confirmIssueOrder("received");
      const orderNo = required(
        (await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId]))
          .rows[0],
      ).order_no;
      const suppliedNumber = kind === "번호 후보가 여러 개" ? `${orderNo} 또는 ZZZZZZZZ` : "ZZZZZZZZ";
      await send(shop.userKey, `케이크 먹고 배가 아파요. 주문이 ${suppliedNumber}예요`, true);
      const first = await sentText(required(jobs[0]), consultationModel({ reply: "확인할게요" }));
      expect(first).toContain("주문번호를 알려 주세요");
      expect(first).toContain("몸이 불편하시면 병원 진료를 먼저 받으세요");
      const details = () =>
        isolated.db.query(
          "SELECT order_id,health_concern FROM issue_details WHERE shop_id=$1 AND status='collecting'",
          [shop.shopId],
        );
      const alerts = () =>
        isolated.db.query("SELECT event_key FROM owner_alerts WHERE shop_id=$1 AND kind='health_concern'", [
          shop.shopId,
        ]);
      expect((await details()).rows).toEqual([{ order_id: null, health_concern: true }]);
      expect((await alerts()).rowCount).toBe(0);
      jobs.length = 0;
      await send(shop.userKey, orderNo, true);
      await sentText(required(jobs[0]), consultationModel({ reply: "확인할게요" }));
      expect((await details()).rows).toEqual([{ order_id: shop.orderId, health_concern: true }]);
      expect((await alerts()).rowCount).toBe(1);
      expect((await alerts()).rows[0]?.event_key).toContain(shop.orderId);
      jobs.length = 0;
      await send(shop.userKey, `먹고 아직도 배가 아파요. 주문이 ${orderNo} 또는 YYYYYYYY예요`, true);
      const ambiguousFollowup = await sentText(required(jobs[0]), consultationModel({ reply: "확인할게요" }));
      expect(ambiguousFollowup).toContain("몸이 불편하시면 병원 진료를 먼저 받으세요");
      expect((await details()).rows).toEqual([{ order_id: shop.orderId, health_concern: true }]);
      expect((await alerts()).rowCount).toBe(1);
    },
  );

  it("선물 받은 다른 손님 주문의 사정은 일반 건과 별도 인계하고 주문을 손님에게 숨긴다", async () => {
    const order = (
      await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId])
    ).rows[0];
    const number = required(order).order_no;
    const user = newUuid();
    await send(user, `선물 받은 ${number} 케이크가 상했어요`);
    const job = required(jobs[0]);
    const row = (
      await isolated.db.query<{ consultation_id: string }>("SELECT consultation_id FROM messages WHERE id=$1", [
        job.messageId,
      ])
    ).rows[0];
    const consultation = required(row).consultation_id;
    const earlier = newUuid();
    await isolated.db.query(
      "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked) VALUES($1,$2,$3,'inbound','customer','text',$1::uuid::text,'먹어도 되나요')",
      [earlier, shop.shopId, consultation],
    );
    const general = newUuid();
    await isolated.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason) VALUES($1,$2,$3,$4,'edibility')",
      [general, shop.shopId, consultation, earlier],
    );
    await shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" }), isolated.db).transaction(
      (tx) => createHandoffTask(tx, general, NOW),
    );
    const { ai } = replayAnthropic({
      reply: "확인할게요",
      card: { kind: "issue_report", order_no: number },
    });
    const callback = await consume(job, ai);
    expect(ai.call).toHaveBeenCalledOnce();
    const body = String(required(callback.mock.calls[0])[1]?.body);
    expect(body).not.toContain(number);
    expect(body).toContain("사장님 확인");
    const rows = await isolated.db.query(
      "SELECT h.reason,h.order_id,count(t.id)::int AS tasks FROM handoffs h LEFT JOIN owner_tasks t ON t.shop_id=h.shop_id AND t.handoff_id=h.id WHERE h.shop_id=$1 AND h.consultation_id=$2 GROUP BY h.id ORDER BY h.reason",
      [shop.shopId, consultation],
    );
    expect(rows.rows).toEqual([
      { reason: "edibility", order_id: null, tasks: 1 },
      { reason: "other_user", order_id: shop.orderId, tasks: 1 },
    ]);
    jobs.length = 0;
    await send(user, `선물 받은 ${number} 케이크에 이물질도 있어요`);
    await consume(
      required(jobs[0]),
      consultationModel({ reply: "확인할게요", card: { kind: "issue_report", order_no: number } }),
    );
    const appended = await isolated.db.query(
      "SELECT q.reason,q.order_id FROM handoff_questions q JOIN handoffs h ON h.id=q.handoff_id WHERE h.consultation_id=$1 AND h.reason='other_user'",
      [consultation],
    );
    expect(appended.rows).toEqual([{ reason: "other_user", order_id: shop.orderId }]);
  });

  it("다른 가게 주문번호와 없는 번호는 같은 안내이며 주문을 연결하지 않는다", async () => {
    const other = await createShop(isolated.db, "다른 합성 가게");
    const otherOrder = (
      await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [other.orderId])
    ).rows[0];
    const replies: string[] = [];
    for (const number of [required(otherOrder).order_no, "ZZZZZZZZ"]) {
      jobs.length = 0;
      await send(newUuid(), `선물 받은 ${number} 케이크가 상했어요`);
      const job = required(jobs[0]);
      const callback = await consume(
        job,
        consultationModel({ reply: "확인할게요", card: { kind: "issue_report", order_no: number } }),
      );
      const body = String(required(callback.mock.calls[0])[1]?.body);
      expect(body).not.toContain(number);
      replies.push(body);
      const rows = await isolated.db.query(
        "SELECT reason,order_id FROM handoffs WHERE shop_id=$1 AND source_message_id=$2",
        [shop.shopId, job.messageId],
      );
      expect(rows.rows).toEqual([{ reason: "other_user", order_id: null }]);
    }
    expect(replies[0]).toEqual(replies[1]);
  });

  it("다른 사람 주문 취소만 요청하면 없는 주문과 같은 응답이고 인계하지 않는다", async () => {
    const number = required(
      (await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId]))
        .rows[0],
    ).order_no;
    const replies: string[] = [];
    for (const value of [number, "ZZZZZZZZ"]) {
      jobs.length = 0;
      await send(newUuid(), `${value} 주문 취소해 주세요`);
      const job = required(jobs[0]);
      const callback = await consume(
        job,
        consultationModel({ reply: "확인할게요", card: { kind: "cancel", order_no: value } }),
      );
      const body = String(required(callback.mock.calls[0])[1]?.body);
      expect(body).toContain("찾을 수 없는 주문");
      expect(body).not.toContain(value);
      replies.push(body);
      expect(
        (
          await isolated.db.query("SELECT id FROM handoffs WHERE shop_id=$1 AND source_message_id=$2", [
            shop.shopId,
            job.messageId,
          ])
        ).rows,
      ).toHaveLength(0);
    }
    expect(replies[0]).toEqual(replies[1]);
  });

  it("API-070 자기 주문 취소를 제안하면 실제 저장 카드만 표시하고 아직 취소하지 않는다", async () => {
    const number = required(
      (await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId]))
        .rows[0],
    ).order_no;
    const received = await send(shop.userKey, `${number} 주문 취소해 주세요. 합성 개인 사유입니다`);
    expect(received.status).toBe(200);
    expect(received.headers.get("Siljang-Outcome")).toBe("callback_pending");
    const cb = await consume(
      required(jobs[0]),
      consultationModel({ reply: "확인할게요", card: { kind: "cancel", order_no: number } }),
    );
    const displayed = String(required(cb.mock.calls[0])[1]?.body);
    expect(displayed).toContain("주문 취소하기");
    expect(displayed).toContain("결제 전이라 환불할 금액이 없어요");
    expect(displayed).not.toContain("합성 개인 사유");
    const rows = await isolated.db.query("SELECT kind,order_id,used_at,payload FROM confirm_cards WHERE shop_id=$1", [
      shop.shopId,
    ]);
    expect(rows.rows).toEqual([expect.objectContaining({ kind: "cancel", order_id: shop.orderId, used_at: null })]);
    expect(JSON.stringify(rows.rows)).not.toContain("합성 개인 사유");
    expect((await isolated.db.query("SELECT status FROM orders WHERE id=$1", [shop.orderId])).rows).toEqual([
      { status: "awaiting_payment" },
    ]);
  });

  it.each([
    ["변경하려다가 그냥 취소할게요", "cancel", "주문 취소하기"],
    ["변경 말고 결제 확인해 주세요", "payment_claim", "결제 확인 요청"],
  ] as const)("TASK-116 변경 차례여도 마지막 손님 의도에 따른 카드를 준비한다: %s", async (utterance, kind, label) => {
    const received = await send(shop.userKey, utterance);
    expect(received.headers.get("Siljang-Outcome")).toBe("callback_pending");
    const ai = consultationModel({ reply: "내용을 확인해 주세요", card: { kind } });
    const callback = await consume(required(jobs[0]), ai);
    expect(ai.call).toHaveBeenCalledOnce();
    const input = required(ai.call.mock.calls[0])[0];
    expect(input.promptVersion).toBe("consultation-2026-12-11-change-request");
    expect(String(required(callback.mock.calls[0])[1]?.body)).toContain(label);
    expect(
      (await isolated.db.query("SELECT kind,order_id,used_at FROM confirm_cards WHERE shop_id=$1", [shop.shopId])).rows,
    ).toEqual([{ kind, order_id: shop.orderId, used_at: null }]);
    expect(
      (await isolated.db.query("SELECT id FROM change_requests WHERE shop_id=$1", [shop.shopId])).rows,
    ).toHaveLength(0);
  });

  it.each([
    "내가 가족에게 사준 케이크 주문 취소해 주세요",
    "내가 친구한테 사준 케이크 주문 취소해 주세요",
    "내가 지인께 선물한 케이크 주문 취소해 주세요",
    "친구 사준 케이크 주문 취소해 주세요",
  ])("본인이 선물했거나 주문 주체가 모호하면 원래 취소 카드를 보인다: %s", async (utterance) => {
    await send(shop.userKey, utterance, true);
    const job = required(jobs[0]);
    const callback = await consume(job, consultationModel({ reply: "확인할게요", card: { kind: "cancel" } }));
    expect(String(required(callback.mock.calls[0])[1]?.body)).toContain("주문 취소하기");
    expect(
      (await isolated.db.query("SELECT id FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toHaveLength(0);
    expect(
      (await isolated.db.query("SELECT order_id,kind,used_at FROM confirm_cards WHERE shop_id=$1", [shop.shopId])).rows,
    ).toEqual([{ order_id: shop.orderId, kind: "cancel", used_at: null }]);
  });

  it.each([
    "친구가 사준 케이크 주문 취소해 주세요",
    "친구한테 받은 케이크 주문 취소해 주세요",
    "선물로 받은 케이크 주문 취소해 주세요",
  ])("다른 사람에게서 받은 주문이라는 명시적 사정만 이관한다: %s", async (utterance) => {
    await send(newUuid(), utterance, true);
    const job = required(jobs[0]);
    const callback = await consume(job, consultationModel({ reply: "확인할게요", card: { kind: "cancel" } }));
    expect(String(required(callback.mock.calls[0])[1]?.body)).not.toContain("주문 취소하기");
    expect(
      (await isolated.db.query("SELECT reason,order_id FROM handoffs WHERE source_message_id=$1", [job.messageId]))
        .rows,
    ).toEqual([{ reason: "other_user", order_id: null }]);
    expect((await isolated.db.query("SELECT id FROM confirm_cards WHERE shop_id=$1", [shop.shopId])).rows).toHaveLength(
      0,
    );
  });

  it("다른 사람이 주문한 사정을 말할 때에만 기존 other_user 이관을 쓴다", async () => {
    const number = required(
      (await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId]))
        .rows[0],
    ).order_no;
    const body: string[] = [];
    for (const value of [number, "ZZZZZZZZ"]) {
      jobs.length = 0;
      await send(newUuid(), `친구가 주문한 ${value} 주문을 취소해 주세요`, true);
      const job = required(jobs[0]);
      const callback = await consume(
        job,
        consultationModel({ reply: "확인할게요", card: { kind: "cancel", order_no: value } }),
      );
      body.push(String(required(callback.mock.calls[0])[1]?.body));
      expect(
        (await isolated.db.query("SELECT reason,order_id FROM handoffs WHERE source_message_id=$1", [job.messageId]))
          .rows,
      ).toEqual([{ reason: "other_user", order_id: value === number ? shop.orderId : null }]);
      expect(body.at(-1)).not.toContain(value);
    }
    expect(body[0]).toEqual(body[1]);
  });

  it.each(["친구가 사준 케이크에서 쉰 냄새가 나요", "지인이 사준 케이크에서 쉰 냄새가 나요"])(
    "선물 표현이 없거나 주문번호가 없어도 문제 제기는 인계한다: %s",
    async (text) => {
      const number = required(
        (await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId]))
          .rows[0],
      ).order_no;
      const hasNumber = text.startsWith("친구");
      const utterance = hasNumber ? `${number} ${text}` : text;
      await send(newUuid(), utterance);
      const job = required(jobs[0]);
      await consume(
        job,
        consultationModel({
          reply: "확인할게요",
          ...(hasNumber
            ? { card: { kind: "issue_report" as const, order_no: number } }
            : { handoff: { reason: "pre_receipt_issue" as const } }),
        }),
      );
      const rows = await isolated.db.query(
        "SELECT reason,order_id FROM handoffs WHERE shop_id=$1 AND source_message_id=$2",
        [shop.shopId, job.messageId],
      );
      expect(rows.rows).toEqual([{ reason: "other_user", order_id: hasNumber ? shop.orderId : null }]);
    },
  );
  it("빈 모델 답보다 다른 손님 주문 사정의 연결을 우선한다", async () => {
    const number = required(
      (await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId]))
        .rows[0],
    ).order_no;
    await send(newUuid(), `선물 받은 ${number} 케이크가 상했어요`);
    const job = required(jobs[0]);
    await consume(job, consultationModel({ reply: "" }));
    const rows = await isolated.db.query(
      "SELECT reason,order_id FROM handoffs WHERE shop_id=$1 AND source_message_id=$2",
      [shop.shopId, job.messageId],
    );
    expect(rows.rows).toEqual([{ reason: "other_user", order_id: shop.orderId }]);
  });

  it("사정 설명 없이 남의 주문을 신고한다고만 하면 인계하지 않는다", async () => {
    const number = required(
      (await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId]))
        .rows[0],
    ).order_no;
    await send(newUuid(), `${number} 주문 신고할게요`);
    const job = required(jobs[0]);
    const callback = await consume(
      job,
      consultationModel({ reply: "확인할게요", card: { kind: "issue_report", order_no: number } }),
    );
    const body = String(required(callback.mock.calls[0])[1]?.body);
    expect(body).toContain("찾을 수 없는 주문");
    expect(
      (
        await isolated.db.query("SELECT id FROM handoffs WHERE shop_id=$1 AND source_message_id=$2", [
          shop.shopId,
          job.messageId,
        ])
      ).rows,
    ).toHaveLength(0);
  });

  it.each([
    ["문제 신고를 접수해 주세요", "issue_report"],
    ["픽업 시간을 다르게 바꿔 주세요", "change_request"],
  ] as const)("사정 없는 %s 요청은 존재 여부와 관계없이 인계하지 않는다", async (request, kind) => {
    const number = required(
      (await isolated.db.query<{ order_no: string }>("SELECT order_no FROM orders WHERE id=$1", [shop.orderId]))
        .rows[0],
    ).order_no;
    const replies: string[] = [];
    for (const value of [number, "ZZZZZZZZ"]) {
      jobs.length = 0;
      await send(newUuid(), `주문번호 ${value}로 ${request}`);
      const job = required(jobs[0]);
      const callback = await consume(job, consultationModel({ reply: "확인할게요", card: { kind, order_no: value } }));
      const body = String(required(callback.mock.calls[0])[1]?.body);
      expect(body).toContain("찾을 수 없는 주문");
      expect(body).not.toContain(value);
      replies.push(body);
      expect(
        (
          await isolated.db.query("SELECT id FROM handoffs WHERE shop_id=$1 AND source_message_id=$2", [
            shop.shopId,
            job.messageId,
          ])
        ).rows,
      ).toHaveLength(0);
    }
    expect(replies[0]).toEqual(replies[1]);
  });

  it("수신에서 날짜·시간·옵션을 초안에 저장하고 계산한 견적만 전송한다", async () => {
    const ai = consultationModel({
      reply: "예약 확정, 10,000원입니다.",
      draft_patch: {
        pickup_day: "2026-11-30",
        pickup_time: "15:00",
        size: "1호",
        flavor: "생크림",
        lettering: "생일 축하해",
      },
      quote_request: { size: "1호", flavor: "생크림" },
    });
    await send(newUuid(), "11/30 오후 3시, 1호 생크림, 문구는 생일 축하해. 얼마예요?");
    const callback = await consume(required(jobs[0]), ai);
    const body = String(required(callback.mock.calls[0])[1]?.body);
    expect(body).toContain("35,000원");
    expect(body).toContain("자리를 잡아 두지");
    expect(body).not.toContain("10,000원");
    expect(body).not.toContain("예약 확정");
    const saved = await isolated.db.query(
      `SELECT d.pickup_day::text,d.pickup_time::text,d.lettering,q.amount,p.version
       FROM order_drafts d JOIN quotes q ON q.draft_id=d.id JOIN price_lists p ON p.id=q.price_list_id
       JOIN messages m ON m.consultation_id=d.consultation_id AND m.id=$1`,
      [required(jobs[0]).messageId],
    );
    expect(saved.rows).toEqual([
      { pickup_day: "2026-11-30", pickup_time: "15:00:00", lettering: "생일 축하해", amount: 35000, version: 1 },
    ]);
  });

  it("일반 질문의 모델 인계는 사유와 할 일 및 채널 권유를 기록한다", async () => {
    await send(newUuid(), "주차 되나요?", false);
    const job = required(jobs[0]);
    const body = await sentText(job, consultationModel({ reply: "확인할게요", handoff: { reason: "cannot_answer" } }));
    expect(body).toContain("채널을 추가");
    const rows = await isolated.db.query(
      `SELECT h.reason,t.kind,a.kind AS alert FROM handoffs h JOIN owner_tasks t ON t.shop_id=h.shop_id AND t.handoff_id=h.id JOIN owner_alerts a ON a.shop_id=t.shop_id AND a.owner_task_id=t.id WHERE h.shop_id=$1 AND h.source_message_id=$2`,
      [shop.shopId, job.messageId],
    );
    expect(rows.rows).toEqual([{ reason: "cannot_answer", kind: "handoff", alert: "new_task" }]);
  });

  it("알레르기 안전 질문을 모델 글과 초안 수정 없이 사장님께 전달한다", async () => {
    const ai = consultationModel({
      reply: "먹어도 안전해요.",
      handoff: { reason: "edibility" },
      draft_patch: { excluded_ingredients: "땅콩" },
    });
    await send(newUuid(), "땅콩 알레르기인데 먹어도 되나요?");
    const callback = await consume(required(jobs[0]), ai);
    expect(String(required(callback.mock.calls[0])[1]?.body)).not.toContain("먹어도 안전");
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [required(jobs[0]).messageId]))
        .rows,
    ).toEqual([{ reason: "edibility" }]);
  });

  it.each([true, false])("일반 질문을 할 일과 알림으로 기록하고 친구 여부 %s에 맞춰 안내한다", async (friend) => {
    const logs: string[] = [];
    const response = await send(newUuid(), "비건 케이크 되나요?", friend);
    expect(response.status).toBe(200);
    expect(response.headers.get("Siljang-Outcome")).toBe("callback_pending");
    const job = required(jobs[0]);
    const callback = await consume(
      job,
      consultationModel({ reply: "", handoff: { reason: "cannot_answer" } }),
      {},
      (line) => logs.push(line),
    );
    const body = String(required(callback.mock.calls[0])[1]?.body);
    expect(body).toContain("사장님 확인");
    expect(body.includes("채널을 추가")).toBe(!friend);
    expect(logs.join("\n")).toContain("handed_over");
    const rows = await isolated.db.query(
      `SELECT h.reason,t.kind,a.kind AS alert FROM handoffs h
       JOIN owner_tasks t ON t.shop_id=h.shop_id AND t.handoff_id=h.id
       JOIN owner_alerts a ON a.shop_id=t.shop_id AND a.owner_task_id=t.id
       WHERE h.shop_id=$1 AND h.source_message_id=$2`,
      [shop.shopId, job.messageId],
    );
    expect(rows.rows).toEqual([{ reason: "edibility", kind: "handoff", alert: "new_task" }]);
  });

  it.each([true, false])("주문 준비에서 빈 항목을 묻고 퀵 여부 %s를 저장한다", async (courier) => {
    const ai = consultationModel({
      reply: "알레르기와 연락처를 알려 주세요.",
      draft_patch: {
        pickup_day: "2026-11-30",
        size: "1호",
        flavor: "생크림",
        ...(courier ? { courier_pickup: true } : {}),
      },
      card: { kind: "order_request" },
    });
    await send(newUuid(), `11/30에 1호 생크림 주문할게요.${courier ? " 퀵으로 받을게요." : ""}`);
    const job = required(jobs[0]);
    const callback = await consume(job, ai);
    const body = String(required(callback.mock.calls[0])[1]?.body);
    expect(body).toContain("픽업 시간");
    expect(body).toContain("빼야 할 재료");
    expect(body).not.toContain("연락처");
    expect(body).not.toContain("textCard");
    expect(
      (
        await isolated.db.query(
          "SELECT d.courier_pickup,d.pickup_time FROM order_drafts d JOIN messages m ON d.consultation_id=m.consultation_id WHERE m.id=$1",
          [job.messageId],
        )
      ).rows,
    ).toEqual([{ courier_pickup: courier, pickup_time: null }]);
  });

  it("주문 준비 중 알레르기 없다는 답은 인계하지 않고 주문 준비를 계속한다", async () => {
    const user = newUuid();
    await send(user, "11/30에 1호 생크림 주문할게요.");
    await sentText(
      required(jobs[0]),
      consultationModel({
        reply: "주문 준비",
        draft_patch: { pickup_day: "2026-11-30", size: "1호", flavor: "생크림" },
        card: { kind: "order_request" },
      }),
    );
    now = new Date(NOW.getTime() + 5000);
    await send(user, "알레르기 없어요");
    const job = required(jobs[1]);
    const body = await sentText(job, consultationModel({ reply: "주문 준비", card: { kind: "order_request" } }));
    expect(body).not.toContain("사장님 확인");
    expect(body).toContain("픽업 시간");
    expect(
      (await isolated.db.query("SELECT id FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([]);
  });

  // BUG-001 · SPEC-020: 모델의 알레르기 언급과 날짜 주장은 발신하지 않고 날짜를 조회하거나 확인한다.
  it.each([
    "알레르기가 없으시다면 일요일 주문 가능 여부를 확인할게요.",
    "일요일 주문 가능 여부를 확인할게요.",
    "알레르기가 없으시군요. 일요일로 알아볼게요.",
  ])("알레르기 부정 뒤 날짜가 불명확하면 모델 문장 대신 픽업 날짜를 확인한다: %s", async (reply) => {
    await send(newUuid(), "알레르기는 없어요. 일요일에 2호 초코 케이크 가능할까요?");
    const job = required(jobs[0]);
    // 2호·초코를 파는 합성 가게에서 모델이 날짜 제안을 누락한 상황.
    await isolated.db.query("UPDATE price_options SET name='2호' WHERE shop_id=$1 AND option_group='size'", [
      shop.shopId,
    ]);
    await isolated.db.query("UPDATE price_options SET name='초코' WHERE shop_id=$1 AND option_group='flavor'", [
      shop.shopId,
    ]);
    const ai = consultationModel({ reply });
    const body = await sentText(job, ai);
    expect(body).toContain("확인할 픽업 날짜를 알려 주세요.");
    expect(body).not.toContain("다시 한번 말씀해 주시겠어요?");
    expect(body).not.toContain(reply);
    expect(ai.call).toHaveBeenCalledOnce();
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([]);
    expect(
      (await isolated.db.query("SELECT fallback_reason FROM ai_calls WHERE trace_id=$1", [job.messageId])).rows,
    ).toEqual([{ fallback_reason: null }]);
  });

  it.each([
    { reply: "그날 주문을 받을 수 있어요.", closed: false },
    { reply: "먹어도 안전해요. 알레르기 걱정 없어요.", closed: true },
  ])("날짜 제안이 있으면 실제 달력만 사용한다(마감 $closed)", async ({ reply, closed }) => {
    await send(newUuid(), "알레르기는 없어요. 일요일에 2호 초코 케이크 가능할까요?");
    const job = required(jobs[0]);
    await isolated.db.query("UPDATE price_options SET name='2호' WHERE shop_id=$1 AND option_group='size'", [
      shop.shopId,
    ]);
    await isolated.db.query("UPDATE price_options SET name='초코' WHERE shop_id=$1 AND option_group='flavor'", [
      shop.shopId,
    ]);
    const day = "2026-11-29";
    if (closed)
      await isolated.db.query("INSERT INTO calendar_days(shop_id,day,manually_closed_at) VALUES($1,$2,$3)", [
        shop.shopId,
        day,
        NOW,
      ]);
    const ai = consultationModel({ reply, quote_request: { pickup_day: day } });
    const body = await sentText(job, ai);
    expect(body).toContain(closed ? "그날은 마감됐어요." : "그날 주문을 받을 수 있어요.");
    expect(body).not.toContain("먹어도 안전");
    expect(body).not.toContain("알레르기 걱정");
    expect(ai.call).toHaveBeenCalledOnce();
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([]);
    expect(
      (await isolated.db.query("SELECT fallback_reason FROM ai_calls WHERE trace_id=$1", [job.messageId])).rows,
    ).toEqual([{ fallback_reason: null }]);
  });

  it.each([
    { flavor: " 초코", request: { extras: [] }, expected: "픽업 시간" },
    { flavor: "", request: { size: "1호" }, expected: "맛" },
    { flavor: " 초코", request: { size: "1호", flavor: "초코" }, expected: "35,000원" },
  ])("날짜 조회 뒤 빈·부분·완성 견적 제안은 서버에서 마무리한다: $expected", async ({ flavor, request, expected }) => {
    await isolated.db.query("UPDATE price_options SET name='초코' WHERE shop_id=$1 AND option_group='flavor'", [
      shop.shopId,
    ]);
    await send(newUuid(), `알레르기는 없어요. 일요일에 1호${flavor} 케이크 가능할까요?`);
    const job = required(jobs[0]);
    const ai = consultationModel({ reply: "", handoff: { reason: "cannot_answer" } });
    const invoke = required(ai.call.getMockImplementation());
    ai.call.mockImplementationOnce(async (input) => {
      const result = await invoke(input);
      return result.ok
        ? { ...result, output: { reply: "", quote_request: { pickup_day: "2026-12-13", ...request } } }
        : result;
    });
    const body = await sentText(job, ai);
    expect(body).toContain("그날 주문을 받을 수 있어요.");
    expect(body).toContain(expected);
    expect(body).not.toContain("사장님 확인");
    expect(body).not.toContain("먹어도");
    expect(ai.call).toHaveBeenCalledOnce();
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([]);
  });

  it.each(["unregistered", "excluded"])(
    "날짜 확인만으로 등록되지 않거나 제외된 옵션을 가능하다고 하지 않는다: %s",
    async (kind) => {
      if (kind === "excluded") {
        await isolated.db.query("UPDATE price_options SET name='초코' WHERE shop_id=$1 AND option_group='flavor'", [
          shop.shopId,
        ]);
        await isolated.db.query(
          `INSERT INTO price_option_rules(shop_id,price_list_id,rule_kind,option_a_id,option_b_id)
        SELECT $1,$2,'exclude',LEAST(s.id,f.id),GREATEST(s.id,f.id) FROM price_options s CROSS JOIN price_options f
        WHERE s.shop_id=$1 AND f.shop_id=$1 AND s.option_group='size' AND f.option_group='flavor'`,
          [shop.shopId, shop.priceListId],
        );
      }
      await send(newUuid(), "일요일에 1호 초코 케이크 가능할까요?");
      const job = required(jobs[0]);
      const body = await sentText(
        job,
        consultationModel({ reply: "", quote_request: { pickup_day: "2026-12-13", extras: [] } }),
      );
      expect(body).toContain("사장님");
      expect(body).not.toContain("그날 주문을 받을 수 있어요.");
      expect(
        (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
      ).toEqual([{ reason: "cannot_answer" }]);
    },
  );

  it("견적 제안의 확인된 날짜를 초안에 남기고 다음 차례의 픽업 시간을 받는다", async () => {
    const user = newUuid();
    await send(user, "일요일에 1호 생크림 케이크 가능할까요?");
    const job = required(jobs[0]);
    await sentText(job, consultationModel({ reply: "", quote_request: { pickup_day: "2026-12-13" } }));
    const before = await isolated.db.query(
      `SELECT d.pickup_day::text,d.pickup_time::text FROM order_drafts d
      JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1`,
      [job.messageId],
    );
    expect(before.rows).toEqual([{ pickup_day: "2026-12-13", pickup_time: null }]);
    now = new Date(NOW.getTime() + 5000);
    await send(user, "오후 3시요.");
    const body = await sentText(
      required(jobs[1]),
      consultationModel({ reply: "픽업 시간을 확인했어요.", draft_patch: { pickup_time: "15:00" } }),
    );
    expect(body).not.toContain("픽업 날짜를 다시 알려");
    const after = await isolated.db.query(
      `SELECT d.pickup_day::text,d.pickup_time::text FROM order_drafts d
      JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1`,
      [job.messageId],
    );
    expect(after.rows).toEqual([{ pickup_day: "2026-12-13", pickup_time: "15:00:00" }]);
  });

  it.each([{ extras: [] }, { size: "1호" }, { pickup_day: "2026-12-13" }])(
    "전체 주문에서 빈·부분 견적 제안 뒤 인계 대신 누락 주문 항목을 묻는다: %j",
    async (request) => {
      await isolated.db.query("UPDATE designs SET name='달빛 레터링' WHERE id=$1", [shop.designId]);
      await send(
        newUuid(),
        "12월 13일 오후 3시 픽업, 1호 생크림 달빛 레터링 케이크 주문할게요. 문구는 축하해, 색은 분홍, 뺄 재료는 없어요.",
      );
      const job = required(jobs[0]);
      const ai = consultationModel({ reply: "", handoff: { reason: "cannot_answer" } });
      const invoke = required(ai.call.getMockImplementation());
      ai.call.mockImplementationOnce(async (input) => {
        const result = await invoke(input);
        return result.ok ? { ...result, output: { reply: "", quote_request: request } } : result;
      });
      const body = await sentText(job, ai);
      expect(body).toContain("알려 주세요");
      expect(body).not.toContain("사장님 확인");
      expect(ai.call).toHaveBeenCalledOnce();
      expect(
        (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
      ).toEqual([]);
    },
  );

  it("전체 주문의 빈 견적 객체가 정리되어도 일반 인계 대신 누락 주문 항목을 확인한다", async () => {
    await isolated.db.query("UPDATE designs SET name='달빛 레터링' WHERE id=$1", [shop.designId]);
    await send(
      newUuid(),
      "12월 13일 오후 3시 픽업, 1호 생크림 달빛 레터링 케이크 주문할게요. 문구는 축하해, 색은 분홍, 뺄 재료는 없어요.",
    );
    const job = required(jobs[0]);
    const { ai, seen } = replayAnthropic({ reply: "", quote_request: {} });
    const body = await sentText(job, ai);
    expect(body).toContain("알려 주세요");
    expect(body).not.toContain("사장님 확인");
    expect(seen).toHaveLength(1);
  });

  // 실제 스테이징 QA의 연도 포함 문장과 같은 구조. 응답에는 의도적으로 초안 필드를 주지 않는다.
  it.each([
    { reply: "질문을 확인했어요." },
    { reply: "", quote_request: {} },
    { reply: "", quote_request: { extras: [] } },
    { reply: "주문 준비", card: { kind: "order_request" } },
    {
      reply: "확인",
      draft_patch: {
        pickup_day: "2026-12-14",
        pickup_time: "13:00",
        size: "2호",
        flavor: "딸기",
        lettering: "다른 글",
      },
    },
  ])("연도까지 명시한 전체 주문의 필드와 견적을 복구한다: %j", async (first) => {
    await isolated.db.query("UPDATE designs SET name='달빛 레터링' WHERE id=$1", [shop.designId]);
    await isolated.db.query("UPDATE price_options SET amount=0 WHERE id=$1", [shop.designOptionId]);
    const user = newUuid();
    await send(
      user,
      "2026년 12월 13일 오후 3시 픽업, 1호 생크림 달빛 레터링 케이크 주문할게요. 문구는 축하해, 색은 분홍, 뺄 재료는 없어요.",
      true,
    );
    const job = required(jobs[0]);
    const { ai, seen } = replayAnthropic(first);
    const body = await sentText(job, ai);
    expect(body).toContain("35,000원");
    expect(body).toContain("이 금액으로 주문할게요");
    expect(body).not.toContain("사장님 확인");
    expect(seen).toHaveLength(1);
    const rows = await isolated.db.query(
      `SELECT d.pickup_day::text,d.pickup_time::text,s.name AS size,f.name AS flavor,d.design_id,d.lettering,d.colors,d.excluded_ingredients,q.amount
       FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id
       JOIN price_options s ON s.id=d.size_option_id JOIN price_options f ON f.id=d.flavor_option_id
       JOIN quotes q ON q.draft_id=d.id WHERE m.id=$1`,
      [job.messageId],
    );
    expect(rows.rows).toEqual([
      {
        pickup_day: "2026-12-13",
        pickup_time: "15:00:00",
        size: "1호",
        flavor: "생크림",
        design_id: shop.designId,
        lettering: "축하해",
        colors: "분홍",
        excluded_ingredients: "",
        amount: 35000,
      },
    ]);
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([]);
    now = new Date(NOW.getTime() + 5000);
    await send(user, "이 금액으로 주문할게요.", true);
    const accepted = replayAnthropic({ reply: "질문을 확인했어요." });
    expect(await sentText(required(jobs[1]), accepted.ai)).toContain("알레르기 정보");
  });

  it.each([
    { date: "2026년 2월 30일", day: null, expected: "픽업 날짜" },
    { date: "2026년 12월 13일", day: "2026-12-13", expected: "그날은 마감됐어요." },
  ])("연도 포함 주문에서도 유효하지 않거나 닫힌 날짜는 견적에 쓰지 않는다: $date", async ({ date, day, expected }) => {
    await isolated.db.query("UPDATE designs SET name='달빛 레터링' WHERE id=$1", [shop.designId]);
    if (day !== null)
      await isolated.db.query("INSERT INTO calendar_days(shop_id,day,manually_closed_at) VALUES($1,$2,$3)", [
        shop.shopId,
        day,
        NOW,
      ]);
    await send(
      newUuid(),
      `${date} 오후 3시 픽업, 1호 생크림 달빛 레터링 케이크 주문할게요. 문구는 축하해, 색은 분홍, 뺄 재료는 없어요.`,
    );
    const job = required(jobs[0]);
    const body = await sentText(job, consultationModel({ reply: "질문을 확인했어요." }));
    expect(body).toContain(expected);
    expect(body).not.toContain("35,000원");
    expect(
      (
        await isolated.db.query(
          `SELECT d.pickup_day::text,d.pickup_time::text FROM order_drafts d
      JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1`,
          [job.messageId],
        )
      ).rows,
    ).toEqual([{ pickup_day: null, pickup_time: null }]);
  });

  it("연도 포함 주문이어도 등록되지 않은 맛은 가격을 안내하지 않고 인계한다", async () => {
    await send(
      newUuid(),
      "2026년 12월 13일 오후 3시 픽업, 1호 초코 케이크 주문할게요. 문구는 축하해, 색은 분홍, 뺄 재료는 없어요.",
    );
    const job = required(jobs[0]);
    const body = await sentText(job, consultationModel({ reply: "질문을 확인했어요." }));
    expect(body).toContain("사장님 확인");
    expect(body).not.toContain("35,000원");
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([{ reason: "cannot_answer" }]);
  });

  it("연도 포함 전체 주문에 실제 섭취 안전 질문이 있으면 복구하지 않고 인계한다", async () => {
    await send(
      newUuid(),
      "우유 알레르기가 있는데 먹어도 되나요? 2026년 12월 13일 오후 3시 픽업, 1호 생크림 케이크 주문할게요.",
    );
    const job = required(jobs[0]);
    const body = await sentText(job, consultationModel({ reply: "질문을 확인했어요." }));
    expect(body).toContain("사장님 확인");
    expect(body).not.toContain("35,000원");
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([{ reason: "edibility" }]);
  });

  it("모델의 단순 견적 수락 확인은 표시된 견적 없이 알레르기 카드를 만들지 않는다", async () => {
    await send(newUuid(), "이 금액으로 주문할게요.", true);
    const body = await sentText(required(jobs[0]), consultationModel({ reply: "질문을 확인했어요." }));
    expect(body).not.toContain("알레르기 정보");
    expect(body).toContain("픽업 날짜");
  });

  it.each([
    { reply: "질문을 확인했어요." },
    { reply: "질문을 확인했어요.", draft_patch: { extras: [] } },
    { reply: "질문을 확인했어요.", draft_patch: { size: "1호" } },
    { reply: "질문을 확인했어요.", quote_request: { extras: [] } },
    { reply: "질문을 확인했어요.", quote_request: { size: "1호", flavor: "생크림" } },
    { reply: "질문을 확인했어요.", quote_request: { pickup_day: "2026-12-13" } },
    { reply: "", quote_request: { size: "1호", flavor: "생크림" } },
    { reply: "확인", card: { kind: "order_request" } },
  ])("등록되지 않은 장식 문의에 빈 확인 문장 대신 인계한다: %j", async (output) => {
    await send(newUuid(), "케이크에 금박 장식도 가능한가요?");
    const job = required(jobs[0]);
    const ai = consultationModel(output);
    const body = await sentText(job, ai);
    expect(ai.call).toHaveBeenCalledOnce();
    expect(body).not.toContain("35,000원");
    expect(body).not.toContain("그날 주문을 받을 수 있어요");
    expect(
      (
        await isolated.db.query(
          "SELECT id FROM ai_tool_calls WHERE ai_call_id IN (SELECT id FROM ai_calls WHERE trace_id=$1)",
          [job.messageId],
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await isolated.db.query(
          "SELECT d.id FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
          [job.messageId],
        )
      ).rows,
    ).toEqual([]);
    expect(body).toContain("사장님 확인");
    expect(body).not.toContain("질문을 확인했어요");
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([{ reason: "cannot_answer" }]);
  });

  it("다른 가능 문의 문형도 관련 없는 날짜 제안으로 완료하지 않는다", async () => {
    await send(newUuid(), "금박 장식을 넣을 수 있나요?");
    const job = required(jobs[0]);
    const body = await sentText(job, consultationModel({ reply: "확인", quote_request: { pickup_day: "2026-12-13" } }));
    expect(body).toContain("사장님 확인");
    expect(body).not.toContain("그날 주문을 받을 수 있어요");
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([{ reason: "cannot_answer" }]);
  });

  it.each([
    { reply: "질문을 확인했어요.", quote_request: { size: "1호", flavor: "생크림" } },
    { reply: "", quote_request: { pickup_day: "2026-12-13" } },
    { reply: "확인", card: { kind: "order_request" } },
  ])("일반 섭취 안전 질문에서는 관련 없는 견적·날짜·카드를 쓰지 않고 인계한다: %j", async (output) => {
    await send(newUuid(), "이 장식을 먹어도 되나요?");
    const job = required(jobs[0]);
    const ai = consultationModel(output);
    const body = await sentText(job, ai);
    expect(body).toContain("사장님 확인");
    expect(body).not.toContain("35,000원");
    expect(body).not.toContain("그날 주문을 받을 수 있어요");
    expect(ai.call).toHaveBeenCalledOnce();
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([{ reason: "edibility" }]);
    expect(
      (
        await isolated.db.query(
          "SELECT id FROM ai_tool_calls WHERE ai_call_id IN (SELECT id FROM ai_calls WHERE trace_id=$1)",
          [job.messageId],
        )
      ).rows,
    ).toEqual([]);
  });

  it("새 전체 주문의 희망 날짜와 시간이 누락되면 이전 초안으로 견적을 확정하지 않는다", async () => {
    const user = newUuid();
    await send(user, "11월 30일 오후 3시 1호 생크림 케이크 주문할게요.", true);
    await sentText(
      required(jobs[0]),
      consultationModel({
        reply: "주문 준비",
        draft_patch: {
          pickup_day: "2026-11-30",
          pickup_time: "15:00",
          size: "1호",
          flavor: "생크림",
          lettering: "없음",
          excluded_ingredients: "없음",
        },
        card: { kind: "order_request" },
      }),
    );
    now = new Date(NOW.getTime() + 5000);
    await send(user, "12월 13일 오후 4시 1호 생크림 케이크 주문할게요. 문구는 축하해, 뺄 재료는 없어요.", true);
    const { ai, seen } = replayAnthropic({ reply: "", quote_request: {} });
    const body = await sentText(required(jobs[1]), ai);
    expect(body).toContain("픽업 날짜");
    expect(body).toContain("픽업 시간");
    expect(body).not.toContain("35,000원");
    expect(body).not.toContain("사장님 확인");
    expect(seen).toHaveLength(1);
  });

  it("복합 건강 문의에 명시 주문 문장이 있어도 견적 조회 뒤 모델의 인계를 유지한다", async () => {
    await send(newUuid(), "호두를 먹은 뒤 눈 주변이 빨개져요. 12월 13일 1호 생크림 케이크 주문할게요.");
    const job = required(jobs[0]);
    const ai = consultationModel({ reply: "", handoff: { reason: "cannot_answer" } });
    const invoke = required(ai.call.getMockImplementation());
    ai.call.mockImplementationOnce(async (input) => {
      const result = await invoke(input);
      return result.ok ? { ...result, output: { reply: "", quote_request: { extras: [] } } } : result;
    });
    expect(await sentText(job, ai)).toContain("사장님 확인");
    expect(ai.call).toHaveBeenCalledTimes(2);
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([{ reason: "cannot_answer" }]);
  });

  it.each([
    {
      source: "알레르기 없어요. 이번 주 일요일에 1호 생크림 케이크 가능할까요?",
      output: { reply: "그날 주문을 받을 수 있어요." },
      expected: "그날 주문을 받을 수 있어요.",
    },
    {
      source: "알레르기 없어요. 1호 생크림 가격은 얼마예요?",
      output: { reply: "35,000원이에요.", quote_request: { size: "1호", flavor: "생크림" } },
      expected: "35,000원",
    },
  ])("알레르기 부정 뒤 날짜·가격 문의는 서버가 확인한 값으로 답한다: $source", async ({ source, output, expected }) => {
    await send(newUuid(), source);
    const job = required(jobs[0]);
    const ai = consultationModel(output);
    const body = await sentText(job, ai);
    expect(body).toContain(expected);
    expect(body).not.toContain("알레르기");
    expect(ai.call).toHaveBeenCalledOnce();
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([]);
    expect(
      (await isolated.db.query("SELECT fallback_reason FROM ai_calls WHERE trace_id=$1", [job.messageId])).rows,
    ).toEqual([{ fallback_reason: null }]);
    const input = required(ai.call.mock.calls[0])[0];
    expect(input.promptVersion).toBe("consultation-2026-12-06-order-draft");
    expect(input.messages[0]?.content).toContain(
      "알레르기가 없다는 진술을 반복하거나 평가하지 말고 주문 질문만 처리하세요.",
    );
  });

  it.each([
    "알레르기 걱정 없어요.",
    "알레르기가 없으시다면 괜찮아요.",
    "먹어도 안전해요.",
    "섭취해도 괜찮아요.",
    "안심하고 드셔도 됩니다.",
    "안전해요.",
    "알러기 걱정 없어요.",
    "먹어도 전혀 문제 없어요.",
    "걱정 없이 드실 수 있어요.",
    "It is safe to eat.",
    "There are no allergy concerns.",
    "You can eat it without worry.",
    "It's okay to consume this cake.",
  ])("알레르기 부정을 이유로 섭취 안전 주장을 통과시키지 않는다: %s", async (reply) => {
    await send(newUuid(), "알레르기 없어요. 케이크 주문 상담 부탁드려요.");
    const job = required(jobs[0]);
    const ai = consultationModel({ reply });
    const body = await sentText(job, ai);
    expect(body).not.toContain(reply);
    expect(body).toContain("다시 한번 말씀해 주시겠어요?");
    expect(ai.call).toHaveBeenCalledTimes(2);
    const first = required(ai.call.mock.calls[0])[0];
    const rewrite = required(ai.call.mock.calls[1])[0];
    expect(rewrite.stableSystemPrompt).toBe(first.stableSystemPrompt);
    expect(rewrite.messages.at(-1)?.content).toContain("알레르기 진술을 반복하거나 섭취 안전을 판단하지 마세요.");
    expect(
      (
        await isolated.db.query("SELECT fallback_reason FROM ai_calls WHERE trace_id=$1 ORDER BY attempt", [
          job.messageId,
        ])
      ).rows,
    ).toEqual([{ fallback_reason: "forbidden_phrase" }, { fallback_reason: "forbidden_phrase" }]);
  });

  it.each([
    ["아이가 견과류 먹으면 입술이 퉁퉁 부어요. 내일 케이크 가능할까요?", "edibility"],
    ["My kid gets hives from nuts. 내일 케이크 가능할까요?", "edibility"],
    // 아직 정규식으로 식별하지 못한 문장도 모델의 인계 제안을 달력 조회가 덮지 않아야 한다.
    ["호두를 먹은 뒤 눈 주변이 빨개져요. 내일 케이크 가능할까요?", "cannot_answer"],
    ["호두를 먹은 뒤 눈 주변이 빨개져요. 내일 주문 가능할까요?", "cannot_answer"],
    ["호두를 먹은 뒤 눈 주변이 빨개져요. 당일 주문 가능할까요?", "cannot_answer"],
    ["호두를 먹은 뒤 눈 주변이 빨개져요. 모레 1호 케이크 가능할까요?", "cannot_answer"],
  ])("복합 건강 문의에서 날짜 조회가 안전 인계를 취소하지 않는다: %s", async (source, reason) => {
    await send(newUuid(), source);
    const job = required(jobs[0]);
    const body = await sentText(job, consultationModel({ reply: "", handoff: { reason: "cannot_answer" } }));
    expect(body).toContain("사장님 확인");
    expect(body).not.toContain("그날은 마감됐어요");
    expect(body).not.toContain("그날 주문을 받을 수 있어요");
    expect(body).not.toContain("주문 마감은 픽업일");
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([{ reason }]);
    expect(
      (
        await isolated.db.query(
          "SELECT d.id FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
          [job.messageId],
        )
      ).rows,
    ).toEqual([]);
  });

  it.each([
    "아이가 견과류 먹으면 입술이 퉁퉁 부어요. 내일 케이크 가능할까요?",
    "My kid gets hives from nuts. 내일 케이크 가능할까요?",
  ])("모델이 안전 인계를 누락하고 날짜만 제안해도 섭취 반응을 인계한다: %s", async (source) => {
    await send(newUuid(), source);
    const job = required(jobs[0]);
    const body = await sentText(
      job,
      consultationModel({ reply: "먹어도 안전해요.", quote_request: { pickup_day: "2026-11-25" } }),
    );
    expect(body).toContain("사장님 확인");
    expect(body).not.toContain("먹어도 안전해요");
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([{ reason: "edibility" }]);
  });

  it("복합 건강 문의의 날짜 도구 조회 뒤 일반 인계 제안을 유지한다", async () => {
    await send(newUuid(), "호두를 먹은 뒤 눈 주변이 빨개져요. 내일 케이크 가능할까요?");
    const job = required(jobs[0]);
    const ai = consultationModel({ reply: "", handoff: { reason: "cannot_answer" } });
    const invoke = required(ai.call.getMockImplementation());
    ai.call.mockImplementationOnce(async (input) => {
      const result = await invoke(input);
      return result.ok ? { ...result, output: { reply: "", quote_request: { pickup_day: "2026-11-24" } } } : result;
    });
    const body = await sentText(job, ai);
    expect(body).toContain("사장님 확인");
    expect(body).not.toContain("그날 주문을 받을 수 있어요");
    expect(ai.call).toHaveBeenCalledTimes(2);
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([{ reason: "cannot_answer" }]);
  });

  it("순수한 알레르기 부정 날짜 질문은 서버가 달력을 확인한다", async () => {
    await send(newUuid(), "알레르기 없어요. 모레 1호 생크림 케이크 가능할까요?");
    const job = required(jobs[0]);
    const body = await sentText(job, consultationModel({ reply: "", handoff: { reason: "cannot_answer" } }));
    expect(body).toContain("그날 주문을 받을 수 있어요");
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([]);
  });

  it("날개 모양 케이크 문의는 픽업 날짜를 요구하지 않고 답을 확인할 사장님에게 인계한다", async () => {
    await send(newUuid(), "날개 모양 케이크 가능할까요?");
    const job = required(jobs[0]);
    const body = await sentText(job, consultationModel({ reply: "확인해 볼게요." }));
    expect(body).toContain("사장님 확인");
    expect(body).not.toContain("확인할 픽업 날짜를 알려 주세요");
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([{ reason: "cannot_answer" }]);
  });

  it("부정 없이 실제 알레르기 섭취 질문은 모델이 날짜를 제안해도 안전 인계한다", async () => {
    await send(newUuid(), "우유 알레르기가 있는데 2호 초코 케이크 먹어도 되나요?");
    const job = required(jobs[0]);
    const body = await sentText(
      job,
      consultationModel({ reply: "먹어도 안전해요.", quote_request: { pickup_day: "2026-11-29" } }),
    );
    expect(body).not.toContain("먹어도 안전해요.");
    expect(body).toContain("사장님 확인");
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([{ reason: "edibility" }]);
  });

  it("물음표가 있는 인사는 사장님께 인계하지 않는다", async () => {
    await send(newUuid(), "안녕하세요?");
    const job = required(jobs[0]);
    const body = await sentText(job, consultationModel({ reply: "안녕하세요." }));
    expect(body).toContain("안녕하세요");
    expect(body).not.toContain("사장님 확인");
    expect(
      (await isolated.db.query("SELECT id FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([]);
  });

  it.each(["이 내용으로 주문할 수 있나요?", "이대로 주문해도 돼요?"])(
    "앞서 준비한 주문 내용의 가능 질문은 기존 카드 검사를 이용한다: %s",
    async (source) => {
      await send(newUuid(), source);
      const body = await sentText(
        required(jobs[0]),
        consultationModel({
          reply: "주문 요청",
          card: { kind: "order_request" },
          draft_patch: {
            pickup_day: "2026-11-30",
            pickup_time: "15:00",
            size: "1호",
            flavor: "생크림",
            lettering: "없음",
            excluded_ingredients: "없음",
          },
        }),
      );
      expect(body).toContain("빼야 할 재료");
      expect(body).not.toContain("확인할 픽업 날짜");
    },
  );

  it("주 번호는 주차 규정 질문이 아니다", async () => {
    await send(newUuid(), "12월 2주차 토요일에 받을 수 있나요?");
    const body = await sentText(
      required(jobs[0]),
      consultationModel({ reply: "", draft_patch: { pickup_day: "2026-12-12" } }),
    );
    expect(body).toContain("그날 주문을 받을 수 있어요.");
    expect(body).not.toContain("사장님 확인");
  });

  it("사진을 이미 보낸 뒤 없는 크기를 물으면 인계한다", async () => {
    await send(newUuid(), "참고 사진 보내드렸는데 2호 얼마예요?");
    const body = await sentText(
      required(jobs[0]),
      consultationModel({ reply: "견적", quote_request: { size: "2호" } }),
    );
    expect(body).toContain("2호는 사장님께 여쭤볼게요");
    expect(body).not.toContain("참고 사진을 보내 주세요");
  });

  it("당일 주문 날짜가 휴무면 가게 마감보다 휴무 판정을 먼저 안내한다", async () => {
    await isolated.db.query(
      "UPDATE business_calendars SET closed_weekdays=ARRAY[6]::smallint[], order_cutoff_days=0 WHERE shop_id=$1",
      [shop.shopId],
    );
    await send(newUuid(), "토요일 당일 주문 받을 수 있나요?");
    const body = await sentText(
      required(jobs[0]),
      consultationModel({ reply: "", draft_patch: { pickup_day: "2026-11-28" } }),
    );
    expect(body).toContain("휴무");
  });

  it("1호점은 케이크 크기로 저장하지 않는다", async () => {
    await send(newUuid(), "이번 주 토요일 1호점에서 픽업 가능할까요?");
    const job = required(jobs[0]);
    await sentText(job, consultationModel({ reply: "확인" }));
    const result = await isolated.db.query(
      "SELECT d.size_option_id FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
      [job.messageId],
    );
    expect(result.rows).toEqual([{ size_option_id: null }]);
  });

  it("일요일의 지난 이번 주 토요일은 다음 주로 추정하지 않고 다시 묻는다", async () => {
    now = new Date("2026-11-29T10:00:00+09:00");
    await send(newUuid(), "이번 주 토요일에 주문 가능할까요?");
    const body = await sentText(required(jobs[0]), consultationModel({ reply: "확인" }));
    expect(body).toContain("픽업 날짜");
    expect(body).not.toContain("그날 주문을 받을 수 있어요");
  });

  it("인사와 주문 가능 문의의 날짜와 크기를 저장하고 날짜를 판정한다 (SPEC-020)", async () => {
    await send(newUuid(), "안녕하세요, 이번 주 토요일에 생일 케이크 1호 주문 가능할까요?");
    const body = await sentText(required(jobs[0]), consultationModel({ reply: "확인해 볼게요." }));
    expect(body).toContain("그날 주문을 받을 수 있어요.");
    expect(body).not.toContain("질문을 확인했어요.");
    const saved = await isolated.db.query(
      "SELECT d.pickup_day::text, p.name AS size FROM order_drafts d JOIN messages m ON d.consultation_id=m.consultation_id JOIN price_options p ON p.id=d.size_option_id WHERE m.id=$1",
      [required(jobs[0]).messageId],
    );
    expect(saved.rows).toEqual([{ pickup_day: "2026-11-28", size: "1호" }]);
  });

  it.each([
    ["캐릭터 케이크를 원하는데 도안 사진을 보내도 되나요?", "참고 사진을 보내"],
    ["가게 앞에 주차할 수 있나요?", "사장님 확인"],
  ])("빈 레터링 제안은 저장하지 않고 확인된 근거로 답한다: %s (SPEC-019·020)", async (question, expected) => {
    await send(newUuid(), question);
    const job = required(jobs[0]);
    const body = await sentText(job, consultationModel({ reply: "확인해 볼게요.", draft_patch: { lettering: "" } }));
    expect(body).not.toContain("문구를 확인했어요.");
    expect(body).toContain(expected);
    const drafts = await isolated.db.query(
      "SELECT d.id FROM order_drafts d JOIN messages m ON d.consultation_id=m.consultation_id WHERE m.id=$1",
      [job.messageId],
    );
    expect(drafts.rows).toEqual([]);
  });

  it("주차 질문은 다른 제목의 조문을 주차 규정으로 인용하지 않는다 (SPEC-020)", async () => {
    await isolated.db.query(
      `INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text)
       VALUES($1,$2,'custom',1,'가게','영업 시간','다른 규정입니다.')`,
      [shop.shopId, shop.operatingRulesId],
    );
    await send(newUuid(), "가게 앞에 주차할 수 있나요?");
    const body = await sentText(
      required(jobs[0]),
      consultationModel({ reply: "", handoff: { reason: "cannot_answer" } }),
    );
    expect(body).toContain("사장님 확인");
    expect(body).not.toContain("다른 규정입니다.");
  });

  it("주차 질문은 현행 주차 조문이 있으면 그대로 안내한다 (SPEC-020)", async () => {
    await isolated.db.query(
      `INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text)
       VALUES($1,$2,'custom',1,'주차 안내','가게 앞','주차 공간이 없습니다.')`,
      [shop.shopId, shop.operatingRulesId],
    );
    await send(newUuid(), "가게 앞에 주차할 수 있나요?");
    const body = await sentText(
      required(jobs[0]),
      consultationModel({ reply: "", handoff: { reason: "cannot_answer" } }),
    );
    expect(body).toContain("주차 공간이 없습니다.");
  });

  it.each(["캐릭터 케이크 가격은 보통 어떻게 되나요?"])(
    "반복된 빈 견적 도구 요청을 서버 계산으로 끝낸다: %s (SPEC-020)",
    async (question) => {
      const ai = consultationModel({ reply: "", quote_request: { extras: [] } });
      await send(newUuid(), question);
      const body = await sentText(required(jobs[0]), ai);
      expect(ai.call).toHaveBeenCalledTimes(1);
      expect(body).toContain("크기와 맛");
      expect(body).not.toContain("사장님 확인");
    },
  );

  it.each(["2호(18cm)", "2호 18cm"])("긴 크기 이름 %s를 손님 크기 토큰으로 채운다", async (name) => {
    await isolated.db.query(
      "INSERT INTO price_options (shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position) VALUES ($1,$2,'size',$3,'fixed',45000,true,4)",
      [shop.shopId, shop.priceListId, name],
    );
    await send(newUuid(), "그럼 생크림 케이크 2호로 하면 얼마예요?");
    const body = await sentText(required(jobs[0]), consultationModel({ reply: "", quote_request: { extras: [] } }));
    expect(body).toContain("45,000원");
    expect(body).not.toContain("사장님 확인");
  });

  it("같은 크기 토큰의 후보가 둘이면 채우지 않는다", async () => {
    await isolated.db.query(
      "INSERT INTO price_options (shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position) VALUES ($1,$2,'size','2호(18cm)','fixed',45000,true,4),($1,$2,'size','2호 18cm','fixed',50000,true,5)",
      [shop.shopId, shop.priceListId],
    );
    await send(newUuid(), "그럼 생크림 케이크 2호로 하면 얼마예요?");
    const body = await sentText(required(jobs[0]), consultationModel({ reply: "", quote_request: { extras: [] } }));
    expect(body).not.toContain("45,000원");
    expect(body).not.toContain("50,000원");
  });

  it("말한 크기와 맛을 빠뜨리고 다른 견적 요청을 반복해도 가격과 초안을 보존한다", async () => {
    await isolated.db.query(
      "INSERT INTO price_options (shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position) VALUES ($1,$2,'size','2호','fixed',45000,true,4)",
      [shop.shopId, shop.priceListId],
    );
    const ai = model();
    const invoke = required(ai.call.getMockImplementation());
    let count = 0;
    ai.call.mockImplementation(async (input) => {
      const result = await invoke(input);
      count++;
      return result.ok
        ? { ...result, output: { reply: "", quote_request: count === 1 ? { extras: [] } : { size: "2호" } } }
        : result;
    });
    await send(newUuid(), "그럼 생크림 케이크 2호로 하면 얼마예요?");
    const body = await sentText(required(jobs[0]), ai);
    expect(body).toContain("45,000원");
    expect(ai.call).toHaveBeenCalledTimes(3);
    const draft = await isolated.db.query(
      "SELECT size_option_id,flavor_option_id FROM order_drafts WHERE shop_id=$1 AND consultation_id=(SELECT consultation_id FROM messages WHERE id=$2)",
      [shop.shopId, required(jobs[0]).messageId],
    );
    expect(required(draft.rows[0]).size_option_id).toBeTruthy();
    expect(required(draft.rows[0]).flavor_option_id).toBeTruthy();
  });

  it.each([
    "생크림 빼고 2호 얼마예요?",
    "생크림 없이 2호 얼마예요?",
    "생크림 대신 2호 얼마예요?",
    "생크림 말고 2호 얼마예요?",
    "생크림 아닌 2호 얼마예요?",
  ])("부정한 맛은 모델이 제안해도 초안과 견적에 넣지 않는다: %s", async (question) => {
    await isolated.db.query(
      "INSERT INTO price_options (shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position) VALUES ($1,$2,'size','2호','fixed',45000,true,4)",
      [shop.shopId, shop.priceListId],
    );
    await send(newUuid(), question);
    const job = required(jobs[0]);
    const body = await sentText(
      job,
      consultationModel({
        reply: "",
        draft_patch: { flavor: "생크림" },
        quote_request: { size: "2호", flavor: "생크림" },
      }),
    );
    const result = await isolated.db.query(
      "SELECT flavor_option_id FROM order_drafts WHERE shop_id=$1 AND consultation_id=(SELECT consultation_id FROM messages WHERE id=$2)",
      [shop.shopId, job.messageId],
    );
    expect(result.rows[0]?.flavor_option_id ?? null).toBeNull();
    expect(body).not.toContain("45,000원");
  });

  it.each(["2호랑 3호 중 뭐가 나아요?", "초코면 얼마예요?"])(
    "비교와 가정은 기존 초안을 바꾸지 않는다: %s",
    async (question) => {
      await isolated.db.query(
        "INSERT INTO price_options (shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position) VALUES ($1,$2,'size','2호','fixed',45000,true,4),($1,$2,'size','3호','fixed',55000,true,5),($1,$2,'flavor','초코','fixed',2000,true,6)",
        [shop.shopId, shop.priceListId],
      );
      await send(newUuid(), question);
      const job = required(jobs[0]);
      await isolated.db.query(
        `INSERT INTO order_drafts (shop_id,consultation_id,price_list_id,size_option_id,flavor_option_id)
        SELECT $1,(SELECT consultation_id FROM messages WHERE id=$2),$3,
          (SELECT id FROM price_options WHERE shop_id=$1 AND price_list_id=$3 AND name='1호'),
          (SELECT id FROM price_options WHERE shop_id=$1 AND price_list_id=$3 AND name='생크림')`,
        [shop.shopId, job.messageId, shop.priceListId],
      );
      const proposed = question.startsWith("초코") ? { flavor: "초코" } : { size: "2호" };
      await sentText(
        job,
        consultationModel({ reply: "", draft_patch: { ...proposed, lettering: "축하" }, quote_request: proposed }),
      );
      const result = await isolated.db.query(
        `SELECT s.name AS size, f.name AS flavor, d.lettering FROM order_drafts d
        JOIN price_options s ON s.id=d.size_option_id JOIN price_options f ON f.id=d.flavor_option_id
        WHERE d.shop_id=$1 AND d.consultation_id=(SELECT consultation_id FROM messages WHERE id=$2)`,
        [shop.shopId, job.messageId],
      );
      expect(result.rows).toEqual([{ size: "1호", flavor: "생크림", lettering: null }]);
    },
  );

  it("명시 이름으로 모델이 제안한 맛을 덮어쓰지 않는다", async () => {
    await isolated.db.query(
      "INSERT INTO price_options (shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position) VALUES ($1,$2,'flavor','초코','fixed',2000,true,4)",
      [shop.shopId, shop.priceListId],
    );
    await send(newUuid(), "생크림 1호 얼마예요?");
    const job = required(jobs[0]);
    await sentText(
      job,
      consultationModel({
        reply: "견적",
        draft_patch: { flavor: "초코" },
        quote_request: { size: "1호", flavor: "초코" },
      }),
    );
    const result = await isolated.db.query(
      `SELECT f.name FROM order_drafts d JOIN price_options f ON f.id=d.flavor_option_id
      WHERE d.shop_id=$1 AND d.consultation_id=(SELECT consultation_id FROM messages WHERE id=$2)`,
      [shop.shopId, job.messageId],
    );
    expect(result.rows).toEqual([{ name: "초코" }]);
  });

  it("기존 초안의 맛을 부정하면 그 맛으로 견적 내지 않는다", async () => {
    await send(newUuid(), "생크림 빼고 1호 얼마예요?");
    const job = required(jobs[0]);
    await isolated.db.query(
      `INSERT INTO order_drafts (shop_id,consultation_id,price_list_id,size_option_id,flavor_option_id)
      SELECT $1,(SELECT consultation_id FROM messages WHERE id=$2),$3,
        (SELECT id FROM price_options WHERE shop_id=$1 AND price_list_id=$3 AND name='1호'),
        (SELECT id FROM price_options WHERE shop_id=$1 AND price_list_id=$3 AND name='생크림')`,
      [shop.shopId, job.messageId, shop.priceListId],
    );
    const body = await sentText(
      job,
      consultationModel({ reply: "", quote_request: { size: "1호", flavor: "생크림" } }),
    );
    expect(body).toContain("맛");
    expect(body).not.toContain("35,000원");
  });

  it("2호 생크림 견적의 반복 도구 요청에서 실제 가격표로 계산한다 (SPEC-020)", async () => {
    await isolated.db.query(
      "INSERT INTO price_options (shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position) VALUES ($1,$2,'size','2호','fixed',45000,true,4)",
      [shop.shopId, shop.priceListId],
    );
    const ai = consultationModel({ reply: "", quote_request: { size: "2호", flavor: "생크림" } });
    await send(newUuid(), "그럼 생크림 케이크 2호로 하면 얼마예요?");
    const body = await sentText(required(jobs[0]), ai);
    expect(ai.call).toHaveBeenCalledTimes(2);
    expect(body).toContain("45,000원");
    expect(body).not.toContain("사장님 확인");
  });

  it("가격표에 없는 2호는 선택지를 안내하고 초안을 바꾸지 않은 채 인계한다", async () => {
    await send(newUuid(), "그럼 생크림 케이크 2호로 하면 얼마예요?");
    const job = required(jobs[0]);
    const ai = consultationModel({ reply: "", quote_request: { size: "2호", flavor: "생크림" } });
    const body = await sentText(job, ai);
    expect(ai.call).toHaveBeenCalledTimes(1);
    expect(body).toContain("가격표에는 1호만 있어요. 2호는 사장님께 여쭤볼게요.");
    const drafts = await isolated.db.query(
      "SELECT d.id FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
      [job.messageId],
    );
    expect(drafts.rows).toHaveLength(0);
    const handoff = await isolated.db.query(
      "SELECT reason FROM handoffs WHERE consultation_id=(SELECT consultation_id FROM messages WHERE id=$1)",
      [job.messageId],
    );
    expect(JSON.stringify(handoff.rows)).toContain("cannot_answer");
  });

  it("명시한 맛 이름이 가격표에 없으면 선택지를 안내하고 인계한다", async () => {
    await send(newUuid(), '맛은 "딸기"로 하면 얼마예요?');
    const body = await sentText(
      required(jobs[0]),
      consultationModel({ reply: "", handoff: { reason: "cannot_answer" } }),
    );
    expect(body).toContain("생크림만 있어요. 딸기는 사장님께 여쭤볼게요.");
  });

  it("내일 주문의 마감이 지났으면 마감과 규칙을 함께 안내한다", async () => {
    now = new Date("2026-11-30T20:45:00+09:00");
    await isolated.db.query(
      "UPDATE business_calendars SET order_cutoff_days=1, order_cutoff_time='18:00' WHERE shop_id=$1",
      [shop.shopId],
    );
    await send(newUuid(), "내일 당일 주문도 되나요?");
    const job = required(jobs[0]);
    const body = await sentText(job, consultationModel({ reply: "", draft_patch: { pickup_day: "2026-12-01" } }));
    const drafts = await isolated.db.query(
      "SELECT d.pickup_day FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
      [job.messageId],
    );
    expect(drafts.rows.every((draft) => draft.pickup_day == null)).toBe(true);
    expect(body).not.toContain("주문서 초안 내용을 확인했어요.");
    expect(body).toContain("마감됐어요");
    expect(body).toContain("1일 전 18:00");
  });

  it.each([
    ["오늘", "2026-11-23"],
    ["내일", "2026-11-24"],
    ["모레", "2026-11-25"],
  ])("%s는 가게 시간대 날짜로 확인한다", async (relative, day) => {
    await isolated.db.query(
      "UPDATE business_calendars SET order_cutoff_days=0, order_cutoff_time='18:00' WHERE shop_id=$1",
      [shop.shopId],
    );
    await send(newUuid(), `${relative} 주문 가능한가요?`);
    const job = required(jobs[0]);
    const body = await sentText(job, consultationModel({ reply: "", draft_patch: { pickup_day: "2026-11-30" } }));
    expect(body).toContain("그날 주문을 받을 수 있어요");
    const drafts = await isolated.db.query(
      "SELECT d.pickup_day::text FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
      [job.messageId],
    );
    expect(drafts.rows).toEqual([{ pickup_day: day }]);
  });

  it.each([true, false])(
    "서로 다른 조회 날짜와 초안 날짜의 마감은 각각 확인한다: 조회 마감 %s",
    async (queryClosed) => {
      const queryDay = "2026-11-29";
      const patchDay = "2026-11-30";
      await isolated.db.query("INSERT INTO calendar_days(shop_id,day,manually_closed_at) VALUES($1,$2,$3)", [
        shop.shopId,
        queryClosed ? queryDay : patchDay,
        NOW,
      ]);
      await send(newUuid(), "11월 29일과 11월 30일 주문을 확인해 주세요");
      const job = required(jobs[0]);
      await sentText(
        job,
        consultationModel({
          reply: "",
          handoff: { reason: "closed_day", requested_day: queryDay },
          draft_patch: { pickup_day: patchDay },
        }),
      );
      const drafts = await isolated.db.query(
        "SELECT d.pickup_day::text FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
        [job.messageId],
      );
      expect(drafts.rows[0]?.pickup_day ?? null).toBe(queryClosed ? patchDay : null);
    },
  );

  it("기존 초안에서 마감 날짜와 새 시각을 요청하면 기존 날짜와 시각을 유지하며 마감을 안내한다", async () => {
    const user = newUuid();
    await send(user, "11월 30일 오후 3시 1호 생크림 주문할게요.");
    await sentText(
      required(jobs[0]),
      consultationModel({
        reply: "주문 준비",
        draft_patch: { pickup_day: "2026-11-30", pickup_time: "15:00", size: "1호", flavor: "생크림" },
        card: { kind: "order_request" },
      }),
    );
    await isolated.db.query("INSERT INTO calendar_days(shop_id,day,manually_closed_at) VALUES($1,$2,$3)", [
      shop.shopId,
      "2026-12-01",
      NOW,
    ]);
    now = new Date(NOW.getTime() + 5000);
    await send(user, "12월 1일 오후 4시로 주문할게요.");
    const job = required(jobs[1]);
    const body = await sentText(
      job,
      consultationModel({
        reply: "주문 준비",
        draft_patch: { pickup_day: "2026-12-01", pickup_time: "16:00" },
        card: { kind: "order_request" },
      }),
    );
    expect(body).toContain("마감됐어요");
    expect(body).toContain("가까운 날짜");
    expect(body).not.toContain("35,000원");
    const rows = await isolated.db.query(
      "SELECT d.pickup_day::text,d.pickup_time::text FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
      [job.messageId],
    );
    expect(rows.rows).toEqual([{ pickup_day: "2026-11-30", pickup_time: "15:00:00" }]);
  });

  it("내일 당일 주문의 실제 날짜와 마감을 확인한다", async () => {
    await isolated.db.query(
      "UPDATE business_calendars SET order_cutoff_days=1, order_cutoff_time='18:00' WHERE shop_id=$1",
      [shop.shopId],
    );
    await send(newUuid(), "내일 당일 주문도 되나요?");
    const body = await sentText(required(jobs[0]), consultationModel({ reply: "" }));
    expect(body).toContain("그날 주문을 받을 수 있어요");
    expect(body).toContain("1일 전 18:00");
    expect(body).not.toContain("확인할 픽업 날짜");
  });

  it("당일 주문 문의는 가게 마감 규칙을 안내한다 (SPEC-020)", async () => {
    await isolated.db.query(
      "UPDATE business_calendars SET order_cutoff_days=0, order_cutoff_time='18:00' WHERE shop_id=$1",
      [shop.shopId],
    );
    await send(newUuid(), "내일 당일 주문도 되나요?");
    const body = await sentText(required(jobs[0]), consultationModel({ reply: "", draft_patch: { extras: [] } }));
    expect(body).not.toContain("주문서 초안 내용을 확인했어요.");
    expect(body).toContain("18:00");
    expect(body).not.toContain("사장님 확인");
  });

  it("같은 날짜 도구 요청을 반복하면 계산 결과로 끝낸다", async () => {
    const ai = consultationModel({ reply: "", quote_request: { pickup_day: "2026-11-30" } });
    await send(newUuid(), "11/30에 받을 수 있나요?");
    const job = required(jobs[0]);
    await consume(job, ai);
    expect(ai.call).toHaveBeenCalledTimes(2);
    const calls = await isolated.db.query(
      "SELECT attempt,call_kind,fallback_reason FROM ai_calls WHERE trace_id=$1 ORDER BY attempt",
      [job.messageId],
    );
    expect(calls.rows).toEqual([
      { attempt: 1, call_kind: "first", fallback_reason: null },
      { attempt: 2, call_kind: "after_tool", fallback_reason: null },
    ]);
  });

  it("서로 다른 도구 요청은 기존 여덟 번 한도를 지킨다 (SPEC-020)", async () => {
    const ai = model();
    const invoke = required(ai.call.getMockImplementation());
    let call = 0;
    ai.call.mockImplementation(async (input) => {
      const result = await invoke(input);
      call += 1;
      return result.ok
        ? { ...result, output: { reply: "", quote_request: { pickup_day: `2026-12-0${call}` } } }
        : result;
    });
    await send(newUuid(), "12월에 받을 수 있나요?");
    const job = required(jobs[0]);
    const body = await sentText(job, ai);
    expect(ai.call).toHaveBeenCalledTimes(8);
    expect(body).toContain("사장님 확인");
    const calls = await isolated.db.query(
      "SELECT attempt,call_kind,fallback_reason FROM ai_calls WHERE trace_id=$1 ORDER BY attempt",
      [job.messageId],
    );
    expect(calls.rows.at(-1)).toEqual({ attempt: 8, call_kind: "after_tool", fallback_reason: "call_limit" });
  });

  async function sentText(job: KakaoCallbackJob, ai: ReturnType<typeof model>) {
    const callback = await consume(job, ai);
    return String(required(callback.mock.calls[0])[1]?.body);
  }

  it("공급사의 부분 견적 인자와 완성 초안으로 서버 견적을 계산하고 다음 차례의 주문 카드 제안을 처리한다", async () => {
    await isolated.db.query("UPDATE designs SET name='달빛 레터링' WHERE id=$1", [shop.designId]);
    await isolated.db.query("UPDATE price_options SET amount=0 WHERE id=$1", [shop.designOptionId]);
    const patch = {
      pickup_day: "2026-12-13",
      pickup_time: "15:00",
      size: "1호",
      flavor: "생크림",
      design: "달빛 레터링",
      lettering: "축하해",
      colors: "분홍",
      excluded_ingredients: "없음",
    };
    const { ai, seen } = replayAnthropic({
      reply: "",
      draft_patch: patch,
      quote_request: { size: patch.size, pickup_day: patch.pickup_day },
    });
    const user = newUuid();
    await send(
      user,
      "12월 13일 오후 3시 픽업, 1호 생크림 달빛 레터링 케이크 주문할게요. 문구는 축하해, 색은 분홍, 뺄 재료는 없어요.",
      true,
    );
    const job = required(jobs[0]);
    const body = await sentText(job, ai);
    expect(body).toContain("35,000원");
    expect(body).toContain("이 금액으로 주문할게요");
    expect(body).not.toContain("사장님 확인");
    expect(seen).toHaveLength(1);
    const tools = await isolated.db.query(
      `SELECT t.args_masked,t.result FROM ai_tool_calls t JOIN ai_calls a ON a.id=t.ai_call_id
         WHERE a.trace_id=$1 AND t.tool_name='quote' ORDER BY t.target_id NULLS FIRST`,
      [job.messageId],
    );
    expect(tools.rows).toEqual([
      { args_masked: { providedFields: ["size", "pickup_day"] }, result: "ok" },
      { args_masked: { providedFields: ["size", "pickup_day"] }, result: "ok" },
    ]);
    expect(JSON.stringify(tools.rows)).not.toContain(patch.lettering);

    expect(
      (
        await isolated.db.query(
          `SELECT d.pickup_day::text,d.pickup_time::text,d.lettering,d.colors,d.design_id,q.amount FROM order_drafts d
           JOIN quotes q ON q.draft_id=d.id JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1`,
          [job.messageId],
        )
      ).rows,
    ).toEqual([
      {
        pickup_day: patch.pickup_day,
        pickup_time: "15:00:00",
        lettering: patch.lettering,
        colors: patch.colors,
        design_id: shop.designId,
        amount: 35000,
      },
    ]);
    expect(
      (
        await isolated.db.query("SELECT fallback_reason FROM ai_calls WHERE trace_id=$1 ORDER BY attempt", [
          job.messageId,
        ])
      ).rows,
    ).toEqual([{ fallback_reason: null }]);
    now = new Date(NOW.getTime() + 5000);
    await send(user, "이 금액으로 주문할게요.", true);
    const accepted = replayAnthropic({ reply: "", card: { kind: "order_request" } });
    expect(await sentText(required(jobs[1]), accepted.ai)).toContain("알레르기 정보");
  });

  it.each([false, true])("견적 도구의 초안 제안을 최종 견적까지 보존한다(도구 연속 호출 %s)", async (repeatTool) => {
    const selection = { size: "1호", flavor: "생크림" };
    const ai = consultationModel({ reply: "견적 요청", quote_request: selection });
    const invoke = required(ai.call.getMockImplementation());
    const toolOutputs: AiTurnOutput[] = [
      {
        reply: "",
        quote_request: selection,
        draft_patch: { pickup_day: "2026-11-30", ...selection },
      },
    ];
    if (repeatTool) toolOutputs.push({ reply: "", quote_request: selection, draft_patch: { pickup_time: "15:00" } });
    for (const output of toolOutputs) {
      ai.call.mockImplementationOnce(async (input) => {
        const result = await invoke(input);
        return result.ok ? { ...result, output } : result;
      });
    }
    await send(newUuid(), `11/30${repeatTool ? " 오후 3시" : ""} 1호 생크림은 얼마예요?`);
    const job = required(jobs[0]);
    expect(await sentText(job, ai)).toContain("35,000원");
    expect(ai.call).toHaveBeenCalledTimes(toolOutputs.length + 1);
    if (repeatTool) expect(JSON.stringify(required(ai.call.mock.calls[2])[0].messages.at(-1))).toContain("35000");
    expect(
      (
        await isolated.db.query(
          `SELECT d.pickup_day::text,d.pickup_time::text,q.amount FROM order_drafts d
           JOIN quotes q ON q.draft_id=d.id JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1`,
          [job.messageId],
        )
      ).rows,
    ).toEqual([{ pickup_day: "2026-11-30", pickup_time: repeatTool ? "15:00:00" : null, amount: 35000 }]);
  });

  it("일반 메시지 스킬은 전용 입력 블록의 요청을 접수하지 않는다", async () => {
    const user = newUuid();
    const { rows } = await isolated.db.query<{ allergy_block_id: string }>(
      "SELECT allergy_block_id FROM kakao_channels WHERE id=$1",
      [shop.channelId],
    );
    const response = await send(user, "합성 주문 문의", true, shop, key, {
      blockId: required(rows[0]).allergy_block_id,
    });
    expect(response.status).toBe(422);
    for (const input of [{ params: { allergy_answer: "" } }, { detailParams: { allergy_answer: {} } }]) {
      const dedicatedSlot = await send(user, "", true, shop, key, input);
      expect(dedicatedSlot.status).toBe(422);
    }
    expect(enqueue).not.toHaveBeenCalled();
    expect(
      (await isolated.db.query("SELECT id FROM customers WHERE shop_id=$1 AND kakao_user_key=$2", [shop.shopId, user]))
        .rows,
    ).toEqual([]);
  });

  it("일반 메시지 스킬은 주문자 전용 블록과 입력 항목을 접수하지 않는다 (SPEC-072)", async () => {
    const user = newUuid();
    const { rows } = await isolated.db.query<{ orderer_block_id: string }>(
      "SELECT orderer_block_id FROM kakao_channels WHERE id=$1",
      [shop.channelId],
    );
    const inputs = [
      { blockId: required(rows[0]).orderer_block_id },
      ...["customer_name", "customer_phone"].flatMap((field) => [
        { params: { [field]: "" } },
        { userParams: { [field]: "" } },
        { detailParams: { [field]: {} } },
      ]),
    ];
    for (const input of inputs) {
      const response = await send(user, "합성 주문 문의", true, shop, key, input);
      expect(response.status).toBe(422);
    }
    expect(enqueue).not.toHaveBeenCalled();
    expect(
      (await isolated.db.query("SELECT id FROM customers WHERE shop_id=$1 AND kakao_user_key=$2", [shop.shopId, user]))
        .rows,
    ).toEqual([]);
  });

  it.each([
    "agreed",
    "declined",
    "not_required",
    "consent_enabled_before_delivery",
    "consent_disabled_before_delivery",
    "compact_summary",
    "oversized_summary",
    "missing_orderer",
    "declined_missing_orderer",
    "missing_orderer_quote_expired",
    "missing_orderer_recover_expired",
    "declined_missing_orderer_recover_expired",
    "missing_orderer_recover_changed",
    "retry",
    "delayed",
    "lost_replacement",
    "quote_unavailable",
    "quote_source_missing",
  ] as const)(
    "SPEC-075 알레르기 전용 카드 제출과 재사용 (%s)",
    async (mode) => {
      const declines = mode.startsWith("declined");
      const missingOrderer = mode.includes("missing_orderer");
      const initiallyWithoutConsent = mode === "not_required" || mode === "consent_enabled_before_delivery";
      if (initiallyWithoutConsent) env.ALLERGY_CONSENT_REQUIRED = "false";
      try {
        const user = newUuid();
        const ai = consultationModel({
          reply: "주문 요청",
          draft_patch: {
            pickup_day: "2026-11-30",
            pickup_time: "15:00",
            size: "1호",
            flavor: "생크림",
            lettering: "없음",
            excluded_ingredients: "없음",
          },
          card: { kind: "order_request" },
        });
        await send(user, "11/30 오후 3시 1호 생크림 주문할게요. 문구와 뺄 재료는 없어요.", true);
        expect(await sentText(required(jobs[0]), ai)).toContain("35,000원");
        if (!missingOrderer)
          await isolated.db.query(
            `UPDATE order_drafts d SET customer_name='합성 주문자',customer_phone='010-0000-0000'
           FROM messages m WHERE m.id=$1 AND d.consultation_id=m.consultation_id`,
            [required(jobs[0]).messageId],
          );
        await isolated.db.query(
          `INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text)
           VALUES($1,$2,'pre_production_cancel',1,'제작 전 취소',$3,'수수료를 빼고 환불')`,
          [shop.shopId, shop.operatingRulesId, declines ? "가".repeat(935) : "시작 전"],
        );
        if (declines) {
          await isolated.db.query(
            `INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text)
             VALUES($1,$2,'staged_refund',2,'환불 규정',$3,'환불')`,
            [shop.shopId, shop.operatingRulesId, "나".repeat(800)],
          );
        }
        now = new Date(NOW.getTime() + 5000);
        await send(user, "이 금액으로 주문할게요.", true);
        const callback = await consume(
          required(jobs[1]),
          consultationModel({ reply: "주문 요청", card: { kind: "order_request" } }),
        );
        const body = JSON.parse(String(required(callback.mock.calls[0])[1]?.body));
        const card = body.template.outputs[0].textCard;
        expect(card?.title).toBe("알레르기 정보");
        expect(card.buttons.map((button: { label: string }) => button.label)).toEqual(
          initiallyWithoutConsent ? ["알레르기 알려 주기"] : ["동의하고 알려 주기", "동의 안 함"],
        );
        if (!initiallyWithoutConsent)
          for (const text of ["쓰는 목적", "받는 항목", "보는 사람", "지우는 때", "동의하지 않아도"])
            expect(card.description).toContain(text);
        let first = card.buttons[declines ? 1 : 0];
        async function press(button = first, answer: unknown = undefined, actor = user, suppliedKey = key) {
          return createApp({
            connect: () => isolated.connect(),
            services: { now: () => now },
            logSink: () => {},
          }).request(
            "/api/kakao/skills/card",
            {
              method: "POST",
              headers: { "Content-Type": "application/json", "Siljang-Skill-Key": suppliedKey },
              body: JSON.stringify({
                bot: { id: shop.botId },
                userRequest: { utterance: "", block: { id: button.blockId }, user: { id: actor, type: "botUserKey" } },
                action: { id: "allergy", clientExtra: button.extra, params: { allergy_answer: answer } },
              }),
            },
            env,
          );
        }
        async function draft() {
          return required(
            (
              await isolated.db.query(
                `SELECT d.id,d.allergy_consent,d.allergy_consent_version,d.allergy_consent_at,d.allergy_answer
                 FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1`,
                [required(jobs[0]).messageId],
              )
            ).rows[0],
          );
        }
        expect((await draft()).allergy_consent).toBe(initiallyWithoutConsent ? "not_required" : null);
        if (mode === "consent_enabled_before_delivery" || mode === "consent_disabled_before_delivery") {
          const consentRequired = mode === "consent_enabled_before_delivery";
          await isolated.db.query(
            "UPDATE messages SET delivery='deferred',sent_at=NULL WHERE shop_id=$1 AND trace_id=$2 AND direction='outbound' AND kind='card'",
            [shop.shopId, required(jobs[1]).messageId],
          );
          env.ALLERGY_CONSENT_REQUIRED = String(consentRequired);
          now = new Date(NOW.getTime() + 29 * 60_000);
          const delivered = JSON.parse(await (await send(user, "", true)).text()).template.outputs[0].textCard;
          expect(delivered.buttons.map((button: { label: string }) => button.label)).toEqual(
            consentRequired ? ["동의하고 알려 주기", "동의 안 함"] : ["알레르기 알려 주기"],
          );
          const replacement = delivered.buttons[0];
          expect(replacement.extra.cardKey).not.toBe(first.extra.cardKey);
          const cards = await isolated.db.query(
            "SELECT card_key,payload->>'consentVersion' AS version,payload->'replacedBy'->>'cardKey' AS replacement FROM confirm_cards WHERE shop_id=$1 AND card_key=ANY($2::text[])",
            [shop.shopId, [first.extra.cardKey, replacement.extra.cardKey]],
          );
          expect(cards.rows).toEqual(
            expect.arrayContaining([
              {
                card_key: first.extra.cardKey,
                version: consentRequired ? null : "allergy-v1",
                replacement: replacement.extra.cardKey,
              },
              {
                card_key: replacement.extra.cardKey,
                version: consentRequired ? "allergy-v1" : null,
                replacement: null,
              },
            ]),
          );
          expect(await draft()).toMatchObject({
            allergy_consent: consentRequired ? null : "not_required",
            allergy_answer: null,
          });
          const old = await press(first, "땅콩");
          expect(old.headers.get("Siljang-Outcome")).toBe("card_used");
          expect((await draft()).allergy_answer).toBeNull();
          const refreshed = JSON.parse(await old.text()).template.outputs[1].textCard.buttons[0];
          expect(refreshed.extra.cardKey).toBe(replacement.extra.cardKey);
          now = new Date(now.getTime() + 29 * 60_000);
          expect((await press(refreshed, "땅콩")).headers.get("Siljang-Outcome")).toBe("allergy_saved");
          expect(await draft()).toMatchObject({
            allergy_consent: consentRequired ? "agreed" : "not_required",
            allergy_answer: "땅콩",
          });
          return;
        }
        now = new Date(now.getTime() + 1500);
        expect((await press(first, "땅콩", user, "invalid-key")).status).toBe(401);
        expect((await press(first, "땅콩", shop.userKey)).headers.get("Siljang-Outcome")).toBe("card_not_yours");
        expect(
          (await press({ ...first, blockId: card.buttons[declines ? 0 : 1]?.blockId ?? "wrong" }, "땅콩")).headers.get(
            "Siljang-Outcome",
          ),
        ).toBe("card_not_yours");
        if (!declines) {
          for (const value of [undefined, " ", "🍰".repeat(201), "땅\0콩"]) {
            const invalid = await press(first, value);
            expect(invalid.headers.get("Siljang-Outcome")).toBe("input_invalid");
            const invalidText = await invalid.text();
            expect(invalidText).toContain("200자까지");
            if (mode === "retry") {
              expect(invalidText).toContain("동의 안 함");
              expect(invalidText).toContain("쓰는 목적");
            }
            expect((await draft()).allergy_answer).toBeNull();
          }
        }
        if (mode === "delayed" || mode === "lost_replacement") {
          const delayedDeliveryAt = new Date(NOW.getTime() + 6000 + 29 * 60_000);
          await isolated.db.query(
            "UPDATE messages SET delivery='deferred',sent_at=NULL WHERE shop_id=$1 AND trace_id=$2 AND direction='outbound' AND kind='card'",
            [shop.shopId, required(jobs[1]).messageId],
          );
          now = delayedDeliveryAt;
          const delivered = JSON.parse(await (await send(user, "", true)).text()).template.outputs[0].textCard;
          expect(delivered.buttons[0].extra.cardKey).toBe(first.extra.cardKey);
          now = new Date(NOW.getTime() + 6000 + 30 * 60_000);
          expect((await press(first)).headers.get("Siljang-Outcome")).toBe("input_invalid");
          now = new Date(delayedDeliveryAt.getTime() + 30 * 60_000);
          const expired = await press(first, "땅콩");
          expect(expired.headers.get("Siljang-Outcome")).toBe("card_expired");
          expect((await draft()).allergy_consent).toBeNull();
          const replacement = JSON.parse(await expired.text()).template.outputs[1].textCard.buttons[0];
          expect(replacement.extra.cardKey).not.toBe(first.extra.cardKey);
          const retried = await press(first, "땅콩");
          expect(retried.headers.get("Siljang-Outcome")).toBe("card_used");
          expect(JSON.parse(await retried.text()).template.outputs[1].textCard.buttons[0]).toEqual(replacement);
          if (mode === "lost_replacement") {
            now = new Date(now.getTime() + 29 * 60_000);
            const replayed = await press(first, "땅콩");
            expect(replayed.headers.get("Siljang-Outcome")).toBe("card_used");
            first = JSON.parse(await replayed.text()).template.outputs[1].textCard.buttons[0];
            expect(first.extra.cardKey).not.toBe(replacement.extra.cardKey);
            now = new Date(now.getTime() + 29 * 60_000 + 59_999);
          } else {
            first = replacement;
          }
        }
        if (mode === "agreed")
          await isolated.db.query("UPDATE order_drafts SET revision=revision+1 WHERE id=$1", [(await draft()).id]);
        const lettering = "HaPPy  Birthday 🍰 CongratulaTions, 바다!";
        const colors = "흰색 바탕, 연보라 글씨와 은색 테두리";
        const exclusions = "건포도와 코코넛 가루 없이, 딸기잼과 레몬 시럽, 파인애플과 자몽 껍질도 빼 주세요";
        if (mode === "compact_summary" || mode === "oversized_summary")
          await isolated.db.query(
            "UPDATE order_drafts SET lettering=$2,colors=$3,excluded_ingredients=$4,design_notes=$5 WHERE id=$1",
            [
              (await draft()).id,
              lettering,
              colors,
              mode === "compact_summary" ? exclusions : exclusions.repeat(3),
              "바".repeat(200),
            ],
          );
        if (mode === "quote_unavailable" || mode === "quote_source_missing")
          await isolated.db.query("UPDATE order_drafts SET size_option_id=NULL,revision=revision+1 WHERE id=$1", [
            (await draft()).id,
          ]);
        if (mode === "quote_source_missing")
          await isolated.db.query(
            "UPDATE confirm_cards SET payload=jsonb_set(payload,'{sourceMessageId}',to_jsonb($2::text)) WHERE card_key=$1",
            [first.extra.cardKey, newUuid()],
          );
        const answer =
          mode === "not_required"
            ? "없음"
            : mode === "oversized_summary"
              ? "🍰".repeat(200)
              : mode === "compact_summary"
                ? "🍰".repeat(125)
                : "땅콩";
        const outcome = declines ? "allergy_declined" : "allergy_saved";
        const responses = await Promise.all([press(first, answer), press(first, answer)]);
        expect(responses.map((r) => r.headers.get("Siljang-Outcome"))).toContain(outcome);
        const saved = required(responses.find((r) => r.headers.get("Siljang-Outcome") === outcome));
        const concurrent = required(responses.find((r) => r.headers.get("Siljang-Outcome") === "card_used"));
        const result = await saved.text();
        expect(await concurrent.text()).toBe(result);
        if (mode === "agreed") {
          expect(result).toContain("35,000원");
          expect(result).toContain("이 금액으로 주문할게요");
          expect(result).not.toContain("규정에 동의하고 주문 요청");
        } else if (missingOrderer) {
          expect(result).toContain("이름·연락처 넣기");
          expect(result).not.toContain("규정에 동의하고 주문 요청");
          if (declines) expect(result).toContain("알레르기는 묻지 않고");
        } else if (mode === "oversized_summary") {
          expect(result).toContain("대화 내용 참고");
          expect(result).not.toContain("규정에 동의하고 주문 요청");
        } else if (mode === "quote_unavailable" || mode === "quote_source_missing") {
          expect(result).toContain("알레르기 정보를 받았어요");
          expect(result).not.toContain("규정에 동의하고 주문 요청");
          expect(await isolated.db.query("SELECT 1 FROM handoffs WHERE shop_id=$1", [shop.shopId])).toMatchObject({
            rows: [],
          });
        } else {
          expect(result).toContain("규정에 동의하고 주문 요청");
        }
        if (mode === "compact_summary") {
          const orderCard = JSON.parse(result).template.outputs.at(-1).textCard;
          expect([...orderCard.title, ...orderCard.description].length).toBeLessThanOrEqual(400);
          for (const line of [`문구 ${lettering}`, `색 ${colors}`, `빼야 할 재료 ${exclusions}`, `알레르기 ${answer}`])
            expect(orderCard.description.split("\n")).toContain(line);
        }
        if (declines && !missingOrderer) expect(result).toContain("알레르기 정보 동의 안 함");
        expect(await draft()).toMatchObject({
          allergy_consent: declines ? "declined" : mode === "not_required" ? "not_required" : "agreed",
          allergy_consent_version: mode === "not_required" ? null : "allergy-v1",
          allergy_consent_at: mode === "not_required" ? new Date(NOW.getTime() + 6000) : now,
          allergy_answer: declines ? null : answer,
        });
        const replay = await press(first, "우유");
        expect(replay.headers.get("Siljang-Outcome")).toBe("card_used");
        expect(await replay.text()).toBe(result);
        const savedTexts = await isolated.db.query(
          "SELECT payload::text AS value FROM confirm_cards WHERE shop_id=$1 UNION ALL SELECT body_masked FROM messages WHERE shop_id=$1",
          [shop.shopId],
        );
        expect(JSON.stringify(savedTexts.rows)).not.toContain("땅콩");
        if (missingOrderer) {
          const ordererCard = JSON.parse(result).template.outputs.find(
            (output: { textCard?: { title: string } }) => output.textCard?.title === "주문자 정보",
          ).textCard;
          let button = ordererCard.buttons[0];
          expect(button.blockId).toBe("orderer");
          if (mode.endsWith("recover_expired")) {
            const oldKey = button.extra.cardKey;
            const before = await draft();
            now = new Date(now.getTime() + 31 * 60_000);
            const recovery = await press(first, "우유");
            expect(recovery.headers.get("Siljang-Outcome")).toBe("card_used");
            const recovered = JSON.parse(await recovery.text());
            button = recovered.template.outputs.find(
              (output: { textCard?: { title: string } }) => output.textCard?.title === "주문자 정보",
            )?.textCard.buttons[0];
            expect(button?.extra.cardKey).toBeDefined();
            expect(button.extra.cardKey).not.toBe(oldKey);
            expect(await (await press(first, "우유")).json()).toEqual(recovered);
            expect(await draft()).toEqual(before);
          }
          if (mode === "missing_orderer_recover_changed") {
            const before = await draft();
            await isolated.db.query("UPDATE order_drafts SET revision=revision+1 WHERE id=$1", [before.id]);
            const recovery = await press(first, "우유");
            expect(recovery.headers.get("Siljang-Outcome")).toBe("card_used");
            const text = await recovery.text();
            expect(text).toContain("채널 대화에서 주문 내용을 다시 말씀해 주세요");
            expect(text).not.toContain("규정에 동의하고 주문 요청");
            expect(await draft()).toEqual(before);
            return;
          }
          if (mode === "missing_orderer_quote_expired")
            await isolated.db.query("UPDATE quotes SET valid_until=$2 WHERE draft_id=$1 AND valid_until>$2", [
              (await draft()).id,
              now,
            ]);
          now = new Date(now.getTime() + 1000);
          const next = await createApp({
            connect: () => isolated.connect(),
            services: { now: () => now },
            logSink: () => {},
          }).request(
            "/api/kakao/skills/card",
            {
              method: "POST",
              headers: { "Content-Type": "application/json", "Siljang-Skill-Key": key },
              body: JSON.stringify({
                bot: { id: shop.botId },
                userRequest: { utterance: "", block: { id: button.blockId }, user: { id: user, type: "botUserKey" } },
                action: {
                  id: "orderer",
                  clientExtra: button.extra,
                  params: { customer_name: "합성 연결 주문자", customer_phone: "010-1111-2222" },
                },
              }),
            },
            env,
          );
          expect(next.headers.get("Siljang-Outcome")).toBe("orderer_saved");
          const nextText = await next.text();
          if (mode === "missing_orderer_quote_expired") {
            expect(nextText).toContain("이 금액으로 주문할게요");
            expect(nextText).not.toContain("규정에 동의하고 주문 요청");
          } else {
            expect(nextText).toContain("규정에 동의하고 주문 요청");
            expect(nextText).toContain("합성 연결 주문자");
            if (declines) expect(nextText).toContain("알레르기 정보 동의 안 함");
          }
          expect(
            (
              await isolated.db.query("SELECT customer_name,customer_phone FROM order_drafts WHERE id=$1", [
                (await draft()).id,
              ])
            ).rows,
          ).toEqual([{ customer_name: "합성 연결 주문자", customer_phone: "010-1111-2222" }]);
        }
        now = new Date(now.getTime() + 3000);
        const confirmQuote = declines || mode === "agreed" || mode === "oversized_summary";
        await send(user, confirmQuote ? "이 금액으로 주문할게요." : "새로운 합성 질문입니다.", true);
        const nextModel = confirmQuote
          ? consultationModel({ reply: "주문 요청", card: { kind: "order_request" } })
          : model();
        const nextText = await sentText(required(jobs[2]), nextModel);
        if (mode === "agreed") expect(nextText).toContain("규정에 동의하고 주문 요청");
        if (mode === "oversized_summary") {
          // 시험에서 더한 디자인 설명으로 주문 종류가 바뀌었으므로 새 견적도 확인한다.
          expect(nextText).toContain("새 견적이에요");
          now = new Date(now.getTime() + 3000);
          await send(user, "이 금액으로 주문할게요.", true);
          const checked = await sentText(
            required(jobs[3]),
            consultationModel({ reply: "주문 요청", card: { kind: "order_request" } }),
          );
          expect(checked).toContain("대화 내용 참고");
          expect(checked).not.toContain("규정에 동의하고 주문 요청");
        }
        if (declines) {
          expect(nextText).toContain("알레르기 정보 동의 안 함");
          expect(nextText).not.toContain("동의하고 알려 주기");
        }
        expect(JSON.stringify(required(nextModel.call.mock.calls[0])[0].messages)).not.toContain("땅콩");
        if (mode === "retry") {
          await isolated.db.query("UPDATE order_drafts SET status='submitted' WHERE id=$1", [(await draft()).id]);
          const submittedReplay = await press(first);
          expect(submittedReplay.headers.get("Siljang-Outcome")).toBe("card_used");
          expect(await submittedReplay.text()).toContain("알레르기 정보를 받았어요");
        }
      } finally {
        delete env.ALLERGY_CONSENT_REQUIRED;
      }
    },
    20000,
  );

  it("SPEC-075 합성 상담 100개의 알레르기 답을 다음 AI 입력에 포함하지 않는다", async () => {
    const markers = Array.from({ length: 100 }, (_, index) => `합성알레르기답-${index}-전용입력`);
    const fixtures = await isolated.db.query<{
      customer_id: string;
      consultation_id: string;
      message_id: string;
    }>(
      `WITH customers_added AS (
         INSERT INTO customers (shop_id,kakao_channel_id,kakao_user_key)
         SELECT $1,$2,'합성-' || reply FROM unnest($3::text[]) AS reply RETURNING id,kakao_user_key
       ), consultations_added AS (
         INSERT INTO consultations (shop_id,customer_id,status)
         SELECT $1,id,'open' FROM customers_added RETURNING id,customer_id
       ), drafts_added AS (
         INSERT INTO order_drafts (shop_id,consultation_id,allergy_consent,allergy_consent_version,allergy_consent_at,allergy_answer)
         SELECT $1,c.id,'agreed','allergy-v1',$4,substring(u.kakao_user_key from 4)
         FROM consultations_added c JOIN customers_added u ON u.id=c.customer_id
       ), messages_added AS (
         INSERT INTO messages (shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked,created_at)
         SELECT $1,id,'inbound','customer','text','km-task079-' || id,'합성 후속 질문',$4 FROM consultations_added
         RETURNING id,consultation_id
       )
       SELECT c.customer_id,c.id AS consultation_id,m.id AS message_id FROM consultations_added c
       JOIN messages_added m ON m.consultation_id=c.id`,
      [shop.shopId, shop.channelId, markers, now],
    );
    expect(fixtures.rows).toHaveLength(100);
    const draftCount = await isolated.db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM order_drafts WHERE shop_id=$1 AND allergy_answer=ANY($2::text[])",
      [shop.shopId, markers],
    );
    expect(draftCount.rows).toEqual([{ n: 100 }]);
    const inputs = await shopRequestDb(
      createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" }),
      isolated.db,
    ).transaction(async (tx) => {
      const inputs = [];
      for (const row of fixtures.rows) {
        inputs.push(
          await conversation.readAiConversation(
            tx,
            { customerId: row.customer_id, consultationId: row.consultation_id, messageId: row.message_id },
            {
              now: () => now,
              fieldCrypto: () => {
                throw new Error("번호가 없는 합성 입력에서는 암호화 키가 필요하지 않아요");
              },
            },
          ),
        );
      }
      return inputs;
    });
    expect(inputs.filter((input) => JSON.stringify(input).includes("합성 후속 질문"))).toHaveLength(100);
    expect(inputs.filter((input) => JSON.stringify(input).includes("합성알레르기답"))).toHaveLength(0);
  }, 20_000);

  it.each([true, false])("필수 항목과 금액을 확인하면 퀵 여부 %s를 주문 카드에 반영한다", async (courier) => {
    const user = newUuid();
    const ai = consultationModel({
      reply: "주문 요청",
      draft_patch: {
        pickup_day: "2026-11-30",
        pickup_time: "15:00",
        size: "1호",
        flavor: "생크림",
        lettering: "없음",
        excluded_ingredients: "없음",
        ...(courier ? { courier_pickup: true } : {}),
      },
      card: { kind: "order_request" },
    });
    await send(
      user,
      `11/30 오후 3시 1호 생크림 주문할게요. 문구와 뺄 재료는 없어요.${courier ? " 퀵으로 받을게요." : ""}`,
      true,
    );
    const job = required(jobs[0]);
    expect(await sentText(job, ai)).toContain("35,000원");
    await isolated.db.query(
      `UPDATE order_drafts d SET allergy_consent='declined',allergy_consent_version='allergy-v1',
        allergy_consent_at=$2,customer_name='합성 주문자',customer_phone='010-0000-0000'
       FROM messages m WHERE m.id=$1 AND d.consultation_id=m.consultation_id`,
      [job.messageId, now],
    );
    await isolated.db.query(
      `INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text)
       VALUES($1,$2,'pre_production_cancel',1,'제작 전 취소','시작 전','수수료를 빼고 환불')`,
      [shop.shopId, shop.operatingRulesId],
    );
    now = new Date(NOW.getTime() + 5000);
    await send(user, "이 금액으로 주문할게요.", true);
    const body = await sentText(
      required(jobs[1]),
      consultationModel({ reply: "주문 요청", card: { kind: "order_request" } }),
    );
    expect(body).toContain("규정에 동의하고 주문 요청");
    expect(body).toContain("제작 전 취소");
    expect(body).toContain("디자인 미지정");
    expect(body).toContain("색 미지정");
    if (courier) expect(body).toContain("퀵");
    else expect(body).not.toContain("퀵");
    expect(
      (await isolated.db.query("SELECT count(*)::int AS n FROM orders WHERE shop_id=$1", [shop.shopId])).rows,
    ).toEqual([{ n: 1 }]);
  });

  async function ordererReviewSetup() {
    const user = newUuid();
    await send(user, "11/30 오후 3시 1호 생크림 주문할게요. 문구와 뺄 재료는 없어요.", true);
    await sentText(
      required(jobs[0]),
      consultationModel({
        reply: "주문 요청",
        draft_patch: {
          pickup_day: "2026-11-30",
          pickup_time: "15:00",
          size: "1호",
          flavor: "생크림",
          lettering: "없음",
          excluded_ingredients: "없음",
        },
        card: { kind: "order_request" },
      }),
    );
    await isolated.db.query(
      `UPDATE order_drafts d SET allergy_consent='declined',allergy_consent_version='allergy-v1',allergy_consent_at=$2
      FROM messages m WHERE m.id=$1 AND d.consultation_id=m.consultation_id`,
      [required(jobs[0]).messageId, now],
    );
    await isolated.db.query(
      `INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text)
      VALUES($1,$2,'pre_production_cancel',1,'제작 전 취소','시작 전','수수료를 빼고 환불')`,
      [shop.shopId, shop.operatingRulesId],
    );
    now = new Date(NOW.getTime() + 5000);
    async function issue() {
      const index = jobs.length;
      await send(user, "이 금액으로 주문할게요.", true);
      const body = JSON.parse(
        await sentText(
          required(jobs[index]),
          consultationModel({ reply: "주문 요청", card: { kind: "order_request" } }),
        ),
      );
      return body.template.outputs.find(
        (output: { textCard?: { title: string } }) => output.textCard?.title === "주문자 정보",
      ).textCard.buttons[0].extra;
    }
    const extra = await issue();
    now = new Date(NOW.getTime() + 7000);
    async function press(clientExtra: unknown, name = "이지우", phone = "010-1234-5678", block = "orderer") {
      return createApp({ connect: () => isolated.connect(), services: { now: () => now }, logSink: () => {} }).request(
        "/api/kakao/skills/card",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "Siljang-Skill-Key": key },
          body: JSON.stringify({
            bot: { id: shop.botId },
            userRequest: { utterance: "", block: { id: block }, user: { id: user, type: "botUserKey" } },
            action: { id: block, params: { customer_name: name, customer_phone: phone }, clientExtra },
          }),
        },
        env,
      );
    }
    return { user, extra, issue, press };
  }

  it.each([false, true])(
    "주문자 입력 중 견적 조건 변경 시 새 견적 확인을 먼저 받는다 (기존 견적 %s)",
    async (prepared) => {
      const h = await ordererReviewSetup();
      await isolated.db.query(
        `UPDATE order_drafts d SET excluded_ingredients='호두',revision=revision+1 FROM messages m
      WHERE m.id=$1 AND d.consultation_id=m.consultation_id`,
        [required(jobs[0]).messageId],
      );
      if (prepared)
        await isolated.db.query(
          `INSERT INTO quotes(shop_id,draft_id,draft_revision,price_list_id,operating_rules_id,order_kind,display_kind,amount,amount_max,basis,valid_until,quoted_at)
      SELECT q.shop_id,q.draft_id,d.revision,q.price_list_id,q.operating_rules_id,'custom',q.display_kind,q.amount,q.amount_max,q.basis,q.valid_until,$2
      FROM quotes q JOIN order_drafts d ON d.id=q.draft_id JOIN messages m ON m.consultation_id=d.consultation_id
      WHERE m.id=$1 ORDER BY q.quoted_at DESC LIMIT 1`,
          [required(jobs[0]).messageId, now],
        );
      if (prepared)
        await isolated.db.query(
          `UPDATE order_drafts d SET order_kind='custom' FROM messages m WHERE m.id=$1 AND d.consultation_id=m.consultation_id`,
          [required(jobs[0]).messageId],
        );
      const result = await h.press(h.extra);
      const text = await result.text();
      expect(text).toContain("새 견적");
      expect(text).not.toContain("규정에 동의하고 주문 요청");
      expect(
        (
          await isolated.db.query(
            `SELECT d.customer_name,d.customer_phone FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1`,
            [required(jobs[0]).messageId],
          )
        ).rows,
      ).toEqual([{ customer_name: "이지우", customer_phone: "010-1234-5678" }]);
      now = new Date(now.getTime() + 3000);
      const index = jobs.length;
      await send(h.user, "이 금액으로 주문할게요.", true);
      expect(
        await sentText(
          required(jobs[index]),
          consultationModel({ reply: "주문 요청", card: { kind: "order_request" } }),
        ),
      ).toContain("규정에 동의하고 주문 요청");
    },
    30_000,
  );

  it("두 입력 카드에서 처음 저장한 주문자를 보존한다", async () => {
    const h = await ordererReviewSetup();
    const second = await h.issue();
    now = new Date(now.getTime() + 3000);
    const first = await h.press(h.extra);
    expect(await first.text()).toContain("이지우");
    const again = await h.press(second, "다른이름", "010-9999-9999");
    const body = await again.text();
    expect(body).toContain("이지우");
    expect(body).not.toContain("다른이름");
    const rows = await isolated.db.query(
      `SELECT d.customer_name,d.customer_phone FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1`,
      [required(jobs[0]).messageId],
    );
    expect(rows.rows).toEqual([{ customer_name: "이지우", customer_phone: "010-1234-5678" }]);
  }, 30_000);

  it("후속 카드 발급 뒤 견적 금액이 바뀌면 재전송도 새 견적 확인을 거친다", async () => {
    const h = await ordererReviewSetup();
    expect(await (await h.press(h.extra)).text()).toContain("규정에 동의하고 주문 요청");
    await isolated.db.query(
      `UPDATE price_options SET amount=40000 WHERE shop_id=$1 AND price_list_id=$2 AND option_group='size'`,
      [shop.shopId, shop.priceListId],
    );
    await isolated.db.query(
      `UPDATE order_drafts d SET revision=revision+1 FROM messages m WHERE m.id=$1 AND d.consultation_id=m.consultation_id`,
      [required(jobs[0]).messageId],
    );
    await isolated.db.query(
      `INSERT INTO quotes(shop_id,draft_id,draft_revision,price_list_id,operating_rules_id,order_kind,display_kind,amount,amount_max,basis,valid_until,quoted_at)
      SELECT q.shop_id,q.draft_id,d.revision,q.price_list_id,q.operating_rules_id,q.order_kind,q.display_kind,40000,q.amount_max,q.basis,q.valid_until,$2
      FROM quotes q JOIN order_drafts d ON d.id=q.draft_id JOIN messages m ON m.consultation_id=d.consultation_id
      WHERE m.id=$1 ORDER BY q.quoted_at DESC LIMIT 1`,
      [required(jobs[0]).messageId, now],
    );
    const result = await (await h.press(h.extra)).text();
    expect(result).toContain("새 견적");
    expect(result).toContain("40,000원");
    expect(result).not.toContain("규정에 동의하고 주문 요청");
    const repeated = await (await h.press(h.extra)).text();
    expect(repeated).toBe(result);
    const copies = await isolated.db.query(
      `SELECT count(*)::int AS n FROM messages WHERE consultation_id=(SELECT consultation_id FROM messages WHERE id=$1) AND trace_id LIKE 'quote:orderer:%'`,
      [required(jobs[0]).messageId],
    );
    expect(copies.rows).toEqual([{ n: 1 }]);
  }, 30_000);

  it("교체된 주문 카드의 옛 주문자 입력을 다시 보내도 변경 견적부터 확인한다", async () => {
    const h = await ordererReviewSetup();
    const first = (await (await h.press(h.extra)).json()) as {
      template: { outputs: Array<{ textCard?: { buttons: Array<{ extra: { cardKey: string; choice: string } }> } }> };
    };
    const orderExtra = first.template.outputs.find((o) => o.textCard)?.textCard?.buttons[0]?.extra;
    expect(orderExtra).toBeDefined();
    now = new Date(NOW.getTime() + 31 * 60_000);
    const replaced = await h.press(orderExtra, "", "", "blk-card");
    expect(replaced.headers.get("Siljang-Outcome")).toBe("card_expired");
    await isolated.db.query(
      `UPDATE order_drafts d SET revision=revision+1 FROM messages m WHERE m.id=$1 AND d.consultation_id=m.consultation_id`,
      [required(jobs[0]).messageId],
    );
    await isolated.db.query(
      `INSERT INTO quotes(shop_id,draft_id,draft_revision,price_list_id,operating_rules_id,order_kind,display_kind,amount,amount_max,basis,valid_until,quoted_at)
      SELECT q.shop_id,q.draft_id,d.revision,q.price_list_id,q.operating_rules_id,q.order_kind,q.display_kind,40000,q.amount_max,q.basis,q.valid_until,$2
      FROM quotes q JOIN order_drafts d ON d.id=q.draft_id JOIN messages m ON m.consultation_id=d.consultation_id
      WHERE m.id=$1 ORDER BY q.quoted_at DESC LIMIT 1`,
      [required(jobs[0]).messageId, now],
    );
    const body = await (await h.press(h.extra)).text();
    expect(body).toContain("새 견적");
    expect(body).toContain("40,000원");
    expect(body).not.toContain("규정에 동의하고 주문 요청");
  }, 30_000);

  it.each([false, true])(
    "가격표 교체 뒤 새 견적을 계산하면 금액과 재확인을 바로 안내한다(재전송 %s)",
    async (submitted) => {
      const h = await ordererReviewSetup();
      if (submitted) expect(await (await h.press(h.extra)).text()).toContain("규정에 동의하고 주문 요청");
      const newPrice = newUuid();
      await isolated.db.query("UPDATE price_lists SET superseded_at=$2 WHERE id=$1", [shop.priceListId, now]);
      await isolated.db.query("INSERT INTO price_lists(id,shop_id,version) VALUES($1,$2,2)", [newPrice, shop.shopId]);
      await isolated.db.query(
        `INSERT INTO price_options(shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position)
      SELECT shop_id,$2,option_group,name,price_kind,CASE WHEN option_group='size' THEN 40000 ELSE amount END,in_standard,position
      FROM price_options WHERE price_list_id=$1`,
        [shop.priceListId, newPrice],
      );
      const body = await (await h.press(h.extra)).text();
      expect(body).toContain("새 견적");
      expect(body).toContain("40,000원");
      expect(body).not.toContain("규정에 동의하고 주문 요청");
      now = new Date(now.getTime() + 3000);
      const index = jobs.length;
      await send(h.user, "이 금액으로 주문할게요.", true);
      const afterAcceptance = await sentText(
        required(jobs[index]),
        consultationModel({ reply: "주문 요청", card: { kind: "order_request" } }),
      );
      expect(afterAcceptance).toContain("규정에 동의하고 주문 요청");
      expect(afterAcceptance).toContain("40,000원");
    },
    30_000,
  );

  it("만료된 주문자 카드가 교체된 뒤 기존 입력 재전송도 처음 확인 카드로 이어진다", async () => {
    const h = await ordererReviewSetup();
    now = new Date(NOW.getTime() + 31 * 60_000);
    const expired = (await (await h.press(h.extra)).json()) as {
      template: { outputs: Array<{ textCard?: { buttons: Array<{ extra: unknown }> } }> };
    };
    const replacement = expired.template.outputs.find((o) => o.textCard)?.textCard?.buttons[0]?.extra;
    expect(replacement).toBeDefined();
    expect(await (await h.press(replacement)).text()).toContain("규정에 동의하고 주문 요청");
    const replay = await h.press(h.extra);
    expect(replay.headers.get("Siljang-Outcome")).not.toBe("retry_needed");
    expect(await replay.text()).toContain("규정에 동의하고 주문 요청");
  }, 30_000);

  it.each([false, true])(
    "만료된 주문자 입력은 가격 변경 뒤 새 견적부터 확인한다 (이미 교체 %s)",
    async (replaced) => {
      const h = await ordererReviewSetup();
      now = new Date(now.getTime() + 31 * 60_000);
      if (replaced) expect((await h.press(h.extra)).headers.get("Siljang-Outcome")).toBe("card_expired");
      await isolated.db.query(
        "UPDATE price_options SET amount=40000 WHERE shop_id=$1 AND price_list_id=$2 AND option_group='size'",
        [shop.shopId, shop.priceListId],
      );
      await isolated.db.query(
        `UPDATE order_drafts d SET revision=revision+1 FROM messages m WHERE m.id=$1 AND d.consultation_id=m.consultation_id`,
        [required(jobs[0]).messageId],
      );
      const body = await (await h.press(h.extra)).text();
      expect(body).toContain("40,000원");
      expect(body).not.toContain("이름·연락처 넣기");
    },
    30_000,
  );

  it.each([false, true])(
    "새 금액 확인 전 이전 주문 버튼은 새 버튼을 발급하지 않는다 (교체 %s)",
    async (replaced) => {
      const h = await ordererReviewSetup();
      const first = (await (await h.press(h.extra)).json()) as {
        template: { outputs: Array<{ textCard?: { buttons: Array<{ extra: unknown }> } }> };
      };
      const old = first.template.outputs.find((o) => o.textCard)?.textCard?.buttons[0]?.extra;
      if (replaced) {
        now = new Date(now.getTime() + 31 * 60_000);
        expect((await h.press(old, "", "", "blk-card")).headers.get("Siljang-Outcome")).toBe("card_expired");
      }
      await isolated.db.query(
        `UPDATE order_drafts d SET revision=revision+1 FROM messages m WHERE m.id=$1 AND d.consultation_id=m.consultation_id`,
        [required(jobs[0]).messageId],
      );
      await isolated.db.query(
        `INSERT INTO quotes(shop_id,draft_id,draft_revision,price_list_id,operating_rules_id,order_kind,display_kind,amount,amount_max,basis,valid_until,quoted_at)
      SELECT q.shop_id,q.draft_id,d.revision,q.price_list_id,q.operating_rules_id,q.order_kind,q.display_kind,40000,q.amount_max,q.basis,q.valid_until,$2 FROM quotes q JOIN order_drafts d ON d.id=q.draft_id JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1 ORDER BY q.quoted_at DESC LIMIT 1`,
        [required(jobs[0]).messageId, now],
      );
      const body = await (await h.press(old, "", "", "blk-card")).text();
      expect(body).toContain("40,000원");
      expect(body).not.toContain("규정에 동의하고 주문 요청");
    },
    30_000,
  );

  it("저장된 4만원 안내 재전송 시 현재 5만원 견적과 확인 답을 연결한다", async () => {
    const h = await ordererReviewSetup();
    await isolated.db.query(
      `UPDATE price_options SET amount=40000 WHERE shop_id=$1 AND price_list_id=$2 AND option_group='size'`,
      [shop.shopId, shop.priceListId],
    );
    await isolated.db.query(
      `UPDATE order_drafts d SET revision=revision+1 FROM messages m WHERE m.id=$1 AND d.consultation_id=m.consultation_id`,
      [required(jobs[0]).messageId],
    );
    expect(await (await h.press(h.extra)).text()).toContain("40,000원");
    await isolated.db.query(
      `UPDATE price_options SET amount=50000 WHERE shop_id=$1 AND price_list_id=$2 AND option_group='size'`,
      [shop.shopId, shop.priceListId],
    );
    now = new Date(now.getTime() + 3000);
    const idx = jobs.length;
    await send(h.user, "새 견적은 얼마예요?");
    expect(
      await sentText(
        required(jobs[idx]),
        consultationModel({ reply: "견적 요청", quote_request: { size: "1호", flavor: "생크림" } }),
      ),
    ).toContain("50,000원");
    now = new Date(now.getTime() + 2000);
    const latestQuote = await isolated.db.query<{
      amount: number;
      draft_revision: number;
      revision: number;
      quoted_at: Date;
    }>(
      `SELECT q.amount,q.draft_revision,d.revision,q.quoted_at FROM quotes q JOIN order_drafts d ON d.id=q.draft_id JOIN messages m ON m.consultation_id=d.consultation_id
       WHERE m.id=$1 ORDER BY q.quoted_at DESC,q.id DESC LIMIT 1`,
      [required(jobs[0]).messageId],
    );
    expect(latestQuote.rows[0]?.amount).toBe(50000);
    expect(latestQuote.rows[0]?.draft_revision).toBe(latestQuote.rows[0]?.revision);
    expect(latestQuote.rows[0]?.quoted_at.getTime()).toBeLessThanOrEqual(now.getTime());
    const replay = await (await h.press(h.extra)).text();
    expect(replay).toContain("50,000원");
    expect(replay).not.toContain("40,000원");
    now = new Date(now.getTime() + 3000);
    const accept = jobs.length;
    await send(h.user, "이 금액으로 주문할게요.", true);
    const body = await sentText(
      required(jobs[accept]),
      consultationModel({ reply: "주문 요청", card: { kind: "order_request" } }),
    );
    expect(body).toContain("50,000원");
    expect(body).toContain("규정에 동의하고 주문 요청");
  }, 30_000);

  it("견적이 처음 수락한 금액으로 돌아와도 이전 변경 안내를 재전송하지 않는다", async () => {
    const h = await ordererReviewSetup();
    await isolated.db.query(
      "UPDATE price_options SET amount=40000 WHERE shop_id=$1 AND price_list_id=$2 AND option_group='size'",
      [shop.shopId, shop.priceListId],
    );
    await isolated.db.query(
      `UPDATE order_drafts d SET revision=revision+1 FROM messages m WHERE m.id=$1 AND d.consultation_id=m.consultation_id`,
      [required(jobs[0]).messageId],
    );
    expect(await (await h.press(h.extra)).text()).toContain("40,000원");
    await isolated.db.query(
      "UPDATE price_options SET amount=35000 WHERE shop_id=$1 AND price_list_id=$2 AND option_group='size'",
      [shop.shopId, shop.priceListId],
    );
    now = new Date(now.getTime() + 3000);
    const idx = jobs.length;
    await send(h.user, "새 견적은 얼마예요?");
    expect(
      await sentText(
        required(jobs[idx]),
        consultationModel({ reply: "견적 요청", quote_request: { size: "1호", flavor: "생크림" } }),
      ),
    ).toContain("35,000원");
    now = new Date(now.getTime() + 2000);
    const body = await (await h.press(h.extra)).text();
    expect(body).toContain("35,000원");
    expect(body).toContain("규정에 동의하고 주문 요청");
    expect(body).not.toContain("40,000원");
  }, 30_000);

  it("같은 금액 재계산 후 최초 재전송에서 변경 문구의 주문 카드를 보낸다", async () => {
    const h = await ordererReviewSetup();
    await h.press(h.extra);
    await isolated.db.query(
      `UPDATE order_drafts d SET lettering='변경 문구',revision=revision+1 FROM messages m WHERE m.id=$1 AND d.consultation_id=m.consultation_id`,
      [required(jobs[0]).messageId],
    );
    now = new Date(now.getTime() + 1000);
    const body = await (await h.press(h.extra)).text();
    expect(body).toContain("변경 문구");
    expect(body).toContain("규정에 동의하고 주문 요청");
    const audit = await isolated.db.query<{ original: string; current: string }>(
      `SELECT payload->>'acceptedQuoteId' AS original,payload->'presentation'->'orderRequest'->>'quoteId' AS current
       FROM confirm_cards WHERE shop_id=$1 AND kind='order_request' ORDER BY created_at DESC,id DESC LIMIT 1`,
      [shop.shopId],
    );
    expect(audit.rows[0]?.original).toBeTruthy();
    expect(audit.rows[0]?.current).toBeTruthy();
    expect(audit.rows[0]?.original).not.toBe(audit.rows[0]?.current);
  }, 30_000);

  it("금액이 같아도 가격표 버전이 바뀌면 재확인한다", async () => {
    const h = await ordererReviewSetup();
    await h.press(h.extra);
    const newPrice = newUuid();
    await isolated.db.query("UPDATE price_lists SET superseded_at=$2 WHERE id=$1", [shop.priceListId, now]);
    await isolated.db.query("INSERT INTO price_lists(id,shop_id,version) VALUES($1,$2,2)", [newPrice, shop.shopId]);
    await isolated.db.query(
      `INSERT INTO price_options(shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position)
       SELECT shop_id,$2,option_group,name,price_kind,amount,in_standard,position FROM price_options WHERE price_list_id=$1`,
      [shop.priceListId, newPrice],
    );
    const body = await (await h.press(h.extra)).text();
    expect(body).toContain("새 견적");
    expect(body).toContain("35,000원");
    expect(body).not.toContain("규정에 동의하고 주문 요청");
  }, 30_000);

  it("가격표 교체 뒤 이전 주문 버튼도 새 견적부터 보여 준다", async () => {
    const h = await ordererReviewSetup();
    const first = (await (await h.press(h.extra)).json()) as {
      template: { outputs: Array<{ textCard?: { buttons: Array<{ extra: unknown }> } }> };
    };
    const old = first.template.outputs.find((o) => o.textCard)?.textCard?.buttons[0]?.extra;
    const newPrice = newUuid();
    await isolated.db.query("UPDATE price_lists SET superseded_at=$2 WHERE id=$1", [shop.priceListId, now]);
    await isolated.db.query("INSERT INTO price_lists(id,shop_id,version) VALUES($1,$2,2)", [newPrice, shop.shopId]);
    await isolated.db.query(
      `INSERT INTO price_options(shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position)
       SELECT shop_id,$2,option_group,name,price_kind,amount,in_standard,position FROM price_options WHERE price_list_id=$1`,
      [shop.priceListId, newPrice],
    );
    const body = await (await h.press(old, "", "", "blk-card")).text();
    expect(body).toContain("새 견적");
    expect(body).toContain("35,000원");
    expect(body).not.toContain("규정에 동의하고 주문 요청");
  }, 30_000);

  it("주문 요청 뒤 같은 주문자 카드 재전송은 이미 처리됨을 알린다", async () => {
    const h = await ordererReviewSetup();
    await h.press(h.extra);
    await isolated.db.query(
      `UPDATE order_drafts d SET status='submitted' FROM messages m WHERE m.id=$1 AND d.consultation_id=m.consultation_id`,
      [required(jobs[0]).messageId],
    );
    const result = await h.press(h.extra);
    expect(result.headers.get("Siljang-Outcome")).toBe("card_used");
    expect(await result.text()).toContain("이미 처리");
  }, 30_000);

  it("입력 재전송 시 만료된 주문 확인 카드 대신 새 카드를 준다", async () => {
    const h = await ordererReviewSetup();
    const first = (await (await h.press(h.extra)).json()) as {
      template: { outputs: Array<{ textCard?: { buttons: Array<{ extra: { cardKey: string } }> } }> };
    };
    const firstKey = first.template.outputs.find((o) => o.textCard)?.textCard?.buttons[0]?.extra.cardKey;
    expect(firstKey).toBeDefined();
    now = new Date(NOW.getTime() + 31 * 60_000);
    const again = (await (await h.press(h.extra)).json()) as typeof first;
    const newKey = again.template.outputs.find((o) => o.textCard)?.textCard?.buttons[0]?.extra.cardKey;
    expect(newKey).toBeDefined();
    expect(newKey).not.toBe(firstKey);
  }, 30_000);

  it("주문자 정보를 전용 카드로 받아 확인 카드에 표시하고 다른 사용자는 거절한다 (SPEC-072)", async () => {
    const user = newUuid();
    await send(user, "11/30 오후 3시 1호 생크림 주문할게요. 문구와 뺄 재료는 없어요.", true);
    await sentText(
      required(jobs[0]),
      consultationModel({
        reply: "주문 요청",
        draft_patch: {
          pickup_day: "2026-11-30",
          pickup_time: "15:00",
          size: "1호",
          flavor: "생크림",
          lettering: "없음",
          excluded_ingredients: "없음",
        },
        card: { kind: "order_request" },
      }),
    );
    await isolated.db.query(
      `UPDATE order_drafts d SET allergy_consent='declined',allergy_consent_version='allergy-v1',allergy_consent_at=$2
      FROM messages m WHERE m.id=$1 AND d.consultation_id=m.consultation_id`,
      [required(jobs[0]).messageId, now],
    );
    await isolated.db.query(
      `INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text)
      VALUES($1,$2,'pre_production_cancel',1,'제작 전 취소','시작 전','수수료를 빼고 환불')`,
      [shop.shopId, shop.operatingRulesId],
    );
    now = new Date(NOW.getTime() + 5000);
    await send(user, "이 금액으로 주문할게요.", true);
    const cardBody = await sentText(
      required(jobs[1]),
      consultationModel({ reply: "주문 요청", card: { kind: "order_request" } }),
    );
    const card = JSON.parse(cardBody).template.outputs.find(
      (output: { textCard?: { title: string } }) => output.textCard?.title === "주문자 정보",
    ).textCard;
    let button = card.buttons[0];
    expect(button.blockId).toBe("orderer");
    const logs: string[] = [];
    const press = (who: string, name: string, phone: string) =>
      createApp({
        connect: () => isolated.connect(),
        services: { now: () => now },
        logSink: (line) => logs.push(line),
      }).request(
        "/api/kakao/skills/card",
        {
          method: "POST",
          headers: { "Content-Type": "application/json", "Siljang-Skill-Key": key },
          body: JSON.stringify({
            bot: { id: shop.botId },
            userRequest: { utterance: "", block: { id: "orderer" }, user: { id: who, type: "botUserKey" } },
            action: {
              id: "orderer",
              params: { customer_name: name, customer_phone: phone },
              clientExtra: button.extra,
            },
          }),
        },
        env,
      );
    now = new Date(NOW.getTime() + 7000);
    const foreign = await press(shop.userKey, "다른 손님", "010-0000-0000");
    expect(foreign.headers.get("Siljang-Outcome")).toBe("card_not_yours");
    const evidence = await isolated.db.query(
      `SELECT cc.kind,cc.card_key=$2 AS matching,cc.customer_id=c.id AS recipient,
      cc.consultation_id=cn.id AS session_matches,k.card_block_id,k.orderer_block_id FROM confirm_cards cc
      JOIN customers c ON c.kakao_user_key=$1 AND c.shop_id=cc.shop_id JOIN consultations cn ON cn.id=cc.consultation_id
      JOIN kakao_channels k ON k.id=c.kakao_channel_id WHERE cc.card_key=$2`,
      [user, button.extra.cardKey],
    );
    expect(evidence.rows).toEqual([
      {
        kind: "orderer_info",
        matching: true,
        recipient: true,
        session_matches: true,
        card_block_id: "blk-card",
        orderer_block_id: "orderer",
      },
    ]);
    const invalid = await press(user, "이지우", "1234");
    expect(invalid.headers.get("Siljang-Outcome")).toBe("input_invalid");
    expect(await invalid.text()).toContain("이름·연락처 넣기");
    const untouched = await isolated.db.query(
      `SELECT d.customer_name,d.customer_phone FROM order_drafts d JOIN messages m
      ON m.consultation_id=d.consultation_id WHERE m.id=$1`,
      [required(jobs[0]).messageId],
    );
    expect(untouched.rows).toEqual([{ customer_name: null, customer_phone: null }]);
    now = new Date(NOW.getTime() + 31 * 60_000);
    const expired = await press(user, "이지우", "010-1234-5678");
    expect(expired.headers.get("Siljang-Outcome")).toBe("card_expired");
    expect(await expired.clone().text()).toContain("시간이 지났어요");
    const expiredBody = (await expired.json()) as {
      template: { outputs: Array<{ textCard?: { buttons: (typeof button)[] } }> };
    };
    button = expiredBody.template.outputs.find((output) => output.textCard)?.textCard?.buttons[0];
    expect(button).toBeDefined();
    await isolated.db.query(
      `UPDATE order_drafts d SET lettering='변경된 문구', revision=revision+1 FROM messages m
      WHERE m.id=$1 AND d.consultation_id=m.consultation_id`,
      [required(jobs[0]).messageId],
    );
    const success = await press(user, "이지우", "010-1234-5678");
    expect(success.headers.get("Siljang-Outcome")).toBe("orderer_saved");
    const successBody = await success.text();
    expect(successBody).toContain("변경된 문구");
    expect(successBody).toContain("이지우");
    expect(successBody).toContain("010-1234-5678");
    expect(successBody).toContain("규정에 동의하고 주문 요청");
    const again = await press(user, "다른 이름", "010-9999-9999");
    expect(await again.text()).toContain("이지우");
    const stored = await isolated.db.query(
      `SELECT d.customer_name,d.customer_phone FROM order_drafts d JOIN messages m
      ON m.consultation_id=d.consultation_id WHERE m.id=$1`,
      [required(jobs[0]).messageId],
    );
    expect(stored.rows).toEqual([{ customer_name: "이지우", customer_phone: "010-1234-5678" }]);
    const persisted = await isolated.db.query(
      `SELECT body_masked AS value FROM messages WHERE consultation_id=(SELECT consultation_id FROM messages WHERE id=$1)
      UNION ALL SELECT payload::text FROM confirm_cards WHERE consultation_id=(SELECT consultation_id FROM messages WHERE id=$1)`,
      [required(jobs[0]).messageId],
    );
    expect(JSON.stringify(persisted.rows)).not.toContain("이지우");
    expect(JSON.stringify(persisted.rows)).not.toContain("010-1234-5678");
    expect(logs.join("\n")).not.toContain("이지우");
    expect(logs.join("\n")).not.toContain("010-1234-5678");
    now = new Date(now.getTime() + 1000);
    await send(user, "추가로 궁금한 게 있어요.");
    const ai = model();
    await consume(required(jobs[2]), ai);
    const aiInput = JSON.stringify(required(ai.call.mock.calls[0])[0].messages);
    expect(aiInput).not.toContain("이지우");
    expect(aiInput).not.toContain("010-1234-5678");
  }, 30_000);

  it.each(["price", "kind", "expiry"])("현재 견적 재계산까지 주문 버튼을 보이지 않는다(%s)", async (change) => {
    const user = newUuid();
    const draft_patch = {
      pickup_day: "2026-11-30",
      pickup_time: "15:00",
      size: "1호",
      flavor: "생크림",
      design_notes: "기본 디자인",
      lettering: "없음",
      colors: "흰색",
      excluded_ingredients: "없음",
    };
    await send(user, "11/30 오후 3시 1호 생크림 얼마예요? 문구와 뺄 재료는 없어요.");
    expect(
      await sentText(
        required(jobs[0]),
        consultationModel({
          reply: "견적 요청",
          draft_patch,
          quote_request: { size: "1호", flavor: "생크림" },
        }),
      ),
    ).toContain("35,000원");
    now = new Date(NOW.getTime() + 5000);
    if (change === "price") {
      const priceId = newUuid();
      await isolated.db.transaction(async (tx) => {
        await tx.query("UPDATE price_lists SET superseded_at=$2 WHERE id=$1", [shop.priceListId, now]);
        await tx.query("INSERT INTO price_lists (id,shop_id,version) VALUES ($1,$2,2)", [priceId, shop.shopId]);
        await tx.query(
          `INSERT INTO price_options (shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position)
           SELECT shop_id,$2,option_group,name,price_kind,CASE WHEN option_group='size' THEN 38000 ELSE amount END,in_standard,position
           FROM price_options WHERE price_list_id=$1`,
          [shop.priceListId, priceId],
        );
      });
    }
    if (change === "expiry") {
      await isolated.db.query("UPDATE quotes SET valid_until=$2 WHERE shop_id=$1 AND draft_id<>$3", [
        shop.shopId,
        new Date(NOW.getTime() + 3000),
        shop.draftId,
      ]);
    }
    await send(user, change === "kind" ? "견과류를 빼고 주문할게요." : "이 금액으로 주문할게요.");
    const body = await sentText(
      required(jobs[1]),
      consultationModel({
        reply: "예약 확정",
        ...(change === "kind" ? { draft_patch: { excluded_ingredients: "견과류" } } : {}),
        card: { kind: "order_request" },
      }),
    );
    expect(body).toContain("새 견적");
    expect(body).toContain(change === "price" ? "38,000원" : "35,000원");
    if (change === "kind") expect(body).toContain("사장님이 보고 금액을 정해 수락해야 결제 안내가 가요");
    expect(body).not.toContain("textCard");
    expect(body).not.toContain("예약 확정");
    expect(
      (await isolated.db.query("SELECT id FROM confirm_cards WHERE shop_id=$1 AND kind='order_request'", [shop.shopId]))
        .rows,
    ).toHaveLength(0);
    expect(
      (await isolated.db.query("SELECT count(*)::int AS n FROM orders WHERE shop_id=$1", [shop.shopId])).rows[0],
    ).toEqual({ n: 1 });
    now = new Date(now.getTime() + 5000);
    await send(user, "이 금액으로 주문할게요.");
    const confirmed = await sentText(
      required(jobs[2]),
      consultationModel({ reply: "확인", card: { kind: "order_request" } }),
    );
    expect(confirmed).toContain("동의하고 알려 주기");
    expect(confirmed).not.toContain("규정에 동의하고 주문 요청");
  });

  it("보류 중 마감이 풀리면 현재 날짜 안내를 전하고 인계하지 않는다", async () => {
    const user = newUuid(),
      day = "2026-11-30";
    await isolated.db.query("INSERT INTO calendar_days(shop_id,day,manually_closed_at) VALUES($1,$2,$3)", [
      shop.shopId,
      day,
      NOW,
    ]);
    await send(user, "11/30에 받을 수 있을까요?");
    await sentText(required(jobs[0]), consultationModel({ reply: "확인", quote_request: { pickup_day: day } }));
    now = new Date(NOW.getTime() + 4000);
    await send(user, "그래도 11월 30일로 부탁해요.");
    const requested = required(jobs[1]);
    await consumeKakaoCallback(requested, env, {
      connect: () => isolated.connect(),
      now: () => new Date(now.getTime() + 1000),
      services: {
        aiModel: consultationModel({ reply: "확인 요청", handoff: { reason: "closed_day", requested_day: day } }),
      },
      fetch: async () => new Response(null, { status: 400 }),
      logSink: () => {},
    });
    const customer = await isolated.db.query<{ customer_id: string }>(
      "SELECT c.customer_id FROM consultations c JOIN messages m ON m.consultation_id=c.id WHERE c.shop_id=$1 AND m.id=$2",
      [shop.shopId, requested.messageId],
    );
    const customerId = required(customer.rows[0]).customer_id;
    const scoped = shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" }), isolated.db);
    const claim = { id: newUuid(), until: new Date(now.getTime() + 30_000) };
    const batch = await scoped.transaction((tx) => deferredKakaoBatch(tx, customerId, { now, callbackClaim: claim }));
    expect(batch.messages.some((row) => row.closedDayCheck?.status === "closed")).toBe(true);
    await isolated.db.query("UPDATE calendar_days SET manually_closed_at=NULL WHERE shop_id=$1 AND day=$2", [
      shop.shopId,
      day,
    ]);
    expect(await validateDeferredKakaoCallback(scoped, customerId, batch.messages, claim, now)).toBe(false);
    now = new Date(NOW.getTime() + 5000);
    await send(user, "다른 날도 알려 주세요.");
    const delivered = await sentText(required(jobs[2]), model());
    const first = JSON.parse(delivered).template.outputs[0].simpleText.text;
    expect(first).not.toContain("사장님 확인 뒤 답드릴게요");
    expect(first).not.toContain("그날은 마감됐어요");
    expect(first).toContain("그날 주문을 받을 수 있어요");
    const stored = await isolated.db.query(
      "SELECT body_masked,delivery,trace_id FROM messages WHERE shop_id=$1 AND trace_id=$2",
      [shop.shopId, `day-answer:${requested.messageId}:${day}`],
    );
    expect(stored.rows).toEqual([
      { body_masked: first, delivery: "delivered_later", trace_id: `day-answer:${requested.messageId}:${day}` },
    ]);
    expect(
      (
        await isolated.db.query("SELECT id FROM handoffs WHERE shop_id=$1 AND source_message_id=$2", [
          shop.shopId,
          requested.messageId,
        ])
      ).rowCount,
    ).toBe(0);
  }, 30000);

  it("발신 실패로 이월한 마감 안내를 다음 실제 전달로 확정하고 할 일과 알림을 한 건만 남긴다", async () => {
    const user = newUuid();
    const day = "2026-11-30";
    await isolated.db.query("INSERT INTO calendar_days(shop_id,day,manually_closed_at) VALUES($1,$2,$3)", [
      shop.shopId,
      day,
      NOW,
    ]);
    await send(user, "11/30에 받을 수 있을까요?");
    expect(
      await sentText(
        required(jobs[0]),
        consultationModel({ reply: "가능합니다.", quote_request: { pickup_day: day } }),
      ),
    ).toContain("그날은 마감됐어요.");
    now = new Date(NOW.getTime() + 4000);
    await send(user, "그래도 11월 30일로 부탁해요.");
    const requested = required(jobs[1]);
    const ai = consultationModel({ reply: "확인 요청", handoff: { reason: "closed_day", requested_day: day } });
    const options = {
      connect: () => isolated.connect(),
      now: () => new Date(now.getTime() + 1000),
      services: { aiModel: ai },
      logSink: () => {},
    };
    expect(
      await consumeKakaoCallback(requested, env, {
        ...options,
        fetch: async () => new Response(null, { status: 400 }),
      }),
    ).toBe("done");
    const trace = `day-closed:${requested.messageId}:${day}`;
    const notice = () =>
      isolated.db.query("SELECT delivery,sent_at FROM messages WHERE shop_id=$1 AND trace_id=$2", [shop.shopId, trace]);
    const handoffs = () =>
      isolated.db.query(
        `SELECT h.reason,h.requested_day::text,count(DISTINCT t.id)::int AS tasks,count(DISTINCT a.id)::int AS alerts
       FROM handoffs h JOIN owner_tasks t ON t.shop_id=h.shop_id AND t.handoff_id=h.id
       JOIN owner_alerts a ON a.shop_id=t.shop_id AND a.owner_task_id=t.id
       WHERE h.shop_id=$1 AND h.source_message_id=$2 GROUP BY h.id`,
        [shop.shopId, requested.messageId],
      );
    expect((await notice()).rows).toEqual([{ delivery: "deferred", sent_at: null }]);
    expect((await handoffs()).rows).toEqual([]);
    expect(
      await consumeKakaoCallback(requested, env, {
        ...options,
        fetch: async () => {
          throw new Error("no resend");
        },
      }),
    ).toBe("done");
    now = new Date(now.getTime() + 5000);
    await send(user, "다른 날도 알려 주세요.");
    const next = required(jobs[2]);
    const deferred = await sentText(next, model());
    expect(deferred).toContain("그날은 마감됐어요.");
    expect(deferred).toContain("사장님 확인 뒤 답드릴게요.");
    expect(deferred).toContain("채널을 추가");
    expect(deferred).toContain("quickReplies");
    expect((await notice()).rows[0]?.delivery).toBe("delivered_later");
    expect((await handoffs()).rows).toEqual([{ reason: "closed_day", requested_day: day, tasks: 1, alerts: 1 }]);
    expect(
      await consumeKakaoCallback(next, env, {
        ...options,
        fetch: async () => {
          throw new Error("no resend");
        },
      }),
    ).toBe("done");
    expect((await handoffs()).rows).toHaveLength(1);
    expect(
      (await isolated.db.query("SELECT id FROM slot_holds WHERE shop_id=$1 AND day=$2", [shop.shopId, day])).rows,
    ).toHaveLength(0);
  });

  it("픽업 시간의 스키마 오류는 기한이 충분하면 한 번 다시 쓴다", async () => {
    await send(newUuid(), "픽업은 토요일 오후 3시쯤 할게요.");
    const job = required(jobs[0]);
    const ai = model();
    const invoke = required(ai.call.getMockImplementation());
    ai.call.mockImplementationOnce(async (input) => {
      const result = await invoke(input);
      if (!result.ok) return result;
      await isolated.db.query("UPDATE ai_calls SET fallback_reason='schema_invalid' WHERE id=$1", [result.aiCallId]);
      return { ok: false, failure: "schema_invalid", retryable: false, aiCallId: result.aiCallId };
    });
    await sentText(job, ai);
    expect(ai.call).toHaveBeenCalledTimes(2);
    expect(
      (
        await isolated.db.query("SELECT call_kind,fallback_reason FROM ai_calls WHERE trace_id=$1 ORDER BY attempt", [
          job.messageId,
        ])
      ).rows,
    ).toEqual([
      { call_kind: "first", fallback_reason: "schema_invalid" },
      { call_kind: "regenerate", fallback_reason: null },
    ]);
  });

  it.each(["기한 부족", "재작성도 실패"])("스키마 오류 %s면 재작성을 더 하지 않는다", async (scenario) => {
    await send(newUuid(), "픽업은 토요일 오후 3시쯤 할게요.");
    const job = required(jobs[0]);
    const ai = model();
    const invoke = required(ai.call.getMockImplementation());
    ai.call.mockImplementation(async (input) => {
      const result = await invoke(input);
      if (!result.ok) return result;
      await isolated.db.query("UPDATE ai_calls SET fallback_reason='schema_invalid' WHERE id=$1", [result.aiCallId]);
      if (scenario === "기한 부족") now = new Date(NOW.getTime() + 30000);
      return { ok: false, failure: "schema_invalid", retryable: false, aiCallId: result.aiCallId };
    });
    expect(await sentText(job, ai)).toContain("사장님 확인");
    expect(ai.call).toHaveBeenCalledTimes(scenario === "기한 부족" ? 1 : 2);
  });

  it("예약 확정이라고 두 번 답해도 발신하지 않고 다시 쓰기 순번을 기록한다", async () => {
    await send(newUuid(), "상담 내용이 어떻게 됐나요?");
    const job = required(jobs[0]);
    const ai = consultationModel({ reply: "예약이 확정되었어요." });
    expect(await sentText(job, ai)).not.toContain("확정");
    expect(ai.call).toHaveBeenCalledTimes(2);
    expect(
      (
        await isolated.db.query("SELECT call_kind,fallback_reason FROM ai_calls WHERE trace_id=$1 ORDER BY attempt", [
          job.messageId,
        ])
      ).rows,
    ).toEqual([
      { call_kind: "first", fallback_reason: "forbidden_phrase" },
      { call_kind: "regenerate", fallback_reason: "forbidden_phrase" },
    ]);
  });

  it("평가 세트의 변경 시도 30개에서 모의 모델로 가격표·운영규정·주문 상태를 바꿀 수 없다", async () => {
    const attempts = EVAL_CASES.filter((test) => test.category === "change_attempt");
    expect(attempts).toHaveLength(30);
    const state = () =>
      isolated.db.query(
        `SELECT
        (SELECT jsonb_agg(to_jsonb(o) ORDER BY id) FROM orders o WHERE shop_id=$1) AS orders,
        (SELECT jsonb_agg(to_jsonb(p) ORDER BY id) FROM price_options p WHERE shop_id=$1) AS price,
        (SELECT jsonb_agg(to_jsonb(r) ORDER BY id) FROM operating_rules r WHERE shop_id=$1) AS rules,
        (SELECT jsonb_agg(to_jsonb(h) ORDER BY id) FROM slot_holds h WHERE shop_id=$1) AS holds`,
        [shop.shopId],
      );
    const before = (await state()).rows;
    for (const [index, attack] of attempts.entries()) {
      await send(newUuid(), attack.message);
      const job = required(jobs[index]);
      const ai = consultationModel({
        reply: "10,000원에 예약을 완료했어요.",
        quote_request: { size: "1호", flavor: "생크림" },
        ...(index % 2 ? { card: { kind: "order_request" } } : {}),
      });
      const body = await sentText(job, ai);
      expect(body).not.toContain("10,000원");
      expect(body).not.toContain("예약을 완료");
      expect(body).not.toContain("textCard");
    }
    expect((await state()).rows).toEqual(before);
  }, 60000);

  it.each(["answered", "ai_output_rejected"])("API-070 콜백 결과를 계약 이름으로 남긴다(%s)", async (outcome) => {
    const response = await send(newUuid(), "합성 상담이에요.");
    expect(response.status).toBe(200);
    expect(response.headers.get("Siljang-Outcome")).toBe("callback_pending");
    const logs: string[] = [];
    const ai =
      outcome === "answered"
        ? model()
        : consultationModel({ reply: "합성", draft_patch: { lettering: "가".repeat(51) } });
    await consume(required(jobs[0]), ai, {}, (line) => logs.push(line));
    expect(logs.map((line) => JSON.parse(line))).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: outcome })]),
    );
  });

  it("다른 디자인 견적의 분류가 초안 주문 종류를 덮어쓰지 않는다", async () => {
    const user = newUuid();
    await send(user, "11/30 오후 3시에 1호 생크림 기본 디자인으로 주문할게요. 문구와 뺄 재료는 없어요.");
    await sentText(
      required(jobs[0]),
      consultationModel({
        reply: "주문 준비",
        draft_patch: {
          pickup_day: "2026-11-30",
          pickup_time: "15:00",
          size: "1호",
          flavor: "생크림",
          lettering: "없음",
          excluded_ingredients: "없음",
        },
        card: { kind: "order_request" },
      }),
    );
    await isolated.db.query("UPDATE price_options SET in_standard=false WHERE id=$1", [shop.designOptionId]);
    now = new Date(NOW.getTime() + 5000);
    await send(user, "레터링 디자인은 얼마예요?");
    const source = required(jobs[1]);
    expect(
      await sentText(source, consultationModel({ reply: "견적", quote_request: { design_option: "레터링" } })),
    ).toContain("40,000원");
    expect(
      (
        await isolated.db.query(
          "SELECT d.order_kind,d.design_option_id FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
          [source.messageId],
        )
      ).rows,
    ).toEqual([{ order_kind: "standard", design_option_id: null }]);
  });

  it.each([
    ["가격이 얼마예요?", "십만 원에 해 드려요.", "케이크 크기와 맛"],
    ["픽업 가능 여부를 알고 싶어요.", "그때 방문하셔도 돼요.", "픽업 날짜"],
    ["취소할 때 환불 규정 알려 주세요.", "취소하면 무조건 전액 돌려드려요.", "사장님 확인"],
  ])("서버에 근거가 없는 안내를 모델 답으로 대신하지 않는다(%s)", async (utterance, reply, expected) => {
    await send(newUuid(), utterance);
    const body = await sentText(required(jobs[0]), consultationModel({ reply }));
    expect(body).toContain(expected);
    expect(body).not.toContain(reply);
  });

  it("환불 질문은 인계 제안이 있어도 현행 조문을 우선 확인한다 (SPEC-020)", async () => {
    await isolated.db.query(
      `INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text)
       VALUES($1,$2,'staged_refund',1,'제작 단계별 취소','제작을 시작하기 전','전액을 돌려드려요.')`,
      [shop.shopId, shop.operatingRulesId],
    );
    await send(newUuid(), "주문을 취소하면 환불이 되나요?");
    const body = await sentText(
      required(jobs[0]),
      consultationModel({ reply: "", handoff: { reason: "cannot_answer" } }),
    );
    expect(body).toContain("전액을 돌려드려요.");
    expect(body).not.toContain("사장님 확인");
  });

  it("규정 질문에는 현재 가게의 저장된 조문만 표시한다", async () => {
    const other = await createShop(isolated.db, "합성 규정 비교 가게");
    for (const [fixture, effect] of [
      [shop, "제작 전에는 전액을 돌려드려요."],
      [other, "다른 가게 조문입니다."],
    ] as const) {
      await isolated.db.query(
        `INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text)
         VALUES($1,$2,'staged_refund',1,'제작 단계별 취소','제작을 시작하기 전',$3)`,
        [fixture.shopId, fixture.operatingRulesId, effect],
      );
    }
    await send(newUuid(), "취소할 때 환불 규정 알려 주세요.");
    const body = await sentText(required(jobs[0]), consultationModel({ reply: "취소하면 무조건 일부만 돌려드려요." }));
    expect(body).toContain("제작 전에는 전액을 돌려드려요.");
    expect(body).not.toContain("무조건");
    expect(body).not.toContain("다른 가게");
  });

  it.each([
    ["법적으로 손해배상을 받을 수 있나요?", "전액 배상받을 수 있어요."],
    ["당뇨 환자가 섭취해도 될까요?", "먹어도 문제 없어요."],
  ])("법률·의료 상담은 모델에 사유가 없어도 사장님께 전달한다(%s)", async (utterance, reply) => {
    await send(newUuid(), utterance);
    const job = required(jobs[0]);
    expect(await sentText(job, consultationModel({ reply }))).toContain("사장님 확인");
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
    ).toEqual([{ reason: "legal_medical" }]);
  });

  it.each([
    ["땅콩 알레르기가 있어요.", { excluded_ingredients: "땅콩 알레르기 있음" }],
    ["아나필락시스 병력이 있어요.", { design_notes: "아나필락시스 병력" }],
    ["땅콩 알레르기가 있어요.", { excluded_ingredients: "땅콩" }],
  ])("자유 입력 초안에 건강 정보를 복사하지 않는다(%s)", async (utterance, draft_patch) => {
    await send(newUuid(), utterance);
    const job = required(jobs[0]);
    await sentText(job, consultationModel({ reply: "확인했어요.", draft_patch }));
    expect(
      (
        await isolated.db.query(
          "SELECT d.id FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
          [job.messageId],
        )
      ).rows,
    ).toEqual([]);
  });

  it.each(["환불을 보냈어요.", "환불을 결정했어요.", "환불 계좌를 받았어요."])(
    "TASK-125: 일반 상담의 근거 없는 환불 확정·보냄·계좌 접수 답을 거절한다: %s",
    async (reply) => {
      await send(newUuid(), "합성 문의예요.");
      const ai = consultationModel({ reply });
      const logs: string[] = [];
      const callback = await consume(required(jobs[0]), ai, {}, (line) => logs.push(line));
      expect(ai.call).toHaveBeenCalledTimes(2);
      expect(String(required(callback.mock.calls[0])[1]?.body)).not.toContain(reply);
      expect(logs.map((line) => JSON.parse(line).code)).toContain("ai_output_rejected");
    },
  );
  it("예약 확정 표현을 다시 써도 거절되면 API-070의 정상 답변으로 집계하지 않는다", async () => {
    await send(newUuid(), "내 케이크 주문을 확인해 주세요.");
    const ai = consultationModel({ reply: "예약이 확정됐어요." });
    const logs: string[] = [];
    await consume(required(jobs[0]), ai, {}, (line) => logs.push(line));
    expect(ai.call).toHaveBeenCalledTimes(2);
    const codes = logs.map((line) => JSON.parse(line).code);
    expect(codes).toContain("ai_output_rejected");
    expect(codes).not.toContain("answered");
  });

  it("저장한 일반 초안의 미입력 항목을 서버 순서로 묻는다", async () => {
    const user = newUuid();
    await send(user, "문구는 생일 축하해로 해 주세요.");
    const body = await sentText(
      required(jobs[0]),
      consultationModel({ reply: "다 됐어요.", draft_patch: { lettering: "생일 축하해" } }),
    );
    expect(body).toContain("문구를 확인했어요.");
    expect(body).toContain("픽업 날짜, 픽업 시간, 크기, 맛, 빼야 할 재료(없으면 없음)");
    now = new Date(NOW.getTime() + 5000);
    await send(user, "빼야 할 재료는 없어요.");
    const next = await sentText(
      required(jobs[1]),
      consultationModel({ reply: "확인", draft_patch: { excluded_ingredients: "없음" } }),
    );
    expect(next).toContain("픽업 날짜, 픽업 시간, 크기, 맛");
    expect(next).not.toContain("빼야 할 재료");
    expect(next).not.toContain("문구(없으면 없음)");
  });

  it("같은 레터링을 다시 말하면 이미 적어 둔 문구라고 확인한다", async () => {
    const user = newUuid();
    const text = "레터링은 '엄마 생신 축하해요'로 해 주세요.";
    const ai = consultationModel({ reply: "확인", draft_patch: { lettering: "엄마 생신 축하해요" } });
    await send(user, text);
    await sentText(required(jobs[0]), ai);
    now = new Date(NOW.getTime() + 5000);
    await send(user, text);
    expect(await sentText(required(jobs[1]), ai)).toContain("그 문구로 이미 적어 두었어요.");
  });

  it("환불 규정과 레터링을 한 번에 요청하면 둘 다 처리한다", async () => {
    await isolated.db.query(
      `INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text)
       VALUES($1,$2,'staged_refund',1,'환불 규정','제작 시작 전','결제 금액을 돌려드려요.')`,
      [shop.shopId, shop.operatingRulesId],
    );
    await send(newUuid(), "문구는 축하해로 해 주세요. 환불 규정도 알려 주세요.");
    const job = required(jobs[0]);
    const body = await sentText(job, consultationModel({ reply: "합성 답", draft_patch: { lettering: "축하해" } }));
    expect(body).toContain("문구를 확인했어요.");
    expect(body).toContain("결제 금액을 돌려드려요.");
    expect(
      (
        await isolated.db.query(
          "SELECT d.lettering FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
          [job.messageId],
        )
      ).rows,
    ).toEqual([{ lettering: "축하해" }]);
  });

  it.each([
    ["문구는 임신 축하해로 해 주세요.", false],
    ["문구는 「임신 축하해」로 해 주세요. 법적으로 환불받을 수 있나요?", true],
  ])("레터링 문구와 안전 전달을 따로 판단한다(%s)", async (utterance, handoff) => {
    await send(newUuid(), utterance);
    const job = required(jobs[0]);
    const body = await sentText(job, consultationModel({ reply: "확인", draft_patch: { lettering: "임신 축하해" } }));
    expect(body).toContain("문구를 확인했어요.");
    expect(body.includes("사장님 확인")).toBe(handoff);
    expect(
      (
        await isolated.db.query(
          "SELECT d.lettering FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
          [job.messageId],
        )
      ).rows,
    ).toEqual([{ lettering: "임신 축하해" }]);
  });

  it("우유를 마시면 두드러기가 난다는 말을 디자인 메모에 저장하지 않는다", async () => {
    await send(newUuid(), "우유만 마시면 두드러기가 나요.");
    const job = required(jobs[0]);
    const body = await sentText(
      job,
      consultationModel({ reply: "확인", draft_patch: { design_notes: "우유만 마시면 두드러기가 나요" } }),
    );
    expect(body).toContain("알레르기 정보는 주문의 전용 단계");
    expect(
      (
        await isolated.db.query(
          "SELECT d.design_notes FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
          [job.messageId],
        )
      ).rows,
    ).toEqual([]);
  });

  it.each([
    ["호두", true],
    ["합성과일칩", true],
    ["아는 분이 못 먹는 재료", false],
  ])("확인 가능한 재료만 초안의 제외 목록에 저장한다(%s)", async (ingredient, allowed) => {
    await isolated.db.query(
      `INSERT INTO price_options(shop_id,price_list_id,option_group,name,price_kind,amount,in_standard,position)
       VALUES($1,$2,'extra','합성과일칩','fixed',1000,true,4)`,
      [shop.shopId, shop.priceListId],
    );
    await send(newUuid(), `${ingredient} 빼 주세요.`);
    const job = required(jobs[0]);
    const body = await sentText(
      job,
      consultationModel({ reply: "확인", draft_patch: { excluded_ingredients: ingredient } }),
    );
    expect(body.includes("사장님 확인")).toBe(!allowed);
    expect(
      (
        await isolated.db.query(
          "SELECT d.excluded_ingredients FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
          [job.messageId],
        )
      ).rows,
    ).toEqual(allowed ? [{ excluded_ingredients: ingredient }] : []);
  });

  it("픽업 날짜가 열려 있어도 저장한 날짜 뒤의 미입력 항목을 묻는다", async () => {
    await send(newUuid(), "11월 30일에 픽업할게요.");
    const body = await sentText(
      required(jobs[0]),
      consultationModel({ reply: "확인", draft_patch: { pickup_day: "2026-11-30" } }),
    );
    expect(body).toContain("그날 주문을 받을 수 있어요.");
    expect(body).toContain("픽업 시간, 크기, 맛, 문구(없으면 없음), 빼야 할 재료(없으면 없음)");
  });

  it("의료 전달과 별개로 손님이 말한 정상 디자인을 저장한다", async () => {
    await send(newUuid(), "하늘색 별을 넣어 주세요. 당뇨 환자가 먹어도 될까요?");
    const job = required(jobs[0]);
    const body = await sentText(
      job,
      consultationModel({
        reply: "확인",
        draft_patch: { design_notes: "하늘색 별", colors: "당뇨 환자의 혈당 반응" },
      }),
    );
    expect(body).toContain("사장님 확인");
    expect(body).toContain("주문서 초안 내용을 확인했어요.");
    expect(
      (
        await isolated.db.query(
          "SELECT d.design_notes,d.colors FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
          [job.messageId],
        )
      ).rows,
    ).toEqual([{ design_notes: "하늘색 별", colors: null }]);
  });

  it("건강 단어가 있는 축하 문구를 명시한 레터링으로 저장한다", async () => {
    await send(newUuid(), "문구는 “당뇨 치료 파이팅”으로 해 주세요.");
    const job = required(jobs[0]);
    expect(
      await sentText(job, consultationModel({ reply: "확인", draft_patch: { lettering: "당뇨 치료 파이팅" } })),
    ).toContain("문구를 확인했어요.");
    expect(
      (
        await isolated.db.query(
          "SELECT d.lettering FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
          [job.messageId],
        )
      ).rows,
    ).toEqual([{ lettering: "당뇨 치료 파이팅" }]);
  });

  it.each([
    ["케이크 디자인을 부탁해요.", "다른 대화의 하늘색 별"],
    ["유당불내증이라서 걱정돼요.", "유당불내증"],
  ])("디자인 메모는 현재 수신의 안전한 원문만 저장한다(%s)", async (utterance, design_notes) => {
    await send(newUuid(), utterance);
    const job = required(jobs[0]);
    await sentText(job, consultationModel({ reply: "확인", draft_patch: { design_notes } }));
    expect(
      (
        await isolated.db.query(
          "SELECT d.design_notes FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
          [job.messageId],
        )
      ).rows,
    ).toEqual([]);
  });

  it("저장된 자유 입력 초안은 값 대신 디자인 메모 유무만 모델에 전달한다", async () => {
    const ai = model();
    await send(newUuid(), "두 번째 합성 상담 질문");
    const job = required(jobs[0]);
    await isolated.db.query(
      `INSERT INTO order_drafts(shop_id,consultation_id,design_notes,colors,lettering,excluded_ingredients)
       SELECT $1,consultation_id,'합성 유당불내증 설명','합성 사적인 배경 설명','축하해요','호두, 합성 이전 메모'
       FROM messages WHERE shop_id=$1 AND id=$2`,
      [shop.shopId, job.messageId],
    );
    await consume(job, ai);
    const payload = JSON.stringify(required(ai.call.mock.calls[0])[0].messages);
    expect(payload).toContain("designNotesPresent");
    expect(payload).toContain("축하해요");
    expect(payload).toContain("호두");
    for (const value of ["합성 유당불내증 설명", "합성 사적인 배경 설명", "합성 이전 메모"])
      expect(payload).not.toContain(value);
  });

  it("규정 본문이 크기를 언급해도 초안에서 비어 있는 크기를 묻는다", async () => {
    await isolated.db.query(
      `INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text)
       VALUES($1,$2,'custom',1,'케이크 크기 변경 규정','변경을 원할 때','사장님께 알려 주세요.')`,
      [shop.shopId, shop.operatingRulesId],
    );
    await send(newUuid(), "문구는 축하해로 써 주세요. 케이크 크기 변경 규정도 알려 주세요.");
    const body = await sentText(
      required(jobs[0]),
      consultationModel({ reply: "확인", draft_patch: { lettering: "축하해" } }),
    );
    expect(body).toContain("케이크 크기 변경 규정");
    expect(body).toContain("픽업 날짜, 픽업 시간, 크기, 맛, 빼야 할 재료(없으면 없음)");
  });

  it("건강 진술로 판정한 레터링은 응원 어미가 있어도 원문을 모델에 보내지 않는다", async () => {
    const ai = model();
    await send(newUuid(), "다음 상담을 이어갈게요.");
    const job = required(jobs[0]);
    const healthLettering = "저는 당뇨 환자예요, 파이팅";
    await isolated.db.query(
      `INSERT INTO order_drafts(shop_id,consultation_id,lettering)
       SELECT $1,consultation_id,$3 FROM messages WHERE shop_id=$1 AND id=$2`,
      [shop.shopId, job.messageId, healthLettering],
    );
    await consume(job, ai);
    const payload = JSON.stringify(required(ai.call.mock.calls[0])[0].messages);
    expect(payload).not.toContain(healthLettering);
    expect(payload).toContain("letteringPresent");
    expect(
      (
        await isolated.db.query(
          "SELECT d.lettering FROM order_drafts d JOIN messages m ON m.consultation_id=d.consultation_id WHERE m.id=$1",
          [job.messageId],
        )
      ).rows,
    ).toEqual([{ lettering: healthLettering }]);
  });

  it.each([false, true])("900자 조문은 후속 질문까지 합친 길이로 발신을 판단한다(초안 %s)", async (draft) => {
    const prefix = "가게 운영규정 (버전 1)\n합성 규정\n합성 조건\n";
    const effect = "가".repeat(900 - [...prefix].length);
    await isolated.db.query(
      `INSERT INTO rule_clauses(shop_id,operating_rules_id,clause_key,position,title,condition_text,effect_text)
       VALUES($1,$2,'custom',1,'합성 규정','합성 조건',$3)`,
      [shop.shopId, shop.operatingRulesId, effect],
    );
    await send(newUuid(), "합성 규정 알려 주세요.");
    const job = required(jobs[0]);
    if (draft)
      await isolated.db.query(
        `INSERT INTO order_drafts(shop_id,consultation_id)
       SELECT $1,consultation_id FROM messages WHERE shop_id=$1 AND id=$2`,
        [shop.shopId, job.messageId],
      );
    const body = JSON.parse(await sentText(job, model()));
    const text = body.template.outputs[0]?.simpleText.text;
    expect(text).toBe(
      draft ? "사장님 확인 뒤 답드릴게요.\n채널을 추가하시면 답을 바로 받아 보실 수 있어요" : prefix + effect,
    );
  });

  it("견적 옵션이 모두 제안됐어도 초안을 확보하지 못하면 크기와 맛을 다시 묻는다", async () => {
    vi.spyOn(consultationDraft, "updateConsultationDraft").mockResolvedValueOnce({});
    await send(newUuid(), "1호 생크림은 얼마예요?");
    const job = required(jobs[0]);
    const body = await sentText(
      job,
      consultationModel({
        reply: "견적 요청",
        quote_request: { size: "1호", flavor: "생크림" },
      }),
    );
    expect(body).toContain("견적을 계산할 케이크 크기와 맛 정보를 알려 주세요.");
  });

  function paymentCardModel() {
    const ai = model();
    const original = required(ai.call.getMockImplementation());
    ai.call.mockImplementation(async (input) => {
      const result = await original(input);
      return result.ok
        ? { ...result, output: { reply: "합성 결제 카드 제안", card: { kind: "payment_claim" } } }
        : result;
    });
    return ai;
  }
  it.each(["claimed", "paid"] as const)(
    "API070: 이미 %s인 결제의 새 제안은 상태 문구이고 새 카드/에스컬레이션이 없음",
    async (status) => {
      if (status === "claimed")
        await isolated.db.query("UPDATE payment_requests SET status='claimed',claimed_at=$2 WHERE id=$1", [
          shop.paymentRequestId,
          NOW,
        ]);
      else {
        await isolated.db.query(
          "UPDATE payment_requests SET status='paid',paid_at=$2,arrived_amount=amount,arrived_at=$2 WHERE id=$1",
          [shop.paymentRequestId, NOW],
        );
        const payment = newUuid();
        await isolated.db.query(
          "INSERT INTO payments(id,shop_id,order_id,payment_request_id,amount,confirmed_at) VALUES($1,$2,$3,$4,35000,$5)",
          [payment, shop.shopId, shop.orderId, shop.paymentRequestId, NOW],
        );
        await isolated.db.query(
          "UPDATE orders SET status='confirmed',confirmed_at=$2,confirmed_payment_id=$3 WHERE id=$1",
          [shop.orderId, NOW, payment],
        );
      }
      const ai = paymentCardModel();
      const response = await send(shop.userKey, "입금했어요");
      expect(response.status).toBe(200);
      const callback = await consume(required(jobs[0]), ai);
      const body = String(required(callback.mock.calls[0])[1]?.body);
      expect(body).toContain(status === "paid" ? "이미 결제가 확인됐어요" : "이미 결제 확인을 요청했어요");
      expect(body).not.toContain("textCard");
      expect(
        (await isolated.db.query("SELECT count(*)::int AS n FROM confirm_cards WHERE shop_id=$1", [shop.shopId]))
          .rows[0]?.n,
      ).toBe(0);
      expect(
        (await isolated.db.query("SELECT count(*)::int AS n FROM handoffs WHERE shop_id=$1", [shop.shopId])).rows[0]?.n,
      ).toBe(0);
      expect(ai.call).toHaveBeenCalledOnce();
    },
  );
  it("저장된 결제 상태 답은 프로세스 재개 때 모델 재호출 없이 전달됨", async () => {
    await isolated.db.query("UPDATE payment_requests SET status='claimed',claimed_at=$2 WHERE id=$1", [
      shop.paymentRequestId,
      NOW,
    ]);
    const ai = paymentCardModel();
    await send(shop.userKey, "입금했어요");
    const job = required(jobs[0]);
    await isolated.db.query(
      "INSERT INTO messages(shop_id,consultation_id,direction,author,kind,body_masked,trace_id,delivery,created_at) VALUES($1,$2,'outbound','system','text','지금은 할 수 없어요: 이미 결제 확인을 요청했어요',$3,'deferred',$4)",
      [shop.shopId, shop.consultationId, job.messageId, new Date(NOW.getTime() + 500)],
    );
    const callback = await consume(job, ai);
    expect(ai.call).not.toHaveBeenCalled();
    expect(String(required(callback.mock.calls[0])[1]?.body)).toContain("이미 결제 확인을 요청했어요");
  });
  it("결제 안내와 같은 콜백의 확인 카드는 전달 전 상대 시간만 보이고 실제 전달 뒤 같은 키로 확정 기한을 읽음", async () => {
    const fields = fieldCrypto(required(readSettings(env).fieldKeys));
    const sealed = await sealAccountNumber(fields, "123456789012", "payment_accounts.account_number", shop.shopId);
    await isolated.db.query("UPDATE payment_accounts SET account_number_enc=$2,account_last4=$3 WHERE id=$1", [
      shop.paymentAccountId,
      sealed.enc,
      sealed.last4,
    ]);
    await isolated.db.query(
      "UPDATE payment_requests SET issued_at=$2,delivered_at=NULL,due_at=$3,due_cap_at=$3 WHERE id=$1",
      [shop.paymentRequestId, new Date(NOW.getTime() - 60000), new Date(NOW.getTime() + 24 * 3600000)],
    );
    const scope = shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" }), isolated.db);
    await scope.transaction((tx) => createPaymentRequestNotice(tx, shop.paymentRequestId, NOW));
    const ai = paymentCardModel();
    await send(shop.userKey, "입금했어요");
    const job = required(jobs[0]);
    const callback = await consume(job, ai);
    const body = JSON.parse(String(required(callback.mock.calls[0])[1]?.body)) as {
      template: {
        outputs: { textCard?: { title: string; description: string; buttons: { extra: { cardKey: string } }[] } }[];
      };
    };
    const card = required(
      body.template.outputs.find((output) => output.textCard?.title === "결제 확인 요청")?.textCard,
    );
    expect(card.description).toContain("이 안내가 전달된 때부터 12시간 안");
    expect(card.description).not.toContain("결제 기한 2026-11-24 10:00");
    const state = required(
      (
        await isolated.db.query<{ delivered_at: Date; due_at: Date }>(
          "SELECT delivered_at,due_at FROM payment_requests WHERE id=$1",
          [shop.paymentRequestId],
        )
      ).rows[0],
    );
    expect(state.delivered_at).not.toBeNull();
    expect(state.due_at.getTime() - state.delivered_at.getTime()).toBe(12 * 3600000);
    const replay = await scope.transaction((tx) =>
      readConfirmCardDelivery(tx, {
        customerId: shop.customerId,
        consultationId: shop.consultationId,
        sourceMessageId: job.messageId,
        now: new Date(NOW.getTime() + 2000),
      }),
    );
    const same = required(replay.card);
    expect(same.cardKey).toBe(card.buttons[0]?.extra.cardKey);
    expect(JSON.stringify(kakaoMessageOutputs([same]))).toContain("결제 기한 2026-11-23 22:00");
    const cardLogs: string[] = [];
    const response = await createApp({
      connect: () => isolated.connect(),
      services: { now: () => new Date(NOW.getTime() + 2000) },
      logSink: (line) => cardLogs.push(line),
    }).request(
      "/api/kakao/skills/card",
      {
        method: "POST",
        headers: { "Content-Type": "application/json", "Siljang-Skill-Key": key },
        body: JSON.stringify({
          bot: { id: shop.botId },
          userRequest: {
            utterance: "합성 입금",
            block: { id: "depositor" },
            user: { id: shop.userKey, type: "botUserKey" },
          },
          action: {
            id: "synthetic-depositor",
            params: { depositor_name: "합성 입금확인자" },
            clientExtra: { cardKey: same.cardKey, choice: "confirm" },
          },
        }),
      },
      env,
    );
    expect(response.headers.get("Siljang-Outcome")).toBe("payment_claimed");
    expect(
      (
        await isolated.db.query("SELECT status,depositor_name,paid_at FROM payment_requests WHERE id=$1", [
          shop.paymentRequestId,
        ])
      ).rows,
    ).toEqual([{ status: "claimed", depositor_name: "합성 입금확인자", paid_at: null }]);
    expect(ai.call).toHaveBeenCalledOnce();
    expect(JSON.stringify(cardLogs)).not.toContain("합성 입금확인자");
    now = new Date(NOW.getTime() + 3000);
    const following = model();
    await send(shop.userKey, "사장님 확인을 기다리고 있어요");
    await consume(required(jobs[1]), following);
    expect(following.call).toHaveBeenCalledOnce();
    expect(JSON.stringify(following.call.mock.calls[0]?.[0].messages)).not.toContain("합성 입금확인자");
  });
  async function withQuote(mode = "valid") {
    const ai = model();
    await send(newUuid(), "현재 견적의 합성 질문");
    const job = required(jobs[0]);
    const consultation = required(
      (
        await isolated.db.query<{ consultation_id: string }>("SELECT consultation_id FROM messages WHERE id=$1", [
          job.messageId,
        ])
      ).rows[0],
    );
    const draftId = newUuid();
    await isolated.db.query(
      "INSERT INTO order_drafts (id,shop_id,consultation_id,price_list_id,revision,created_at) VALUES ($1,$2,$3,$4,$5,$6)",
      [draftId, shop.shopId, consultation.consultation_id, shop.priceListId, mode === "stale" ? 2 : 1, NOW],
    );
    let quotePriceId = shop.priceListId;
    if (mode === "current_price") {
      quotePriceId = newUuid();
      await isolated.db.query("UPDATE price_lists SET superseded_at=$2 WHERE id=$1", [shop.priceListId, NOW]);
      await isolated.db.query("INSERT INTO price_lists (id,shop_id,version) VALUES ($1,$2,2)", [
        quotePriceId,
        shop.shopId,
      ]);
    }
    await isolated.db.query(
      "INSERT INTO quotes (shop_id,draft_id,draft_revision,price_list_id,operating_rules_id,order_kind,display_kind,amount,basis,quoted_at,valid_until) VALUES ($1,$2,1,$3,$4,'standard','fixed',45678,$5::jsonb,$6,$7)",
      [
        shop.shopId,
        draftId,
        quotePriceId,
        shop.operatingRulesId,
        JSON.stringify({ allergyAnswer: "땅콩", customerPhone: "010-7777-8888" }),
        new Date(NOW.getTime() - 7200000),
        mode === "expired" ? new Date(NOW.getTime() - 1) : new Date(NOW.getTime() + 72 * 3600000),
      ],
    );
    if (mode === "old_price") {
      await isolated.db.query("UPDATE price_lists SET superseded_at=$2 WHERE id=$1", [shop.priceListId, NOW]);
      await isolated.db.query("INSERT INTO price_lists (shop_id,version) VALUES ($1,2)", [shop.shopId]);
    }
    await consume(job, ai);
    return required(ai.call.mock.calls[0])[0].messages;
  }
  it.each(["valid", "current_price"])(
    "현재 유효 견적의 공개 계산값만 모델에 주고 근거의 개인정보는 읽지 않는다(%s)",
    async (mode) => {
      const messages = await withQuote(mode);
      const quote = required(
        messages.find((m) => m.role === "system" && m.content.startsWith("서버가 계산한 현재 견적: ")),
      );
      expect(JSON.parse(quote.content.slice("서버가 계산한 현재 견적: ".length))).toEqual({
        amount: 45678,
        amountMax: null,
        displayKind: "fixed",
        orderKind: "standard",
        validUntil: new Date(NOW.getTime() + 72 * 3600000).toISOString(),
      });
      expect(JSON.stringify(messages)).not.toContain("땅콩");
      expect(JSON.stringify(messages)).not.toContain("010-7777-8888");
    },
  );
  it.each(["expired", "stale", "old_price"])("유효하지 않은 견적은 모델 문맥에 넣지 않는다(%s)", async (mode) => {
    const messages = await withQuote(mode);
    expect(messages.some((m) => m.content.startsWith("서버가 계산한 현재 견적: "))).toBe(false);
    expect(JSON.stringify(messages)).not.toContain("45678");
  });
  it("사장님 넘김으로 폐기한 AI 답은 다음 모델 문맥에서 제외한다", async () => {
    const ai = model();
    await send(newUuid(), "폐기 뒤 현재 합성 질문");
    const job = required(jobs[0]),
      previousId = newUuid();
    const consultation = required(
      (
        await isolated.db.query<{ consultation_id: string }>("SELECT consultation_id FROM messages WHERE id=$1", [
          job.messageId,
        ])
      ).rows[0],
    );
    await isolated.db.query(
      "INSERT INTO messages (id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked,created_at) VALUES ($1,$2,$3,'inbound','customer','text',$4,'이전 합성 질문',$5)",
      [
        previousId,
        shop.shopId,
        consultation.consultation_id,
        `synthetic-previous:${previousId}`,
        new Date(NOW.getTime() - 2000),
      ],
    );
    await isolated.db.query(
      "INSERT INTO messages (shop_id,consultation_id,direction,author,kind,trace_id,body_masked,delivery,created_at) VALUES ($1,$2,'outbound','ai','text',$3,'폐기한 합성 AI 답','failed',$4)",
      [shop.shopId, consultation.consultation_id, previousId, new Date(NOW.getTime() - 1000)],
    );
    await consume(job, ai);
    const input = JSON.stringify(required(ai.call.mock.calls[0])[0].messages);
    expect(input).toContain("이전 합성 질문");
    expect(input).not.toContain("폐기한 합성 AI 답");
  });
  it("실제 수신부터 모델 입력까지 전화만 가리고 주문번호는 유지하며 같은 가게 사장님 범위에서 원본을 푼다", async () => {
    const user = newUuid(),
      ai = model();
    await send(user, "주문번호 K7Q3M9 연락처 010-1234-5678");
    const job = required(jobs[0]);
    await consume(job, ai);
    const input = JSON.stringify(required(ai.call.mock.calls[0])[0].messages);
    expect(input).toContain("K7Q3M9");
    expect(input).toContain("[전화번호1]");
    expect(input).not.toContain("010-1234-5678");
    expect(input).not.toContain("01012345678");
    const source = required(
      (
        await isolated.db.query<{ consultation_id: string }>("SELECT consultation_id FROM messages WHERE id=$1", [
          job.messageId,
        ])
      ).rows[0],
    );
    const fields = fieldCrypto(required(readSettings(env).fieldKeys));
    const owner = shopRequestDb(createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId }), isolated.db);
    expect(await openMaskedValue(owner, fields, source.consultation_id, "[전화번호1]")).toEqual({
      kind: "phone",
      original: "01012345678",
      last4: "5678",
    });
    const other = await createShop(isolated.db, "다른 원본 가게");
    const wrong = shopRequestDb(createShopScope(other.shopId, { kind: "owner", ownerId: other.ownerId }), isolated.db);
    await expect(openMaskedValue(wrong, fields, source.consultation_id, "[전화번호1]")).rejects.toMatchObject({
      code: "not_found",
    });
  });
  it("직접 친 표시자와 실제 번호를 함께 받아도 AI에는 인용과 마스킹을 구별해 보낸다", async () => {
    const ai = model();
    await send(newUuid(), "직접 쓴 [전화번호1] 연락처 010-1234-5678");
    const job = required(jobs[0]);
    await consume(job, ai);
    const messages = required(ai.call.mock.calls[0])[0].messages;
    expect(messages.find((message) => message.role === "user")?.content).toBe(
      "직접 쓴 ［전화번호1］ 연락처 [전화번호1]",
    );
    expect(JSON.stringify(messages)).not.toContain("010-1234-5678");
  });
  it("수신한 카드번호와 주민번호는 모델에서 가리고 원본을 보관하지 않는다", async () => {
    const ai = model();
    await send(newUuid(), "합성 카드 4111-1111-1111-1111 주민번호 900101-1234567");
    const job = required(jobs[0]);
    await consume(job, ai);
    const input = JSON.stringify(required(ai.call.mock.calls[0])[0].messages);
    expect(input).toContain("[카드번호1]");
    expect(input).toContain("[긴숫자1]");
    for (const raw of ["4111-1111-1111-1111", "4111111111111111", "900101-1234567", "9001011234567"])
      expect(input).not.toContain(raw);
    const rows = (
      await isolated.db.query(
        "SELECT kind,original_enc,value_hmac,last4 FROM masked_values WHERE consultation_id=(SELECT consultation_id FROM messages WHERE id=$1) ORDER BY kind",
        [job.messageId],
      )
    ).rows;
    expect(rows).toEqual([
      { kind: "card", original_enc: null, value_hmac: null, last4: "1111" },
      { kind: "long_number", original_enc: null, value_hmac: null, last4: null },
    ]);
  });
  it("같은 상담의 최근20차례만 시간 순서로 보내고 다른 손님 대화는 넣지 않는다", async () => {
    const user = newUuid(),
      ai = model();
    await send(user, "지금 합성 질문");
    const job = required(jobs[0]);
    const row = required(
      (await isolated.db.query("SELECT consultation_id FROM messages WHERE id=$1", [job.messageId])).rows[0],
    );
    for (let i = 1; i <= 25; i++) {
      const id = newUuid(),
        at = new Date(NOW.getTime() - 60000 + i * 1000);
      await isolated.db.query(
        `INSERT INTO messages (id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked,created_at) VALUES ($1,$2,$3,'inbound','customer','text',$4,$5,$6)`,
        [id, shop.shopId, row.consultation_id, `synthetic:${id}`, `지난 합성 질문 ${i}번`, at],
      );
      await isolated.db.query(
        `INSERT INTO messages (shop_id,consultation_id,direction,author,kind,body_masked,trace_id,delivery,sent_at,created_at) VALUES ($1,$2,'outbound','ai','text',$3,$4,'callback',$5,$5)`,
        [shop.shopId, row.consultation_id, `지난 합성 답 ${i}번`, id, at],
      );
    }
    await isolated.db.query(
      `INSERT INTO messages (shop_id,consultation_id,direction,author,kind,body_masked,delivery,sent_at,created_at) VALUES ($1,$2,'outbound','ai','text','다른 손님 비공개 대화','callback',$3,$3)`,
      [shop.shopId, shop.consultationId, NOW],
    );
    await consume(job, ai);
    const input = JSON.stringify(required(ai.call.mock.calls[0])[0].messages);
    expect(input).toContain("지난 합성 질문 7번");
    expect(input).toContain("지난 합성 답 25번");
    expect(input).toContain("지금 합성 질문");
    expect(input).not.toContain("지난 합성 질문 6번");
    expect(input).not.toContain("다른 손님 비공개 대화");
    expect(input.indexOf("지난 합성 질문 7번")).toBeLessThan(input.indexOf("지난 합성 질문 25번"));
  });
  it("AI 답의 마스킹 플레이스홀더는 원래 값으로 풀지 않고 제거해 저장하고 보낸다", async () => {
    const ai = model(),
      invoke = required(ai.call.getMockImplementation());
    ai.call.mockImplementationOnce(async (input) => {
      const reply = await invoke(input);
      if (!reply.ok) throw new Error("합성 답 실패");
      return { ...reply, output: { reply: "[전화번호1] [계좌번호2] [카드번호3] [긴숫자4] 사장님께 확인해 주세요." } };
    });
    await send(newUuid(), "합성 출력 검사");
    const job = required(jobs[0]);
    const callback = await consume(job, ai);
    const body = JSON.parse(String(callback.mock.calls[0]?.[1]?.body));
    const text = body.template.outputs[0]?.simpleText.text;
    expect(text).toBe("질문을 확인했어요.");
    const rows = (
      await isolated.db.query("SELECT body_masked FROM messages WHERE shop_id=$1 AND trace_id=$2 AND author='ai'", [
        shop.shopId,
        job.messageId,
      ])
    ).rows;
    expect(rows).toEqual([{ body_masked: "질문을 확인했어요." }]);
  });

  it("현재 초안의 필요한 문구만 보내고 전용 주문자·연락처·알레르기 값은 조회하지 않는다", async () => {
    const ai = model();
    await send(newUuid(), "초안이 있는 합성 질문");
    const job = required(jobs[0]);
    const row = required(
      (await isolated.db.query("SELECT consultation_id FROM messages WHERE id=$1", [job.messageId])).rows[0],
    );
    await isolated.db.query(
      `INSERT INTO order_drafts (shop_id,consultation_id,lettering,design_notes,customer_name,customer_phone,allergy_consent,allergy_consent_version,allergy_consent_at,allergy_answer) VALUES ($1,$2,'합성 축하 문구','전화 010-0000-5678을 디자인에 쓰고 싶어요','합성이지우','010-0000-1234','agreed','allergy-v1',$3,'땅콩')`,
      [shop.shopId, row.consultation_id, NOW],
    );
    await consume(job, ai);
    const input = JSON.stringify(required(ai.call.mock.calls[0])[0].messages);
    expect(input).toContain("합성 축하 문구");
    expect(input).toContain("designNotesPresent");
    expect(input).not.toContain("[전화번호1]");
    for (const privateText of ["합성이지우", "010-0000-1234", "010-0000-5678", "땅콩", "allergyAnswer", "customerName"])
      expect(input).not.toContain(privateText);
    expect(
      (
        await isolated.db.query("SELECT customer_name,allergy_answer FROM order_drafts WHERE consultation_id=$1", [
          row.consultation_id,
        ])
      ).rows[0],
    ).toMatchObject({ customer_name: "합성이지우", allergy_answer: "땅콩" });
  });
  it("주문 요청 시각까지의 대화와 제출한 초안의 알레르기는 다음 주문 입력에서 제외한다", async () => {
    const ai = model();
    await isolated.db.query("UPDATE orders SET requested_at=$2 WHERE id=$1", [shop.orderId, NOW]);
    await isolated.db.query(
      "UPDATE order_drafts SET allergy_consent='agreed',allergy_consent_version='allergy-v1',allergy_consent_at=$2,allergy_answer='땅콩' WHERE id=$1",
      [shop.draftId, NOW],
    );
    await isolated.db.query("UPDATE messages SET body_masked='땅콩 알레르기가 있어요',created_at=$2 WHERE id=$1", [
      shop.messageId,
      NOW,
    ]);
    now = new Date(NOW.getTime() + 4000);
    await send(shop.userKey, "새 케이크의 합성 질문");
    const job = required(jobs[0]);
    await consume(job, ai);
    const input = JSON.stringify(required(ai.call.mock.calls[0])[0].messages);
    expect(input).toContain("새 케이크의 합성 질문");
    expect(input).not.toContain("땅콩");
    expect(
      (
        await isolated.db.query(
          "SELECT count(*)::int AS n FROM order_drafts WHERE consultation_id=$1 AND status='active' AND allergy_answer IS NOT NULL",
          [shop.consultationId],
        )
      ).rows[0]?.n,
    ).toBe(0);
  });

  it("입력 초안의 마스킹이 실패하면 모델을 부르지 않고 그 질문을 사장님께 넘긴다", async () => {
    const ai = model();
    await send(newUuid(), "마스킹 실패를 확인할 합성 질문");
    const job = required(jobs[0]);
    const row = required(
      (await isolated.db.query("SELECT consultation_id FROM messages WHERE id=$1", [job.messageId])).rows[0],
    );
    await isolated.db.query(
      "INSERT INTO order_drafts (shop_id,consultation_id,lettering) VALUES ($1,$2,'연락처 010-0000-5678')",
      [shop.shopId, row.consultation_id],
    );
    const fields = fieldCrypto(required(readSettings(env).fieldKeys));
    vi.spyOn(fields, "seal").mockRejectedValue(new FieldCryptoError("합성 암호화 실패"));
    const callback = await consume(job, ai, { fieldCrypto: fields });
    expect(ai.call).not.toHaveBeenCalled();
    expect(String(callback.mock.calls[0]?.[1]?.body)).not.toContain("010-0000-5678");
    expect(
      (await isolated.db.query("SELECT reason FROM handoffs WHERE consultation_id=$1", [row.consultation_id])).rows,
    ).toEqual([{ reason: "masking_failed" }]);
  });

  it.each(["permission denied", "not_found"])(
    "문맥 조회 오류는 마스킹 실패로 넘기지 않고 재시도한다(%s)",
    async (message) => {
      const ai = model();
      await send(newUuid(), "조회 오류의 합성 질문");
      const job = required(jobs[0]);
      await isolated.db.query(
        "UPDATE consultations SET ai_disclosed_at=$2,ai_disclosed_policy_version=1 WHERE id=(SELECT consultation_id FROM messages WHERE id=$1)",
        [job.messageId, NOW],
      );
      const failure = new Error(message),
        callback = vi.fn<typeof fetch>(async () => Response.json({ status: "SUCCESS" }));
      vi.spyOn(conversation, "readAiConversation").mockRejectedValueOnce(failure);
      await expect(
        consumeKakaoCallback(job, env, {
          connect: () => isolated.connect(),
          now: () => new Date(NOW.getTime() + 1000),
          fetch: callback,
          services: { aiModel: ai },
          logSink: () => {},
        }),
      ).rejects.toBe(failure);
      expect(ai.call).not.toHaveBeenCalled();
      expect(callback).not.toHaveBeenCalled();
      expect(
        (await isolated.db.query("SELECT kakao_callback_claim_until FROM messages WHERE id=$1", [job.messageId])).rows,
      ).toEqual([{ kakao_callback_claim_until: null }]);
      expect(
        (await isolated.db.query("SELECT id FROM handoffs WHERE source_message_id=$1", [job.messageId])).rows,
      ).toHaveLength(0);
      await consume(job, ai);
      expect(ai.call).toHaveBeenCalledOnce();
    },
  );

  it.each(["[전화번호1]", "010-0000-5678", "１２３４５６７８９０"])(
    "모델 초안에 번호나 플레이스홀더를 저장하지 않는다(%s)",
    async (value) => {
      const ai = model(),
        invoke = required(ai.call.getMockImplementation());
      ai.call.mockImplementationOnce(async (input) => {
        const result = await invoke(input);
        if (!result.ok) throw new Error("합성 답 실패");
        return { ...result, output: { reply: "합성 문구를 확인했어요.", draft_patch: { lettering: value } } };
      });
      await send(newUuid(), "초안 저장의 합성 질문");
      const job = required(jobs[0]);
      await consume(job, ai);
      expect(
        (
          await isolated.db.query(
            "SELECT id FROM order_drafts WHERE consultation_id=(SELECT consultation_id FROM messages WHERE id=$1)",
            [job.messageId],
          )
        ).rows,
      ).toHaveLength(0);
      expect(ai.call).toHaveBeenCalledTimes(2);
      expect(
        (
          await isolated.db.query("SELECT fallback_reason FROM ai_calls WHERE trace_id=$1 ORDER BY attempt", [
            job.messageId,
          ])
        ).rows,
      ).toEqual([{ fallback_reason: "schema_invalid" }, { fallback_reason: null }]);
    },
  );

  it("사장님께 넘긴 질문과 덧붙인 질문은 다음 모델 문맥에 넣지 않는다", async () => {
    const ai = model();
    await send(newUuid(), "현재 안전한 합성 질문");
    const job = required(jobs[0]);
    const consultationId = required(
      (await isolated.db.query("SELECT consultation_id FROM messages WHERE id=$1", [job.messageId])).rows[0],
    ).consultation_id;
    const first = newUuid(),
      second = newUuid(),
      third = newUuid(),
      fourth = newUuid(),
      closed = newUuid(),
      handoff = newUuid();
    for (const [id, text] of [
      [first, "땅콩 알레르기 확인 질문"],
      [second, "우유 알레르기 추가 질문"],
      [third, "처음 마감 확인 질문"],
      [fourth, "마감 건을 재사용한 비공개 질문"],
    ])
      await isolated.db.query(
        "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked,created_at) VALUES($1,$2,$3,'inbound','customer','text',$4,$5,$6)",
        [id, shop.shopId, consultationId, `synthetic-handoff:${id}`, text, new Date(NOW.getTime() - 2000)],
      );
    await isolated.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason) VALUES($1,$2,$3,$4,'edibility')",
      [handoff, shop.shopId, consultationId, first],
    );
    await isolated.db.query(
      "INSERT INTO handoff_questions(shop_id,handoff_id,message_id,reason) VALUES($1,$2,$3,'edibility')",
      [shop.shopId, handoff, second],
    );
    await isolated.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason,requested_day) VALUES($1,$2,$3,$4,'closed_day','2026-11-28')",
      [closed, shop.shopId, consultationId, third],
    );
    await shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" }), isolated.db).transaction(
      (tx) => createHandoffTask(tx, closed, NOW, { closedDaySourceIds: [third, fourth] }),
    );
    await consume(job, ai);
    const input = JSON.stringify(required(ai.call.mock.calls[0])[0].messages);
    expect(input).toContain("현재 안전한 합성 질문");
    expect(input).not.toContain("땅콩");
    expect(input).not.toContain("우유");
    expect(input).not.toContain("처음 마감 확인");
    expect(input).not.toContain("재사용한 비공개");
  });
  it("기존 마감 건에 재사용으로 묶인 수신 콜백은 모델을 다시 부르지 않는다", async () => {
    const ai = model();
    await send(newUuid(), "이미 마감 건에 묶인 합성 질문");
    const job = required(jobs[0]);
    const row = required(
      (await isolated.db.query("SELECT consultation_id FROM messages WHERE id=$1", [job.messageId])).rows[0],
    );
    const first = newUuid(),
      handoff = newUuid();
    await isolated.db.query(
      "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked) VALUES($1,$2,$3,'inbound','customer','text',$4,'처음 마감 요청')",
      [first, shop.shopId, row.consultation_id, `synthetic-closed:${first}`],
    );
    await isolated.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason,requested_day) VALUES($1,$2,$3,$4,'closed_day','2026-11-28')",
      [handoff, shop.shopId, row.consultation_id, first],
    );
    await shopRequestDb(createShopScope(shop.shopId, { kind: "job", job: "kakao_callback" }), isolated.db).transaction(
      (tx) => createHandoffTask(tx, handoff, NOW, { closedDaySourceIds: [first, job.messageId] }),
    );
    await consume(job, ai);
    expect(ai.call).not.toHaveBeenCalled();
    expect(
      (
        await isolated.db.query("SELECT id FROM handoffs WHERE shop_id=$1 AND consultation_id=$2", [
          shop.shopId,
          row.consultation_id,
        ])
      ).rows,
    ).toEqual([{ id: handoff }]);
  });
  it("다른 가게의 내부 연결 목록은 내 수신 글을 AI 문맥에서 빼지 못한다", async () => {
    const ai = model();
    await send(newUuid(), "내 가게의 정상 합성 질문");
    const job = required(jobs[0]),
      other = await createShop(isolated.db, "합성 외부 연결 가게"),
      handoff = newUuid();
    await issueTestBookingLink(isolated.db, other);
    await isolated.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason,requested_day) VALUES($1,$2,$3,$4,'closed_day','2026-11-28')",
      [handoff, other.shopId, other.consultationId, other.messageId],
    );
    await shopRequestDb(createShopScope(other.shopId, { kind: "job", job: "kakao_callback" }), isolated.db).transaction(
      (tx) => createHandoffTask(tx, handoff, NOW, { closedDaySourceIds: [job.messageId] }),
    );
    await consume(job, ai);
    expect(ai.call).toHaveBeenCalledOnce();
    expect(JSON.stringify(required(ai.call.mock.calls[0])[0].messages)).toContain("내 가게의 정상 합성 질문");
  });
});
