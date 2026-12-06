import { readBytesLimited } from "./body";
import { type LedgerCell, ledgerCheckpointKeyVersion, ledgerRowSigner } from "./ledger-checkpoint";
import { GoogleLedgerUnavailableError } from "./ledger-google-auth";
import { ledgerGridFilter } from "./ledger-grid-read";
import { isLedgerRollbackEvidence, ledgerPrivacyMatches } from "./ledger-rollback-evidence";
import { LEDGER_STORAGE_HEADERS } from "./ledger-sheet-columns";
import type { LedgerSheetSetup } from "./ledger-sheet-setup";
import type { Secret } from "./settings";

interface LedgerRollbackTarget {
  readonly file: string;
  readonly orderId: string;
  readonly orderNo: string;
  readonly eventId: string;
  readonly hashKey: Secret;
  readonly evidence: unknown;
}

const ID = /^[0-9a-f]{32}$/;
const ORDER_NO = /^[0-9A-Z]{6,8}$/;
class LedgerVerificationSizeError extends Error {}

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
): Promise<"cleared" | "manual" | "unverified" | "oversize"> {
  const url = new URL(`https://sheets.googleapis.com/v4/spreadsheets/${target.file}:getByDataFilter`);
  url.searchParams.set(
    "fields",
    "spreadsheetId,sheets(properties(sheetId),developerMetadata(metadataKey,metadataValue,visibility,location(dimensionRange)),data(startRow,startColumn,rowData(values(userEnteredValue))))",
  );
  const response = await send(url.href, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(5000),
    headers: { Authorization: `Bearer ${access.reveal()}`, "Content-Type": "application/json" },
    body: JSON.stringify(
      ledgerGridFilter({ sheetId: setup.sheetId, startColumnIndex: setup.start, endColumnIndex: setup.end }),
    ),
  });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new GoogleLedgerUnavailableError();
  }
  let bytes: Uint8Array;
  try {
    // GridData wraps each cell. Allow the same 5,000 rows as writes even with that overhead.
    bytes = await readBytesLimited(response, 8 * 1024 * 1024, () => new LedgerVerificationSizeError());
  } catch (error) {
    if (error instanceof LedgerVerificationSizeError) return "oversize";
    throw error;
  }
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
  if (rows.length > 5001) return "oversize";
  if (rows.length < 1) throw new GoogleLedgerUnavailableError();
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
  const { evidence, hashKey } = target;
  if (!isLedgerRollbackEvidence(evidence) || evidence.keyVersion !== (await ledgerCheckpointKeyVersion(hashKey)))
    return "unverified";
  const sign = await ledgerRowSigner(hashKey);
  const order = target.orderId.replaceAll("-", "").toLowerCase();
  const peers: LedgerCell[][] = [];
  let previous = false;
  let sent = false;
  for (let i = 1; i < rows.length; i++) {
    const entered = enteredValues(rows[i]);
    const values = Array.from({ length: LEDGER_STORAGE_HEADERS.length }, (_, column) => parseCell(entered[column]));
    if (values.every((cell) => cell === "")) continue;
    const orderNo = values[0],
      event = values[12],
      orderId = values[13];
    if (event === target.eventId || orderId === order || orderNo === target.orderNo) {
      const digest = await sign(values);
      if (!previous && digest === evidence.previousDigest) previous = true;
      else if (
        !sent &&
        event === target.eventId &&
        orderId === order &&
        orderNo === target.orderNo &&
        digest === evidence.sentDigest
      )
        sent = true;
      else return "unverified";
      continue;
    }
    const identified = typeof event === "string" && ID.test(event) && typeof orderId === "string" && ID.test(orderId);
    // 식별자가 일부 지워진 행에 장부 값이 남으면 어느 주문인지 확정할 수 없다.
    if (!identified || typeof orderNo !== "string" || !ORDER_NO.test(orderNo)) return "unverified";
    peers.push(values);
  }
  if (!(await ledgerPrivacyMatches(sign, evidence, peers))) return "unverified";
  return sent ? "manual" : "cleared";
}

function parseCell(value: Record<string, unknown> | undefined): LedgerCell {
  if (!value || Object.keys(value).length === 0) return "";
  if (typeof value.stringValue === "string") return value.stringValue;
  if (typeof value.numberValue === "number") return value.numberValue;
  if (typeof value.boolValue === "boolean") return value.boolValue;
  if (typeof value.formulaValue === "string") return { formula: value.formulaValue };
  throw new GoogleLedgerUnavailableError();
}
