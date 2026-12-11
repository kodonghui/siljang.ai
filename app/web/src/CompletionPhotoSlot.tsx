import { useEffect } from "react";
import { uploadPhoto } from "./photo-upload-api";
import { Button, CommandStatus, Field, fieldErrorsFor } from "./ui";
import { usePhotoUpload } from "./usePhotoUpload";

const MAX_BYTES = 20 * 1024 * 1024;
const TOO_LARGE = "사진이 너무 커요. 완성 사진은 20MB까지 올릴 수 있어요";

export interface CompletionPhotoChoice {
  readonly uploadId: string;
  readonly expiresAt: string;
}

export function CompletionPhotoSlot({
  number,
  onChange,
  onRemove,
  onSessionExpired,
  rejectedIds,
  shopId,
  now,
}: {
  number: number;
  onChange: (photo: CompletionPhotoChoice | null) => void;
  onRemove: (() => void) | null;
  onSessionExpired: () => void;
  rejectedIds: readonly string[];
  shopId: string;
  now: number;
}) {
  const photo = usePhotoUpload(onSessionExpired, (file) => uploadPhoto("completion_photo", file, undefined, shopId), {
    maxBytes: MAX_BYTES,
    tooLargeText: TOO_LARGE,
  });
  const failure = photo.upload.state.kind === "failed" ? photo.upload.state.failure : null;
  const errors = fieldErrorsFor(failure?.fieldErrors ?? [], ["/file", "/purpose"]);
  const expired = Boolean(photo.uploaded && Date.parse(photo.uploaded.expiresAt) <= now);
  const { uploaded } = photo;
  const rejected = Boolean(uploaded && rejectedIds.includes(uploaded.uploadId));
  useEffect(() => {
    onChange(uploaded);
  }, [onChange, uploaded]);

  const label = `완성 사진 ${number}`;
  const pointer = `/photos/${number}`;
  return (
    <div className="work-photo">
      <Field
        label={label}
        pointer={pointer}
        errors={[...(errors.byField.get("/file") ?? []), ...(errors.byField.get("/purpose") ?? [])]}
        note={photo.problem ?? (failure?.code === "file_too_large" ? TOO_LARGE : undefined)}
      >
        {(ids) => (
          <input
            {...ids}
            type="file"
            accept=".jpg,.jpeg,.png,.webp,.heic,.heif"
            disabled={photo.upload.busy || photo.upload.blocked}
            onChange={(event) => {
              if (event.currentTarget.files?.[0]) {
                onChange(null);
                photo.select(event.currentTarget.files[0]);
              }
              event.currentTarget.value = "";
            }}
          />
        )}
      </Field>
      {photo.file ? <p>{photo.file.name}</p> : null}
      {photo.preview && !photo.previewFailed ? (
        <img src={photo.preview} alt={`${label} 미리보기`} onError={() => photo.setPreviewFailed(true)} />
      ) : null}
      {photo.upload.busy ? <p role="status">사진을 올리고 있어요</p> : null}
      {expired || rejected ? (
        <p role="alert">사진을 다시 올려 주세요</p>
      ) : failure?.code !== "file_too_large" ? (
        <CommandStatus
          state={photo.upload.state}
          fields={["/file", "/purpose"]}
          done={() => "올렸어요. 1시간 안에 완성을 눌러 주세요"}
        />
      ) : null}
      <div className="work-actions">
        {photo.file && (expired || rejected || failure) && !photo.upload.busy ? (
          <Button
            disabled={photo.upload.blocked}
            onClick={() => {
              if (!photo.file) return;
              onChange(null);
              if (!photo.upload.retry()) photo.upload.submit(photo.file);
            }}
          >
            다시 올리기
          </Button>
        ) : null}
        {onRemove ? <Button onClick={onRemove}>사진 빼기</Button> : null}
      </div>
    </div>
  );
}
