import { containsHealthInformation } from "./kakao-consultation-guard";
import type { ShopDb } from "./shop-scope";

// 식품안전나라 식품 알레르기 예방하기 자료와 주문에서 쓰는 재료 이름. 섭취 가능 여부는 판정하지 않는다.
const COMMON_INGREDIENTS = new Set([
  "달걀",
  "계란",
  "난류",
  "메추리알",
  "우유",
  "유제품",
  "메밀",
  "밀",
  "밀가루",
  "대두",
  "콩",
  "땅콩",
  "견과류",
  "잣",
  "호두",
  "아몬드",
  "캐슈넛",
  "피스타치오",
  "게",
  "새우",
  "오징어",
  "고등어",
  "조개류",
  "굴",
  "홍합",
  "전복",
  "복숭아",
  "토마토",
  "닭고기",
  "돼지고기",
  "쇠고기",
  "소고기",
  "아황산류",
]);
export const ingredientNames = (text: string) =>
  text
    .normalize("NFKC")
    .split(/[,·/\n]+/u)
    .map((name) => name.trim())
    .filter(Boolean);

export async function recognizedIngredients(db: ShopDb, names: readonly string[]): Promise<readonly string[]> {
  const candidates = names.filter((name) => !containsHealthInformation(name));
  const shopNames = candidates.filter((name) => !COMMON_INGREDIENTS.has(name));
  const matches =
    shopNames.length === 0
      ? []
      : (
          await db.run<{ name: string }>(
            `SELECT DISTINCT p.name FROM price_options p JOIN price_lists l ON l.shop_id=$1 AND l.id=p.price_list_id
       WHERE p.shop_id=$1 AND l.superseded_at IS NULL AND p.option_group IN ('flavor','extra') AND p.name=ANY($2::text[])`,
            [shopNames],
          )
        ).rows;
  return candidates.filter((name) => COMMON_INGREDIENTS.has(name) || matches.some((row) => row.name === name));
}
