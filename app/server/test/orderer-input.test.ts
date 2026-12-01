import { describe, expect, it } from "vitest";
import { kakaoMessageOutputs } from "../src/kakao-message-content";
import { validateOrdererInput } from "../src/orderer-input";

describe("주문자 전용 입력(SPEC-072)", () => {
  it("이름과 전화번호를 검증해 그대로 받는다", () => {
    expect(validateOrdererInput("이지우", "010-1234-5678")).toEqual({ name: "이지우", phone: "010-1234-5678" });
  });
  it("잘못된 이름 또는 전화번호는 받지 않는다", () => {
    for (const [name, phone] of [
      ["", "010-1234-5678"],
      ["가".repeat(31), "010-1234-5678"],
      ["이지우", "1234"],
      ["이지우", "--------"],
      ["가\n나", "010-1234-5678"],
      ["가\u202e나", "010-1234-5678"],
      ["이지우", "010 1234 5678"],
    ])
      expect(validateOrdererInput(name, phone)).toBeNull();
  });
  it("주문자 카드는 전용 입력 블록만 연다", () => {
    expect(
      kakaoMessageOutputs([
        {
          kind: "orderer_info",
          cardKey: "ck_01234567890123456789012345678901",
          title: "주문자 정보",
          description: "픽업과 급한 연락에 써요",
          confirmLabel: "이름·연락처 넣기",
          blockId: "orderer",
        },
      ]),
    ).toEqual([
      {
        textCard: {
          title: "주문자 정보",
          description: "픽업과 급한 연락에 써요",
          buttons: [
            {
              label: "이름·연락처 넣기",
              action: "block",
              blockId: "orderer",
              extra: { cardKey: "ck_01234567890123456789012345678901", choice: "confirm" },
            },
          ],
        },
      },
    ]);
  });
});
