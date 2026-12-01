import { describe, expect, it, vi } from "vitest";
import { handoffTextForFriend, recordKakaoHandoff } from "../src/kakao-handoff";
import type { ShopDb } from "../src/shop-scope";

describe("질문 인계의 손님 안내와 메시지 소속(TASK-073)", () => {
  it("채널 친구가 아니거나 확인되지 않으면 추가를 권하고 친구에게는 권하지 않는다", () => {
    expect(handoffTextForFriend(false)).toContain("채널을 추가");
    expect(handoffTextForFriend(null)).toContain("채널을 추가");
    expect(handoffTextForFriend(true)).not.toContain("채널을 추가");
    expect(handoffTextForFriend(true)).toContain("사장님 확인");
  });
  it("다른 상담의 메시지는 기존 건에 덧붙이기 전에 거절한다(A34)", async () => {
    const found = vi.fn().mockRejectedValue(new Error("not found"));
    const run = vi.fn();
    const db = { found, run } as unknown as ShopDb;
    await expect(
      recordKakaoHandoff(db, "consultation", "other-message", "cannot_answer", new Date()),
    ).rejects.toThrow();
    expect(found).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();
  });
});
