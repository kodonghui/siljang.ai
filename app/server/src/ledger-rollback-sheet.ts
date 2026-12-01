import { readBytesLimited } from "./body";
import { GoogleLedgerUnavailableError } from "./ledger-google-auth";
import { ledgerColumnName } from "./ledger-sheet-columns";
import type { LedgerSheetSetup } from "./ledger-sheet-setup";
import type { Secret } from "./settings";

interface LedgerRollbackTarget {
  readonly file: string;
  readonly tab: string;
  readonly orderId: string;
  readonly eventId: string;
}

/** 같은 이벤트·주문이 있는 행의 장부 열만 비운다. 재시도마다 현재 위치를 다시 찾는다. */
export async function clearLedgerWrite(
  target: LedgerRollbackTarget,
  access: Secret,
  setup: LedgerSheetSetup,
  send: typeof fetch,
): Promise<void> {
  const base = `https://sheets.googleapis.com/v4/spreadsheets/${target.file}`;
  const tab = `'${target.tab.replaceAll("'", "''")}'`;
  const order = target.orderId.replaceAll("-", "").toLowerCase();
  const eventColumn = ledgerColumnName(setup.end - 2);
  const orderColumn = ledgerColumnName(setup.end - 1);
  async function request(path: string, body?: object) {
    const response = await send(base + path, {
      method: body ? "POST" : "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(5000),
      headers: {
        Authorization: `Bearer ${access.reveal()}`,
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new GoogleLedgerUnavailableError();
    }
    const bytes = await readBytesLimited(response, 2 * 1024 * 1024, () => new GoogleLedgerUnavailableError());
    const data: unknown = JSON.parse(new TextDecoder().decode(bytes));
    if (typeof data !== "object" || data === null || Array.isArray(data)) throw new GoogleLedgerUnavailableError();
    return data as Record<string, unknown>;
  }
  async function findRows() {
    const range = `${tab}!${eventColumn}2:${orderColumn}`;
    const data = await request(`/values/${encodeURIComponent(range)}?valueRenderOption=FORMULA`);
    if (typeof data.range !== "string" || !data.range.length) throw new GoogleLedgerUnavailableError();
    const rows = data.values ?? [];
    if (!Array.isArray(rows) || rows.length > 100000 || rows.some((row) => !Array.isArray(row) || row.length > 2))
      throw new GoogleLedgerUnavailableError();
    return rows.flatMap((row, index) => (row[0] === target.eventId && row[1] === order ? [index + 1] : []));
  }
  const found = await findRows();
  if (!found.length) return;
  // 대량 복제본도 작업을 나눠 지울 수 있도록 한 호출에는 최대 100행만 보낸다.
  const requests = found.slice(0, 100).map((row) => ({
    updateCells: {
      range: {
        sheetId: setup.sheetId,
        startRowIndex: row,
        endRowIndex: row + 1,
        startColumnIndex: setup.start,
        endColumnIndex: setup.end,
      },
      rows: [],
      fields: "userEnteredValue",
    },
  }));
  const result = await request(":batchUpdate", { requests });
  if (
    result.spreadsheetId !== target.file ||
    !Array.isArray(result.replies) ||
    result.replies.length !== requests.length
  )
    throw new GoogleLedgerUnavailableError();
  if ((await findRows()).length) throw new GoogleLedgerUnavailableError();
}
