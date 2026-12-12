import { useCallback, useEffect, useId, useRef, useState } from "react";
import { Link, useLocation } from "react-router";
import { formatKoreanDateTime, formatSeoulTime } from "./format-date";
import { consentText, type OwnerPhotoProps, PhotosLayout, SignedThumbnail, sessionBlocked } from "./OwnerPhotoParts";
import type { Review, ReviewList } from "./owner-order-types";
import { orderHref } from "./owner-orders-api";
import { fetchReviews, PORTFOLIO_PATH, REVIEWS_PATH } from "./owner-photos-api";
import { classify, type Failure } from "./problems";
import { AsOf, Button, type ListColumn, ListView, LoadFailure, Skeleton, StateBox } from "./ui";

export function OwnerReviewsScreen(props: OwnerPhotoProps) {
  return (
    <PhotosLayout props={props} screen="SCR-045" title="후기">
      {sessionBlocked(props) ? <ReviewsLoading /> : <ReviewsBody {...props} />}
    </PhotosLayout>
  );
}

function ReviewsLoading() {
  return (
    <div data-screen="SCR-045" data-state="loading">
      <Button disabled>포트폴리오로</Button>
      <Skeleton label="후기를 불러오고 있어요" />
    </div>
  );
}

function ReviewsBody(props: OwnerPhotoProps) {
  const { shopId } = props;
  const { search } = useLocation();
  const [data, setData] = useState<ReviewList | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [reading, setReading] = useState(true);
  const [readAt, setReadAt] = useState<number | null>(null);
  const pending = useRef<AbortController | null>(null);
  const callbacks = useRef(props);
  callbacks.current = props;

  const read = useCallback(
    (cursor: string | null) => {
      pending.current?.abort();
      const controller = new AbortController();
      pending.current = controller;
      setReading(true);
      setFailure(null);
      if (cursor === null) setData(null);
      const params = new URLSearchParams(search);
      if (cursor !== null) params.set("cursor", cursor);
      const query = cursor === null ? search : `?${params}`;
      void fetchReviews(query, shopId, controller.signal)
        .then((result) => {
          if (controller.signal.aborted) return;
          setReading(false);
          if (result.ok) {
            setData((previous) => {
              if (cursor === null || !previous) return result.data;
              const seen = new Set(previous.items.map((review) => review.reviewId));
              return {
                items: [...previous.items, ...result.data.items.filter((review) => !seen.has(review.reviewId))],
                nextCursor: result.data.nextCursor === cursor ? null : result.data.nextCursor,
              };
            });
            if (cursor === null) setReadAt(Date.now() + (result.clockOffsetMs ?? 0));
            return;
          }
          const issue = classify(result.status, result.problem, result.retryAfterSeconds);
          if (issue.outcome === "login" || issue.outcome === "no_shop") setData(null);
          setFailure(issue);
          if (issue.outcome === "login") callbacks.current.onSessionExpired();
          if (issue.outcome === "no_shop") callbacks.current.onRegisterShop();
        })
        .catch(() => {
          // 페이지를 벗어나거나 새로 고치면 전 조회를 취소한다.
        });
    },
    [search, shopId],
  );

  useEffect(() => {
    read(null);
    return () => pending.current?.abort();
  }, [read]);

  if (!data && reading) return <ReviewsLoading />;
  const cursor = data?.nextCursor ?? null;
  const state = failure ? failure.state : data?.items.length ? "normal" : "empty";
  return (
    <div data-screen="SCR-045" data-state={state} className="owner-photo-flow owner-reviews">
      <div>
        <Link className="ui-button ui-button--secondary" to={PORTFOLIO_PATH}>
          포트폴리오로
        </Link>
      </div>
      {data?.items.length && readAt !== null ? (
        <div data-state="stale">
          <AsOf time={formatSeoulTime(readAt)} onRefresh={() => read(null)} />
        </div>
      ) : null}
      {data ? (
        <ListView
          label="후기 목록"
          rows={data.items}
          columns={reviewColumns}
          rowKey={(review) => review.reviewId}
          empty="아직 받은 후기가 없어요"
        />
      ) : null}
      {failure ? (
        failure.code === "validation_failed" ? (
          <StateBox
            tone="error"
            title={failure.message}
            actions={
              search ? (
                <Link className="ui-button ui-button--primary" to={REVIEWS_PATH} replace>
                  처음부터 보기
                </Link>
              ) : (
                <Button kind="primary" onClick={() => read(null)}>
                  처음부터 보기
                </Button>
              )
            }
          />
        ) : (
          <LoadFailure failure={failure} onRetry={() => read(cursor)} />
        )
      ) : cursor ? (
        <div>
          <Button disabled={reading} onClick={() => read(cursor)}>
            {reading ? "불러오고 있어요" : "더 보기"}
          </Button>
        </div>
      ) : null}
    </div>
  );
}

const reviewColumns: readonly ListColumn<Review>[] = [
  {
    label: "주문",
    card: "title",
    cell: (review) => (
      <span className="owner-review-order">
        <Link
          className="ui-list__link owner-photo-order"
          aria-label={`주문 보기 ${review.order.orderNo}`}
          to={orderHref(review.order)}
        >
          {review.order.orderNo}
        </Link>
        {review.version > 1 ? <span className="owner-photo-source">버전 {review.version}</span> : null}
      </span>
    ),
  },
  { label: "글", card: "body", cell: (review) => <ReviewText key={review.body} body={review.body} /> },
  {
    label: "사진",
    width: "wide",
    card: "foot",
    cell: (review) =>
      review.photos.length ? (
        <span className="owner-review-photos">
          {review.photos.map((photo, index) => (
            <span className="owner-review-photo" key={photo.photoId}>
              <SignedThumbnail key={photo.url} url={photo.url} alt={`후기 사진 ${index + 1}`} />
              <span className="owner-photo-consent" data-consent={photo.consent}>
                {consentText[photo.consent]}
              </span>
              {photo.inPortfolio && photo.consent === "consented" ? (
                <span className="owner-photo-meta">포트폴리오에 올림</span>
              ) : null}
            </span>
          ))}
        </span>
      ) : (
        <span className="owner-photo-meta">사진 없음</span>
      ),
  },
  {
    label: "남긴 시각",
    card: "meta",
    cell: (review) => <time dateTime={review.createdAt}>{formatKoreanDateTime(review.createdAt)}</time>,
  },
];

function ReviewText({ body }: { body: string }) {
  const id = useId();
  const ref = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [overflow, setOverflow] = useState(false);

  useEffect(() => {
    const text = ref.current;
    if (!text || open) return;
    const measure = () => setOverflow(text.scrollHeight > text.clientHeight);
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    return () => observer.disconnect();
  }, [open]);

  return (
    <>
      <span className="owner-review-text" data-expanded={open} ref={ref} id={id}>
        {body}
      </span>
      {open || overflow ? (
        <Button
          aria-controls={id}
          aria-expanded={open}
          aria-label={open ? "후기 글 접기" : "후기 글 더 보기"}
          onClick={() => setOpen(!open)}
        >
          {open ? "접기" : "더 보기"}
        </Button>
      ) : null}
    </>
  );
}
