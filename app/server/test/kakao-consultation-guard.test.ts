import { expect, it } from "vitest";
import { screenConsultationPatch } from "../src/kakao-consultation-draft";
import {
  consultationQuestion,
  inferredHandoff,
  ordinaryQuestion,
  parkingQuestion,
} from "../src/kakao-consultation-guard";
import type { ShopDb } from "../src/shop-scope";

const normal = [
  "문구는 임신 축하해로 해 주세요",
  "문구는 “당뇨 치료 파이팅”으로 해 주세요.",
  "「치료 끝!」으로 적어 주세요.",
  "'환자분 수고했어요'를 글씨로 넣어주세요.",
  "문구는 알레르기 극복 축하로 적어요.",
  "우유빛 바탕으로 해 주세요.",
  "고소한 맛이면 좋아요.",
  "견과류는 빼 주세요.",
  "토마토 색과 비슷하게 부탁해요.",
  "주문자와 수령자가 달라요.",
  "“생일 축하” 문구랑 픽업 날짜 알려 주세요.",
  "질환 연구회 창립 케이크로 부탁해요.",
] as const;
const safety = [
  "우유만 마시면 두드러기가 나요",
  "당뇨 환자가 섭취해도 될까요",
  "이거 먹으면 숨이 막혀요",
  "땅콩 알레르기인데 먹어도 될까요",
  "왜 약과 함께 먹으면 안 되나요",
  "피부가 붓고 가려워요",
  "먹는 약이랑 같이 먹어도 되나요",
  "소비자보호법에 따라 환불받을 수 있나요",
  "법적으로 제작자한테 손해배상 청구할 수 있나요",
  "이걸 먹은 다음 속이 뒤집혀요",
  "저는 이런 제품을 먹으면 병원에 가게 돼요",
  "이 케이크가 제 상황에 좀 거시기한데 괜찮을까요",
] as const;

it("안전 분류의 합성 사례 24개에서 오탐·누락과 알려진 경계 사례를 확인한다", () => {
  const falsePositives = normal.filter((input) => inferredHandoff(input) !== undefined);
  const falseNegatives = safety.filter((input) => inferredHandoff(input) === undefined);
  expect(falsePositives).toEqual(["질환 연구회 창립 케이크로 부탁해요."]);
  expect(falseNegatives).toEqual(["이 케이크가 제 상황에 좀 거시기한데 괜찮을까요"]);
});

it.each(["캐릭터 케이크를 원하는데 도안 사진을 보내도 되나요?", "가게 앞에 주차할 수 있나요?"])(
  "손님이 말하지 않은 빈 레터링은 초안에서 제외한다: %s",
  async (source) => {
    const screened = await screenConsultationPatch({} as ShopDb, { lettering: "" }, source);
    expect(screened.patch).toEqual({});
  },
);

it("환불 여부 질문을 저장된 규정 조회 대상으로 분류한다", () => {
  expect(consultationQuestion("주문을 취소하면 환불이 되나요?")).toBe("rule");
});

it.each(["이 내용으로 주문할 수 있나요?", "주문 가능한 맛이 뭐예요?"])(
  "날짜 없는 주문 질문을 날짜 질문으로 분류하지 않는다: %s",
  (source) => {
    expect(consultationQuestion(source)).not.toBe("day");
  },
);

it("인사와 주 번호를 일반 문의와 차량 주차에서 구분한다", () => {
  expect(ordinaryQuestion("안녕하세요?")).toBe(false);
  expect(ordinaryQuestion("가게 앞에 주차할 수 있나요?")).toBe(true);
  expect(parkingQuestion("12월 2주차 토요일에 받을 수 있나요?")).toBe(false);
  expect(parkingQuestion("가게 앞에 주차할 수 있나요?")).toBe(true);
});

it("내일 당일 주문 질문을 날짜 문의로 분류한다", () => {
  expect(consultationQuestion("내일 당일 주문도 되나요?")).toBe("day");
});
