import { requireJson } from "./body";
import { createIssueTask } from "./customer-issue-store";
import { handoffRevision } from "./handoff-revision";
import { lockHandoff } from "./owner-handoff-answer";
import { ownerHandoffDetails, ownerHandoffScope } from "./owner-handoff-detail";
import { ApiError, fieldError } from "./problem";
import type { AccessRequest } from "./routes";
import { isUuid, type ShopDb } from "./shop-scope";
import { toShopIso } from "./time";

type ReportRequest = Pick<AccessRequest, "scope" | "req" | "services">;
interface ReportRow {
  report: {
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
