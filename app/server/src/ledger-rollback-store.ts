import type { ShopDb } from "./shop-scope";

interface RollbackLease {
  readonly link_id: string;
  readonly spreadsheet_id: string;
  readonly sheet_name: string;
  readonly sheet_id: number;
  readonly order_id: string;
  readonly order_no: string;
  readonly event_id: string;
  readonly column_proof: string;
  readonly envelope: string | null;
  readonly send_evidence: unknown;
}

export async function leaseLedgerRollback(db: ShopDb, jobId: string, leaseUntil: Date) {
  const result = await db.run<RollbackLease>(
    `SELECT q.*,o.order_no FROM siljang_ledger_private.lease_ledger_rollback($1,$2,$3) q
    JOIN orders o ON o.shop_id=$1 AND o.id=q.order_id`,
    [jobId, leaseUntil],
  );
  const row = result.rows[0];
  return row ? { ...row, shopId: db.scope.shopId, jobId } : null;
}
