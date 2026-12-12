import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";
import type { ApiFailure } from "./api";
import { type CompletionPhotoChoice, CompletionPhotoSlot } from "./CompletionPhotoSlot";
import { orderHref } from "./owner-orders-api";
import {
  moveWorkDay,
  PICKUP_PATH,
  PRODUCTION_PATH,
  parseWorkDay,
  shopDate,
  type WorkListPath,
  workDayHref,
} from "./owner-work-day";
import {
  fetchWorkDay,
  fetchWorkTimeZone,
  type Mark,
  sendWorkChoice,
  type WorkChoice,
  type WorkInput,
  type WorkOrder,
  type WorkResult,
} from "./owner-work-day-api";
import { classify, ERROR_CODES, type Failure } from "./problems";
import type { ShopLicenseProps } from "./ShopLicense";
import {
  Banner,
  Button,
  ConfirmDialog,
  ConfirmRequired,
  clockText,
  EmptyState,
  LoadFailure,
  OwnerLayout,
  Skeleton,
} from "./ui";
import { useCommand } from "./useCommand";
import "./owner-work-day.css";

interface Props extends ShopLicenseProps {
  shopId: string;
}

interface ClockSample {
  readonly at: number;
  readonly sampledAt: number;
}

const sampleClock = (clockOffsetMs?: number): ClockSample => ({
  at: Date.now() + (clockOffsetMs ?? 0),
  sampledAt: performance.now(),
});
const clockNow = (clock: ClockSample) => clock.at + performance.now() - clock.sampledAt;
const markNames = {
  custom_material_ordered: "맞춤 재료 주문",
  production_started: "제작 시작",
  completed: "완성",
} as const;
const markTimes = {
  custom_material_ordered: "customMaterialOrderedAt",
  production_started: "productionStartedAt",
  completed: "completedAt",
} as const;
const marks = Object.keys(markNames) as Mark[];
const pickupChoice: WorkChoice = { action: "handover", kind: "pickup" };
const courierChoice: WorkChoice = { action: "handover", kind: "courier" };
const MISSED_ORDERS = "/owner/orders?status=no_pickup";

function actionText(choice: WorkChoice) {
  if ("mark" in choice)
    return choice.action === "undo" ? `${markNames[choice.mark]} 실행 취소` : markNames[choice.mark];
  if ("kind" in choice) return choice.kind === "courier" ? "퀵으로 보냄" : "픽업 완료";
  return choice.action === "discard" ? "폐기" : "미수령";
}

function undoDeadline(row: WorkOrder, mark: Mark): number {
  const at = row.production[markTimes[mark]];
  if (!at || !row.production.undoableUntil || (mark === "completed" && row.production.completionPhotos.length))
    return 0;
  return Math.min(Date.parse(at) + 5 * 60_000, Date.parse(row.production.undoableUntil));
}

function canAct(row: WorkOrder, choice: WorkChoice, now: number): boolean {
  if ("mark" in choice) {
    if (row.status !== "confirmed" || row.production.handedOverAt || row.production.noPickupAt) return false;
    if (choice.action === "undo") return undoDeadline(row, choice.mark) > now;
    return (
      !row.production[markTimes[choice.mark]] &&
      (choice.mark !== "custom_material_ordered" || row.production.needsCustomMaterial)
    );
  }
  if (row.production.discardedAt) return false;
  if (choice.action === "handover") return row.status === "confirmed" || row.status === "no_pickup";
  if (choice.action === "discard") return row.status === "no_pickup";
  return row.status === "confirmed" && Date.parse(row.pickupAt) < now;
}

function resultText(choice: WorkChoice, data: WorkResult) {
  if (choice.action === "undo") return data.outcome === "unchanged" ? "이미 되돌린 표시예요" : "실행 취소했어요";
  if ("production" in data) {
    if (data.outcome === "unchanged") return "이미 남긴 표시예요";
    if (data.completionPhotoNotice === "sent") return "완성을 남기고 사진을 손님에게 보냈어요";
    if (data.completionPhotoNotice === "deferred") return "완성을 남겼어요. 다음 대화 때 사진을 보낼 예정이에요";
    if (data.completionPhotoNotice === "not_sent") return "완성을 남겼어요. 사진을 보내지 않았어요";
    return `${actionText(choice)}을 남겼어요`;
  }
  if (choice.action === "handover") return data.outcome === "done" ? "인도를 남겼어요" : "이미 인도한 주문이에요";
  if (choice.action === "discard") return data.outcome === "done" ? "폐기를 남겼어요" : "이미 폐기를 남긴 주문이에요";
  return data.outcome === "done" ? "미수령을 남겼어요" : "이미 미수령으로 남긴 주문이에요";
}

export function OwnerProductionScreen(props: Props) {
  return <OwnerWorkScreen {...props} path={PRODUCTION_PATH} />;
}

export function OwnerPickupsScreen(props: Props) {
  return <OwnerWorkScreen {...props} path={PICKUP_PATH} />;
}

function OwnerWorkScreen(props: Props & { path: WorkListPath }) {
  const { search } = useLocation();
  const selected = parseWorkDay(search);
  const production = props.path === PRODUCTION_PATH;
  const title = production ? "제작 목록" : "픽업 목록";
  const blocked = Boolean(props.sessionChecking || props.sessionFailed || props.logoutPending);
  const [refresh, setRefresh] = useState(0);
  const [zone, setZone] = useState<{ name: string; clock: ClockSample } | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const callbacks = useRef(props);
  callbacks.current = props;

  useEffect(() => {
    void refresh;
    if (blocked) return;
    const controller = new AbortController();
    setFailure(null);
    void fetchWorkTimeZone(props.shopId, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        if (result.ok) setZone({ name: result.data, clock: sampleClock(result.clockOffsetMs) });
        else setFailure(enterFailure(result, callbacks.current));
      })
      .catch(() => {
        // 화면을 떠나면 조회를 취소한다.
      });
    return () => controller.abort();
  }, [blocked, props.shopId, refresh]);

  if (zone && !failure) {
    const today = shopDate(clockNow(zone.clock), zone.name);
    const day = selected === undefined ? undefined : (selected ?? today);
    return <WorkDay key={day ?? "invalid"} {...props} title={title} day={day} zone={zone} blocked={blocked} />;
  }
  return (
    <OwnerLayout
      screen={production ? "SCR-030" : "SCR-031"}
      title={title}
      shopName={blocked ? "" : props.shopName}
      busy={blocked}
    >
      {failure && !blocked ? (
        <LoadFailure failure={failure} onRetry={() => setRefresh((n) => n + 1)} />
      ) : (
        <Skeleton label={`${title}을 불러오고 있어요`} />
      )}
    </OwnerLayout>
  );
}

function enterFailure(result: ApiFailure, props: Props) {
  const failure = classify(result.status, result.problem, result.retryAfterSeconds);
  followPermission(failure, props);
  return failure;
}

function followPermission(failure: Failure, props: Props) {
  if (failure.outcome === "login") props.onSessionExpired();
  if (failure.outcome === "no_shop") props.onRegisterShop();
}

interface Selection {
  readonly row: WorkOrder;
  readonly choice: WorkChoice;
}

function WorkDay(
  props: Props & {
    path: WorkListPath;
    title: string;
    day: string | undefined;
    zone: { name: string; clock: ClockSample };
    blocked: boolean;
  },
) {
  const { day, zone, blocked, path } = props;
  const production = path === PRODUCTION_PATH;
  const [loaded, setLoaded] = useState<{ items: WorkOrder[]; clock: ClockSample } | null>(null);
  const [loadFailure, setLoadFailure] = useState<Failure | null>(null);
  const [reading, setReading] = useState(true);
  const [revision, setRevision] = useState(0);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [dialog, setDialog] = useState(false);
  const [photos, setPhotos] = useState<readonly { slot: number; photo: CompletionPhotoChoice | null }[]>([]);
  const nextSlot = useRef(0);
  const [expiredUndo, setExpiredUndo] = useState<Selection | null>(null);
  const [tick, setTick] = useState(0);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const clock = loaded?.clock ?? zone.clock;
  const now = clockNow(clock);
  const today = shopDate(now, zone.name);
  const command = useCommand<WorkInput, WorkResult>((input, key) => sendWorkChoice(input, props.shopId, key), {
    manualInProgressRetry: true,
  });
  const state = command.state;
  const failure = state.kind === "failed" ? state.failure : null;
  const pendingRetry = Boolean(
    failure && (failure.retry === "same" || failure.retry === "new") && failure.state !== "stale",
  );
  const callbacks = useRef({ props, selection });
  callbacks.current = { props, selection };
  const handled = useRef<typeof state | null>(null);

  const refresh = useCallback(() => {
    setReading(true);
    setRevision((n) => n + 1);
  }, []);

  useEffect(() => {
    void revision;
    if (blocked || day === undefined) return;
    const controller = new AbortController();
    setReading(true);
    setLoadFailure(null);
    void fetchWorkDay(day, props.shopId, controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        setReading(false);
        if (result.ok) setLoaded({ items: result.data.items, clock: sampleClock(result.clockOffsetMs) });
        else {
          setLoaded(null);
          setLoadFailure(enterFailure(result, callbacks.current.props));
        }
      })
      .catch(() => {
        // 날짜 또는 화면을 떠나면 조회를 취소한다.
      });
    return () => controller.abort();
  }, [blocked, day, props.shopId, revision]);

  useEffect(() => {
    // 실행 취소와 미수령 버튼은 열린 목록에서도 시각에 맞춰 갱신한다.
    const timer = window.setInterval(() => setTick((value) => value + 1), 1000);
    return () => window.clearInterval(timer);
  }, []);
  void tick;

  useEffect(() => {
    const chosen = callbacks.current.selection;
    if (!chosen || handled.current === state || blocked) return;
    handled.current = state;
    if (state.kind === "done") {
      const { data } = state;
      setLoaded(
        (list) =>
          list && {
            ...list,
            items: list.items.map((row) => {
              if (row.order.orderId !== chosen.row.order.orderId) return row;
              if ("production" in data) return { ...row, production: data.production };
              const { order } = data;
              if (
                !order.production ||
                (order.status !== "confirmed" && order.status !== "received" && order.status !== "no_pickup")
              )
                return row;
              return { ...row, status: order.status, production: order.production };
            }),
          },
      );
      if (!("production" in data) && (data.order.pickupAt?.slice(0, 10) !== day || !data.order.production)) refresh();
      setPhotos([]);
    } else if (state.kind === "failed") {
      followPermission(state.failure, callbacks.current.props);
      if (state.failure.code === "undo_window_passed") setExpiredUndo(chosen);
      if (state.failure.state === "stale" || state.failure.code === "not_found") refresh();
    }
  }, [blocked, day, refresh, state]);

  const sessionLost =
    loadFailure?.outcome === "login" ||
    loadFailure?.outcome === "no_shop" ||
    failure?.outcome === "login" ||
    failure?.outcome === "no_shop";
  const busy = blocked || Boolean(sessionLost) || command.busy || dialog || state.kind === "confirm";
  const rowId = selection?.row.order.orderId;
  const latest = loaded?.items.find((item) => item.order.orderId === rowId);
  const awaitingReload = reading || (failure?.state === "stale" && handled.current !== state);
  const showRows = !blocked && !sessionLost && !awaitingReload && !loadFailure && loaded && day !== undefined;
  const rows = showRows ? loaded.items.filter((row) => !production || row.status === "confirmed") : [];
  const isCompletion = selection?.choice.action === "mark" && selection.choice.mark === "completed";
  const isHandover = selection?.choice.action === "handover";
  const picked = selection?.choice.action === "discard";
  const chosenPhotos = selection && "mark" in selection.choice ? (selection.choice.photoUploadIds ?? []) : [];
  const rejectedIds = (failure?.fieldErrors ?? []).flatMap((error) => {
    const index = error.code === "upload_not_found" ? /^\/photoUploadIds\/(\d+)$/.exec(error.field)?.[1] : undefined;
    const id = index === undefined ? undefined : chosenPhotos[Number(index)];
    return id === undefined ? [] : [id];
  });
  const uploaded = photos.flatMap(({ photo }) =>
    photo && Date.parse(photo.expiresAt) > now && !rejectedIds.includes(photo.uploadId) ? [photo.uploadId] : [],
  );

  function navigate(href: string, event?: React.MouseEvent) {
    if (event) event.preventDefault();
    if (!busy) props.onNavigate(href);
  }

  function submit(row: WorkOrder, choice: WorkChoice) {
    const request = { ...choice, orderId: row.order.orderId, baseRevision: row.production.revision };
    if (command.submit(request)) {
      setSelection({ row, choice });
      setDialog(false);
      setExpiredUndo(null);
    }
  }

  function choose(row: WorkOrder, choice: WorkChoice) {
    if (busy || pendingRetry || !canAct(row, choice, clockNow(clock))) return;
    command.reset();
    setPhotos([]);
    setSelection({ row, choice });
    if (
      choice.action === "handover" ||
      choice.action === "discard" ||
      (choice.action === "mark" && choice.mark === "completed")
    )
      setDialog(true);
    else submit(row, choice);
  }

  function confirmChoice() {
    if (!selection || !latest || !canAct(latest, selection.choice, clockNow(clock))) return;
    if (isCompletion && uploaded.length !== photos.length) return;
    const choice = isCompletion ? { ...selection.choice, photoUploadIds: uploaded } : selection.choice;
    submit(latest, choice);
  }

  function retryChoice() {
    if (!selection || !latest || !canAct(latest, selection.choice, clockNow(clock))) return;
    if (isHandover || isCompletion || picked) setDialog(true);
    else submit(latest, selection.choice);
  }

  function setPhoto(slot: number, photo: CompletionPhotoChoice | null) {
    setPhotos((items) => items.map((item) => (item.slot === slot ? { ...item, photo } : item)));
  }

  const commandMessage =
    failure &&
    (failure.code === "request_in_progress"
      ? "잠시 뒤 다시 눌러 주세요"
      : failure.code === "already_decided" && !production
        ? "이미 인도한 주문이에요"
        : failure.code === "invalid_state" &&
            !production &&
            latest &&
            (isHandover || selection?.choice.action === "no-pickup") &&
            canAct(latest, selection.choice, now)
          ? "먼저 변경 요청(또는 입금 대조)을 끝내 주세요"
          : failure.message);

  function action(row: WorkOrder, choice: WorkChoice, label?: ReactNode) {
    const selected =
      selection?.row.order.orderId === row.order.orderId && actionText(selection.choice) === actionText(choice);
    return (
      <Button
        kind={choice.action === "discard" ? "danger" : "secondary"}
        busy={selected && command.busy}
        disabled={(!selected && busy) || pendingRetry}
        aria-label={selected && command.busy ? undefined : actionText(choice)}
        onClick={(event) => {
          event.currentTarget.focus();
          choose(row, choice);
        }}
      >
        {label ?? actionText(choice)}
      </Button>
    );
  }

  function productionActions(row: WorkOrder) {
    return marks.map((mark) => {
      const chosen = row.production[markTimes[mark]];
      const choice: WorkChoice = { action: "undo", mark };
      const undoRejected =
        expiredUndo?.row.order.orderId === row.order.orderId &&
        "mark" in expiredUndo.choice &&
        expiredUndo.choice.mark === mark;
      const remaining = Math.ceil((undoDeadline(row, mark) - now) / 1000);
      if (!chosen && !canAct(row, { action: "mark", mark }, now)) return null;
      return (
        <div key={mark} className="work-mark">
          {chosen ? (
            <span>
              {markNames[mark]} {clockText(new Date(chosen), zone.name)}
            </span>
          ) : (
            action(row, { action: "mark", mark })
          )}
          {chosen && !undoRejected && (remaining > 0 || command.busy) && canAct(row, choice, now)
            ? action(
                row,
                choice,
                <>
                  실행 취소 <span>{remaining}초</span>
                </>,
              )
            : null}
        </div>
      );
    });
  }

  function pickupActions(row: WorkOrder) {
    return (
      <>
        {canAct(row, pickupChoice, now) ? action(row, pickupChoice) : null}
        {canAct(row, courierChoice, now) ? action(row, courierChoice) : null}
        {canAct(row, { action: "no-pickup" }, now) ? action(row, { action: "no-pickup" }) : null}
        {canAct(row, { action: "discard" }, now) ? action(row, { action: "discard" }) : null}
      </>
    );
  }

  const dayControls = (
    <div className="work-controls">
      <div className="work-actions">
        <Button disabled={busy} onClick={() => navigate(workDayHref(path, moveWorkDay(today, -1)))}>
          어제
        </Button>
        <Button disabled={busy} onClick={() => navigate(workDayHref(path, today))}>
          오늘
        </Button>
        <Button disabled={busy} onClick={() => navigate(workDayHref(path, moveWorkDay(today, 1)))}>
          내일
        </Button>
        <label className="work-date">
          <span className="ui-sr-only">날짜 선택</span>
          <input
            type="date"
            value={day ?? ""}
            disabled={busy}
            onChange={(event) => {
              const next = parseWorkDay(`?day=${event.currentTarget.value}`);
              if (next) navigate(workDayHref(path, next));
            }}
          />
        </label>
      </div>
      {!production && !busy ? (
        <a className="ui-button ui-button--secondary" href={MISSED_ORDERS} onClick={(e) => navigate(MISSED_ORDERS, e)}>
          지난 미수령 주문 찾기
        </a>
      ) : null}
    </div>
  );

  return (
    <OwnerLayout
      screen={production ? "SCR-030" : "SCR-031"}
      title={props.title}
      shopName={blocked ? "" : props.shopName}
      busy={busy}
      onNavigate={navigate}
    >
      <section className="owner-work-day" aria-label={props.title}>
        {!sessionLost && !blocked ? dayControls : null}
        {blocked || sessionLost || (day !== undefined && awaitingReload) ? (
          <Skeleton label={`${props.title}을 불러오고 있어요`} />
        ) : null}
        {day === undefined && !blocked ? (
          <Banner
            tone="danger"
            actions={<Button onClick={() => navigate(workDayHref(path, today))}>처음부터 보기</Button>}
          >
            {ERROR_CODES.validation_failed.message}
          </Banner>
        ) : null}
        {loadFailure?.code === "validation_failed" && !blocked ? (
          <Banner
            tone="danger"
            actions={
              <Button onClick={() => (day === today ? refresh() : navigate(workDayHref(path, today)))}>
                처음부터 보기
              </Button>
            }
          >
            {loadFailure.message}
          </Banner>
        ) : loadFailure && !blocked && !sessionLost ? (
          <LoadFailure
            failure={loadFailure}
            onRetry={refresh}
            notFoundAction={<Button onClick={refresh}>목록 다시 불러오기</Button>}
          />
        ) : null}
        {showRows ? (
          <>
            <div className="work-list-header">
              <h2>
                {production ? "그날 픽업" : "픽업"} {rows.length}건
              </h2>
              <span>{clockText(new Date(clock.at), zone.name)} 기준</span>
              <button
                type="button"
                className="ui-button ui-button--secondary"
                ref={refreshButton}
                onClick={refresh}
                disabled={busy}
              >
                새로 고침
              </button>
            </div>
            {rows.length ? (
              <ul className="work-list">
                {rows.map((row) => {
                  const href = orderHref(row.order);
                  return (
                    <li key={row.order.orderId} className="work-row">
                      <div className="work-row-heading">
                        <strong>{clockText(new Date(row.pickupAt), zone.name)}</strong>
                        {busy ? (
                          <span>{row.order.orderNo}</span>
                        ) : (
                          <a href={href} onClick={(e) => navigate(href, e)}>
                            {row.order.orderNo}
                          </a>
                        )}
                        {row.courierPickup ? <span className="work-tag">퀵</span> : null}
                        {row.isRemake ? <span className="work-tag">재제작</span> : null}
                      </div>
                      <div className="work-row-info">
                        {production ? <ProductionSummary row={row} /> : <PickupSummary row={row} zone={zone.name} />}
                      </div>
                      <div className="work-actions">{production ? productionActions(row) : pickupActions(row)}</div>
                    </li>
                  );
                })}
              </ul>
            ) : (
              <EmptyState>{production ? "이날 만들 주문이 없어요" : "이날 픽업할 주문이 없어요"}</EmptyState>
            )}
          </>
        ) : null}
        {!blocked && !sessionLost && selection && state.kind === "done" ? (
          <div role="status">
            <Banner tone="success">{resultText(selection.choice, state.data)}</Banner>
          </div>
        ) : null}
        {!blocked && !sessionLost && commandMessage && failure && selection ? (
          <div role={failure.code === "already_decided" ? "status" : "alert"}>
            <Banner
              tone={failure.code === "already_decided" ? "success" : "warning"}
              detail={failure.traceId && failure.outcome === "server" ? `추적 ID ${failure.traceId}` : undefined}
              actions={
                <div className="work-actions">
                  {pendingRetry ? (
                    <Button disabled={command.blocked} onClick={command.retry}>
                      다시 시도
                    </Button>
                  ) : null}
                  {failure.code === "not_found" ? <Button onClick={refresh}>목록 다시 불러오기</Button> : null}
                  {rejectedIds.length && latest ? (
                    <Button onClick={() => setDialog(true)}>사진 다시 확인</Button>
                  ) : null}
                  {failure.code === "version_conflict" &&
                  latest &&
                  !awaitingReload &&
                  canAct(latest, selection.choice, now) ? (
                    <Button
                      onClick={(event) => {
                        event.currentTarget.focus();
                        retryChoice();
                      }}
                    >
                      {actionText(selection.choice)} 다시 확인
                    </Button>
                  ) : null}
                  {failure.state === "stale" && latest ? (
                    <a
                      className="ui-button ui-button--secondary"
                      href={orderHref(latest.order)}
                      onClick={(e) => navigate(orderHref(latest.order), e)}
                    >
                      주문 상세 보기
                    </a>
                  ) : null}
                </div>
              }
            >
              {commandMessage}
              {failure.code === "version_conflict" ? <span> · 선택한 작업 {actionText(selection.choice)}</span> : null}
            </Banner>
          </div>
        ) : null}
        <ConfirmDialog
          open={dialog && !blocked}
          title={selection ? actionText(selection.choice) : props.title}
          confirmLabel={selection ? actionText(selection.choice) : "확인"}
          confirmDisabled={!latest || (isCompletion && uploaded.length !== photos.length)}
          onConfirm={confirmChoice}
          onCancel={() => setDialog(false)}
          fallbackFocus={refreshButton}
        >
          <p>주문 {selection?.row.order.orderNo}</p>
          {isHandover ? <p>받은 주문이 돼요. 후기 부탁 대상이면 정해진 시각에 손님에게 안내가 가요.</p> : null}
          {picked ? <p>폐기하면 인도를 남길 수 없어요.</p> : null}
          {isCompletion ? (
            <>
              <p>사진은 5장까지, 한 장에 20MB까지 올릴 수 있어요.</p>
              {photos.length ? <p>사진을 붙여 완성하면 되돌릴 수 없어요</p> : null}
              {photos.map(({ slot }, index) => (
                <PhotoSlot
                  key={slot}
                  slot={slot}
                  number={index + 1}
                  now={now}
                  change={setPhoto}
                  remove={() => setPhotos((items) => items.filter((item) => item.slot !== slot))}
                  onSessionExpired={props.onSessionExpired}
                  shopId={props.shopId}
                  rejectedIds={rejectedIds}
                />
              ))}
              {photos.length < 5 ? (
                <Button
                  onClick={() => {
                    const slot = nextSlot.current++;
                    setPhotos((items) => (items.length < 5 ? [...items, { slot, photo: null }] : items));
                  }}
                >
                  사진 추가
                </Button>
              ) : null}
            </>
          ) : null}
        </ConfirmDialog>
        <ConfirmRequired
          items={state.kind === "confirm" && !blocked ? state.items : null}
          confirmLabel="인도 기록하기"
          onConfirm={command.confirm}
          onCancel={command.cancelConfirm}
        />
        {props.logoutFailure ? <Banner tone="danger">{props.logoutFailure.message}</Banner> : null}
        <Button
          busy={props.logoutPending ?? false}
          disabled={command.busy || dialog || state.kind === "confirm"}
          onClick={props.onLogout}
        >
          로그아웃
        </Button>
      </section>
    </OwnerLayout>
  );
}

function PhotoSlot({
  slot,
  change,
  remove,
  ...props
}: {
  slot: number;
  number: number;
  now: number;
  change: (slot: number, photo: CompletionPhotoChoice | null) => void;
  remove: () => void;
  onSessionExpired: () => void;
  shopId: string;
  rejectedIds: readonly string[];
}) {
  const callback = useRef(change);
  callback.current = change;
  const onChange = useCallback((photo: CompletionPhotoChoice | null) => callback.current(slot, photo), [slot]);
  return <CompletionPhotoSlot {...props} onChange={onChange} onRemove={remove} />;
}

function ProductionSummary({ row }: { row: WorkOrder }) {
  const summary = row.summary;
  const parts = [
    summary.size,
    summary.flavor,
    summary.designOption,
    summary.design,
    ...summary.extras,
    summary.lettering,
    summary.colors,
  ];
  return (
    <>
      <p>{parts.filter(Boolean).join(" · ") || "주문 내용 없음"}</p>
      <p>
        알레르기:{" "}
        {summary.allergyConsent === "declined" ? "동의 안 함(빼야 할 재료만 받음)" : summary.allergyAnswer || "없음"}
        {" · 빼야 할 재료: "}
        {summary.excludedIngredients || "없음"}
      </p>
      {row.production.needsCustomMaterial ? <span className="work-tag">맞춤 재료 필요</span> : null}
      {row.production.changedAfterStart ? <strong className="work-tag">변경됨</strong> : null}
      {summary.designNotes || summary.referencePhotoCount ? (
        <details className="work-more">
          <summary>주문 내용 더 보기</summary>
          {summary.designNotes ? <p>{summary.designNotes}</p> : null}
          {summary.referencePhotoCount ? <p>참고 사진 {summary.referencePhotoCount}장</p> : null}
        </details>
      ) : null}
      {row.production.completionPhotos.length ? (
        <div className="work-photos">
          {row.production.completionPhotos.map((photo, index) => (
            <img src={photo.url} key={photo.url} alt={`완성 사진 ${index + 1}`} loading="lazy" />
          ))}
        </div>
      ) : null}
    </>
  );
}

function PickupSummary({ row, zone }: { row: WorkOrder; zone: string }) {
  const p = row.production;
  const state = p.discardedAt
    ? "폐기"
    : row.status === "received"
      ? "받음"
      : row.status === "no_pickup"
        ? "미수령"
        : "확정";
  return (
    <>
      <strong className="work-tag">{state}</strong>
      {p.handedOverAt ? (
        <p>
          {p.handoverKind === "courier" ? "퀵으로 보냄" : "픽업 완료"} {clockText(new Date(p.handedOverAt), zone)}
        </p>
      ) : null}
      {p.noPickupAt ? <p>미수령 {clockText(new Date(p.noPickupAt), zone)}</p> : null}
      {p.discardedAt ? <p>폐기 {clockText(new Date(p.discardedAt), zone)}</p> : null}
    </>
  );
}
