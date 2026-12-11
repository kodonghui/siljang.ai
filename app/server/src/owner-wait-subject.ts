/** 마감은 가게 날짜로 계산하고 답하는 시간과 관계없이 적용한다. */
const CUSTOM_WAIT_CUTOFF_SQL =
  "((wait_order.pickup_day-wait_calendar.order_cutoff_days+wait_calendar.order_cutoff_time) AT TIME ZONE wait_shop.time_zone)";
const CUSTOM_WAIT_END_SQL = `CASE WHEN wait_order.requested_at>=${CUSTOM_WAIT_CUTOFF_SQL} THEN wait_order.pickup_at ELSE ${CUSTOM_WAIT_CUTOFF_SQL} END`;
export const CHANGE_WAIT_END_SQL = "wait_base.pickup_at-make_interval(hours=>wait_rules.change_deadline_hours)";
export const OWNER_WAIT_CLOSURE_SOURCES = {
  handoff: "handoff_open",
  custom_order: "custom_order_wait_end",
  change_request: "change_wait_end",
  payment_claim: "payment_claim_cap",
} as const;
export type OwnerWaitClosureKind = keyof typeof OWNER_WAIT_CLOSURE_SOURCES;

/** TASK-075: 실제 응답 API가 연결된 대상만 닫는다.
 * 맞춤 주문(API-046/TASK-092)은 응답·경합·할 일 연결을 확인할 때까지 지연 안내만 유지한다.
 * 변경 마감 닫힘은 API-063과 공통 함수를 사용한다.
 * 맞춤 주문 닫힘을 활성화하기 전 0065의 무조건 finished_at 기록을
 * A22의 모든 관련 업무 종료 판정으로 교체해야 한다. 0073은 빈 값만 복구한다.
 * 일반 결제 확인 요청 상한은 TASK-098의 공용 기한 처리로 닫는다(차액 제외).
 */
export const OWNER_WAIT_CLOSURE_KINDS: readonly OwnerWaitClosureKind[] = ["handoff", "payment_claim", "change_request"];

function ownerWaitBeforeClosureSql(at: string): string {
  const enabled =
    [...new Set([...OWNER_WAIT_CLOSURE_KINDS, "change_request"])]
      .map((kind) => `wait_task.kind='${kind}'`)
      .join(" OR ") || "false";
  return `(NOT (${enabled}) OR coalesce((${OWNER_WAIT_END_SQL})>${at},true))`;
}
export const HANDOFF_WAIT_MS = 7 * 24 * 60 * 60 * 1000;

/** 다른 사용자 주문을 언급한 에스컬레이션의 안내도 질문한 손님의 상담으로 전달한다. */
export const OWNER_WAIT_SUBJECT_SQL = `
  FROM owner_tasks wait_task
  JOIN shops wait_shop ON wait_shop.id=wait_task.shop_id
  LEFT JOIN handoffs wait_handoff ON wait_handoff.shop_id=wait_task.shop_id AND wait_handoff.id=wait_task.handoff_id AND wait_task.kind='handoff'
  LEFT JOIN change_requests wait_change ON wait_change.shop_id=wait_task.shop_id AND wait_change.id=wait_task.change_request_id AND wait_task.kind='change_request'
  LEFT JOIN issue_reports wait_issue ON wait_issue.shop_id=wait_task.shop_id AND wait_issue.id=wait_task.issue_report_id AND wait_task.kind='issue_report'
  LEFT JOIN issue_details wait_issue_detail ON wait_issue_detail.shop_id=wait_task.shop_id AND wait_issue_detail.id=wait_issue.issue_details_id
  LEFT JOIN payment_requests wait_payment ON wait_payment.shop_id=wait_task.shop_id AND wait_payment.id=wait_task.payment_request_id AND wait_task.kind IN ('payment_claim','payment_mismatch')
  LEFT JOIN orders wait_order ON wait_order.shop_id=wait_task.shop_id AND wait_order.id=CASE wait_task.kind
    WHEN 'change_request' THEN wait_change.order_id WHEN 'issue_report' THEN wait_issue.order_id
    WHEN 'payment_claim' THEN wait_payment.order_id WHEN 'payment_mismatch' THEN wait_payment.order_id
    WHEN 'handoff' THEN NULL ELSE wait_task.order_id END
  LEFT JOIN business_calendars wait_calendar ON wait_calendar.shop_id=wait_task.shop_id
  LEFT JOIN orders wait_root ON wait_root.shop_id=wait_task.shop_id AND wait_root.id=coalesce(wait_order.remake_of_order_id,wait_order.id)
  LEFT JOIN order_details wait_base ON wait_base.shop_id=wait_order.shop_id AND wait_base.order_id=wait_order.id AND wait_base.version=wait_change.base_version
  LEFT JOIN operating_rules wait_rules ON wait_rules.shop_id=wait_task.shop_id AND wait_rules.id=wait_root.operating_rules_id
  JOIN consultations wait_consultation ON wait_consultation.shop_id=wait_task.shop_id AND wait_consultation.id=coalesce(wait_handoff.consultation_id,wait_issue_detail.consultation_id,wait_order.consultation_id)
  WHERE wait_task.shop_id=$1 AND wait_consultation.status<>'deleted' AND wait_order.personal_data_purged_at IS NULL`;

export const OWNER_WAIT_ACTIVE_SQL = `wait_task.closed_at IS NULL AND CASE wait_task.kind
  WHEN 'handoff' THEN wait_handoff.status='open'
  WHEN 'custom_order' THEN wait_order.kind='custom' AND wait_order.status='requested'
  WHEN 'change_request' THEN wait_change.status='requested' AND wait_order.status='confirmed'
  WHEN 'issue_report' THEN wait_issue.status='reported' AND wait_issue.reported_by='orderer'
  WHEN 'payment_claim' THEN wait_payment.status='claimed' AND (CASE WHEN wait_payment.kind='difference' THEN wait_order.status='confirmed' ELSE wait_order.status IN ('awaiting_payment','payment_overdue') END)
  WHEN 'payment_mismatch' THEN wait_payment.status='mismatch'
  WHEN 'refund_decision' THEN wait_order.id IS NOT NULL
  ELSE false END`;

export const OWNER_WAIT_END_SQL = `CASE wait_task.kind
  WHEN 'handoff' THEN wait_handoff.created_at+interval '168 hours'
  WHEN 'custom_order' THEN ${CUSTOM_WAIT_END_SQL}
  WHEN 'change_request' THEN ${CHANGE_WAIT_END_SQL}
  WHEN 'payment_claim' THEN CASE WHEN wait_payment.kind<>'difference' THEN wait_payment.due_cap_at END END`;

/** 끝난 업무나 삭제된 상담을 지연 처리 묶음에 넣지 않는다. */
export function ownerWaitCanRunSql(at: "$1" | "$3"): string {
  return `EXISTS (SELECT 1 ${OWNER_WAIT_SUBJECT_SQL.replace("$1", "t.shop_id")}
    AND wait_task.id=t.id AND (((${OWNER_WAIT_ACTIVE_SQL}) AND ${ownerWaitBeforeClosureSql(at)}) OR
      (wait_handoff.status='answered' AND wait_handoff.answered_at<=${at})))`.replace(/\s+/g, " ");
}

export const OWNER_WAIT_DELAY_TEMPLATE = "delay_notice:wait:v1";

/** 발송 전에 처리되거나 기한이 지난 미전달 안내만 제외한다. 이전 형식과 이미 전한 안내는 보존한다. */
export function ownerWaitDelayMeaningSql(at: string): string {
  return `(n.kind<>'delay_notice' OR n.template_key<>'${OWNER_WAIT_DELAY_TEMPLATE}' OR n.sent_at IS NOT NULL
    OR EXISTS(SELECT 1 ${OWNER_WAIT_SUBJECT_SQL}
      AND wait_task.id=substring(n.event_key FROM '^notice:([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):delay_notice$')::uuid AND wait_task.wait_status='late'
      AND wait_consultation.id=n.consultation_id AND wait_consultation.customer_id=n.customer_id
      AND (${OWNER_WAIT_ACTIVE_SQL})
      AND ${ownerWaitBeforeClosureSql(at)}))`;
}
