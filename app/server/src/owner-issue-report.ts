import { requireJson } from "./body";
import { calendarDate } from "./calendar-input";
import { createIssueTask } from "./customer-issue-store";
import { eventKeys } from "./event-keys";
import { handoffRevision } from "./handoff-revision";
import { orderNumber } from "./order-request";
import { lockHandoff } from "./owner-handoff-answer";
import { ownerHandoffDetails, ownerHandoffScope } from "./owner-handoff-detail";
import { readOwnerOrder } from "./owner-order-detail";
import { ApiError, fieldError } from "./problem";
import { readRefund } from "./refund-decision";
import type { AccessRequest } from "./routes";
import { isUuid, type ShopDb } from "./shop-scope";
import { toShopIso } from "./time";

type ReportRequest = Pick<AccessRequest, "scope" | "req" | "services">;
interface ReportRow {
  report: {
    readonly refundableAmount: number;
    readonly originalOrder: { readonly orderId: string; readonly orderNo: string } | null;
    readonly firstReport: { readonly issueReportId: string; readonly status: "reported" | "decided" | "closed" } | null;
    readonly decidedAt: string | null;
    readonly closedAt: string | null;
    readonly reportedAt: string;
    readonly handoff: { readonly handoffId: string; readonly createdAt: string } | null;
    readonly refund: { readonly decidedAt: string; readonly sentAt: string | null } | null;
    readonly followUps: readonly { readonly issueReportId: string; readonly reportedAt: string }[];
  };
  photo_keys: string[];
  customer_id: string;
  reporter_id: string;
  time_zone: string;
}

async function readIssueReport(db: ShopDb, r: ReportRequest, owner: string, id: string) {
  const row = (await db.run<ReportRow>("SELECT * FROM read_owner_issue_report($1,$2,$3)", [owner, id])).rows[0];
  if (row === undefined) throw new ApiError("not_found");
  const { report } = row;
  const at = (value: string) => toShopIso(new Date(value), row.time_zone);
  const optionalTime = (value: string | null) => (value === null ? null : at(value));
  const now = r.services.now();
  const origin = new URL(r.req.url).origin;
  return {
    body: {
      ...report,
      photos: await Promise.all(
        row.photo_keys.map(async (key) => ({
          url: await r.services.fileUrls().sign(key, origin, now),
        })),
      ),
      followUps: report.followUps.map((item) => ({ ...item, reportedAt: at(item.reportedAt) })),
      decidedAt: optionalTime(report.decidedAt),
      closedAt: optionalTime(report.closedAt),
      reportedAt: at(report.reportedAt),
      handoff: report.handoff === null ? null : { ...report.handoff, createdAt: at(report.handoff.createdAt) },
      refund:
        report.refund === null
          ? null
          : {
              ...report.refund,
              decidedAt: at(report.refund.decidedAt),
              sentAt: optionalTime(report.refund.sentAt),
            },
    },
    subjects: [row.customer_id, row.reporter_id],
  };
}

export function getOwnerIssueReport(r: AccessRequest): Promise<Response> {
  const owner = ownerHandoffScope(r);
  const id = r.pathId("issueReportId");
  return r.read((db) => readIssueReport(db, r, owner, id));
}

const compensationFields = [
  "baseRevision",
  "problemKind",
  "compensation",
  "refundAmount",
  "remakePickupAt",
  "noCompensationReason",
  "otherCompensationNote",
  "otherCompensationAmount",
  "confirm",
];

function compensationAmount(value: unknown, field: string, min: number) {
  if (typeof value !== "number" || !Number.isInteger(value)) throw fieldError(field, "bad_format");
  if (value < min || value > 100_000_000) throw fieldError(field, "out_of_range");
  return value;
}

function compensationText(value: unknown, field: string) {
  if (typeof value !== "string" || /[\0\uD800-\uDFFF]/u.test(value)) throw fieldError(field, "bad_format");
  if (!value.trim()) throw fieldError(field, "too_short");
  if ([...value].length > 200) throw fieldError(field, "too_long");
  return value;
}

function remakePickup(value: unknown): Date {
  const field = "/remakePickupAt";
  if (value === undefined) throw fieldError(field, "required");
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/i.test(value))
    throw fieldError(field, "bad_format");
  calendarDate(value.slice(0, 10), field);
  const pickup = new Date(value);
  if (!Number.isFinite(+pickup) || value.slice(11, 13) === "24") throw fieldError(field, "bad_format");
  return pickup;
}

function parseCompensation(raw: unknown) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw fieldError("/", "bad_format");
  const body = raw as Record<string, unknown>;
  if (Object.keys(body).some((field) => !compensationFields.includes(field))) throw fieldError("/", "unknown_field");
  const { baseRevision, problemKind, compensation } = body;
  if (baseRevision === undefined) throw fieldError("/baseRevision", "required");
  if (typeof baseRevision !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(baseRevision))
    throw fieldError("/baseRevision", "bad_format");
  if (problemKind === undefined) throw fieldError("/problemKind", "required");
  if (problemKind !== "spoiled" && problemKind !== "foreign_matter" && problemKind !== "other")
    throw fieldError("/problemKind", "not_allowed");
  if (compensation === undefined) throw fieldError("/compensation", "required");
  if (
    compensation !== "partial_refund" &&
    compensation !== "full_refund" &&
    compensation !== "other_compensation" &&
    compensation !== "none" &&
    compensation !== "remake"
  )
    throw fieldError("/compensation", "not_allowed");

  const confirm = body.confirm === undefined ? [] : body.confirm;
  if (
    !Array.isArray(confirm) ||
    confirm.some((kind) => kind !== "closed_day" && kind !== "overbooking" && kind !== "no_compensation_standard")
  )
    throw fieldError("/confirm", "not_allowed");
  if (confirm.length > 3) throw fieldError("/confirm", "too_many");
  if (new Set(confirm).size !== confirm.length) throw fieldError("/confirm", "duplicate");

  const needsReason = compensation === "none" && problemKind !== "other";
  const reason = body.noCompensationReason;
  const note = body.otherCompensationNote;
  const refund = body.refundAmount;
  const other = body.otherCompensationAmount;
  if (!needsReason && reason !== undefined) throw fieldError("/noCompensationReason", "not_allowed");
  if (compensation !== "other_compensation" && (note !== undefined || other !== undefined))
    throw fieldError(note !== undefined ? "/otherCompensationNote" : "/otherCompensationAmount", "not_allowed");
  if (compensation === "other_compensation" && note === undefined)
    throw fieldError("/otherCompensationNote", "required");
  if (compensation !== "partial_refund" && refund !== undefined) throw fieldError("/refundAmount", "not_allowed");
  if (compensation === "partial_refund" && refund === undefined) throw fieldError("/refundAmount", "required");
  if (compensation !== "remake" && body.remakePickupAt !== undefined)
    throw fieldError("/remakePickupAt", "not_allowed");

  return {
    baseRevision,
    problemKind,
    compensation,
    refund: refund === undefined ? null : compensationAmount(refund, "/refundAmount", 1),
    reason: reason === undefined ? null : compensationText(reason, "/noCompensationReason"),
    note: note === undefined ? null : compensationText(note, "/otherCompensationNote"),
    other: other === undefined ? null : compensationAmount(other, "/otherCompensationAmount", 0),
    confirmed: confirm.includes("no_compensation_standard"),
    pickup: compensation === "remake" ? remakePickup(body.remakePickupAt) : null,
    pickupConfirm: confirm.filter((kind) => kind === "closed_day" || kind === "overbooking"),
  };
}

const NO_COMPENSATION_DETAIL =
  "상함·변질이나 이물은 소비자분쟁해결기준(공정위 고시 제2025-14호 별표, 제빵류)이 교환이나 환급을 정해요. 보상 없이 닫으면 분쟁 때 가게에 불리할 수 있어요. 사유를 남기고 그래도 보상 없이 닫을까요?";

async function decideRemake(
  db: ShopDb,
  owner: string,
  id: string,
  input: ReturnType<typeof parseCompensation>,
  now: Date,
) {
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const {
      outcome,
      remake_id: remakeId,
      pickup_day: day,
    } = await db.found<{
      outcome: string;
      remake_id: string | null;
      pickup_day: string | null;
    }>("SELECT * FROM public.decide_owner_issue_remake($1,$2,$3,$4,$5,$6,$7,$8,$9)", [
      owner,
      id,
      input.baseRevision,
      input.problemKind,
      input.pickup,
      input.pickupConfirm,
      orderNumber(),
      now,
    ]);
    if (outcome === "order_number_conflict") continue;
    if (outcome === "outside_window") throw fieldError("/remakePickupAt", "outside_window");
    if (outcome === "confirm_closed" || outcome === "confirm_overbooking" || outcome === "confirm_both") {
      if (day === null) throw new ApiError("internal");
      const kinds = [];
      if (outcome !== "confirm_overbooking") kinds.push({ kind: "closed_day" as const, day });
      if (outcome !== "confirm_closed") kinds.push({ kind: "overbooking" as const, day });
      throw new ApiError("confirmation_required", {
        detail:
          outcome === "confirm_overbooking"
            ? "그날 남은 자리가 없어요. 추가로 받을까요?"
            : "휴무일이에요. 이날로 정할까요?",
        confirm: kinds,
      });
    }
    return { outcome, remakeId, refundId: null };
  }
  throw new ApiError("internal");
}

async function decideWithoutRemake(
  db: ShopDb,
  owner: string,
  id: string,
  input: ReturnType<typeof parseCompensation>,
  now: Date,
) {
  const { outcome, refund_id: refundId } = await db.found<{ outcome: string; refund_id: string | null }>(
    "SELECT * FROM public.decide_owner_issue_compensation($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)",
    [
      owner,
      id,
      input.baseRevision,
      input.problemKind,
      input.compensation,
      input.refund,
      input.reason,
      input.note,
      input.other,
      input.confirmed,
      now,
    ],
  );
  return { outcome, refundId, remakeId: null };
}

export async function decideOwnerIssueCompensation(r: AccessRequest): Promise<Response> {
  const owner = ownerHandoffScope(r);
  const id = r.pathId("issueReportId");
  requireJson(r.req.raw);
  const body = await r.body();
  const input = parseCompensation(body);
  const display = async (db: ShopDb, refundId: string | null, remakeId: string | null) => {
    const issueReport = await readIssueReport(db, r, owner, id);
    const refund = refundId === null ? null : await readRefund(db, refundId, r);
    const remake = remakeId === null ? null : await readOwnerOrder(db, remakeId, owner, r);
    const audited = await db.run<{ customer_id: string }>(
      "SELECT * FROM public.issue_compensation_subjects($1,$2,$3)",
      [owner, id],
    );
    if (!audited.rowCount) throw new ApiError("internal");
    return {
      body: {
        outcome: "done",
        issueReport: issueReport.body,
        remakeOrder: remake?.body ?? null,
        refund: refund?.body ?? null,
      },
      subjects: [...new Set([...issueReport.subjects, ...audited.rows.map((row) => row.customer_id)])],
    };
  };
  return r.command({
    pathIds: [id],
    body,
    async execute(db) {
      const now = r.services.now();
      const { outcome, refundId, remakeId } =
        input.pickup === null
          ? await decideWithoutRemake(db, owner, id, input, now)
          : await decideRemake(db, owner, id, input, now);
      if (outcome === "confirmation_required")
        throw new ApiError(outcome, {
          detail: NO_COMPENSATION_DETAIL,
          confirm: [{ kind: "no_compensation_standard" }],
        });
      if (outcome === "reason_required") throw fieldError("/noCompensationReason", "required");
      if (outcome === "exceeds_received") throw fieldError("/refundAmount", "exceeds_received");
      if (
        outcome === "not_found" ||
        outcome === "invalid_state" ||
        outcome === "already_decided" ||
        outcome === "version_conflict"
      )
        throw new ApiError(outcome);
      if (outcome !== "done") throw new ApiError("internal");
      if (remakeId !== null) {
        // 주문자의 직접 신고가 이미 만든 안내는 같은 이벤트 키로 보존한다.
        await db.run(
          `INSERT INTO notifications(shop_id,event_key,customer_id,consultation_id,order_id,kind,template_key,body,status,created_at)
           SELECT $1,$3,original.customer_id,original.consultation_id,original.id,'compensation','compensation:v1',
             '문제 신고 결과 재제작이 정해졌어요. 새 픽업 일시: '||
               to_char(remake.pickup_at AT TIME ZONE s.time_zone,'YYYY-MM-DD HH24:MI'),'deferred',$4
           FROM orders remake
           JOIN orders original ON original.shop_id=$1 AND original.id=remake.remake_of_order_id
           JOIN shops s ON s.id=$1
           WHERE remake.shop_id=$1 AND remake.id=$2
           ON CONFLICT (shop_id,event_key) DO NOTHING`,
          [remakeId, eventKeys.notice(id, "compensation"), now],
        );
      }
      const shown = await display(db, refundId, remakeId);
      return {
        result: { status: 200, code: "done", ref: { reportId: id, refundId, remakeId }, body: shown.body },
        access: { action: "change", subjects: shown.subjects },
      };
    },
    async render(db, stored) {
      const { reportId, refundId, remakeId = null } = stored.ref;
      if (reportId !== id || (refundId !== null && !isUuid(refundId)) || (remakeId !== null && !isUuid(remakeId)))
        throw new ApiError("internal");
      const shown = await display(db, refundId, remakeId);
      return { body: shown.body, access: { action: "read", subjects: shown.subjects } };
    },
  });
}

function parseIssue(body: unknown) {
  if (typeof body !== "object" || body === null || Array.isArray(body)) throw fieldError("/", "bad_format");
  const input = body as Record<string, unknown>;
  if (Object.keys(input).some((key) => key !== "baseRevision" && key !== "description"))
    throw fieldError("/", "unknown_field");
  const { baseRevision, description } = input;
  if (baseRevision === undefined) throw fieldError("/baseRevision", "required");
  if (typeof baseRevision !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(baseRevision))
    throw fieldError("/baseRevision", "bad_format");
  if (description === undefined) throw fieldError("/description", "required");
  if (typeof description !== "string" || /[\0\uD800-\uDFFF]/u.test(description))
    throw fieldError("/description", "bad_format");
  if (!description.trim()) throw fieldError("/description", "too_short");
  if ([...description].length > 1000) throw fieldError("/description", "too_long");
  return { baseRevision, description };
}

export async function reportOwnerIssueFromHandoff(r: AccessRequest): Promise<Response> {
  const owner = ownerHandoffScope(r);
  const id = r.pathId("handoffId");
  requireJson(r.req.raw);
  const body = await r.body();
  const input = parseIssue(body);
  const handoffDetails = ownerHandoffDetails(r, id, owner);
  const display = async (tx: ShopDb, reportId: string, outcome: "done" | "unchanged") => {
    const report = await readIssueReport(tx, r, owner, reportId);
    const handoff = await handoffDetails(tx);
    return {
      body: { outcome, issueReport: report.body, handoff: handoff.body },
      subjects: [...new Set([...report.subjects, ...handoff.subjects])],
    };
  };
  return r.command({
    pathIds: [id],
    body,
    async execute(tx) {
      const handoff = await lockHandoff(tx, id, owner);
      const existing = (
        await tx.run<{ id: string }>("SELECT id FROM issue_reports WHERE shop_id=$1 AND handoff_id=$2", [id])
      ).rows[0];
      if (existing !== undefined) {
        const shown = await display(tx, existing.id, "unchanged");
        return {
          result: { status: 200, code: "unchanged", ref: { reportId: existing.id }, body: shown.body },
          access: { action: "read", subjects: shown.subjects },
        };
      }
      if (handoff.status !== "open" || handoff.reason !== "other_user") throw new ApiError("invalid_state");
      if ((await handoffRevision(tx, id, handoff.revision)) !== input.baseRevision)
        throw new ApiError("version_conflict");
      const now = r.services.now();
      const created = (
        await tx.run<{ report_id: string; late: boolean }>("SELECT * FROM report_issue_from_handoff($1,$2,$3,$4,$5)", [
          owner,
          id,
          input.description,
          now,
        ])
      ).rows[0];
      if (created === undefined) throw new ApiError("invalid_state");
      await createIssueTask(tx, created.report_id, created.late, now, false);
      const shown = await display(tx, created.report_id, "done");
      return {
        result: { status: 201, code: "done", ref: { reportId: created.report_id }, body: shown.body },
        access: { action: "change", subjects: shown.subjects },
      };
    },
    async render(tx, stored) {
      if (!isUuid(stored.ref.reportId)) throw new ApiError("internal");
      const shown = await display(tx, stored.ref.reportId, stored.status === 201 ? "done" : "unchanged");
      return { body: shown.body, access: { action: "read", subjects: shown.subjects } };
    },
  });
}
