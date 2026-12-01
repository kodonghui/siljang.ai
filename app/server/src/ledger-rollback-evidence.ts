import { type LedgerCell, ledgerRowSigner } from "./ledger-checkpoint";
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
  return new Map(
    PRIVATE_COLUMNS.map((column) => {
      const values = new Map<string, { cell: LedgerCell; orders: string[] }>();
      for (const row of rows) {
        const cell = row[column];
        const key = fieldValue(cell);
        if (key === null || cell === undefined) continue;
        const owner = JSON.stringify([row[0], row[13]]);
        const existing = values.get(key);
        if (existing) existing.orders.push(owner);
        else values.set(key, { cell, orders: [owner] });
      }
      return [column, values];
    }),
  );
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
      const orders = peers.get(column)?.get(id)?.orders ?? [];
      return [
        (async () => ({
          column,
          valueDigest: await sign(["ledger-rollback-field-v1", sentDigest, column, cell]),
          peersDigest: await sign(["ledger-rollback-peers-v1", sentDigest, column, JSON.stringify([...orders].sort())]),
        }))(),
      ];
    }),
  );
  return { previousDigest: previous === null ? null : await sign(previous), fields };
}

export function isLedgerRollbackEvidence(value: unknown): value is LedgerRollbackEvidence {
  if (!value || typeof value !== "object") return false;
  const proof = value as Record<string, unknown>;
  const validHash = (v: unknown) => typeof v === "string" && HASH.test(v);
  if (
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
  const peers = ledgerPrivacyPeers(rows);
  for (const { column, valueDigest, peersDigest } of evidence.fields) {
    const entries = peers.get(column as (typeof PRIVATE_COLUMNS)[number]);
    if (!entries) return false;
    const candidates = [...entries.values()];
    for (let i = 0; i < candidates.length; i += 128) {
      const batch = await Promise.all(
        candidates.slice(i, i + 128).map(async ({ cell, orders }) => ({
          orders,
          digest: await sign(["ledger-rollback-field-v1", evidence.sentDigest, column, cell]),
        })),
      );
      const match = batch.find(({ digest }) => digest === valueDigest);
      if (!match) continue;
      const owners = JSON.stringify(match.orders.sort());
      if ((await sign(["ledger-rollback-peers-v1", evidence.sentDigest, column, owners])) !== peersDigest) return false;
      break;
    }
  }
  return true;
}
