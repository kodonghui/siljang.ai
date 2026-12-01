import type { DbConnector } from "./db";
import type { LeasedHandler } from "./job-runner";
import { guardedLedgerFetch } from "./ledger-guarded-fetch";
import { googleLedgerRefresh } from "./ledger-refresh";
import { verifyLedgerRollback } from "./ledger-rollback-sheet";
import { leaseLedgerRollback } from "./ledger-rollback-store";
import { ledgerSheetSetup } from "./ledger-sheet-setup";
import type { Services } from "./services";
import { Secret, type Settings } from "./settings";

export function ledgerRollbackJob(
  settings: Settings,
  services: Services,
  connect: DbConnector,
): LeasedHandler<
  NonNullable<Awaited<ReturnType<typeof leaseLedgerRollback>>>,
  "cleared" | "manual" | "unverified" | "oversize" | "attention" | "auth_lost"
> {
  return {
    mode: "leased",
    lease(db, item, ctx) {
      return leaseLedgerRollback(db, item.id, ctx.leaseUntil);
    },
    async act(row, ctx) {
      const key = settings.secrets.REQUEST_HASH_KEY;
      if (settings.ledgerOAuth === null || key === null || row.envelope === null) return "attention";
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
      if (access === null) return "auth_lost";
      const setup = await ledgerSheetSetup(key, { fetch: bounded }).inspectOwned(
        access,
        shopId,
        row.spreadsheet_id,
        row.sheet_name,
        row.sheet_id,
        row.column_proof,
      );
      if (setup === null) return "attention";
      return verifyLedgerRollback(
        {
          file: row.spreadsheet_id,
          tab: row.sheet_name,
          orderId: row.order_id,
          orderNo: row.order_no,
          eventId: row.event_id,
          hashKey: key,
          evidence: row.send_evidence,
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
        outcome.ok ? outcome.value : "retry",
      ]);
    },
  };
}
