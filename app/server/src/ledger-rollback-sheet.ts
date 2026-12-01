import { readBytesLimited } from "./body";
import { GoogleLedgerUnavailableError } from "./ledger-google-auth";
import { LEDGER_INTERNAL_HEADER, LEDGER_ORDER_HEADER, ledgerColumnName } from "./ledger-sheet-columns";
import type { LedgerSheetSetup } from "./ledger-sheet-setup";
import type { Secret } from "./settings";

interface LedgerRollbackTarget {
  readonly file: string;
  readonly tab: string;
  readonly orderId: string;
  readonly eventId: string;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** 원래 탭과 열에서 대상이 사라졌는지 한 응답으로 확인한다. */
export async function verifyLedgerRollback(
  target: LedgerRollbackTarget,
  access: Secret,
  setup: LedgerSheetSetup,
  send: typeof fetch,
): Promise<"cleared" | "manual"> {
  const url = new URL(`https://sheets.googleapis.com/v4/spreadsheets/${target.file}`);
  const tab = `'${target.tab.replaceAll("'", "''")}'`;
  const first = setup.end - 2;
  url.searchParams.set("ranges", `${tab}!${ledgerColumnName(first)}:${ledgerColumnName(first + 1)}`);
  url.searchParams.set(
    "fields",
    "spreadsheetId,sheets(properties(sheetId),developerMetadata(metadataKey,metadataValue,visibility,location(dimensionRange)),data(startRow,startColumn,rowData(values(userEnteredValue))))",
  );
  const response = await send(url.href, {
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
    headers: { Authorization: `Bearer ${access.reveal()}` },
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new GoogleLedgerUnavailableError();
  }
  const bytes = await readBytesLimited(response, 2 * 1024 * 1024, () => new GoogleLedgerUnavailableError());
  const spreadsheet = object(JSON.parse(new TextDecoder().decode(bytes)));
  if (
    spreadsheet?.spreadsheetId !== target.file ||
    !Array.isArray(spreadsheet.sheets) ||
    spreadsheet.sheets.length !== 1
  )
    throw new GoogleLedgerUnavailableError();
  const sheet = object(spreadsheet.sheets[0]);
  if (object(sheet?.properties)?.sheetId !== setup.sheetId || !Array.isArray(sheet?.developerMetadata))
    throw new GoogleLedgerUnavailableError();
  const sameColumns = sheet.developerMetadata.some((value: unknown) => {
    const marker = object(value);
    const dimension = object(object(marker?.location)?.dimensionRange);
    return (
      marker?.metadataKey === "siljang_columns_v1" &&
      marker.visibility === "PROJECT" &&
      marker.metadataValue === setup.ownershipToken &&
      dimension?.sheetId === setup.sheetId &&
      dimension.dimension === "COLUMNS" &&
      dimension.startIndex === setup.start &&
      dimension.endIndex === setup.start + 1
    );
  });
  if (!sameColumns || !Array.isArray(sheet.data) || sheet.data.length !== 1) throw new GoogleLedgerUnavailableError();
  const grid = object(sheet.data[0]);
  if ((grid?.startRow ?? 0) !== 0 || grid?.startColumn !== first || !Array.isArray(grid.rowData))
    throw new GoogleLedgerUnavailableError();
  const rows = grid.rowData;
  if (rows.length < 1 || rows.length > 100001) throw new GoogleLedgerUnavailableError();
  const identity = (row: unknown) => {
    const values = object(row)?.values ?? [];
    if (!object(row) || !Array.isArray(values) || values.length > 2) throw new GoogleLedgerUnavailableError();
    return values.map((cell) => {
      const entered = object(cell)?.userEnteredValue;
      if (entered === undefined) return "";
      const string = object(entered)?.stringValue;
      if (typeof string !== "string") throw new GoogleLedgerUnavailableError();
      return string;
    });
  };
  const [eventHeader, orderHeader] = identity(rows[0]);
  if (eventHeader !== LEDGER_INTERNAL_HEADER || orderHeader !== LEDGER_ORDER_HEADER)
    throw new GoogleLedgerUnavailableError();
  const order = target.orderId.replaceAll("-", "").toLowerCase();
  for (const row of rows.slice(1)) {
    const [event, orderId] = identity(row);
    if (event === target.eventId || orderId === order) return "manual";
  }
  return "cleared";
}
