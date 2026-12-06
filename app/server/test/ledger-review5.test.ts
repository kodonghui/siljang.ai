import { expect, it } from "vitest";
import type { Queryable } from "../src/db";
import { DUE_SOURCES } from "../src/due-sources";
import { currentLedger, renderLedger } from "../src/ledger";
import { guardedLedgerFetch } from "../src/ledger-guarded-fetch";
import { operatorAlertDirectory } from "../src/operator-alert-directory";
import { createOperatorScope } from "../src/operator-scope";
import { purgeOrder } from "../src/purge-order";
import { createShopScope, shopDb } from "../src/shop-scope";
import { TEST_DATABASE_URL, testDb } from "./support/db";
import { isolatedTestDb } from "./support/isolated-db";
import { createLedgerShop as createShop } from "./support/ledger-shop";
import { createTestRole, roleConnection } from "./support/purge-role";

async function fixture(db: Awaited<ReturnType<typeof isolatedTestDb>>) {
  const shop = await createShop(db.db, "재리뷰 다섯"),
    link = crypto.randomUUID(),
    row = crypto.randomUUID(),
    write = crypto.randomUUID();
  await db.db.query(
    "INSERT INTO ledger_links(id,shop_id,spreadsheet_id,sheet_name,our_columns,credential_ref) VALUES($1,$2,$3,'장부','{}',$4)",
    [link, shop.shopId, "synthetic_sheet_1234567890", crypto.randomUUID()],
  );
  await db.db.query("INSERT INTO ledger_rows(id,shop_id,order_id) VALUES($1,$2,$3)", [row, shop.shopId, shop.orderId]);
  await db.db.query(
    "INSERT INTO ledger_writes(id,shop_id,ledger_row_id,event_key,event_kind,next_attempt_at) VALUES($1,$2,$3,$4,'changed',now()-interval '1 second')",
    [write, shop.shopId, row, `a:${write}`],
  );
  return { ...shop, link, row, write };
}

it.skipIf(!TEST_DATABASE_URL).fails(
  "연결 해제와 겹친 이전 주문의 복원은 원래 탭의 대조 전에 완료되지 않는다",
  async () => {
    const db = await isolatedTestDb();
    let state: unknown;
    try {
      const { shopId, ownerId, orderId, link, write } = await fixture(db);
      const file = "synthetic_sheet_1234567890";
      const eventId = write.replaceAll("-", "");
      // 이 주문의 기존 쓰기는 끝났으며 다른 주문을 쓰던 실행기의 복원 기록만 남았다.
      await db.db.query("UPDATE ledger_writes SET status='written',written_at=now(),next_attempt_at=NULL WHERE id=$1", [
        write,
      ]);
      const proof = `c1.0.0.${"A".repeat(43)}`;
      const job = crypto.randomUUID();
      await db.db.query(
        `INSERT INTO ledger_rollbacks
        (id,shop_id,order_id,link_id,spreadsheet_id,sheet_id,column_proof,event_id,attempt_id,status,reason,send_evidence,next_attempt_at)
       VALUES($1,$2,$3,$4,$5,42,$6,$7,gen_random_uuid(),'pending','link_changed','{}',now())`,
        [job, shopId, orderId, link, file, proof, eventId],
      );
      await db.db.query("SELECT outcome FROM public.unlink_owner_ledger($1,$2,now())", [shopId, ownerId]);
      const reconnected = crypto.randomUUID();
      await db.db.query(
        "SELECT * FROM siljang_ledger_private.create_owner_ledger_with_target($1,$2,$3,$4,'장부','{\"sheetId\":42}',$5,now())",
        [shopId, ownerId, reconnected, file, `${link}.u`],
      );
      const leased = await db.db.query("SELECT link_id FROM siljang_ledger_private.lease_ledger_rollback($1,$2,$3)", [
        shopId,
        job,
        new Date(Date.now() + 120000),
      ]);
      state = {
        leased: leased.rows,
        ...(
          await db.db.query("SELECT status,send_evidence FROM ledger_rollbacks WHERE shop_id=$1 AND id=$2", [
            shopId,
            job,
          ])
        ).rows[0],
      };
      expect(state).toEqual({ leased: [{ link_id: reconnected }], status: "pending", send_evidence: {} });
    } finally {
      await db.close();
    }
  },
);
it.skipIf(!TEST_DATABASE_URL)("중복이 확인되면 해당 주문만 보류하고 같은 가게 다른 주문은 쓴다", async () => {
  const db = await isolatedTestDb();
  try {
    const a = await fixture(db),
      order = crypto.randomUUID(),
      draft = crypto.randomUUID(),
      row = crypto.randomUUID(),
      write = crypto.randomUUID();
    await db.db.transaction(async (tx) => {
      await tx.query(
        "INSERT INTO order_drafts SELECT (jsonb_populate_record(NULL::order_drafts,to_jsonb(d)||jsonb_build_object('id',$2::uuid))).* FROM order_drafts d WHERE id=$1",
        [a.draftId, draft],
      );
      await tx.query(
        "INSERT INTO orders SELECT (jsonb_populate_record(NULL::orders,to_jsonb(o)||jsonb_build_object('id',$2::uuid,'order_no','OTHER12','draft_id',$3::uuid))).* FROM orders o WHERE id=$1",
        [a.orderId, order, draft],
      );
      await tx.query(
        "INSERT INTO order_details SELECT (jsonb_populate_record(NULL::order_details,to_jsonb(d)||jsonb_build_object('id',$3::uuid,'order_id',$2::uuid))).* FROM order_details d WHERE order_id=$1 AND version=1",
        [a.orderId, order, crypto.randomUUID()],
      );
    });
    await db.db.query("INSERT INTO ledger_rows(id,shop_id,order_id) VALUES($1,$2,$3)", [row, a.shopId, order]);
    await db.db.query(
      "INSERT INTO ledger_writes(id,shop_id,ledger_row_id,event_key,event_kind,next_attempt_at) VALUES($1,$2,$3,$4,'changed',now()-interval '1 second')",
      [write, a.shopId, row, `b:${write}`],
    );
    const lease = new Date(Date.now() + 120000);
    await db.db.query("SELECT * FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)", [a.shopId, a.write, lease]);
    await db.db.query("SELECT siljang_ledger_private.finish_ledger_write($1,$2,$3,'uncertain',now(),NULL)", [
      a.shopId,
      a.write,
      lease,
    ]);
    await db.db.query("UPDATE ledger_writes SET next_attempt_at=now()-interval '1 second' WHERE id=$1", [a.write]);
    await db.db.query("SELECT * FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)", [a.shopId, a.write, lease]);
    await db.db.query("SELECT siljang_ledger_private.finish_ledger_write($1,$2,$3,'duplicate',now(),NULL)", [
      a.shopId,
      a.write,
      lease,
    ]);
    expect(
      (
        await db.db.query<{ status: string; write_uncertain: boolean }>(
          "SELECT status,write_uncertain FROM ledger_writes WHERE id=$1",
          [a.write],
        )
      ).rows[0],
    ).toEqual({ status: "unlinked", write_uncertain: false });
    expect(
      (await db.db.query("SELECT * FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)", [a.shopId, write, lease]))
        .rowCount,
    ).toBe(1);
  } finally {
    await db.close();
  }
});
it.skipIf(!TEST_DATABASE_URL)("재연결만으로는 충돌 할 일을 닫거나 그 주문 쓰기를 승인하지 않는다", async () => {
  const db = await isolatedTestDb();
  try {
    const a = await fixture(db),
      lease = new Date(Date.now() + 120000);
    await db.db.query("SELECT * FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)", [a.shopId, a.write, lease]);
    await db.db.query("SELECT siljang_ledger_private.finish_ledger_write($1,$2,$3,'conflict',now(),NULL)", [
      a.shopId,
      a.write,
      lease,
    ]);
    await db.db.query("SELECT * FROM siljang_ledger_private.create_owner_ledger($1,$2,$3,$4,'장부','{}',$5,now())", [
      a.shopId,
      a.ownerId,
      crypto.randomUUID(),
      "synthetic_sheet_1234567890",
      `${a.link}.l`,
    ]);
    expect(
      (await db.db.query<{ status: string }>("SELECT status FROM ledger_writes WHERE id=$1", [a.write])).rows[0],
    ).toEqual({ status: "unlinked" });
    expect(
      (
        await db.db.query(
          "SELECT id FROM owner_tasks WHERE shop_id=$1 AND order_id=$2 AND event_key=$3 AND closed_at IS NULL",
          [a.shopId, a.orderId, `task:ledger_conflict:${a.orderId}`],
        )
      ).rowCount,
    ).toBe(1);
  } finally {
    await db.close();
  }
});
it.skipIf(!TEST_DATABASE_URL)("삭제가 먼저 끝나면 전송 직전 가드가 막아 구글 요청을 보내지 않는다", async () => {
  const db = await isolatedTestDb();
  try {
    const a = await fixture(db),
      lease = new Date(Date.now() + 120000);
    await db.db.query("SELECT * FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)", [a.shopId, a.write, lease]);
    await db.db.query(
      "UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=now()-interval '31 days',finished_at=now()-interval '31 days' WHERE id=$1",
      [a.orderId],
    );
    await db.db.query("UPDATE orders SET personal_data_purged_at=now() WHERE id=$1", [a.orderId]);
    let sent = 0;
    const revalidate = async () =>
      (
        await db.db.query<{ allowed: boolean }>(
          "SELECT siljang_ledger_private.guard_ledger_write($1,$2,$3,$4,$5,'장부') AS allowed",
          [a.shopId, a.link, a.write, lease, "synthetic_sheet_1234567890"],
        )
      ).rows[0]?.allowed === true;
    const fetch = guardedLedgerFetch(
      { signal: new AbortController().signal, revalidate },
      new AbortController().signal,
      async () => {
        sent++;
        return Response.json({});
      },
    );
    await expect(fetch("https://sheets.googleapis.com/test", { method: "POST" })).rejects.toThrow();
    expect(sent).toBe(0);
  } finally {
    await db.close();
  }
});
it.skipIf(!TEST_DATABASE_URL)(
  "실제 개인정보 삭제와 쓰기 완료가 동시에 실행돼도 교착 없이 끝난다",
  async () => {
    const db = await isolatedTestDb(),
      p = db.connect(),
      f = db.connect();
    try {
      const a = await fixture(db),
        lease = new Date(Date.now() + 120000);
      await db.db.query("SELECT * FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)", [
        a.shopId,
        a.write,
        lease,
      ]);
      await db.db.query("UPDATE ledger_writes SET checkpoint_hashes='{}' WHERE id=$1", [a.write]);
      await db.db.query(
        "UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=now()-interval '31 days',finished_at=now()-interval '31 days' WHERE id=$1",
        [a.orderId],
      );
      const scope = createShopScope(a.shopId, { kind: "job", job: "purge" });
      const results = await Promise.allSettled([
        p.transaction((tx) => purgeOrder(shopDb(scope, tx), a.orderId, new Date())),
        f.query("SELECT siljang_ledger_private.finish_ledger_write($1,$2,$3,'written',now(),$4::jsonb)", [
          a.shopId,
          a.write,
          lease,
          JSON.stringify({ sheetHash: "A".repeat(43), targetKey: "B".repeat(43), keyVersion: "C".repeat(43) }),
        ]),
      ]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
      if (results[0]?.status === "fulfilled" && results[0].value === 0)
        expect(await p.transaction((tx) => purgeOrder(shopDb(scope, tx), a.orderId, new Date()))).toBe(1);
      expect(
        (await db.db.query<{ sheet_hash: string | null }>("SELECT sheet_hash FROM ledger_rows WHERE id=$1", [a.row]))
          .rows[0]?.sheet_hash,
      ).toBeNull();
    } finally {
      await p.close();
      await f.close();
      await db.close();
    }
  },
  30000,
);
it.skipIf(!TEST_DATABASE_URL)("주문별 확인만 할 일을 닫고 해당 시트·행 서명으로 그 주문을 다시 연다", async () => {
  const db = await isolatedTestDb();
  try {
    const a = await fixture(db),
      lease = new Date(Date.now() + 120000),
      target = "T".repeat(43),
      hash = "H".repeat(43),
      version = "V".repeat(43),
      event = crypto.randomUUID().replaceAll("-", "");
    await db.db.query("SELECT * FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)", [a.shopId, a.write, lease]);
    await db.db.query("SELECT siljang_ledger_private.finish_ledger_write($1,$2,$3,'conflict',now(),NULL)", [
      a.shopId,
      a.write,
      lease,
    ]);
    const task = (
      await db.db.query<{ id: string }>(
        "SELECT id FROM owner_tasks WHERE shop_id=$1 AND order_id=$2 AND closed_at IS NULL",
        [a.shopId, a.orderId],
      )
    ).rows[0]?.id;
    expect(task).toBeDefined();
    const call = (owner: string, link: string) =>
      db.db.query<{ ok: boolean }>(
        "SELECT siljang_ledger_private.confirm_ledger_order($1,$2,$3,$4,$5,$6,$7,$8) AS ok",
        [a.shopId, owner, task, link, target, event, hash, version],
      );
    expect((await call(crypto.randomUUID(), a.link)).rows[0]?.ok).toBe(false);
    expect((await call(a.ownerId, crypto.randomUUID())).rows[0]?.ok).toBe(false);
    expect((await call(a.ownerId, a.link)).rows[0]?.ok).toBe(true);
    const r = (
      await db.db.query<{
        sheet_hash: string;
        sheet_hashes: Record<string, Record<string, string>>;
        confirmed_target_key: string;
      }>("SELECT sheet_hash,sheet_hashes,confirmed_target_key FROM ledger_rows WHERE id=$1", [a.row])
    ).rows[0];
    expect(r?.sheet_hash).toBe(hash);
    expect(r?.sheet_hashes[target]?.[event]).toBe(hash);
    expect(r?.confirmed_target_key).toBe(target);
    expect(
      (await db.db.query<{ status: string }>("SELECT status FROM ledger_writes WHERE id=$1", [a.write])).rows[0]
        ?.status,
    ).toBe("pending");
    expect((await db.db.query("SELECT id FROM owner_tasks WHERE id=$1 AND closed_at IS NULL", [task])).rowCount).toBe(
      0,
    );
  } finally {
    await db.close();
  }
});

it.skipIf(!TEST_DATABASE_URL).each(["conflict", "duplicate"])(
  "재연결 후 주문별 %s 확인이 연결 해제로 밀린 같은 주문의 이벤트도 예약한다",
  async (kind) => {
    const db = await isolatedTestDb();
    try {
      const a = await fixture(db);
      const lease = new Date(Date.now() + 120000);
      const queued = crypto.randomUUID();
      await db.db.query(
        "INSERT INTO ledger_writes(id,shop_id,ledger_row_id,event_key,event_kind,next_attempt_at,created_at,last_error_kind) VALUES($1,$2,$3,$4,'changed',now(),now()+interval '1 minute','unavailable')",
        [queued, a.shopId, a.row, `queued:${queued}`],
      );
      await db.db.query("SELECT * FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)", [
        a.shopId,
        a.write,
        lease,
      ]);
      await db.db.query("SELECT siljang_ledger_private.finish_ledger_write($1,$2,$3,$4,now(),NULL)", [
        a.shopId,
        a.write,
        lease,
        kind,
      ]);
      await db.db.query("SELECT * FROM unlink_owner_ledger($1,$2,now())", [a.shopId, a.ownerId]);
      const next = crypto.randomUUID();
      await db.db.query("SELECT * FROM siljang_ledger_private.create_owner_ledger($1,$2,$3,$4,'장부','{}',$5,now())", [
        a.shopId,
        a.ownerId,
        next,
        "synthetic_sheet_1234567890",
        `${a.link}.u`,
      ]);
      const {
        rows: [task],
      } = await db.db.query<{ id: string }>(
        "SELECT id FROM owner_tasks WHERE shop_id=$1 AND event_key=$2 AND closed_at IS NULL",
        [a.shopId, `task:ledger_${kind}:${a.orderId}`],
      );
      expect(task).toBeDefined();
      expect(
        (await db.db.query("SELECT id FROM ledger_writes WHERE shop_id=$1 AND status='unlinked'", [a.shopId])).rowCount,
      ).toBe(2);
      const result = await db.db.query<{ ok: boolean }>(
        "SELECT siljang_ledger_private.confirm_ledger_order($1,$2,$3,$4,$5,$6,$7,$8) AS ok",
        [a.shopId, a.ownerId, task?.id, next, "A".repeat(43), "c".repeat(32), "B".repeat(43), "C".repeat(43)],
      );
      expect(result.rows[0]?.ok).toBe(true);
      const first = await db.db.query<{ expected_hash: string; confirmed_target_key: string }>(
        "SELECT * FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)",
        [a.shopId, a.write, lease],
      );
      expect(first.rows[0]).toMatchObject({ expected_hash: "B".repeat(43), confirmed_target_key: "A".repeat(43) });
      await db.db.query("SELECT siljang_ledger_private.finish_ledger_write($1,$2,$3,'written',now(),NULL)", [
        a.shopId,
        a.write,
        lease,
      ]);
      expect(
        (
          await db.db.query("SELECT * FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)", [
            a.shopId,
            queued,
            lease,
          ])
        ).rowCount,
      ).toBe(1);
    } finally {
      await db.close();
    }
  },
);

it.skipIf(!TEST_DATABASE_URL)(
  "영향 주문의 삭제와 충돌 기록이 같은 쓰기 행을 두고 교착하지 않는다",
  async () => {
    const db = await isolatedTestDb();
    const deleting = db.connect();
    const finishing = db.connect();
    try {
      const a = await fixture(db);
      const affectedId = crypto.randomUUID();
      const draft = crypto.randomUUID();
      await db.db.transaction(async (tx) => {
        await tx.query(
          "INSERT INTO order_drafts SELECT (jsonb_populate_record(NULL::order_drafts,to_jsonb(d)||jsonb_build_object('id',$2::uuid))).* FROM order_drafts d WHERE id=$1",
          [a.draftId, draft],
        );
        await tx.query(
          "INSERT INTO orders SELECT (jsonb_populate_record(NULL::orders,to_jsonb(o)||jsonb_build_object('id',$2::uuid,'order_no','OTHER12','draft_id',$3::uuid))).* FROM orders o WHERE id=$1",
          [a.orderId, affectedId, draft],
        );
        await tx.query(
          "INSERT INTO order_details SELECT (jsonb_populate_record(NULL::order_details,to_jsonb(d)||jsonb_build_object('id',$3::uuid,'order_id',$2::uuid))).* FROM order_details d WHERE order_id=$1 AND version=1",
          [a.orderId, affectedId, crypto.randomUUID()],
        );
      });
      await db.db.query(
        "UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=now()-interval '31 days',finished_at=now()-interval '31 days' WHERE id=$1",
        [affectedId],
      );
      const lease = new Date(Date.now() + 120000);
      await db.db.query("SELECT * FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)", [
        a.shopId,
        a.write,
        lease,
      ]);
      await db.db.query("UPDATE ledger_writes SET checkpoint_hashes='{}' WHERE id=$1", [a.write]);
      const scope = createShopScope(a.shopId, { kind: "job", job: "purge" });
      let finish: Promise<unknown> | undefined;
      try {
        await deleting.transaction(async (tx) => {
          const deletingPid = (await tx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
          await tx.query("SELECT id FROM orders WHERE id=$1 FOR UPDATE", [affectedId]);
          let finishPid: number | undefined;
          finish = finishing.transaction(async (finishTx) => {
            finishPid = (await finishTx.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]?.pid;
            const result = await finishTx.query<{ ok: boolean }>(
              "SELECT siljang_ledger_private.finish_ledger_write($1,$2,$3,'conflict',now(),$4::jsonb) AS ok",
              [a.shopId, a.write, lease, JSON.stringify({ affectedOrderIds: [affectedId] })],
            );
            expect(result.rows[0]?.ok).toBe(true);
          });
          void finish.catch(() => {});
          await expect
            .poll(
              async () => {
                if (!finishPid) return [];
                return (
                  await db.db.query<{ blockers: number[] }>("SELECT pg_blocking_pids($1) AS blockers", [finishPid])
                ).rows[0]?.blockers;
              },
              { timeout: 2000, interval: 10 },
            )
            .toContain(deletingPid);
          expect(await purgeOrder(shopDb(scope, tx), affectedId, new Date())).toBe(1);
        });
        await finish;
        expect((await db.db.query("SELECT id FROM owner_tasks WHERE order_id=$1", [affectedId])).rowCount).toBe(0);
      } finally {
        await Promise.allSettled([finish]);
      }
    } finally {
      await deleting.close();
      await finishing.close();
      await db.close();
    }
  },
  15000,
);

it.skipIf(!TEST_DATABASE_URL)(
  "복구 전송이 끝나기 전에 개인정보를 삭제하고 되돌리기를 한 번만 예약한다",
  async () => {
    const db = await isolatedTestDb();
    const sending = db.connect();
    const deleting = db.connect();
    const role = `ledger_recover_${crypto.randomUUID().replaceAll("-", "")}`;
    try {
      const a = await fixture(db);
      const other = await createShop(db.db, "다른 가게");
      await createTestRole(db.db, role, "app");
      const lease = new Date(Date.now() + 120000);
      await db.db.query("SELECT * FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)", [
        a.shopId,
        a.write,
        lease,
      ]);
      await db.db.query(
        "UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=now()-interval '1 day',finished_at=now()-interval '1 day' WHERE id=$1",
        [a.orderId],
      );
      const scope = createShopScope(a.shopId, { kind: "job", job: "purge" });
      const purge = (at: Date) => deleting.transaction((tx) => purgeOrder(shopDb(scope, tx), a.orderId, at));
      const locked = roleConnection(sending, role);
      const keyVersion = "A".repeat(43),
        checkpointVersion = "B".repeat(43),
        target = "C".repeat(43);
      const eventId = "d".repeat(32),
        digest = "E".repeat(43),
        changed = "F".repeat(43);
      const attempt = crypto.randomUUID();
      const proof = `c1.0.0.${"A".repeat(43)}`;
      const getRecoverable = (tx: Queryable, hash = digest, link = a.link, version = checkpointVersion) =>
        tx.query<{ id: string }>(
          "SELECT siljang_ledger_private.begin_ledger_send($1,$2,$3,$4,42,$5,$6,$7,$8::jsonb,$9,$10) AS id",
          [
            a.shopId,
            link,
            a.write,
            lease,
            keyVersion,
            version,
            target,
            JSON.stringify([
              { orderId: a.orderId, eventId, digest: hash },
              { orderId: other.orderId, eventId, digest: hash },
            ]),
            attempt,
            proof,
          ],
        );
      const checkpoint = (hash: string) =>
        db.db.query("UPDATE ledger_writes SET checkpoint_hashes=$2::jsonb WHERE id=$1", [
          a.write,
          JSON.stringify({ keyVersion: checkpointVersion, rows: [{ orderId: a.orderId, digest: hash }] }),
        ]);
      await checkpoint(digest);
      expect((await getRecoverable(locked)).rowCount).toBe(0);
      await db.db.query("UPDATE ledger_rows SET sheet_key_version=$2,sheet_hashes=$3::jsonb WHERE id=$1", [
        a.row,
        keyVersion,
        JSON.stringify({ [target]: { [eventId]: digest } }),
      ]);
      await checkpoint(changed);
      // 시트에서 다른 주문 ID를 붙인 행의 HMAC이 실행 중 기준에 있어도, 마지막 정상 쓰기와 다르면 막는다.
      expect((await getRecoverable(locked, changed)).rowCount).toBe(0);
      expect((await getRecoverable(locked)).rowCount).toBe(0);
      await checkpoint(digest);
      expect((await getRecoverable(locked, digest, crypto.randomUUID())).rowCount).toBe(0);
      expect((await getRecoverable(locked, digest, a.link, "Z".repeat(43))).rowCount).toBe(0);
      expect((await getRecoverable(locked)).rows).toEqual([{ id: a.orderId }]);
      const future = new Date(Date.now() + 31 * 86400000);
      // 모의 Google 응답이 완료되기 전에 별도의 삭제 트랜잭션이 끝난다.
      let finishGoogle!: () => void;
      const google = new Promise<void>((resolve) => {
        finishGoogle = resolve;
      });
      const finishSend = google.then(() =>
        locked.query("SELECT siljang_ledger_private.finish_ledger_send($1,$2)", [a.shopId, attempt]),
      );
      try {
        expect(await purge(future)).toBe(1);
      } finally {
        finishGoogle();
        await finishSend;
      }
      await locked.query("SELECT siljang_ledger_private.finish_ledger_send($1,$2)", [a.shopId, attempt]);
      expect((await getRecoverable(locked)).rowCount).toBe(0);
      const queued = await db.db.query<{ id: string; status: string; order_id: string }>(
        "SELECT id,status,order_id FROM ledger_rollbacks WHERE shop_id=$1",
        [a.shopId],
      );
      expect(queued.rows).toEqual([{ id: expect.any(String), status: "pending", order_id: a.orderId }]);
      const job = queued.rows[0]?.id;
      const makeDue = () =>
        db.db.query("UPDATE ledger_rollbacks SET next_attempt_at=now()-interval '1 second' WHERE id=$1", [job]);
      const nextLease = new Date(Date.now() + 120000);
      await db.db.query("UPDATE ledger_links SET write_lease_until=now()-interval '1 second' WHERE id=$1", [a.link]);
      await makeDue();
      expect(
        (
          await locked.query("SELECT * FROM siljang_ledger_private.lease_ledger_rollback($1,$2,$3)", [
            a.shopId,
            job,
            nextLease,
          ])
        ).rowCount,
      ).toBe(1);
      await locked.query("SELECT siljang_ledger_private.finish_ledger_rollback($1,$2,$3,$4,'retry')", [
        a.shopId,
        job,
        nextLease,
        a.link,
      ]);
      expect(
        (await db.db.query("SELECT status FROM ledger_rollbacks WHERE id=$1 AND next_attempt_at>now()", [job])).rows,
      ).toEqual([{ status: "pending" }]);

      expect(
        (
          await db.db.query(
            "SELECT attempts, next_attempt_at > now()+interval '25 minutes' AS backed_off FROM ledger_rollbacks WHERE id=$1",
            [job],
          )
        ).rows,
      ).toEqual([{ attempts: 1, backed_off: true }]);
      const owner = (await db.db.query<{ owner_id: string }>("SELECT owner_id FROM shops WHERE id=$1", [a.shopId]))
        .rows[0]?.owner_id;
      if (!owner) throw new Error("missing fixture owner");
      const columns = [{ header: "주문번호", column: "A" }];
      await db.db.query("UPDATE ledger_links SET our_columns=$2::jsonb WHERE id=$1", [
        a.link,
        JSON.stringify({ columns }),
      ]);
      const ownerDb = shopDb(createShopScope(a.shopId, { kind: "owner", ownerId: owner }), locked);
      const ownerView = async () => {
        const ledger = await currentLedger(ownerDb);
        if (!ledger) throw new Error("missing fixture ledger");
        return ledger;
      };
      await db.db.query(
        "UPDATE ledger_rollbacks SET attempts=6,next_attempt_at=now()-interval '1 second' WHERE id=$1",
        [job],
      );
      expect((await locked.query(DUE_SOURCES.ledger_rollback.find, [new Date(), 10])).rowCount).toBe(0);
      expect(await renderLedger(ownerDb, { ...(await ownerView()), status: "linked" })).toMatchObject({
        rollbackWaiting: [{ orderId: a.orderId, target: { eventId, tabId: 42, paused: true } }],
      });
      await db.db.query("UPDATE ledger_rollbacks SET attempts=1 WHERE id=$1", [job]);
      expect(
        (
          await locked.query("SELECT * FROM siljang_ledger_private.lease_ledger_rollback($1,$2,$3)", [
            a.shopId,
            job,
            nextLease,
          ])
        ).rowCount,
      ).toBe(1);
      await locked.query("SELECT siljang_ledger_private.finish_ledger_rollback($1,$2,$3,$4,'auth_lost')", [
        a.shopId,
        job,
        nextLease,
        a.link,
      ]);
      expect((await db.db.query("SELECT status FROM ledger_links WHERE id=$1", [a.link])).rows).toEqual([
        { status: "auth_lost" },
      ]);
      expect((await locked.query(DUE_SOURCES.ledger_rollback.find, [new Date(), 10])).rowCount).toBe(0);
      await locked.query("SELECT * FROM public.unlink_owner_ledger($1,$2,now())", [a.shopId, owner]);
      expect(await renderLedger(ownerDb, await ownerView())).toMatchObject({
        rollbackWaiting: [{ orderId: a.orderId, target: null }],
      });
      const alerts = operatorAlertDirectory(locked, createOperatorScope(crypto.randomUUID(), "시험 운영자"));
      expect(await alerts.list({ limit: 10, after: null })).toMatchObject([
        { kind: "ledger_rollback_waiting", order_id: a.orderId, count: 1 },
      ]);
      await makeDue();
      const due = () => locked.query(DUE_SOURCES.ledger_rollback.find, [new Date(), 10]);
      expect((await due()).rowCount).toBe(0);
      const putLink = async (sheet: number) => {
        const link = crypto.randomUUID();
        await locked.query(
          "SELECT * FROM siljang_ledger_private.create_owner_ledger($1,$2,$3,$4,'장부',$5::jsonb,$6,now())",
          [
            a.shopId,
            owner,
            link,
            "synthetic_sheet_1234567890",
            JSON.stringify({ sheetId: sheet, columns }),
            `${a.link}.u`,
          ],
        );
        return link;
      };
      const otherTab = await putLink(43);
      expect((await due()).rowCount).toBe(0);
      expect(await renderLedger(ownerDb, { ...(await ownerView()), status: "linked" })).toMatchObject({
        rollbackWaiting: [{ orderId: a.orderId, target: null }],
      });
      expect(
        (await locked.query("SELECT siljang_ledger_private.ledger_rollback_link($1,$2) AS link", [a.shopId, job])).rows,
      ).toEqual([{ link: null }]);
      await db.db.query("UPDATE ledger_links SET status='unlinked',unlinked_at=now() WHERE id=$1", [otherTab]);
      const sameTab = crypto.randomUUID();
      await locked.query(
        "SELECT * FROM siljang_ledger_private.create_owner_ledger($1,$2,$3,$4,'이름을 바꾼 장부',$5::jsonb,$6,now())",
        [
          a.shopId,
          owner,
          sameTab,
          "synthetic_sheet_1234567890",
          JSON.stringify({ sheetId: 42, columns }),
          `${otherTab}.u`,
        ],
      );
      expect((await due()).rowCount).toBe(1);
      expect(await renderLedger(ownerDb, { ...(await ownerView()), status: "linked" })).toMatchObject({
        rollbackWaiting: [{ orderId: a.orderId, target: { eventId, tabId: 42, paused: false } }],
      });
      expect(await alerts.list({ limit: 10, after: null })).toMatchObject([
        { kind: "ledger_rollback_waiting", order_id: a.orderId },
      ]);
      expect(
        (
          await locked.query("SELECT link_id FROM siljang_ledger_private.lease_ledger_rollback($1,$2,$3)", [
            a.shopId,
            job,
            nextLease,
          ])
        ).rows,
      ).toEqual([{ link_id: sameTab }]);
      await locked.query("SELECT siljang_ledger_private.finish_ledger_rollback($1,$2,$3,$4,'cleared')", [
        a.shopId,
        job,
        nextLease,
        sameTab,
      ]);
      expect((await db.db.query("SELECT status,attempts FROM ledger_rollbacks WHERE id=$1", [job])).rows).toEqual([
        { status: "done", attempts: 1 },
      ]);
    } finally {
      await sending.close();
      await deleting.close();
      await db.close();
      const admin = testDb();
      try {
        await admin.query(`DROP ROLE IF EXISTS "${role}"`);
      } finally {
        await admin.close();
      }
    }
  },
  15000,
);

it.skipIf(!TEST_DATABASE_URL).each(["ledger_write", "ledger_audit"] as const)(
  "%s는 연결 변경이 가게를 잠근 동안 쓰기 행을 잡지 않는다",
  async (source) => {
    const db = await isolatedTestDb();
    const changing = db.connect();
    const cron = db.connect();
    try {
      const a = await fixture(db);
      if (source === "ledger_audit") {
        await db.db.query(
          "UPDATE ledger_writes SET status='written',written_at=now(),next_attempt_at=NULL,audit_due_at=now()-interval '1 second',audit_deadline=now()+interval '1 day' WHERE id=$1",
          [a.write],
        );
      }
      const scope = createShopScope(a.shopId, { kind: "job", job: "ledger_write" });
      let cronResult: Promise<number> | undefined;
      try {
        await changing.transaction(async (tx) => {
          await tx.query("SELECT id FROM shops WHERE id=$1 FOR UPDATE", [a.shopId]);
          let checkedSource = () => {};
          const sourceChecked = new Promise<void>((resolve) => {
            checkedSource = resolve;
          });
          cronResult = cron.transaction(async (cronTx) => {
            const found = await shopDb(scope, cronTx).run(DUE_SOURCES[source].claim, [a.write, new Date()]);
            checkedSource();
            if (found.rowCount) {
              await cronTx.query("SELECT * FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)", [
                a.shopId,
                a.write,
                new Date(Date.now() + 120000),
              ]);
            }
            return found.rowCount;
          });
          void cronResult.catch(() => {});
          await Promise.race([sourceChecked, cronResult]);
          if (source === "ledger_write") {
            await tx.query("SELECT * FROM unlink_owner_ledger($1,$2,now())", [a.shopId, a.ownerId]);
          } else {
            await tx.query(
              "SELECT * FROM siljang_ledger_private.create_owner_ledger($1,$2,$3,'synthetic_replacement1234567890','장부','{}',$4,now())",
              [a.shopId, a.ownerId, crypto.randomUUID(), `${a.link}.l`],
            );
          }
        });
        expect(await cronResult).toBe(0);
      } finally {
        await Promise.allSettled([cronResult]);
      }
    } finally {
      await changing.close();
      await cron.close();
      await db.close();
    }
  },
  15000,
);

it.skipIf(!TEST_DATABASE_URL).each(["concurrent", "confirmed", "expired", "new-proof"] as const)(
  "응답 유실 뒤 실제 경합만 되돌린다 (%s)",
  async (scenario) => {
    const db = await isolatedTestDb();
    try {
      const a = await fixture(db);
      const lease = new Date(Date.now() + 120000);
      const version = "A".repeat(43);
      const digest = "B".repeat(43);
      const eventId = a.write.replaceAll("-", "");
      const proof = `c1.0.0.${"A".repeat(43)}`;
      const prepare = async (columnProof = proof) =>
        db.db.query("SELECT siljang_ledger_private.begin_ledger_send($1,$2,$3,$4,42,$5,$5,$5,$6::jsonb,$7,$8) AS id", [
          a.shopId,
          a.link,
          a.write,
          lease,
          version,
          JSON.stringify([{ orderId: a.orderId, eventId, digest }]),
          crypto.randomUUID(),
          columnProof,
        ]);
      await db.db.query("SELECT * FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)", [
        a.shopId,
        a.write,
        lease,
      ]);
      await db.db.query("UPDATE ledger_writes SET checkpoint_hashes=$2::jsonb WHERE id=$1", [
        a.write,
        JSON.stringify({ keyVersion: version, sentDigest: digest }),
      ]);
      expect((await prepare()).rows).toEqual([{ id: a.orderId }]);
      expect((await prepare()).rows).toEqual([{ id: a.orderId }]);
      if (scenario === "new-proof") {
        const newProof = `c1.1.0.${"B".repeat(43)}`;
        expect((await prepare(newProof)).rows).toEqual([{ id: a.orderId }]);
        expect(
          (
            await db.db.query("SELECT column_proof FROM ledger_rollbacks WHERE shop_id=$1 ORDER BY column_proof", [
              a.shopId,
            ])
          ).rows,
        ).toEqual([{ column_proof: proof }, { column_proof: newProof }]);
      }
      if (scenario === "confirmed") {
        await db.db.query("SELECT siljang_ledger_private.reconcile_ledger_send($1,$2,$3,$4,42,$5)", [
          a.shopId,
          a.link,
          a.write,
          lease,
          `c1.0.0.${"A".repeat(43)}`,
        ]);
        expect((await db.db.query("SELECT 1 FROM ledger_rollbacks WHERE shop_id=$1", [a.shopId])).rowCount).toBe(0);
      } else if (scenario === "expired") {
        await db.db.query("UPDATE ledger_rollbacks SET next_attempt_at=now()-interval '1 day' WHERE shop_id=$1", [
          a.shopId,
        ]);
      }
      // 요청으로 삭제할 때 사용하는 것과 같은 주문별 표시를 별도 트랜잭션에서 남긴다.
      await db.db.query(
        "UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=now(),finished_at=now(),personal_data_purged_at=now() WHERE id=$1",
        [a.orderId],
      );
      expect((await prepare()).rowCount).toBe(0);
      expect(
        (await db.db.query("SELECT status,order_id,event_id FROM ledger_rollbacks WHERE shop_id=$1", [a.shopId])).rows,
      ).toEqual(
        Array.from({ length: scenario === "new-proof" ? 2 : Number(scenario === "concurrent") }, () => ({
          status: "pending",
          order_id: a.orderId,
          event_id: eventId,
        })),
      );
    } finally {
      await db.close();
    }
  },
);

it
  .skipIf(!TEST_DATABASE_URL)
  .each([
    "unlink",
    "replace",
    "lost-response",
    "confirmed",
    "expired",
    "relink-retry",
    "relink-reconciled",
    "relink-idle",
    "relink-purged",
  ] as const)("연결을 바꿀 때 실제로 겹칠 수 있는 장부 전송만 보존한다 (%s)", async (scenario) => {
  const db = await isolatedTestDb();
  const sending = db.connect();
  try {
    const a = await fixture(db);
    const owner = (await db.db.query<{ owner_id: string }>("SELECT owner_id FROM shops WHERE id=$1", [a.shopId]))
      .rows[0]?.owner_id;
    if (!owner) throw new Error("missing fixture owner");
    const lease = new Date(Date.now() + 120000);
    const keyVersion = "A".repeat(43),
      digest = "B".repeat(43),
      attempt = crypto.randomUUID();
    const eventId = a.write.replaceAll("-", "");
    const columns = [{ header: "주문번호", column: "A" }];
    const columnProof = `c1.0.0.${"A".repeat(43)}`;
    const evidence = {
      version: 2,
      previousDigest: null,
      fields: [{ column: 1, valueDigest: digest, peersDigest: keyVersion }],
    };
    await db.db.query("UPDATE ledger_links SET our_columns=$2::jsonb WHERE id=$1", [
      a.link,
      JSON.stringify({ columns }),
    ]);
    await sending.query("SELECT * FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)", [
      a.shopId,
      a.write,
      lease,
    ]);
    await db.db.query("UPDATE ledger_writes SET checkpoint_hashes=$2::jsonb WHERE id=$1", [
      a.write,
      JSON.stringify({ keyVersion, sentDigest: digest }),
    ]);
    const register = (link: string, until: Date, attemptId: string) =>
      sending.query("SELECT siljang_ledger_private.begin_ledger_send($1,$2,$3,$4,42,$5,$5,$5,$6::jsonb,$7,$8) AS id", [
        a.shopId,
        link,
        a.write,
        until,
        keyVersion,
        JSON.stringify([{ orderId: a.orderId, eventId, digest, evidence }]),
        attemptId,
        columnProof,
      ]);
    expect((await register(a.link, lease, attempt)).rows).toEqual([{ id: a.orderId }]);
    const finish = () => sending.query("SELECT siljang_ledger_private.finish_ledger_send($1,$2)", [a.shopId, attempt]);
    if (scenario === "confirmed") await finish();
    if (scenario === "expired") {
      await db.db.query("UPDATE ledger_rollbacks SET next_attempt_at=now()-interval '1 day' WHERE shop_id=$1", [
        a.shopId,
      ]);
    }

    // 전송 응답을 보류한 채 별도 연결에서 해제 또는 교체가 끝나야 한다.
    let release!: () => void;
    const response = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending = response.then(async () => {
      if (scenario === "unlink" || scenario === "replace") await finish();
    });
    try {
      if (scenario === "replace") {
        const replacement = await db.db.query(
          "SELECT * FROM siljang_ledger_private.create_owner_ledger($1,$2,$3,$4,'다른 탭',$5::jsonb,$6,now())",
          [
            a.shopId,
            owner,
            crypto.randomUUID(),
            "other_synthetic_sheet_123",
            JSON.stringify({ sheetId: 43, columns }),
            `${a.link}.l`,
          ],
        );
        expect(replacement.rows).toEqual([{ outcome: "relinked" }]);
      } else {
        expect(
          (await db.db.query("SELECT outcome FROM public.unlink_owner_ledger($1,$2,now())", [a.shopId, owner])).rows,
        ).toEqual([{ outcome: "done" }]);
      }
    } finally {
      release();
      await pending;
    }
    const queued = scenario !== "confirmed" && scenario !== "expired";
    expect(
      (await db.db.query("SELECT order_id,link_id,status FROM ledger_rollbacks WHERE shop_id=$1", [a.shopId])).rows,
    ).toEqual(queued ? [{ order_id: a.orderId, link_id: a.link, status: "pending" }] : []);
    const ownerDb = shopDb(createShopScope(a.shopId, { kind: "owner", ownerId: owner }), db.db);
    const ledger = await currentLedger(ownerDb);
    if (!ledger) throw new Error("missing fixture ledger");
    if (queued) {
      expect(
        (await db.db.query("SELECT send_evidence FROM ledger_rollbacks WHERE shop_id=$1", [a.shopId])).rows,
      ).toEqual([{ send_evidence: { ...evidence, sentDigest: digest, keyVersion } }]);
      expect(await renderLedger(ownerDb, ledger)).toMatchObject({
        rollbackWaiting: [{ orderId: a.orderId, reason: "link_changed", target: null }],
      });
      const alerts = operatorAlertDirectory(db.db, createOperatorScope(crypto.randomUUID(), "시험 운영자"));
      expect(await alerts.list({ limit: 10, after: null })).toMatchObject([
        { kind: "ledger_link_changed_send", order_id: a.orderId },
      ]);
    } else {
      expect(await renderLedger(ownerDb, ledger)).not.toHaveProperty("rollbackWaiting");
    }
    if (scenario.startsWith("relink-")) {
      const link = crypto.randomUUID();
      const file = "synthetic_sheet_1234567890";
      expect(
        (
          await db.db.query(
            "SELECT * FROM siljang_ledger_private.create_owner_ledger($1,$2,$3,$4,'장부',$5::jsonb,$6,now())",
            [a.shopId, owner, link, file, JSON.stringify({ sheetId: 42, columns }), `${a.link}.u`],
          )
        ).rows,
      ).toEqual([{ outcome: "relinked" }]);
      const job = (await db.db.query<{ id: string }>("SELECT id FROM ledger_rollbacks WHERE shop_id=$1", [a.shopId]))
        .rows[0]?.id;
      if (!job) throw new Error("missing rollback fixture");
      const nextLease = new Date(Date.now() + 120000);
      if (scenario === "relink-retry" || scenario === "relink-reconciled") {
        const makeWriteDue = () =>
          db.db.query("UPDATE ledger_writes SET next_attempt_at=now()-interval '1 second' WHERE id=$1", [a.write]);
        const claim = () =>
          sending.query("SELECT link_id FROM siljang_ledger_private.claim_ledger_write($1,$2,$3)", [
            a.shopId,
            a.write,
            nextLease,
          ]);
        await makeWriteDue();
        // 첫 실행은 중단된 임대를 전송 결과 불확실로 바꾸고 재시도를 예약한다.
        expect((await claim()).rows).toEqual([]);
        await makeWriteDue();
        expect((await claim()).rows).toEqual([{ link_id: link }]);
        if (scenario === "relink-retry") {
          const nextAttempt = crypto.randomUUID();
          expect((await register(link, nextLease, nextAttempt)).rows).toEqual([{ id: a.orderId }]);
          expect((await db.db.query("SELECT status,link_id FROM ledger_rollbacks WHERE id=$1", [job])).rows).toEqual([
            { status: "sending", link_id: link },
          ]);
          await sending.query("SELECT siljang_ledger_private.finish_ledger_send($1,$2)", [a.shopId, nextAttempt]);
        } else {
          await sending.query("SELECT siljang_ledger_private.reconcile_ledger_send($1,$2,$3,$4,42,$5)", [
            a.shopId,
            link,
            a.write,
            nextLease,
            columnProof,
          ]);
        }
      } else {
        if (scenario === "relink-purged") {
          await db.db.query(
            "UPDATE orders SET status='cancelled',cancel_kind='customer',cancelled_at=now(),finished_at=now(),personal_data_purged_at=now() WHERE id=$1",
            [a.orderId],
          );
        }
        await db.db.query("UPDATE ledger_rollbacks SET next_attempt_at=now()-interval '1 second' WHERE id=$1", [job]);
        const leaseRollback = await sending.query(
          "SELECT link_id FROM siljang_ledger_private.lease_ledger_rollback($1,$2,$3)",
          [a.shopId, job, nextLease],
        );
        expect(leaseRollback.rows).toEqual(scenario === "relink-purged" ? [{ link_id: link }] : []);
      }
      expect(
        (await db.db.query("SELECT status FROM ledger_rollbacks WHERE id=$1 AND status='pending'", [job])).rowCount,
      ).toBe(Number(scenario === "relink-purged"));
    }
  } finally {
    await sending.close();
    await db.close();
  }
});
