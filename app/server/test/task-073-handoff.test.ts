import { describe, expect, it, vi } from "vitest";
import { formatHandoffText, handoffTextForFriend, recordKakaoHandoff } from "../src/kakao-handoff";
import { kakaoMessageOutputs } from "../src/kakao-message-content";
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

describe("인계 안내 길이와 줄 구분(TASK-073)", () => {
  it.each([999, 1000, 1001])("권유를 붙인 결과가 %i자일 때 카카오 한도를 지킨다", (length) => {
    const suffix = "\n채널을 추가하시면 답을 바로 받아 보실 수 있어요";
    const original = "가".repeat(length - [...suffix].length);
    const result = formatHandoffText(original, false);
    expect([...result].length).toBeLessThanOrEqual(1000);
    expect(kakaoMessageOutputs([result])).toHaveLength(1);
    expect(result).toContain("\n채널을 추가");
    if (length <= 1000) expect(result).toBe(original + suffix);
    else expect(result).toBe("사장님 확인 뒤 답드릴게요." + suffix);
  });
  it("이모지는 코드 포인트로 세고 친구에게도 1000자 제한을 지킨다", () => {
    expect([...formatHandoffText("😀".repeat(1000), true)]).toHaveLength(1000);
    expect(formatHandoffText("😀".repeat(1001), true)).toBe("사장님 확인 뒤 답드릴게요.");
  });
  it("마감된 날짜 안내 뒤에 인계와 권유를 각각 새 줄로 표시한다", () => {
    expect(formatHandoffText("그날은 마감됐어요.", false, true)).toBe(
      "그날은 마감됐어요.\n사장님 확인 뒤 답드릴게요.\n채널을 추가하시면 답을 바로 받아 보실 수 있어요",
    );
  });
});
