/**
 * 서버 안의 일 등록부(TASK-023). 06 README 10절(api/openapi.yaml의 components.x-corthex.jobs)의 13개가 모두 여기 있다.
 * test/jobs.test.ts가 06과 견주어 하나라도 빠지거나 06에 새 일이 생기면 실패하고, 맡는 작업이 WBS에 그 SPEC으로 있는지,
 * TASK-023 뒤에 오는지도 본다.
 *
 * - runs: 도는 꼴. minute(1분마다 찾음), shop_time(가게가 정한 시각의 일. 그 시각을 time.ts로 UTC로 바꿔 행의 때에 두면
 *   1분마다 찾힘), day(하루 한 번 03:00 Asia/Seoul = UTC 18:00, 그날 시작 표시는 ops_events의 purge_run),
 *   request(요청 안에서 응답과 같은 트랜잭션으로 하는 일. 실행기가 돌리지 않음).
 * - sources: 찾을 곳(due-sources.ts). 빈 것은 맡는 작업이 05의 인덱스를 보고 정한다(note에 적음).
 * - 처리(handler)는 맡는 작업이 JOB_HANDLERS에 더한다. 이번에는 바탕만 두어 처리가 붙은 일이 없다.
 */
import { consultationIdleHandler } from "./consultation-idle";
import { dayBeforeNoticeHandler } from "./day-before-notice";
import type { DueSourceName } from "./due-sources";
import type { JobHandler, RunnableJob } from "./job-runner";
import { createOwnerWaitHandler } from "./owner-wait-job";
import {
  HANDOFF_WAIT_MS,
  OWNER_WAIT_CLOSURE_KINDS,
  OWNER_WAIT_CLOSURE_SOURCES,
  type OwnerWaitClosureKind,
} from "./owner-wait-subject";
import { differenceDueHandler, paymentOverdueHandler } from "./payment-overdue";
import { runPurge } from "./purge-runner";
import { REFUND_SEND_WAIT_MS, refundSendRealertHandler } from "./refund-send-realert";

export type JobCadence =
  | { readonly every: "minute" }
  | { readonly every: "shop_time" }
  | { readonly every: "day"; readonly at: string; readonly timeZone: string; readonly marker: "purge_run" }
  | { readonly every: "request" };

export interface JobEntry {
  /** 06 10절의 SPEC. */
  readonly spec: string;
  /** 로그와 가게 범위의 출처에 쓰는 이름(소문자·숫자·_). */
  readonly name: string;
  /** 처리를 맡는 작업(WBS). */
  readonly task: string;
  readonly runs: JobCadence;
  readonly sources: readonly DueSourceName[];
  /** 무엇을 기다리는지, 아직 정하지 않은 것은 맡는 작업이 무엇을 정하는지. */
  readonly note: string;
}

const MINUTE = { every: "minute" } as const;
const SHOP_TIME = { every: "shop_time" } as const;

const OWNER_WAIT_SOURCES = [
  "owner_task_wait",
  "handoff_open",
  "custom_order_wait_end",
  "change_wait_end",
  "payment_claim_cap",
] as const;

export const JOBS: readonly JobEntry[] = [
  {
    spec: "SPEC-024",
    name: "owner_wait",
    task: "TASK-075",
    runs: MINUTE,
    sources: OWNER_WAIT_SOURCES,
    note: "지연 안내·다시 알림과 에스컬레이션, 맞춤 주문, 변경 요청, 일반 결제 확인 요청의 마감 처리",
  },
  {
    spec: "SPEC-025",
    name: "consultation_idle",
    task: "TASK-076",
    runs: MINUTE,
    sources: ["consultation_open", "consultation_ordered", "consultation_waiting"],
    note: "현재 가게의 끊김 시간과 마지막 수신 시각으로 열린/주문/답 기다림 상담을 찾음. 잠금 안에서 열린 에스컬레이션 건·다룬 주문의 끝남을 다시 확인하며 문의 끊김은 초안 보존·안내 없음",
  },
  {
    spec: "SPEC-037",
    name: "payment_due",
    task: "TASK-098",
    runs: MINUTE,
    sources: ["payment_due", "payment_overdue_pickup"],
    note: "결제 기한이 지난 첫 결제·다시 낸 결제 안내. 확인 요청의 상한은 owner_wait에서 처리함. 픽업 일시까지 고르지 않은 주문은 자동 취소",
  },
  {
    spec: "SPEC-044",
    name: "difference_due",
    task: "TASK-119",
    runs: MINUTE,
    sources: ["difference_due", "difference_claim_cap"],
    note: "기한이 지난 차액 결제 안내, 결제 기한 상한(변경 마감)이 지난 차액 결제의 확인 요청",
  },
  {
    spec: "SPEC-052",
    name: "day_before_notice",
    task: "TASK-134",
    runs: SHOP_TIME,
    sources: ["order_day_before"],
    note: "픽업 전날 현재 가게의 안내 시각이 지난 확정 주문을 선점해 한 번 생성. 무료 MVP는 실제 발신 없이 deferred로 저장하고 다음 대화에서 현재 주문/가게 정보와 다시 대조해 전달",
  },
  {
    spec: "SPEC-061",
    name: "review_request",
    task: "TASK-144",
    runs: SHOP_TIME,
    sources: [],
    note: "후기 부탁 행을 인도 다음 날 가게가 정한 시각으로 만들면 notification_send가 보냄. 보내기 직전 문제 신고·재제작 주문 다시 보기는 TASK-144가 보내는 처리에 더함",
  },
  {
    spec: "SPEC-064",
    name: "ledger_write",
    task: "TASK-157",
    runs: MINUTE,
    sources: ["ledger_write", "ledger_audit"],
    note: "장부 쓰기와 다시 적기(retry.ts의 nextLedgerAttemptAt). 구글 시트 호출은 leased 처리, 24시간 실패 알림은 TASK-157",
  },
  {
    spec: "SPEC-064",
    name: "ledger_rollback",
    task: "TASK-157",
    runs: MINUTE,
    sources: ["ledger_rollback"],
    note: "개인정보 삭제와 겹친 장부 전송을 같은 시트에서 되돌리고 실패 시 다시 시도",
  },
  {
    spec: "SPEC-065",
    name: "purge",
    task: "TASK-158",
    runs: { every: "day", at: "03:00", timeZone: "Asia/Seoul", marker: "purge_run" },
    sources: [],
    note: "지난 기록 지우기 여덟 차례. 지울 곳(consultations_dropped_idx·consultations_ended_idx·kept_records_issue_due_idx 등)과 지운 수·남은 수 기록은 TASK-158",
  },
  {
    spec: "SPEC-066",
    name: "customer_notice",
    task: "TASK-104",
    runs: MINUTE,
    sources: ["notification_send", "notification_check"],
    note: "손님 안내 보내기(G4 다시 보내기)와 발송 결과 조회(1·5·30분). 카카오 Event API 호출은 leased 처리",
  },
  {
    spec: "SPEC-067",
    name: "owner_alert",
    task: "TASK-072",
    runs: MINUTE,
    sources: ["owner_alert_send", "owner_alert_check"],
    note: "사장님 알림 보내기(1분 안 같은 종류 묶음, G4)와 발송 결과 조회(1·5·30분). 카카오 Event API 호출은 leased 처리",
  },
  {
    spec: "SPEC-008",
    name: "channel_check",
    task: "TASK-043",
    runs: MINUTE,
    sources: [],
    note: "연결 확인 10분과 '연결 확인 중' 선점(kakao_channels.claim_expires_at). 05에 그 때의 인덱스가 없어 TASK-043이 정함",
  },
  {
    spec: "SPEC-074",
    name: "access_log",
    task: "TASK-024",
    runs: { every: "request" },
    sources: [],
    note: "접속기록은 서버 안의 일이 아니라 사장님·운영자 API의 요청 안에서 남김: routes.ts의 accessRoute로 선언한 경로가 응답과 같은 트랜잭션에서 access-log.ts로 한 행(SPEC-074, TASK-024). 06 10절이 서버 안의 일로 세어 완결 시험이 13개를 다 보도록 등록부에 두되 실행기는 돌리지 않음. 2년 지난 행 지우기는 SPEC-065(TASK-158)",
  },
  {
    spec: "SPEC-047",
    name: "refund_send_realert",
    task: "TASK-123",
    runs: MINUTE,
    sources: ["refund_send_wait"],
    note: "환불 결정 뒤 24시간 동안 보냄이 없으면 열린 환불 보내기 할 일에 다시 알림을 한 번 남김",
  },
];

export type JobName = string;

/** 처리. 맡는 작업이 이름으로 더한다(cutoff는 지난 시간으로 세는 곳의 기준 시각). */
export interface JobHandlerEntry {
  readonly handler: JobHandler;
  readonly sources?: readonly DueSourceName[];
  readonly cutoff?: (source: DueSourceName, now: Date) => Date;
}

export function ownerWaitJobHandler(
  closureKinds: readonly OwnerWaitClosureKind[] = OWNER_WAIT_CLOSURE_KINDS,
): JobHandlerEntry {
  return {
    handler: createOwnerWaitHandler(closureKinds),
    sources: ["owner_task_wait", ...closureKinds.map((kind) => OWNER_WAIT_CLOSURE_SOURCES[kind])],
    cutoff: (source: DueSourceName, now: Date) =>
      source === "handoff_open" ? new Date(now.getTime() - HANDOFF_WAIT_MS) : now,
  };
}

/** TASK-158: 하루 한 번 지우기는 전역 키와 임시 파일을 포함한 여덟 차례로 처리한다. */
export const JOB_HANDLERS: Readonly<Record<JobName, JobHandlerEntry>> = {
  consultation_idle: { handler: consultationIdleHandler },
  day_before_notice: { handler: dayBeforeNoticeHandler },
  difference_due: { handler: differenceDueHandler },
  owner_wait: ownerWaitJobHandler(),
  payment_due: { handler: paymentOverdueHandler },
  purge: { handler: { mode: "sweep", run: (db, ctx) => runPurge(db, ctx) } },
  refund_send_realert: {
    handler: refundSendRealertHandler,
    cutoff: (_source, now) => new Date(+now - REFUND_SEND_WAIT_MS),
  },
};

/** 등록부와 처리로 실행기에 넘길 일을 만든다. 처리가 없거나 요청 안에서 하는 일은 빠진다. */
export function runnableJobs(
  entries: readonly JobEntry[] = JOBS,
  handlers: Readonly<Record<JobName, JobHandlerEntry>> = JOB_HANDLERS,
): RunnableJob[] {
  const out: RunnableJob[] = [];
  for (const e of entries) {
    const h = Object.hasOwn(handlers, e.name) ? handlers[e.name] : undefined;
    if (h === undefined || e.runs.every === "request") continue;
    const common = {
      name: e.name,
      sources: h.sources ?? e.sources,
      handler: h.handler,
      ...(h.cutoff !== undefined ? { cutoff: h.cutoff } : {}),
    };
    if (e.runs.every === "day") {
      out.push({ ...common, every: "day", at: e.runs.at, timeZone: e.runs.timeZone, marker: e.runs.marker });
    } else {
      out.push({ ...common, every: "minute" });
    }
  }
  return out;
}
