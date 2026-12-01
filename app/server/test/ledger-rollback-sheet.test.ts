import { expect, it, vi } from "vitest";
import { clearLedgerWrite } from "../src/ledger-rollback-sheet";
import { Secret } from "../src/settings";

it("외부 지우기 응답을 잃어도 다음 시도에서 위치를 찾아 같은 이벤트의 장부 열만 지운다", async () => {
  const file = "synthetic_sheet_1234567890";
  const orderId = crypto.randomUUID();
  const eventId = crypto.randomUUID().replaceAll("-", "");
  const order = orderId.replaceAll("-", "");
  const target = { file, tab: "장부", orderId, eventId };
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
  let rows = [
    ["previous-event", order],
    [eventId, order],
    [eventId, "another-order"],
  ];
  let failBeforeClear = true;
  const send = vi.fn<typeof fetch>(async (_url, init) => {
    if (init?.method !== "POST") return Response.json({ range: "장부!O2:P1000", values: rows });
    const body = JSON.parse(String(init.body));
    expect(body.requests).toEqual([
      {
        updateCells: {
          range: { sheetId: 42, startRowIndex: 2, endRowIndex: 3, startColumnIndex: 2, endColumnIndex: 16 },
          rows: [],
          fields: "userEnteredValue",
        },
      },
    ]);
    if (failBeforeClear) return Response.json({}, { status: 503 });
    rows = [["previous-event", order], [], [eventId, "another-order"]];
    throw new Error("응답이 도착하지 않음");
  });
  await expect(clearLedgerWrite(target, access, setup, send)).rejects.toThrow();
  expect(rows[1]).toEqual([eventId, order]);
  failBeforeClear = false;
  await expect(clearLedgerWrite(target, access, setup, send)).rejects.toThrow();
  await expect(clearLedgerWrite(target, access, setup, send)).resolves.toBeUndefined();
  expect(send.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(2);
  expect(rows).toEqual([["previous-event", order], [], [eventId, "another-order"]]);
});

it("조회와 적용 사이에 정렬돼도 다른 주문의 장부 열을 건드리지 않는다", async () => {
  const target = {
    file: "synthetic_sheet_1234567890",
    tab: "장부",
    orderId: crypto.randomUUID(),
    eventId: crypto.randomUUID().replaceAll("-", ""),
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
  const intended = [target.eventId, target.orderId.replaceAll("-", "")];
  const neighbor = ["other-event", "other-order"];
  const rows = [intended, neighbor];
  const send = vi.fn<typeof fetch>(async (_url, init) => {
    if (init?.method !== "POST") return Response.json({ range: "장부!O2:P1000", values: rows });
    // 사장님의 정렬이 읽기 완료 뒤, mutation 적용 바로 전에 실행된다.
    rows.reverse();
    const range = JSON.parse(String(init.body)).requests[0].updateCells.range;
    rows[range.startRowIndex - 1] = [];
    return Response.json({ spreadsheetId: target.file, replies: [{}] });
  });
  await clearLedgerWrite(target, new Secret("mock-access"), setup, send).catch(() => {});
  expect(rows).toContainEqual(neighbor);
});
