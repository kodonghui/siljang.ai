import { toHex } from "./encoding";
import type { ShopDb } from "./shop-scope";

/** API-041과 답 명령은 건과 추가 질문의 같은 버전을 비교한다. */
export async function handoffRevision(db: ShopDb, handoffId: string, handoffVersion: string): Promise<string> {
  const questions = (
    await db.run<{ id: string; version: string }>(
      "SELECT id,xmin::text AS version FROM handoff_questions WHERE shop_id=$1 AND handoff_id=$2 ORDER BY id",
      [handoffId],
    )
  ).rows;
  return toHex(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify([handoffVersion, questions]))),
    ),
  );
}
