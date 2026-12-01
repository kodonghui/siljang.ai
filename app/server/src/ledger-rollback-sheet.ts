import { readBytesLimited } from "./body";
import { GoogleLedgerUnavailableError } from "./ledger-google-auth";
import { LEDGER_STORAGE_HEADERS, ledgerColumnName } from "./ledger-sheet-columns";
import type { LedgerSheetSetup } from "./ledger-sheet-setup";
import type { Secret } from "./settings";

interface LedgerRollbackTarget {
  readonly file: string;
  readonly tab: string;
  readonly orderId: string;
  readonly orderNo: string;
  readonly eventId: string;
}

const ID = /^[0-9a-f]{32}$/;
const ORDER_NO = /^[0-9A-Z]{6,8}$/;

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
): Promise<"cleared" | "manual" | "unverified"> {
  const url = new URL(`https://sheets.googleapis.com/v4/spreadsheets/${target.file}`);
  const tab = `'${target.tab.replaceAll("'", "''")}'`;
  url.searchParams.set("ranges", `${tab}!${ledgerColumnName(setup.start)}:${ledgerColumnName(setup.end - 1)}`);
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
  if ((grid?.startRow ?? 0) !== 0 || (grid?.startColumn ?? 0) !== setup.start || !Array.isArray(grid?.rowData))
    throw new GoogleLedgerUnavailableError();
  const rows = grid.rowData;
  if (rows.length < 1 || rows.length > 100001) throw new GoogleLedgerUnavailableError();
  const enteredValues = (row: unknown) => {
    const entry = object(row);
    const values = entry?.values === undefined ? [] : entry.values;
    if (!entry || !Array.isArray(values) || values.length > LEDGER_STORAGE_HEADERS.length)
      throw new GoogleLedgerUnavailableError();
    return values.map((cell) => {
      const entry = object(cell);
      if (!entry) throw new GoogleLedgerUnavailableError();
      if (entry.userEnteredValue === undefined) return undefined;
      const value = object(entry.userEnteredValue);
      if (!value) throw new GoogleLedgerUnavailableError();
      return value;
    });
  };
  const headers = enteredValues(rows[0]);
  if (!LEDGER_STORAGE_HEADERS.every((header, index) => headers[index]?.stringValue === header))
    throw new GoogleLedgerUnavailableError();
  const order = target.orderId.replaceAll("-", "").toLowerCase();
  let unverified = false;
  for (let i = 1; i < rows.length; i++) {
    const values = enteredValues(rows[i]);
    const event = values[LEDGER_STORAGE_HEADERS.length - 2]?.stringValue;
    const orderId = values[LEDGER_STORAGE_HEADERS.length - 1]?.stringValue;
    const orderNo = values[0]?.stringValue;
    if (event === target.eventId && orderId === order && orderNo === target.orderNo) return "manual";
    if (event === target.eventId || orderId === order || orderNo === target.orderNo) unverified = true;
    // 식별자가 일부 지워진 행에 장부 값이 남으면 어느 주문인지 확정할 수 없다.
    const identified = typeof event === "string" && ID.test(event) && typeof orderId === "string" && ID.test(orderId);
    if ((!identified || typeof orderNo !== "string" || !ORDER_NO.test(orderNo)) && values.some(hasValue))
      unverified = true;
  }
  return unverified ? "unverified" : "cleared";
}

function hasValue(value: Record<string, unknown> | undefined): boolean {
  return value !== undefined && Object.entries(value).some(([key, entry]) => key !== "stringValue" || entry !== "");
}
