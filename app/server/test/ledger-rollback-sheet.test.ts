import { expect, it, vi } from "vitest";
import { verifyLedgerRollback } from "../src/ledger-rollback-sheet";
import { LEDGER_STORAGE_HEADERS } from "../src/ledger-sheet-columns";
import { Secret } from "../src/settings";

const target = {
  file: "synthetic_sheet_1234567890",
  tab: "장부",
  orderId: "22222222-2222-4222-8222-222222222222",
  eventId: "0190aaaabbbbccccddddeeeeffff0000",
  orderNo: "FIXTURE-ORDER-1",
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
const ids = [target.eventId, target.orderId.replaceAll("-", "")];
const otherIds = ["a".repeat(32), "b".repeat(32)];
function orderRow(orderNo: string, identity: readonly string[]) {
  const cells = Array<string>(LEDGER_STORAGE_HEADERS.length).fill("");
  cells[0] = orderNo;
  cells[1] = "시험 손님";
  cells[2] = "시험 연락처";
  return [...cells.slice(0, -2), ...identity];
}
const intended = orderRow(target.orderNo, ids);
const neighbor = orderRow("FIXTURE-ORDER-2", otherIds);

function reading(
  rows: readonly (readonly string[])[],
  sheetId = setup.sheetId,
  start = setup.start,
  idColumnsOnly = false,
) {
  const first = idColumnsOnly ? LEDGER_STORAGE_HEADERS.length - 2 : 0;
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
            startColumn: setup.start + first,
            rowData: [LEDGER_STORAGE_HEADERS, ...rows].map((row) => ({
              values: row.slice(first).map((stringValue) => ({ userEnteredValue: { stringValue } })),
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
    expect(request.searchParams.get("ranges")).toBe("'장부'!C:P");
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

it("숨김 ID를 지워도 이름이나 연락처 등 소속을 확인할 수 없는 값이 남으면 대기를 유지한다", async () => {
  const orphan = orderRow("", ["", ""]);
  const rows = [
    [neighbor, orphan],
    [neighbor, orderRow(target.orderNo, otherIds)],
  ];
  const send = vi.fn<typeof fetch>(async (url) =>
    reading(rows.shift() ?? [], setup.sheetId, setup.start, String(url).includes("O%3AP")),
  );
  await expect(verifyLedgerRollback(target, access, setup, send)).resolves.toBe("unverified");
  await expect(verifyLedgerRollback(target, access, setup, send)).resolves.toBe("unverified");
});

it("같은 주문의 이전 기록 ID는 이번 전송과 구분한다", async () => {
  const previous = orderRow(target.orderNo, ["c".repeat(32), ids[1] as string]);
  const send = vi.fn<typeof fetch>(async (url) =>
    reading([previous, neighbor], setup.sheetId, setup.start, String(url).includes("O%3AP")),
  );
  await expect(verifyLedgerRollback(target, access, setup, send)).resolves.toBe("unverified");
});
