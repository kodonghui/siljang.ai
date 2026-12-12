import { useEffect, useId, useRef, useState } from "react";
import { Link } from "react-router";
import type { FieldReason } from "./problems";
import { Button, Field, Skeleton } from "./ui";

export function OwnerIssueLink({
  href,
  children,
  disabled = false,
}: {
  href: string;
  children: string;
  disabled?: boolean;
}) {
  return disabled ? (
    <Button kind="secondary" disabled>
      {children}
    </Button>
  ) : (
    <Link className="ui-button ui-button--secondary" to={href}>
      {children}
    </Link>
  );
}

export function IssueDescription({
  description,
  disabled = false,
}: {
  description: string | null;
  disabled?: boolean;
}) {
  const id = useId();
  const [expanded, setExpanded] = useState(false);
  const [overflow, setOverflow] = useState(false);
  const text = useRef<HTMLParagraphElement>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: 바깥 높이가 그대로여도 글이 바뀌면 잘림을 다시 잰다.
  useEffect(() => {
    const p = text.current;
    if (!p || expanded) return;
    const measure = () => setOverflow(p.scrollHeight > p.clientHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(p);
    return () => observer.disconnect();
  }, [description, expanded]);
  return (
    <>
      <p
        id={id}
        ref={text}
        className={expanded ? "issue-description" : "issue-description issue-description--collapsed"}
      >
        {description ?? "설명 없음"}
      </p>
      {overflow || expanded ? (
        <Button
          kind="secondary"
          disabled={disabled}
          aria-controls={id}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {expanded ? "접기" : "더 보기"}
        </Button>
      ) : null}
    </>
  );
}
export function IssueTextField({
  pointer,
  label,
  value,
  max,
  errors,
  disabled,
  onChange,
}: {
  pointer: string;
  label: string;
  value: string;
  max: number;
  errors?: readonly FieldReason[] | undefined;
  disabled?: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Field pointer={pointer} label={label} errors={errors} help={`남은 글자 ${max - [...value].length}자`}>
      {(ids) => (
        <textarea
          {...ids}
          className="ui-field__input issue-textarea"
          rows={4}
          disabled={disabled}
          value={value}
          onChange={(event) => onChange([...event.currentTarget.value].slice(0, max).join(""))}
        />
      )}
    </Field>
  );
}

export function IssuePhotos({
  photos,
  refresh,
  disabled = false,
}: {
  photos: readonly { url: string }[];
  refresh: () => void;
  disabled?: boolean;
}) {
  const [failed, setFailed] = useState<ReadonlySet<string>>(new Set());
  if (!photos.length) return <p>사진 없음</p>;
  return (
    <div className="issue-photos">
      {[...new Set(photos.map(({ url }) => url))].map((url, i) =>
        failed.has(url) ? (
          <div key={url} className="issue-photo-placeholder">
            <Button kind="secondary" disabled={disabled} onClick={refresh}>
              사진 다시 불러오기
            </Button>
          </div>
        ) : (
          <img
            key={url}
            src={url}
            alt={`손님 사진 ${i + 1}`}
            referrerPolicy="no-referrer"
            onError={() => setFailed((old) => new Set([...old, url]))}
          />
        ),
      )}
    </div>
  );
}

export function IssueLoading({ title, photo = false }: { title: string; photo?: boolean }) {
  return (
    <>
      <section className="order-section">
        <h2>{title}</h2>
        {photo ? <div className="issue-photo-placeholder" aria-hidden="true" /> : null}
        <Skeleton label={`${title}${photo ? "를" : "을"} 불러오고 있어요`} />
      </section>
      <section className="order-section">
        <Skeleton rows={5} />
      </section>
    </>
  );
}
