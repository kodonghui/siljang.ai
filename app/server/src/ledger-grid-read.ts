import { GoogleLedgerUnavailableError } from "./ledger-google-auth";

export interface LedgerGridRange {
  readonly sheetId: number;
  readonly startRowIndex?: number;
  readonly endRowIndex?: number;
  readonly startColumnIndex?: number;
  readonly endColumnIndex?: number;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function ledgerGridFilter(gridRange: LedgerGridRange) {
  if (!Number.isSafeInteger(gridRange.sheetId) || gridRange.sheetId < 0 || gridRange.sheetId > 2147483647)
    throw new TypeError("invalid ledger sheet ID");
  return { dataFilters: [{ gridRange }] };
}

export function ledgerValuesBody(range: LedgerGridRange, valueRenderOption: "FORMULA" | "UNFORMATTED_VALUE") {
  return JSON.stringify({ ...ledgerGridFilter(range), majorDimension: "ROWS", valueRenderOption });
}

/** 빈 범위도 응답의 파일과 필터가 요청한 탭·범위와 같을 때만 받아들인다. */
export function ledgerValueRows(value: unknown, file: string, range: LedgerGridRange): unknown[] {
  const response = object(value);
  if (response?.spreadsheetId !== file || !Array.isArray(response.valueRanges) || response.valueRanges.length !== 1)
    throw new GoogleLedgerUnavailableError();
  const match = object(response.valueRanges[0]);
  if (!Array.isArray(match?.dataFilters) || match.dataFilters.length !== 1) throw new GoogleLedgerUnavailableError();
  const returned = object(object(match.dataFilters[0])?.gridRange);
  const values = object(match.valueRange);
  if (
    returned?.sheetId !== range.sheetId ||
    (returned.startRowIndex ?? 0) !== (range.startRowIndex ?? 0) ||
    (returned.startColumnIndex ?? 0) !== (range.startColumnIndex ?? 0) ||
    returned.endRowIndex !== range.endRowIndex ||
    returned.endColumnIndex !== range.endColumnIndex ||
    values?.majorDimension !== "ROWS" ||
    (values.values !== undefined && !Array.isArray(values.values))
  )
    throw new GoogleLedgerUnavailableError();
  return values.values ?? [];
}
