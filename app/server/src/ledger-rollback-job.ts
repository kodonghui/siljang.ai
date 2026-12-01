import type { DbConnector } from "./db";
import type { LeasedHandler } from "./job-runner";
import { guardedLedgerFetch } from "./ledger-guarded-fetch";
import { googleLedgerRefresh } from "./ledger-refresh";
import { clearLedgerWrite } from "./ledger-rollback-sheet";
import { ledgerSheetSetup } from "./ledger-sheet-setup";
import type { Services } from "./services";
import { Secret, type Settings } from "./settings";

interface RollbackLease {
  readonly link_id: string;
  readonly spreadsheet_id: string;
  readonly sheet_name: string;
  readonly sheet_id: number;
  readonly order_id: string;
  readonly event_id: string;
  readonly column_proof: string;
  readonly envelope: string | null;
}

export function ledgerRollbackJob(
  settings: Settings,
  services: Services,
  connect: DbConnector,
): LeasedHandler<RollbackLease & { shopId: string; jobId: string }, void> {
  return {
    mode: "leased",
    async lease(db, item, ctx) {
      const result = await db.run<RollbackLease>(
        "SELECT * FROM siljang_ledger_private.lease_ledger_rollback($1,$2,$3)",
        [item.id, ctx.leaseUntil],
      );
      const row = result.rows[0];
      return row ? { ...row, shopId: db.scope.shopId, jobId: item.id } : null;
    },
    async act(row, ctx) {
      const key = settings.secrets.REQUEST_HASH_KEY;
      if (settings.ledgerOAuth === null || key === null || row.envelope === null)
        throw new Error("rollback credential unavailable");
      const { shopId, jobId } = row;
      const credential = new Secret(
        await services.fieldCrypto().open(row.envelope, {
          purpose: "ledger_links.oauth_token",
          shopId,
          recordId: row.link_id,
        }),
      );
      const deadline = AbortSignal.timeout(15000);
      const bounded = guardedLedgerFetch(
        {
          signal: deadline,
          async revalidate() {
            const db = connect(settings.secrets.DATABASE_URL);
            try {
              return (
                (
                  await db.query<{ allowed: boolean }>(
                    "SELECT siljang_ledger_private.ledger_rollback_is_current($1,$2,$3,$4) AS allowed",
                    [shopId, jobId, ctx.leaseUntil, row.link_id],
                  )
                ).rows[0]?.allowed === true
              );
            } finally {
              await db.close();
            }
          },
        },
        deadline,
      );
      const access = await googleLedgerRefresh(settings.ledgerOAuth, credential, { fetch: bounded });
      if (access === null) throw new Error("rollback access unavailable");
      const setup = await ledgerSheetSetup(key, { fetch: bounded }).inspectOwned(
        access,
        shopId,
        row.spreadsheet_id,
        row.sheet_name,
        row.sheet_id,
        row.column_proof,
      );
      if (setup === null) throw new Error("rollback target unavailable");
      await clearLedgerWrite(
        {
          file: row.spreadsheet_id,
          tab: row.sheet_name,
          orderId: row.order_id,
          eventId: row.event_id,
        },
        access,
        setup,
        bounded,
      );
    },
    async record(db, item, row, outcome, ctx) {
      await db.run("SELECT siljang_ledger_private.finish_ledger_rollback($1,$2,$3,$4,$5)", [
        item.id,
        ctx.leaseUntil,
        row.link_id,
        outcome.ok,
      ]);
    },
  };
}
