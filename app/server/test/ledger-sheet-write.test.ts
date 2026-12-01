import { expect, it, vi } from "vitest";
import { auditLedgerSheet, type LedgerCheckpoint, ledgerRowDigest, writeLedgerSheet } from "../src/ledger-sheet-write";
import { Secret } from "../src/settings";
import { ledgerGridMock } from "./support/ledger-grid-mock";

it.each([7, 9])("원래 탭 이름을 다른 탭에 붙여도 탭 ID %s 응답만 검증한다", async (responseSheetId) => {
  const input = {
    file: "synthetic_sheet_1234567890",
    tab: "원래 이름",
    access: new Secret("synthetic-access"),
    hashKey: new Secret("synthetic-hash-key"),
    setup: {
      sheetId: 7,
      start: 0,
      end: 14,
      sheetColumnCount: 14,
      movedRight: false,
      ownershipToken: "proof",
      columns: [],
    },
    shopId: crypto.randomUUID(),
    linkId: crypto.randomUUID(),
    eventId: crypto.randomUUID(),
    orderId: crypto.randomUUID(),
    values: ["ABC123", "새 값", "", "", "", "", 1000, "", "", 0, "", ""],
  };
  const ids = [input.eventId.replaceAll("-", ""), input.orderId.replaceAll("-", "")];
  const old = input.values.map((value, index) => (index === 1 ? "기존 값" : value));
  const a = [[...old, ...ids]];
  // 메타데이터를 읽은 직후 A의 이름이 바뀌고 빈 B가 원래 이름을 받았다.
  const b = [["헤더"]];
  let appended = 0;
  const send = vi.fn<typeof fetch>(async (raw, init) => {
    const url = new URL(String(raw));
    if (url.pathname.endsWith("/values:batchGetByDataFilter")) {
      const { dataFilters } = JSON.parse(String(init?.body));
      const {
        sheetId,
        startRowIndex = 0,
        endRowIndex,
        startColumnIndex = 0,
        endColumnIndex,
      } = dataFilters[0].gridRange;
      expect(sheetId).toBe(7);
      return Response.json({
        spreadsheetId: input.file,
        valueRanges: [
          {
            dataFilters: [{ gridRange: { ...dataFilters[0].gridRange, sheetId: responseSheetId } }],
            valueRange: {
              majorDimension: "ROWS",
              values: [["헤더"], ...a]
                .slice(startRowIndex, endRowIndex)
                .map((row) => row.slice(startColumnIndex, endColumnIndex)),
            },
          },
        ],
      });
    }
    if (url.pathname.includes("/values/"))
      return Response.json({ values: decodeURIComponent(url.pathname).includes("!A5000:") ? [] : b });
    const { requests } = JSON.parse(String(init?.body));
    if (requests[0].appendCells) {
      appended++;
      a.push([...input.values, ...ids]);
    } else {
      expect(requests[0].updateCells.start).toMatchObject({ sheetId: 7, rowIndex: 1 });
      a[0] = [...input.values, ...ids];
    }
    return Response.json({ spreadsheetId: input.file, replies: [{}] });
  });
  const write = writeLedgerSheet(
    { ...input, expectedDigest: await ledgerRowDigest(input.hashKey, [...old, ...ids]) },
    { fetch: send },
  );
  const result = await Promise.allSettled([write]);
  expect(appended).toBe(0);
  if (responseSheetId === 7) {
    expect(result[0]?.status).toBe("fulfilled");
    expect(a).toEqual([[...input.values, ...ids]]);
    expect(await auditLedgerSheet(input, { fetch: send })).toBe("ok");
  } else {
    expect(result[0]?.status).toBe("rejected");
    expect(a).toEqual([[...old, ...ids]]);
    await expect(auditLedgerSheet(input, { fetch: send })).rejects.toThrow();
  }
});

it("늦은 최초 추가와 재시도로 중복되면 삭제하지 않고 사후 확인이 발견한다", async () => {
  const eventId = crypto.randomUUID(),
    orderId = crypto.randomUUID(),
    file = "synthetic_sheet_1234567890";
  const input = {
    file,
    tab: "장부",
    access: new Secret("fake"),
    hashKey: new Secret("synthetic-hash-key"),
    setup: {
      sheetId: 7,
      start: 26,
      end: 40,
      sheetColumnCount: 40,
      movedRight: false,
      ownershipToken: "proof",
      columns: [],
    },
    shopId: crypto.randomUUID(),
    linkId: crypto.randomUUID(),
    eventId,
    orderId,
    values: ["ABC123", "이름", "010-0000-0000", "", "", "", 1000, "", "", 0, "", ""],
  };
  const wanted = [...input.values, eventId.replaceAll("-", ""), orderId.replaceAll("-", "")];
  const rows: (string | number)[][] = [];
  let saved: LedgerCheckpoint | null = null;
  let late: (() => void) | null = null,
    first = true,
    writes = 0;
  const send = vi.fn(async (raw: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "GET") {
      const url = decodeURIComponent(String(raw));
      if (url.includes("!A5000:AN")) return Response.json({ values: [] });
      if (url.includes("!AA:AA")) return Response.json({ values: [["주문번호"], ...rows.map((r) => [r[0]])] });
      if (url.includes("!AM")) return Response.json({ values: rows.map((r) => [r[12]]) });
      return Response.json({ values: [["헤더"], ...rows] });
    }
    writes++;
    if (first) {
      first = false;
      late = () => rows.push([...wanted]);
      throw new Error("timeout");
    }
    rows.push([...wanted]);
    return Response.json({ spreadsheetId: file, replies: [{}] });
  });
  await expect(
    writeLedgerSheet(
      {
        ...input,
        saveCheckpoint: async (value) => {
          saved = value;
        },
      },
      { fetch: ledgerGridMock(send, input.tab) },
    ),
  ).rejects.toThrow();
  await writeLedgerSheet({ ...input, uncertain: true, checkpoint: saved }, { fetch: ledgerGridMock(send, input.tab) });
  if (late) (late as () => void)();
  expect(rows).toHaveLength(2);
  expect(await auditLedgerSheet(input, { fetch: ledgerGridMock(send, input.tab) })).toBe("duplicate");
  expect(rows).toHaveLength(2);
  expect(writes).toBe(2);
});
