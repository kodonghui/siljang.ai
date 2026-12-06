import { expect, it, vi } from "vitest";
import { ledgerCheckpointKeyVersion } from "../src/ledger-checkpoint";
import { ledgerEvidenceForSend, ledgerPrivacyPeers } from "../src/ledger-rollback-evidence";
import { verifyLedgerRollback } from "../src/ledger-rollback-sheet";
import { LEDGER_STORAGE_HEADERS } from "../src/ledger-sheet-columns";
import { ledgerRowDigest } from "../src/ledger-sheet-write";
import { Secret } from "../src/settings";

const target = {
  file: "synthetic_sheet_1234567890",
  tab: "장부",
  orderId: "22222222-2222-4222-8222-222222222222",
  eventId: "0190aaaabbbbccccddddeeeeffff0000",
  orderNo: "ORDER01",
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
const hashKey = new Secret("mock-hash-key");
const ids = [target.eventId, target.orderId.replaceAll("-", "")];
const otherIds = ["a".repeat(32), "b".repeat(32)];
function orderRow(orderNo: string, identity: readonly string[]) {
  const cells = Array<string>(LEDGER_STORAGE_HEADERS.length).fill("");
  cells[0] = orderNo;
  cells[1] = `시험 손님 ${orderNo}`;
  cells[2] = `시험 연락처 ${orderNo}`;
  return [...cells.slice(0, -2), ...identity];
}
const intended = orderRow(target.orderNo, ids);
const neighbor = orderRow("ORDER02", otherIds);

async function proof(previous?: readonly string[], sent = intended, peers: readonly (readonly string[])[] = []) {
  const sentDigest = await ledgerRowDigest(hashKey, sent);
  return {
    ...target,
    hashKey,
    evidence: {
      sentDigest,
      keyVersion: await ledgerCheckpointKeyVersion(hashKey),
      ...(await ledgerEvidenceForSend(hashKey, sent, sentDigest, previous ?? null, ledgerPrivacyPeers(peers))),
    },
  };
}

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
  await expect(verifyLedgerRollback(await proof(), access, setup, send)).rejects.toThrow();
  await expect(verifyLedgerRollback(await proof(), access, setup, send)).resolves.toBe("manual");
  await expect(verifyLedgerRollback(await proof(), access, setup, send)).resolves.toBe("cleared");
  expect(send.mock.calls.every(([url]) => String(url).includes(":getByDataFilter"))).toBe(true);
});

it("조회와 적용 사이에 정렬돼도 다른 주문의 장부 열을 건드리지 않는다", async () => {
  const rows = [intended, neighbor];
  const send = vi.fn<typeof fetch>(async (url, init) => {
    const request = new URL(String(url));
    expect(JSON.parse(String(init?.body))).toEqual({
      dataFilters: [{ gridRange: { sheetId: 42, startColumnIndex: 2, endColumnIndex: 16 } }],
    });
    const fields = request.searchParams.get("fields") ?? "";
    expect(fields).toContain("properties(sheetId)");
    expect(fields.match(/\(/g)?.length).toBe(fields.match(/\)/g)?.length);
    expect(init?.method).toBe("POST");
    const snapshot = reading(rows);
    rows.reverse();
    return snapshot;
  });
  await expect(verifyLedgerRollback(await proof(), access, setup, send)).resolves.toBe("manual");
  expect(send).toHaveBeenCalledOnce();
  expect(rows).toEqual([neighbor, intended]);
});

it("다른 탭이나 이동한 열에서는 대상이 사라졌다고 판정하지 않는다", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(reading([], 43))
    .mockResolvedValueOnce(reading([], setup.sheetId, setup.start + 1));
  await expect(verifyLedgerRollback(await proof(), access, setup, send)).rejects.toThrow();
  await expect(verifyLedgerRollback(await proof(), access, setup, send)).rejects.toThrow();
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
  await expect(verifyLedgerRollback(await proof(), access, setup, send)).resolves.toBe("unverified");
  await expect(verifyLedgerRollback(await proof(), access, setup, send)).resolves.toBe("unverified");
});

it("전송 전의 행 서명이 그대로인 이전 장부 기록만 남으면 대기를 해제한다", async () => {
  const previous = orderRow(target.orderNo, ["c".repeat(32), ids[1] as string]);
  const send = vi.fn<typeof fetch>(async (url) =>
    reading([previous, neighbor], setup.sheetId, setup.start, String(url).includes("O%3AP")),
  );
  await expect(verifyLedgerRollback(await proof(previous), access, setup, send)).resolves.toBe("cleared");
  const tampered = [...previous];
  tampered[1] = "다른 합성 값";
  send.mockResolvedValueOnce(reading([tampered, neighbor]));
  await expect(verifyLedgerRollback(await proof(previous), access, setup, send)).resolves.toBe("unverified");
});

it("이름·연락처만 정렬하면 정확한 ID 행을 지우라고 하지 않고 다른 행에 남은 값도 확인한다", async () => {
  const moved = [...neighbor];
  const mistaken = [...intended];
  for (const column of [1, 2]) {
    moved[column] = intended[column] ?? "";
    mistaken[column] = neighbor[column] ?? "";
  }
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(reading([mistaken, moved]))
    .mockResolvedValueOnce(reading([moved]));
  const evidenced = await proof();
  await expect(verifyLedgerRollback(evidenced, access, setup, send)).resolves.toBe("unverified");
  await expect(verifyLedgerRollback(evidenced, access, setup, send)).resolves.toBe("unverified");
});

it("일반 쓰기가 지원하는 4천 행의 장부도 같은 스냅샷으로 확인한다", async () => {
  const rows = Array.from({ length: 4000 }, (_, index) => {
    const cells = orderRow(`T${String(index).padStart(5, "0")}`, otherIds);
    cells[4] = "합성 디자인 값 ".repeat(9);
    return cells;
  });
  const response = reading(rows);
  expect((await response.clone().arrayBuffer()).byteLength).toBeGreaterThan(2 * 1024 * 1024);
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(response);
  await expect(verifyLedgerRollback(await proof(), access, setup, send)).resolves.toBe("cleared");
});

it("전송 전부터 같은 이름이 있던 다른 주문은 보존하고 값이 새 주문으로 옮겨지면 대기를 유지한다", async () => {
  const peer = [...neighbor];
  peer[1] = intended[1] ?? "";
  const moved = [...peer];
  moved[0] = "ORDER03";
  moved[13] = "d".repeat(32);
  const original = await proof();
  const fields = await ledgerEvidenceForSend(
    hashKey,
    intended,
    original.evidence.sentDigest,
    null,
    ledgerPrivacyPeers([peer]),
  );
  const evidence = { ...original.evidence, ...fields };
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(reading([peer]))
    .mockResolvedValueOnce(reading([moved]));
  await expect(verifyLedgerRollback({ ...original, evidence }, access, setup, send)).resolves.toBe("cleared");
  await expect(verifyLedgerRollback({ ...original, evidence }, access, setup, send)).resolves.toBe("unverified");
});

it("장부 확인 한도를 벗어나면 완료 대신 크기 초과로 남긴다", async () => {
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(reading(Array.from({ length: 5001 }, () => [])));
  await expect(verifyLedgerRollback(await proof(), access, setup, send)).resolves.toBe("oversize");
});

it("다른 주문의 장부 열로 옮긴 연락처를 확인하고 기존에 같은 값이 있던 셀은 보존한다", async () => {
  const before = [...neighbor];
  before[4] = intended[2] ?? "";
  const moved = [...before];
  moved[5] = intended[2] ?? "";
  const check = await proof(undefined, intended, [before]);
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(reading([moved]))
    .mockResolvedValueOnce(reading([before]));
  await expect(verifyLedgerRollback(check, access, setup, send)).resolves.toBe("unverified");
  await expect(verifyLedgerRollback(check, access, setup, send)).resolves.toBe("cleared");
});

// 출시 전에는 정상 쓰기의 출처를 구분할 수 있어야 한다. 지금은 값의 소속을 증명할 수 없으면 대기를 유지한다.
it.fails("정상적으로 새로 작성된 주문의 같은 케이크가 있더라도 완료한다", async () => {
  const sent = [...intended];
  sent[4] = "합성 케이크";
  const later = [...neighbor];
  later[4] = sent[4] ?? "";
  const check = await proof(undefined, sent);
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(reading([later]));
  await expect(verifyLedgerRollback(check, access, setup, send)).resolves.toBe("cleared");
});

it.fails("같은 요청에서 정상 복원한 다른 주문이 같은 연락처를 그대로 보관해도 완료한다", async () => {
  const restored = [...neighbor];
  restored[2] = intended[2] ?? "";
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(reading([restored]));
  await expect(verifyLedgerRollback(await proof(), access, setup, send)).resolves.toBe("cleared");
});

it.fails("주문과 무관한 사장님 메모 행에 숨김 ID가 없어도 완료한다", async () => {
  const note = ["", "", "", "", "합성 메모"];
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(reading([note]));
  await expect(verifyLedgerRollback(await proof(), access, setup, send)).resolves.toBe("cleared");
});

it.fails("해시 키를 교체한 뒤에도 보존한 전송 기록으로 확인을 끝낸다", async () => {
  const check = { ...(await proof()), hashKey: new Secret("rotated-fixture-key") };
  const send = vi.fn<typeof fetch>().mockResolvedValueOnce(reading([]));
  await expect(verifyLedgerRollback(check, access, setup, send)).resolves.toBe("cleared");
});
