/** API-041: 가게 범위 안의 인계 질문과 관련 주문을 사장님께 보여준다. */

import { eventKeys } from "./event-keys";
import { handoffRevisionFromQuestions } from "./handoff-revision";
import { maskedValuePlaceholderPattern, openStoredMaskedValue, type StoredMaskedValue } from "./masked-values";
import { ApiError } from "./problem";
import type { AccessRead, AccessRequest } from "./routes";
import { isUuid, type ShopDb } from "./shop-scope";
import { toShopIso } from "./time";

interface HandoffRow {
  id: string;
  consultation_id: string;
  source_message_id: string;
  customer_id: string;
  channel_friend: boolean;
  reason: string;
  status: string;
  requested_day: string | null;
  order_id: string | null;
  order_no: string | null;
  answer_text: string | null;
  day_decision: string | null;
  day_accept_expires_at: Date | null;
  day_used_order_id: string | null;
  day_order_no: string | null;
  limit_decision: string | null;
  limit_accept_expires_at: Date | null;
  limit_used_order_id: string | null;
  limit_order_no: string | null;
  answered_at: Date | null;
  closed_at: Date | null;
  created_at: Date;
  revision: string;
  time_zone: string;
  wait_due_at: Date | null;
  wait_status: string | null;
}
interface Line {
  id: string;
  at: Date;
  body_masked: string | null;
  reason: string;
  order_id: string | null;
  order_no: string | null;
}
interface JoinedHandoff extends HandoffRow {
  source_at: Date;
  source_body: string | null;
  question_id: string | null;
  question_version: string | null;
  question_message_id: string | null;
  question_at: Date | null;
  question_body: string | null;
  question_reason: string | null;
  question_order_id: string | null;
  question_order_no: string | null;
}
const ref = (id: string | null, no: string | null) =>
  id !== null && no !== null ? { orderId: id, orderNo: no } : null;
export function ownerHandoffScope(r: Pick<AccessRequest, "scope" | "req">): string {
  if (r.scope.via.kind !== "owner") throw new ApiError("not_found");
  const expected = r.req.header("X-Expected-Shop-Id");
  if (expected !== undefined && (!isUuid(expected) || expected.toLowerCase() !== r.scope.shopId))
    throw new ApiError("unauthenticated");
  return r.scope.via.ownerId;
}

export async function getOwnerHandoff(r: AccessRequest): Promise<Response> {
  const owner = ownerHandoffScope(r);
  const id = r.pathId("handoffId");
  return r.read(ownerHandoffDetails(r, id, owner));
}

export function ownerHandoffDetails(
  r: Pick<AccessRequest, "scope" | "req" | "services">,
  id: string,
  owner: string,
  masked = false,
): (db: ShopDb) => Promise<AccessRead> {
  return async (db) => {
    // 인계 행·원본 메시지·질문 및 각 버전을 한 쿼리에서 읽어 동일 스냅샷을 보장한다.
    const rows = (
      await db.run<JoinedHandoff>(
        `SELECT h.*,h.requested_day::text,h.xmin::text AS revision,c.customer_id,u.channel_friend,s.time_zone,
         o.order_no,d.order_no AS day_order_no,l.order_no AS limit_order_no,t.wait_due_at,t.wait_status,
         m.created_at AS source_at,m.body_masked AS source_body,
         q.id AS question_id,q.xmin::text AS question_version,qm.id AS question_message_id,
         qm.created_at AS question_at,qm.body_masked AS question_body,q.reason AS question_reason,
         q.order_id AS question_order_id,qo.order_no AS question_order_no
         FROM handoffs h JOIN consultations c ON c.shop_id=$1 AND c.id=h.consultation_id
         JOIN customers u ON u.shop_id=$1 AND u.id=c.customer_id JOIN shops s ON s.id=$1 AND s.owner_id=$3
         JOIN messages m ON m.shop_id=$1 AND m.id=h.source_message_id AND m.consultation_id=h.consultation_id
         LEFT JOIN orders o ON o.shop_id=$1 AND o.id=h.order_id
         LEFT JOIN orders d ON d.shop_id=$1 AND d.id=h.day_used_order_id
         LEFT JOIN orders l ON l.shop_id=$1 AND l.id=h.limit_used_order_id
         LEFT JOIN owner_tasks t ON t.shop_id=$1 AND t.handoff_id=h.id AND t.kind='handoff' AND t.event_key=$4
         LEFT JOIN handoff_questions q ON q.shop_id=$1 AND q.handoff_id=h.id
         LEFT JOIN messages qm ON qm.shop_id=$1 AND qm.id=q.message_id AND qm.consultation_id=h.consultation_id
         LEFT JOIN orders qo ON qo.shop_id=$1 AND qo.id=q.order_id
         WHERE h.shop_id=$1 AND h.id=$2 ORDER BY q.id`,
        [id, owner, eventKeys.task("handoff", id)],
      )
    ).rows;
    const h = rows[0];
    if (h === undefined) throw new ApiError("not_found");
    const questions = rows.flatMap((row) =>
      row.question_id !== null && row.question_version !== null
        ? [{ id: row.question_id, version: row.question_version }]
        : [],
    );
    const extra: Line[] = rows.flatMap((row) =>
      row.question_message_id !== null && row.question_at !== null && row.question_reason !== null
        ? [
            {
              id: row.question_message_id,
              at: row.question_at,
              body_masked: row.question_body,
              reason: row.question_reason,
              order_id: row.question_order_id,
              order_no: row.question_order_no,
            },
          ]
        : [],
    );
    extra.sort((a, b) => a.at.getTime() - b.at.getTime() || a.id.localeCompare(b.id));
    const lines: Line[] = [
      {
        id: h.source_message_id,
        at: h.source_at,
        body_masked: h.source_body,
        reason: h.reason,
        order_id: h.order_id,
        order_no: h.order_no,
      },
      ...extra.slice(-49),
    ];
    const tokens = [...new Set(lines.flatMap((x) => x.body_masked?.match(maskedValuePlaceholderPattern()) ?? []))];
    const values =
      !masked && tokens.length
        ? (
            await db.run<StoredMaskedValue & { placeholder: string }>(
              "SELECT placeholder,kind,original_enc,last4 FROM masked_values WHERE shop_id=$1 AND consultation_id=$2 AND placeholder=ANY($3::text[])",
              [h.consultation_id, tokens],
            )
          ).rows
        : [];
    const replacements = new Map<string, string>();
    for (const row of values) {
      const value = await openStoredMaskedValue(row, r.scope.shopId, () => r.services.fieldCrypto());
      replacements.set(
        row.placeholder,
        value.original ??
          (value.kind === "card" && value.last4 !== null
            ? `${row.placeholder} (끝 4자리 ${value.last4})`
            : row.placeholder),
      );
    }
    const photos = (
      await db.run<{ message_id: string; storage_key: string }>(
        `SELECT p.message_id,p.storage_key FROM reference_photos p JOIN order_drafts d ON d.shop_id=$1 AND d.id=p.draft_id WHERE p.shop_id=$1 AND p.message_id=ANY($2::uuid[]) AND d.consultation_id=$3 ORDER BY p.message_id,p.position,p.id`,
        [lines.map((x) => x.id), h.consultation_id],
      )
    ).rows;
    const issuePhotos = (
      await db.run<{ message_id: string; storage_key: string }>(
        `SELECT ip.message_id,ip.storage_key FROM issue_photos ip JOIN issue_details detail ON detail.shop_id=$1 AND detail.id=ip.issue_details_id WHERE ip.shop_id=$1 AND ip.message_id=ANY($2::uuid[]) AND detail.consultation_id=$3 ORDER BY ip.message_id,ip.position,ip.id`,
        [lines.map((x) => x.id), h.consultation_id],
      )
    ).rows;
    const photoUrls = new Map<string, { url: string }[]>();
    for (const photo of masked ? [] : [...photos, ...issuePhotos]) {
      const list = photoUrls.get(photo.message_id) ?? [];
      if (list.length < 10)
        list.push({
          url: await r.services.fileUrls().sign(photo.storage_key, new URL(r.req.url).origin, r.services.now()),
        });
      photoUrls.set(photo.message_id, list);
    }
    const awaiting =
      h.reason === "order_limit"
        ? (
            await db.run<{ id: string; order_no: string }>(
              `SELECT o.id,o.order_no FROM orders o LEFT JOIN LATERAL (SELECT min(pr.due_at) AS due FROM payment_requests pr WHERE pr.shop_id=$1 AND pr.order_id=o.id AND pr.status IN ('open','claimed','mismatch')) due ON true WHERE o.shop_id=$1 AND o.customer_id=$2 AND o.status='awaiting_payment' ORDER BY due.due NULLS LAST,o.id LIMIT 20`,
              [h.customer_id],
            )
          ).rows.map((x) => ref(x.id, x.order_no))
        : [];
    const issue = (
      await db.run<{ id: string; status: string; late: boolean; reported_at: Date }>(
        "SELECT id,status,late,reported_at FROM issue_reports WHERE shop_id=$1 AND handoff_id=$2",
        [id],
      )
    ).rows[0];
    const orderIds = [
      ...new Set(
        [h.order_id, h.day_used_order_id, h.limit_used_order_id, ...lines.map((x) => x.order_id)].filter(
          (x): x is string => x !== null,
        ),
      ),
    ];
    const relatedCustomers = orderIds.length
      ? (
          await db.run<{ customer_id: string }>(
            "SELECT customer_id FROM orders WHERE shop_id=$1 AND id=ANY($2::uuid[])",
            [orderIds],
          )
        ).rows.map((x) => x.customer_id)
      : [];
    const iso = (date: Date | null) => (date === null ? null : toShopIso(date, h.time_zone));
    return {
      body: {
        handoffId: h.id,
        consultationId: h.consultation_id,
        reason: h.reason,
        status: h.status,
        ...(masked
          ? {}
          : {
              waitDueAt: iso(h.wait_due_at),
              waitStatus: h.wait_status,
              omittedQuestionCount: Math.max(0, extra.length - 49),
            }),
        requestedDay: h.requested_day,
        order: ref(h.order_id, h.order_no),
        customerLines: lines.map((x) => ({
          at: iso(x.at),
          text:
            x.body_masked === null
              ? null
              : Array.from(
                  x.body_masked.replace(maskedValuePlaceholderPattern(), (key) => replacements.get(key) ?? key),
                )
                  .slice(0, 100000)
                  .join(""),
          photos: photoUrls.get(x.id) ?? [],
          reason: x.reason,
          order: ref(x.order_id, x.order_no),
        })),
        customerChannelFriend: h.channel_friend,
        answerText: h.answer_text,
        dayDecision: h.day_decision,
        dayAcceptExpiresAt: iso(h.day_accept_expires_at),
        dayUsedOrder: ref(h.day_used_order_id, h.day_order_no),
        limitDecision: h.limit_decision,
        limitAcceptExpiresAt: iso(h.limit_accept_expires_at),
        limitUsedOrder: ref(h.limit_used_order_id, h.limit_order_no),
        awaitingPaymentOrders: awaiting,
        issueReport: issue
          ? { issueReportId: issue.id, status: issue.status, late: issue.late, reportedAt: iso(issue.reported_at) }
          : null,
        answeredAt: iso(h.answered_at),
        closedAt: iso(h.closed_at),
        createdAt: iso(h.created_at),
        revision: await handoffRevisionFromQuestions(h.revision, questions),
      },
      subjects: [h.customer_id, ...relatedCustomers],
    };
  };
}
