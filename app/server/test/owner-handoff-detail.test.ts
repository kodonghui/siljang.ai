import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";
import { createApp } from "../src/app";
import { ApiError } from "../src/problem";
import { createShopScope } from "../src/shop-scope";
import { failingAccessInsert } from "./support/access-log";
import { expectProblem, expectSchema } from "./support/contract";
import { describeDb, newUuid, testEnv } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { createShop, type ShopFixture } from "./support/shops";

describeDb("사장님 인계 상세 API-041", () => {
  let isolated: Awaited<ReturnType<typeof isolatedTestDb>>, shop: ShopFixture, handoff: string;
  beforeAll(async () => {
    isolated = await isolatedTestDb();
  }, 30000);
  afterAll(async () => {
    await isolated?.close();
  });
  beforeEach(async () => {
    shop = await createShop(isolated.db, "합성 인계 가게");
    handoff = newUuid();
    await isolated.db.query("UPDATE messages SET body_masked='첫 질문' WHERE id=$1", [shop.messageId]);
    await isolated.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason) VALUES($1,$2,$3,$4,'edibility')",
      [handoff, shop.shopId, shop.consultationId, shop.messageId],
    );
  });
  function call(id: string, authenticated = true, failLog = false) {
    const connect = () => isolated.connect();
    const app = createApp({
      connect: failLog ? failingAccessInsert(connect) : connect,
      scopes: {
        owner: async () => {
          if (!authenticated) throw new ApiError("unauthenticated");
          return createShopScope(shop.shopId, { kind: "owner", ownerId: shop.ownerId });
        },
      },
      logSink: () => {},
    });
    return app.request(
      `https://siljang.example/api/owner/handoffs/${id}`,
      { headers: { "CF-Connecting-IP": "203.0.113.24" } },
      testEnv(),
    );
  }
  it("원래 질문과 덧붙은 질문을 계약대로 반환한다", async () => {
    const message = newUuid();
    await isolated.db.query(
      "INSERT INTO messages(id,shop_id,consultation_id,direction,author,kind,kakao_message_id,body_masked) VALUES($1,$2,$3,'inbound','customer','text',$1::uuid::text,'추가 질문')",
      [message, shop.shopId, shop.consultationId],
    );
    await isolated.db.query(
      "INSERT INTO handoff_questions(shop_id,handoff_id,message_id,reason) VALUES($1,$2,$3,'cannot_answer')",
      [shop.shopId, handoff, message],
    );
    const response = await call(handoff);
    expect(response.status, await response.clone().text()).toBe(200);
    const body = await response.json();
    expectSchema("Handoff", body);
    expect(body).toMatchObject({
      handoffId: handoff,
      customerLines: [
        { text: "첫 질문", reason: "edibility" },
        { text: "추가 질문", reason: "cannot_answer" },
      ],
    });
  });
  it("세션이 없으면 401", async () => {
    await expectProblem(await call(handoff, false), "unauthenticated");
  });
  it("없는 건·다른 가게 건·잘못된 ID는 404", async () => {
    const other = await createShop(isolated.db, "다른 합성 가게");
    const otherHandoff = newUuid();
    await isolated.db.query(
      "INSERT INTO handoffs(id,shop_id,consultation_id,source_message_id,reason) VALUES($1,$2,$3,$4,'edibility')",
      [otherHandoff, other.shopId, other.consultationId, other.messageId],
    );
    for (const id of [newUuid(), otherHandoff, "bad"]) await expectProblem(await call(id), "not_found");
  });
  it("접속기록 실패는 기본 오류", async () => {
    await expectProblem(await call(handoff, true, true), "internal");
  });
});
