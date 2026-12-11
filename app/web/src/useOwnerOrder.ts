import { useCallback, useEffect, useRef, useState } from "react";
import { type ApiFailure, CONNECTION_FAILED } from "./api";
import { fetchOwnerOrder } from "./owner-order-detail-api";
import type { Order } from "./owner-order-types";
import type { ShopLicenseProps } from "./ShopLicense";

export type OwnerOrderProps = ShopLicenseProps & { shopId: string; orderId?: string };
export function useOwnerOrder(props: OwnerOrderProps, id: string, retainWhileRechecking = false) {
  const blocked = Boolean(props.sessionChecking || props.sessionFailed || props.logoutPending);
  const key = `${props.shopId}/${id}`;
  const current = useRef({ blocked, key, props });
  current.current = { blocked, key, props };
  const active = useRef<AbortController | null>(null);
  const [loaded, setLoaded] = useState<{ key: string; data: Order; at: number } | null>(null);
  const loadedRef = useRef(loaded);
  loadedRef.current = loaded;
  const [revisionChanged, setRevisionChanged] = useState(false);
  const [loading, setLoading] = useState(true);
  const [failure, setFailure] = useState<ApiFailure | null>(null);
  const read = useCallback(async () => {
    if (current.current.blocked || current.current.key !== key) return;
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setLoading(true);
    setFailure(null);
    if (!retainWhileRechecking) setLoaded(null);
    const stale = () => controller.signal.aborted || current.current.key !== key || current.current.blocked;
    try {
      const result = await fetchOwnerOrder(id, props.shopId, controller.signal);
      if (stale()) return;
      if (result.ok) {
        const prior = loadedRef.current;
        if (prior?.key === key && prior.data.revision !== result.data.revision) setRevisionChanged(true);
        setLoaded({ key, data: result.data, at: Date.now() });
      } else {
        if (result.status === 401 || result.status === 404) setLoaded(null);
        setFailure(result);
        if (result.status === 401) current.current.props.onSessionExpired();
      }
    } catch {
      if (!stale()) setFailure(CONNECTION_FAILED);
    } finally {
      if (active.current === controller) active.current = null;
      if (!stale()) setLoading(false);
    }
  }, [id, key, props.shopId, retainWhileRechecking]);
  useEffect(() => {
    if (blocked) {
      if (!retainWhileRechecking) setLoaded(null);
      setFailure(null);
      setLoading(true);
    } else void read();
    return () => {
      active.current?.abort();
      active.current = null;
    };
  }, [blocked, read, retainWhileRechecking]);
  const retained = loaded?.key === key ? loaded : null;
  const visible = !blocked && !loading && !failure ? retained : null;
  return {
    order: visible?.data ?? null,
    retainedOrder: retainWhileRechecking ? (retained?.data ?? null) : null,
    retainedAt: retained?.at ?? 0,
    revisionChanged,
    at: visible?.at ?? 0,
    loading: blocked || loading,
    failure: blocked ? null : failure,
    read,
    blocked,
  };
}
