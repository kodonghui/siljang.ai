import { expect, it, vi } from "vitest";
import { verifyLedgerRollback } from "../src/ledger-rollback-sheet";
import { LEDGER_INTERNAL_HEADER, LEDGER_ORDER_HEADER } from "../src/ledger-sheet-columns";
import { Secret } from "../src/settings";

const target = {
  file: "synthetic_sheet_1234567890",
  tab: "장부",
  orderId: "22222222-2222-4222-8222-222222222222",
  eventId: "0190aaaabbbbccccddddeeeeffff0000",
};
const setup = {
  start: 2,
  end: 16,
  sheetId: 42,
  sheetColumnCount: 20,
  movedRight: false,
  ownershipToken: "synthetic",
  columns: [],
};
const access = new Secret("mock-access");
const intended = [target.eventId, target.orderId.replaceAll("-", "")];
const neighbor = ["other-event", "other-order"];

function reading(rows: readonly (readonly string[])[], sheetId = setup.sheetId, start = setup.start) {
  return Response.json({
    spreadsheetId: target.file,
    sheets: [
      {
        properties: { sheetId },
        developerMetadata: [
          {
            metadataKey: "siljang_columns_v1",
            metadataValue: setup.ownershipToken,
            visibility: "PROJECT",
            location: { dimensionRange: { dimension: "COLUMNS", sheetId, startIndex: start, endIndex: start + 1 } },
          },
        ],
        data: [
          {
            startColumn: setup.end - 2,
            rowData: [[LEDGER_INTERNAL_HEADER, LEDGER_ORDER_HEADER], ...rows].map((row) => ({
              values: row.map((stringValue) => ({ userEnteredValue: { stringValue } })),
            })),
          },
        ],
      },
    ],
  });
}

it("대상이 남아 있으면 수동 조치를 요청하고 직접 삭제 뒤의 읽기에서 완료를 확인한다", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(reading([intended, neighbor]))
    .mockResolvedValueOnce(reading([neighbor]));
  await expect(verifyLedgerRollback(target, access, setup, send)).rejects.toThrow();
  await expect(verifyLedgerRollback(target, access, setup, send)).resolves.toBe("manual");
  await expect(verifyLedgerRollback(target, access, setup, send)).resolves.toBe("cleared");
  expect(send.mock.calls.every(([, init]) => init?.method === "GET")).toBe(true);
});

it("조회와 적용 사이에 정렬돼도 다른 주문의 장부 열을 건드리지 않는다", async () => {
  const rows = [intended, neighbor];
  const send = vi.fn<typeof fetch>(async (url, init) => {
    const request = new URL(String(url));
    expect(request.searchParams.get("ranges")).toBe("'장부'!O:P");
    const fields = request.searchParams.get("fields") ?? "";
    expect(fields).toContain("properties(sheetId)");
    expect(fields.match(/\(/g)?.length).toBe(fields.match(/\)/g)?.length);
    expect(init?.method).toBe("GET");
    const snapshot = reading(rows);
    rows.reverse();
    return snapshot;
  });
  await expect(verifyLedgerRollback(target, access, setup, send)).resolves.toBe("manual");
  expect(send).toHaveBeenCalledOnce();
  expect(rows).toEqual([neighbor, intended]);
});

it("다른 탭이나 이동한 열에서는 대상이 사라졌다고 판정하지 않는다", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(reading([], 43))
    .mockResolvedValueOnce(reading([], setup.sheetId, setup.start + 1));
  await expect(verifyLedgerRollback(target, access, setup, send)).rejects.toThrow();
  await expect(verifyLedgerRollback(target, access, setup, send)).rejects.toThrow();
});
