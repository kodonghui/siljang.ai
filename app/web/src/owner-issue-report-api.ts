import { type ApiResult, request } from "./api";
import { INVALID_API_RESPONSE, isApiInteger, isApiObject } from "./api-response";
import { photoUrl } from "./owner-order-detail-api";
import schemas from "./owner-order-schemas.json";
import type {
  CompensationInput,
  Handoff,
  HandoffAnswerInput,
  IssueFromHandoffInput,
  IssueReport,
  OrderRef,
} from "./owner-order-types";
import { uuid } from "./owner-orders-api";
import { parseProblem } from "./problems";
import { type Schema, sanitize } from "./schema-response";

export const issueReportHref = (id: string) => `/owner/issue-reports/${id}`;
export const handoffHref = (id: string) => `/owner/handoffs/${id}`;

export const ISSUE_STATUS = { reported: "신고됨", decided: "보상 결정", closed: "닫힘" } as const;
export type OwnerIssueReport = IssueReport & {
  refundableAmount: number;
  originalOrder: OrderRef | null;
  firstReport: { issueReportId: string; status: IssueReport["status"] } | null;
};

const missing = {
  ok: false,
  status: 404,
  problem: parseProblem({ code: "not_found" }, 404),
  retryAfterSeconds: null,
} as const;

function signedPhoto({ url }: { url: string }) {
  if (!photoUrl(url)) return false;
  const query = new URL(url).searchParams;
  return /^[1-9][0-9]{0,11}$/.test(query.get("exp") ?? "") && /^[0-9a-f]{32,64}$/.test(query.get("sig") ?? "");
}

function verifiedReport(raw: unknown, id: string): OwnerIssueReport | null {
  const data = sanitize(raw, schemas.IssueReport as Schema, schemas);
  if (!isApiObject(data) || data.issueReportId !== id || !isApiObject(raw)) return null;
  const report = data as IssueReport;
  const { refundableAmount, firstReport } = raw;
  const originalOrder =
    raw.originalOrder === null ? null : sanitize(raw.originalOrder, schemas.OrderRef as Schema, schemas);
  if (
    !isApiInteger(refundableAmount, Number.MAX_SAFE_INTEGER) ||
    (originalOrder !== null && (!isApiObject(originalOrder) || originalOrder.orderId === report.order.orderId)) ||
    (firstReport !== null &&
      (!isApiObject(firstReport) ||
        typeof firstReport.issueReportId !== "string" ||
        !uuid(firstReport.issueReportId) ||
        firstReport.issueReportId === id ||
        typeof firstReport.status !== "string" ||
        !Object.hasOwn(ISSUE_STATUS, firstReport.status))) ||
    !report.photos.every(signedPhoto)
  )
    return null;
  return {
    ...report,
    refundableAmount,
    originalOrder: originalOrder as OrderRef | null,
    firstReport:
      firstReport === null
        ? null
        : { issueReportId: firstReport.issueReportId as string, status: firstReport.status as IssueReport["status"] },
  };
}

function verifiedHandoff(raw: unknown, id: string): Handoff | null {
  const data = sanitize(raw, schemas.Handoff as Schema, schemas);
  if (!isApiObject(data) || data.handoffId !== id) return null;
  const handoff = data as Handoff;
  return handoff.customerLines.every((line) => line.photos.every(signedPhoto)) ? handoff : null;
}

async function read<T>(
  href: string,
  id: string,
  shopId: string,
  signal: AbortSignal,
  verify: (data: unknown, id: string) => T | null,
): Promise<ApiResult<T>> {
  if (!uuid(id)) return missing;
  if (!uuid(shopId)) return INVALID_API_RESPONSE;
  const result = await request<unknown>(href, { cache: "no-store", expectedShopId: shopId, signal });
  if (!result.ok) return result;
  const data = verify(result.data, id);
  return data === null ? INVALID_API_RESPONSE : { ...result, data };
}

export const fetchIssueReport = (id: string, shop: string, signal: AbortSignal) =>
  read(issueReportHref(id), id, shop, signal, verifiedReport);
export const fetchHandoff = (id: string, shop: string, signal: AbortSignal) =>
  read(handoffHref(id), id, shop, signal, verifiedHandoff);

export async function decideIssueReport(
  id: string,
  shopId: string,
  orderId: string,
  input: CompensationInput,
  key: string,
): Promise<ApiResult<OwnerIssueReport>> {
  const result = await request<unknown>(`${issueReportHref(id)}/compensation`, {
    method: "POST",
    body: input,
    key,
    expectedShopId: shopId,
    cache: "no-store",
  });
  if (!result.ok) {
    if (result.problem?.code === "confirmation_required") {
      const items = result.problem.confirm;
      const allowed =
        input.compensation === "remake"
          ? ["closed_day", "overbooking", "past_cutoff"]
          : input.compensation === "none" && input.problemKind !== "other"
            ? ["no_compensation_standard"]
            : [];
      if (
        !items.length ||
        items.some(({ kind }) => !allowed.includes(kind) || (input.confirm as string[] | undefined)?.includes(kind))
      )
        return INVALID_API_RESPONSE;
    }
    return result;
  }
  if (!isApiObject(result.data) || !["done", "unchanged"].includes(String(result.data.outcome)))
    return INVALID_API_RESPONSE;
  const data = verifiedReport(result.data.issueReport, id);
  if (
    !data ||
    data.order.orderId !== orderId ||
    data.firstReport ||
    data.status === "reported" ||
    data.compensation !== input.compensation ||
    data.problemKind !== input.problemKind ||
    (input.compensation === "remake" && !data.remakeOrder) ||
    (["partial_refund", "full_refund"].includes(input.compensation) && !data.refund)
  )
    return INVALID_API_RESPONSE;
  return { ...result, data };
}

export async function reportHandoffIssue(
  id: string,
  shopId: string,
  orderId: string,
  input: IssueFromHandoffInput,
  key: string,
) {
  const result = await request<unknown>(`${handoffHref(id)}/issue-report`, {
    method: "POST",
    body: input,
    key,
    expectedShopId: shopId,
    cache: "no-store",
  });
  if (!result.ok) return result;
  const outcome = result.status === 201 ? "done" : result.status === 200 ? "unchanged" : null;
  if (!outcome || !isApiObject(result.data) || result.data.outcome !== outcome || !isApiObject(result.data.issueReport))
    return INVALID_API_RESPONSE;
  const handoff = verifiedHandoff(result.data.handoff, id);
  if (
    !handoff?.issueReport ||
    handoff.order?.orderId !== orderId ||
    result.data.issueReport.issueReportId !== handoff.issueReport.issueReportId
  )
    return INVALID_API_RESPONSE;
  return { ...result, data: { handoff, outcome } };
}

export async function answerHandoff(id: string, shopId: string, input: HandoffAnswerInput, key: string) {
  const result = await request<unknown>(`${handoffHref(id)}/answer`, {
    method: "POST",
    body: input,
    key,
    expectedShopId: shopId,
    cache: "no-store",
  });
  if (!result.ok) return result;
  if (!isApiObject(result.data) || !["done", "unchanged"].includes(String(result.data.outcome)))
    return INVALID_API_RESPONSE;
  const { delivery } = result.data;
  const handoff = verifiedHandoff(result.data.handoff, id);
  if (handoff?.status !== "answered" || (delivery !== "sent" && delivery !== "deferred")) return INVALID_API_RESPONSE;
  return { ...result, data: { handoff, delivery } };
}
