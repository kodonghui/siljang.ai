import { type LedgerCell, ledgerRowSigner } from "./ledger-checkpoint";
import { LEDGER_HEADERS } from "./ledger-sheet-columns";
import type { Secret } from "./settings";

// 이름, 연락처, 주문의 자유 입력이 들어갈 수 있는 케이크·문구 열.
const PRIVATE_COLUMNS = [1, 2, 4, 5] as const;
const HASH = /^[A-Za-z0-9_-]{43}$/;

interface FieldProof {
  readonly column: number;
  readonly valueDigest: string;
  readonly peersDigest: string;
}
export interface LedgerSendEvidence {
  readonly version: 2;
  readonly previousDigest: string | null;
  readonly fields: readonly FieldProof[];
}
export interface LedgerRollbackEvidence extends LedgerSendEvidence {
  readonly sentDigest: string;
  readonly keyVersion: string;
}

function fieldValue(cell: LedgerCell | undefined): string | null {
  return cell === undefined || cell === "" ? null : JSON.stringify(cell);
}

/** 전송값과 같은 값을 이미 가진 주문의 식별자만 전송 전 비교에 쓴다. */
export function ledgerPrivacyPeers(rows: readonly (readonly LedgerCell[])[]) {
  const values = new Map<string, { cell: LedgerCell; placements: string[] }>();
  for (const row of rows) {
    for (let column = 0; column < LEDGER_HEADERS.length; column++) {
      const cell = row[column];
      const key = fieldValue(cell);
      if (key === null || cell === undefined) continue;
      const placement = JSON.stringify([column, row[0], row[13]]);
      const existing = values.get(key);
      if (existing) existing.placements.push(placement);
      else values.set(key, { cell, placements: [placement] });
    }
  }
  return values;
}

/** 삭제 후에도 대조할 수 있도록 원문 없이 서명만 저장한다. */
export async function ledgerEvidenceForSend(
  key: Secret,
  sent: readonly LedgerCell[],
  sentDigest: string,
  previous: readonly LedgerCell[] | null,
  peers: ReturnType<typeof ledgerPrivacyPeers>,
): Promise<LedgerSendEvidence> {
  const sign = await ledgerRowSigner(key);
  const fields = await Promise.all(
    PRIVATE_COLUMNS.flatMap((column) => {
      const cell = sent[column];
      const id = fieldValue(cell);
      if (id === null || cell === undefined) return [];
      const placements = peers.get(id)?.placements ?? [];
      return [
        (async () => ({
          column,
          valueDigest: await sign(["ledger-rollback-field-v2", sentDigest, cell]),
          peersDigest: await sign(["ledger-rollback-peers-v2", sentDigest, JSON.stringify([...placements].sort())]),
        }))(),
      ];
    }),
  );
  return { version: 2, previousDigest: previous === null ? null : await sign(previous), fields };
}

export function isLedgerRollbackEvidence(value: unknown): value is LedgerRollbackEvidence {
  if (!value || typeof value !== "object") return false;
  const proof = value as Record<string, unknown>;
  const validHash = (v: unknown) => typeof v === "string" && HASH.test(v);
  if (
    proof.version !== 2 ||
    !validHash(proof.sentDigest) ||
    !validHash(proof.keyVersion) ||
    (proof.previousDigest !== null && !validHash(proof.previousDigest)) ||
    !Array.isArray(proof.fields) ||
    proof.fields.length > PRIVATE_COLUMNS.length
  )
    return false;
  const seen = new Set<number>();
  for (const item of proof.fields) {
    if (!item || typeof item !== "object") return false;
    const { column, valueDigest, peersDigest } = item as FieldProof;
    if (
      !PRIVATE_COLUMNS.some((known) => known === column) ||
      seen.has(column) ||
      !validHash(valueDigest) ||
      !validHash(peersDigest)
    )
      return false;
    seen.add(column);
  }
  return true;
}

export async function ledgerPrivacyMatches(
  sign: Awaited<ReturnType<typeof ledgerRowSigner>>,
  evidence: LedgerRollbackEvidence,
  rows: readonly (readonly LedgerCell[])[],
): Promise<boolean> {
  if (evidence.fields.length === 0) return true;
  const expected = new Map(evidence.fields.map(({ valueDigest, peersDigest }) => [valueDigest, peersDigest]));
  const candidates = [...ledgerPrivacyPeers(rows).values()];
  for (let i = 0; i < candidates.length && expected.size > 0; i += 128) {
    const batch = await Promise.all(
      candidates.slice(i, i + 128).map(async ({ cell, placements }) => ({
        placements,
        digest: await sign(["ledger-rollback-field-v2", evidence.sentDigest, cell]),
      })),
    );
    for (const { digest, placements } of batch) {
      const peersDigest = expected.get(digest);
      if (peersDigest === undefined) continue;
      if (
        (await sign(["ledger-rollback-peers-v2", evidence.sentDigest, JSON.stringify(placements.sort())])) !==
        peersDigest
      )
        return false;
      expected.delete(digest);
    }
  }
  return true;
}
