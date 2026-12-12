import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { formatKoreanDateTime } from "./format-date";
import { type OwnerPhotoProps, PhotosLayout, SignedThumbnail, sessionBlocked } from "./OwnerPhotoParts";
import type { Portfolio, PortfolioItem, PortfolioResult } from "./owner-order-types";
import { orderHref } from "./owner-orders-api";
import { changePortfolio, fetchPortfolio, type PortfolioAction } from "./owner-photos-api";
import { classify, ERROR_CODES, type Failure } from "./problems";
import { Banner, Button, CommandStatus, ConfirmDialog, EmptyState, LoadFailure, Skeleton } from "./ui";
import { useCommand } from "./useCommand";

type Tab = "items" | "candidates";
type ReadMode = "blocking" | "background";

const sourceText = { completion_photo: "완성 사진", review_photo: "후기 사진" } as const;
const tabText = { items: "올린 사진", candidates: "올릴 수 있는 사진" } as const;
const tabs: Tab[] = ["items", "candidates"];
const photoKey = (photo: { source: string; photoId: string }) => `${photo.source}:${photo.photoId}`;

function resultText({ kind, outcome }: PortfolioResult & { kind: PortfolioAction["kind"] }) {
  if (kind === "publish") return outcome === "done" ? "포트폴리오에 올렸어요" : "이미 올린 사진이에요";
  return outcome === "done" ? "내렸어요. 예약 링크 페이지에서 5분 안에 사라져요" : "이미 내린 사진이에요";
}

export function OwnerPortfolioScreen(props: OwnerPhotoProps) {
  return (
    <PhotosLayout props={props} screen="SCR-044" title="포트폴리오">
      {sessionBlocked(props) ? <PortfolioLoading /> : <PortfolioBody {...props} />}
    </PhotosLayout>
  );
}

function PortfolioLoading() {
  return (
    <div data-screen="SCR-044" data-state="loading">
      <div className="owner-photo-tabs">
        {tabs.map((tab) => (
          <Button key={tab} kind="secondary" disabled>
            {tabText[tab]}
          </Button>
        ))}
      </div>
      <Skeleton label="포트폴리오를 불러오고 있어요" rows={1} />
      <div className="owner-photo-grid" aria-hidden="true">
        {tabs.map((tab) => (
          <div key={tab} className="owner-photo-thumbnail" />
        ))}
      </div>
    </div>
  );
}

function PortfolioBody(props: OwnerPhotoProps) {
  const { shopId } = props;
  const [data, setData] = useState<Portfolio | null>(null);
  const [readMode, setReadMode] = useState<ReadMode | null>("blocking");
  const [readFailure, setReadFailure] = useState<Failure | null>(null);
  const [tab, setTab] = useState<Tab>("items");
  const [confirmation, setConfirmation] = useState<PortfolioItem | null>(null);
  const [target, setTarget] = useState<PortfolioAction | null>(null);
  const [consentLocks, setConsentLocks] = useState<ReadonlySet<string>>(new Set());
  const pendingRead = useRef<AbortController | null>(null);
  const tabFocus = useRef<HTMLFieldSetElement>(null);
  const callbacks = useRef(props);
  callbacks.current = props;
  const command = useCommand((action: PortfolioAction, key) => changePortfolio(action, shopId, key));
  const { state } = command;
  const handled = useRef<typeof state | null>(null);
  const locked = command.busy || command.blocked || readMode === "blocking";

  const refresh = useCallback(
    (mode: ReadMode) => {
      pendingRead.current?.abort();
      const controller = new AbortController();
      pendingRead.current = controller;
      setReadMode(mode);
      setReadFailure(null);
      void fetchPortfolio(shopId, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) return;
          pendingRead.current = null;
          setReadMode(null);
          if (result.ok) {
            setData(result.data);
            setConsentLocks(new Set());
            return;
          }
          const failure = classify(result.status, result.problem, result.retryAfterSeconds);
          if (mode === "blocking" || failure.outcome === "login" || failure.outcome === "no_shop") setData(null);
          setReadFailure(failure);
          if (failure.outcome === "login") callbacks.current.onSessionExpired();
          if (failure.outcome === "no_shop") callbacks.current.onRegisterShop();
        })
        .catch(() => {
          // 다른 조회나 화면 이동이 이 조회를 취소했다.
        });
    },
    [shopId],
  );

  useEffect(() => {
    refresh("blocking");
    return () => pendingRead.current?.abort();
  }, [refresh]);

  useEffect(() => {
    if (handled.current === state) return;
    handled.current = state;
    if (state.kind === "done") {
      refresh("blocking");
      return;
    }
    if (state.kind !== "failed") return;
    const { failure } = state;
    if (failure.outcome === "login") callbacks.current.onSessionExpired();
    if (failure.outcome === "no_shop") callbacks.current.onRegisterShop();
    if (failure.code === "photo_consent_missing" && target?.kind === "publish") {
      const key = photoKey(target.photo);
      setConsentLocks((before) => new Set([...before, key]));
      refresh("background");
    }
    if (failure.fieldErrors.some(({ field, code }) => field === "/photoId" && code === "reference_not_found"))
      refresh("blocking");
  }, [refresh, state, target]);

  function submit(action: PortfolioAction) {
    if (locked) return;
    if (command.submit(action)) setTarget(action);
  }

  function reload() {
    command.reset();
    refresh("blocking");
  }

  if (data === null && readFailure === null) return <PortfolioLoading />;
  const published = new Set(data?.items.map(photoKey));
  const listState = data?.[tab].length ? "normal" : "empty";
  const visibleState = state.kind === "failed" ? state.failure.state : state.kind === "idle" ? listState : state.kind;
  const activeKey = target?.kind === "publish" ? photoKey(target.photo) : target?.item.portfolioItemId;
  return (
    <div data-screen="SCR-044" data-state={readFailure ? readFailure.state : visibleState} className="owner-photo-flow">
      {readFailure ? (
        <LoadFailure
          failure={readFailure}
          disabled={locked}
          onRetry={() => refresh(data ? "background" : "blocking")}
        />
      ) : null}
      {command.busy ? (
        <div role="status">
          <Banner tone="accent">{ERROR_CODES.request_in_progress.message}</Banner>
        </div>
      ) : null}
      <CommandStatus
        state={state}
        done={resultText}
        disabled={locked}
        onRetry={command.retry}
        {...(readMode === null ? { onReload: () => refresh("background") } : {})}
        notFoundAction={
          <Button kind="secondary" disabled={locked} onClick={reload}>
            포트폴리오 다시 불러오기
          </Button>
        }
      />
      {data ? (
        <>
          <fieldset className="owner-photo-tabs" aria-label="포트폴리오 사진" tabIndex={-1} ref={tabFocus}>
            {tabs.map((name) => (
              <Button
                key={name}
                kind={tab === name ? "primary" : "secondary"}
                aria-pressed={tab === name}
                disabled={locked}
                onClick={() => setTab(name)}
              >
                {tabText[name]} <span aria-hidden="true">{data[name].length}</span>
              </Button>
            ))}
          </fieldset>
          {data[tab].length === 200 ? <p className="owner-photo-meta">최근 200장만 보여요</p> : null}
          {data[tab].length === 0 ? (
            <EmptyState
              actions={
                tab === "items" ? (
                  <Button kind="secondary" disabled={locked} onClick={() => setTab("candidates")}>
                    올릴 수 있는 사진 보기
                  </Button>
                ) : undefined
              }
            >
              {tab === "items" ? "포트폴리오에 올린 사진이 없어요" : "올릴 수 있는 사진이 없어요"}
            </EmptyState>
          ) : (
            <ul className="owner-photo-grid" aria-label={tabText[tab]}>
              {tab === "items"
                ? data.items.map((item) => (
                    <li className="owner-photo-card" key={item.portfolioItemId}>
                      <SignedThumbnail key={item.url} url={item.url} alt={sourceText[item.source]} />
                      <div className="owner-photo-card-info">
                        <span className="owner-photo-source">{sourceText[item.source]}</span>
                        <time className="owner-photo-meta" dateTime={item.publishedAt}>
                          {formatKoreanDateTime(item.publishedAt)}
                        </time>
                        <Button kind="secondary" disabled={locked} onClick={() => setConfirmation(item)}>
                          {command.busy && activeKey === item.portfolioItemId ? "처리하고 있어요" : "내리기"}
                        </Button>
                      </div>
                    </li>
                  ))
                : data.candidates.map((photo) => {
                    const key = photoKey(photo);
                    const { order, consent, source, photoId, url } = photo;
                    return (
                      <li className="owner-photo-card" key={key}>
                        <SignedThumbnail key={url} url={url} alt={sourceText[source]} />
                        <div className="owner-photo-card-info">
                          <span className="owner-photo-source">{sourceText[source]}</span>
                          {order ? (
                            locked ? (
                              <span>{order.orderNo}</span>
                            ) : (
                              <Link
                                className="ui-list__link owner-photo-order"
                                to={orderHref(order)}
                                aria-label={`주문 보기 ${order.orderNo}`}
                              >
                                {order.orderNo}
                              </Link>
                            )
                          ) : null}
                          {consent === "consented" ? (
                            <>
                              <span className="owner-photo-consent" data-consent={consent}>
                                게시 동의
                              </span>
                              {published.has(key) ? (
                                <span className="owner-photo-meta">올린 사진</span>
                              ) : (
                                <Button
                                  disabled={locked || consentLocks.has(key)}
                                  onClick={() => submit({ kind: "publish", photo: { source, photoId } })}
                                >
                                  {command.busy && activeKey === key ? "처리하고 있어요" : "올리기"}
                                </Button>
                              )}
                            </>
                          ) : (
                            <span className="owner-photo-consent" data-consent={consent}>
                              게시 동의 없음 · {consent === "withdrawn" ? "철회" : "동의 안 함"}
                            </span>
                          )}
                        </div>
                      </li>
                    );
                  })}
            </ul>
          )}
        </>
      ) : null}
      <ConfirmDialog
        open={confirmation !== null}
        title="포트폴리오에서 내릴까요?"
        confirmLabel="내리기"
        confirmDisabled={locked}
        fallbackFocus={tabFocus}
        onCancel={() => setConfirmation(null)}
        onConfirm={() => {
          if (!confirmation || locked) return;
          setConfirmation(null);
          submit({ kind: "remove", item: confirmation });
        }}
      >
        예약 링크 페이지에서 사진이 사라지기까지 최대 5분 걸려요.
      </ConfirmDialog>
    </div>
  );
}
