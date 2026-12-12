import { photoUrl } from "./owner-order-detail-api";

export function signedPhoto({ url }: { url: string }) {
  if (!photoUrl(url)) return false;
  const query = new URL(url).searchParams;
  return /^[1-9][0-9]{0,11}$/.test(query.get("exp") ?? "") && /^[0-9a-f]{32,64}$/.test(query.get("sig") ?? "");
}
