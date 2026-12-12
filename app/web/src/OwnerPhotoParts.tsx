import { type ReactNode, useState } from "react";
import type { ShopLicenseProps } from "./ShopLicense";
import { OwnerLayout } from "./ui";
import "./owner-photos.css";

export interface OwnerPhotoProps extends ShopLicenseProps {
  readonly shopId: string;
}

export function PhotosLayout({
  props,
  screen,
  title,
  children,
}: {
  props: OwnerPhotoProps;
  screen: string;
  title: string;
  children: ReactNode;
}) {
  const blocked = sessionBlocked(props);
  return (
    <OwnerLayout
      screen={screen}
      title={title}
      back="/owner/shop"
      onNavigate={(href, event) => {
        if (blocked || !(event.metaKey || event.ctrlKey || event.shiftKey || event.altKey)) {
          event.preventDefault();
          if (!blocked) props.onNavigate(href);
        }
      }}
      shopName={blocked ? "" : props.shopName}
      busy={blocked}
    >
      <div className="owner-photo-screen">{children}</div>
    </OwnerLayout>
  );
}

export function sessionBlocked(props: OwnerPhotoProps) {
  return Boolean(props.sessionChecking || props.sessionFailed || props.logoutPending);
}

export const consentText = {
  consented: "게시 동의",
  not_consented: "동의 안 함",
  withdrawn: "철회",
} as const;

export function SignedThumbnail({ url, alt }: { url: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  return failed ? (
    <span className="owner-photo-thumbnail owner-photo-unavailable">사진을 불러오지 못했어요</span>
  ) : (
    <img
      className="owner-photo-thumbnail"
      src={url}
      alt={alt}
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setFailed(true)}
    />
  );
}
