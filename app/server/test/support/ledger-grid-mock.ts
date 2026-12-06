import type { LedgerGridRange } from "../../src/ledger-grid-read";
import { ledgerColumnName } from "../../src/ledger-sheet-columns";

export function ledgerValuesReply(spreadsheetId: string, range: LedgerGridRange, values?: unknown) {
  return Response.json({
    spreadsheetId,
    valueRanges: [{ dataFilters: [{ gridRange: range }], valueRange: { majorDimension: "ROWS", values } }],
  });
}

/** 기존 행·열 fixture에 고정 탭 범위를 전달하고 Google의 필터 응답 형식으로 감싼다. */
export function ledgerGridMock(send: typeof fetch, tab = "장부"): typeof fetch {
  return async (raw, init) => {
    const url = new URL(String(raw));
    const valuesRead = url.pathname.endsWith("/values:batchGetByDataFilter");
    const gridRead = url.pathname.endsWith(":getByDataFilter");
    if (!valuesRead && !gridRead) return send(raw, init);
    if (init?.method !== "POST") throw new Error("expected Google data filter");
    const { dataFilters, valueRenderOption } = JSON.parse(String(init.body));
    const range: LedgerGridRange = dataFilters[0].gridRange;
    const spreadsheetId = url.pathname.split("/")[3]?.split(":")[0];
    if (dataFilters.length !== 1 || !Number.isInteger(range.sheetId) || !spreadsheetId)
      throw new Error("invalid synthetic grid range");
    const { startRowIndex, endRowIndex, startColumnIndex, endColumnIndex } = range;
    const firstColumn = endColumnIndex === undefined ? "" : ledgerColumnName(startColumnIndex ?? 0);
    const lastColumn = endColumnIndex === undefined ? "" : ledgerColumnName(endColumnIndex - 1);
    const firstRow = endRowIndex !== undefined || startRowIndex !== undefined ? String((startRowIndex ?? 0) + 1) : "";
    const lastRow = endRowIndex ?? "";
    const a1 = `'${tab.replaceAll("'", "''")}'!${firstColumn}${firstRow}:${lastColumn}${lastRow}`;
    if (valuesRead) {
      url.pathname = `/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(a1)}`;
      url.searchParams.set("valueRenderOption", valueRenderOption);
    } else {
      url.pathname = `/v4/spreadsheets/${spreadsheetId}`;
      url.searchParams.set("ranges", a1);
      url.searchParams.set("fields", "sheets(data(rowData(values(userEnteredValue))))");
    }
    const response = await send(url.href, { ...init, method: "GET", body: null });
    if (!response.ok) return response;
    const result = (await response.json()) as { values?: unknown; sheets: { data: object[] }[] };
    if (valuesRead) return ledgerValuesReply(spreadsheetId, range, result.values);
    return Response.json({
      spreadsheetId,
      sheets: result.sheets.map((sheet) => ({
        ...sheet,
        properties: { sheetId: range.sheetId },
        data: sheet.data.map((grid) => ({
          ...grid,
          startRow: startRowIndex ?? 0,
          startColumn: startColumnIndex ?? 0,
        })),
      })),
    });
  };
}
