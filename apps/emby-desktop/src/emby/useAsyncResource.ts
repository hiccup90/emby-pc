import { useCallback, useEffect, useRef, useState } from "react";
import { describeEmbyError, withTimeout } from "./client";
import { scheduleRequest } from "./requestQueue";

export type AsyncStatus = "idle" | "loading" | "ready" | "error";

export interface AsyncResource<T> {
  status: AsyncStatus;
  data: T | null;
  error: string | null;
  /** True while a request is in flight, a background refresh included. */
  pending: boolean;
  /** True while existing data is on screen and a refresh is still in flight. */
  revalidating: boolean;
  reload: () => void;
}

export interface AsyncResourceOptions<T> {
  /** When false the hook stays idle and clears its data. Defaults to true. */
  enabled?: boolean;
  /** Fallback text used when the error has no message. */
  fallbackError?: string;
  /**
   * Keep results in the shared browse cache under `key` and paint the cached
   * value before revalidating it. Callers only opt in where a stale copy is
   * useful on screen (home rows, search, filter options); settings reads stay
   * uncached.
   */
  cache?: boolean;
  /** How long a cached entry is served without a background refresh. */
  cacheMaxAgeMs?: number;
  /** Data to render before the first response; not written to the cache. */
  seed?: T | null;
  /** Changing this revalidates even when the cached copy is still fresh. */
  refreshKey?: number | string;
}

export const DEFAULT_CACHE_MAX_AGE_MS = 30_000;

// ---- shared browse cache ---------------------------------------------------

export interface CacheEntry<T = unknown> {
  /** Key without the account scope; used for invalidation matching. */
  key: string;
  data: T;
  at: number;
  stale: boolean;
}

/** Hard cap for all cached entries; the per-prefix caps below are tighter. */
const CACHE_MAX_ENTRIES = 120;
/** Bounds for the kinds that can hold a lot: loaded library pages, details. */
const CACHE_MAX_PER_PREFIX: Record<string, number> = {
  lib: 20,
  detail: 30,
  home: 20,
  search: 20,
  filters: 20,
};

/**
 * The signed-in account's namespace. Every storage key is prefixed with it, so
 * two accounts on the same server can never read each other's rows, and a
 * logout/switch clears the map instead of leaving the previous user's data
 * around.
 */
let cacheScope = "signed-out";
const cache = new Map<string, CacheEntry>();

interface CacheListener {
  match: (key: string) => boolean;
  notify: () => void;
}
const cacheListeners = new Set<CacheListener>();

function storageKey(key: string): string {
  return `${cacheScope}|${key}`;
}

export function browseCacheScope(): string {
  return cacheScope;
}

/** Switch the account namespace; a different value drops the old entries. */
export function setBrowseCacheScope(scope: string): void {
  if (scope === cacheScope) return;
  cacheScope = scope;
  cache.clear();
}

export function clearBrowseCache(): void {
  cache.clear();
}

/** Read without changing freshness; refreshes the LRU order. */
export function cacheRead<T>(key: string): CacheEntry<T> | null {
  const storage = storageKey(key);
  const entry = cache.get(storage);
  if (!entry) return null;
  cache.delete(storage);
  cache.set(storage, entry);
  return entry as CacheEntry<T>;
}

/**
 * Write a response under the scope captured when the request started. A late
 * response from another account (or after logout) is dropped, never written
 * into the new account's namespace.
 */
export function cacheWrite<T>(scope: string, key: string, data: T): void {
  if (scope !== cacheScope) return;
  const storage = storageKey(key);
  cache.delete(storage);
  cache.set(storage, { key, data, at: Date.now(), stale: false });
  trimCache();
}

/** Mark one entry stale after a failed refresh; its data stays readable. */
export function cacheMarkStale(scope: string, key: string): void {
  if (scope !== cacheScope) return;
  const entry = cache.get(storageKey(key));
  if (entry) entry.stale = true;
}

export function cacheIsFresh(entry: CacheEntry, maxAgeMs: number): boolean {
  return !entry.stale && Date.now() - entry.at < maxAgeMs;
}

/**
 * Mark matching entries stale and tell mounted cached hooks to revalidate.
 * Stale entries stay readable: a page opened after playback still paints the
 * previous data and refreshes it in the background instead of flashing a
 * skeleton or losing its loaded pages.
 */
export function invalidateBrowseCache(match: (key: string) => boolean = () => true): void {
  const matched: string[] = [];
  for (const entry of cache.values()) {
    if (!match(entry.key)) continue;
    entry.stale = true;
    matched.push(entry.key);
  }
  if (matched.length === 0) return;
  for (const listener of [...cacheListeners]) {
    if (matched.some((key) => listener.match(key))) listener.notify();
  }
}

/** Subscribe a mounted cached resource to invalidations of the keys it owns. */
export function subscribeCacheInvalidation(
  match: (key: string) => boolean,
  notify: () => void,
): () => void {
  const listener: CacheListener = { match, notify };
  cacheListeners.add(listener);
  return () => {
    cacheListeners.delete(listener);
  };
}

function trimPrefix(prefix: string, limit: number): void {
  const keys: string[] = [];
  for (const [storage, entry] of cache) {
    if (entry.key.startsWith(`${prefix}:`)) keys.push(storage);
  }
  for (let index = 0; index < keys.length - limit; index += 1) {
    cache.delete(keys[index]);
  }
}

function trimCache(): void {
  for (const [prefix, limit] of Object.entries(CACHE_MAX_PER_PREFIX)) {
    trimPrefix(prefix, limit);
  }
  while (cache.size > CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
}

interface AsyncState<T> {
  data: T | null;
  status: AsyncStatus;
  error: string | null;
  revalidating: boolean;
}

/**
 * One shared async resource state machine: loading/error/ready + retry,
 * request-queue admission and cancellation on key change or unmount. `key` is
 * a plain string so callers do not need to memoize a dependency array;
 * changing it starts a new request.
 *
 * With `cache: true` it becomes stale-while-revalidate: a cached copy is
 * painted synchronously, refreshed in the background when older than
 * `cacheMaxAgeMs`, and kept on screen if that refresh fails (the error is
 * exposed alongside the data).
 */
export function useAsyncResource<T>(
  load: (isCancelled: () => boolean) => Promise<T>,
  key: string,
  options: AsyncResourceOptions<T> = {},
): AsyncResource<T> {
  const {
    enabled = true,
    fallbackError = "加载失败，请稍后重试。",
    cache: cacheEnabled = false,
    cacheMaxAgeMs = DEFAULT_CACHE_MAX_AGE_MS,
    seed = null,
    refreshKey = 0,
  } = options;
  const loadRef = useRef(load);
  loadRef.current = load;
  const [reloadToken, setReloadToken] = useState(0);
  const [invalidateToken, setInvalidateToken] = useState(0);
  const [state, setState] = useState<AsyncState<T>>(() => {
    if (!enabled) return { data: null, status: "idle", error: null, revalidating: false };
    if (cacheEnabled) {
      const entry = cacheRead<T>(key);
      if (entry) return { data: entry.data, status: "ready", error: null, revalidating: false };
    }
    if (seed !== null) return { data: seed, status: "ready", error: null, revalidating: false };
    return { data: null, status: "loading", error: null, revalidating: false };
  });
  const stateRef = useRef(state);
  stateRef.current = state;

  // A watched/favorite change or a player exit marks user-state entries stale;
  // a mounted cached hook refreshes right away instead of waiting for the next
  // mount.
  useEffect(() => {
    if (!cacheEnabled || !enabled) return undefined;
    return subscribeCacheInvalidation(
      (candidate) => candidate === key,
      () => setInvalidateToken((value) => value + 1),
    );
  }, [cacheEnabled, enabled, key]);

  /** What the previous effect run saw; distinguishes a new key from a retry. */
  const seenRef = useRef<{
    key: string;
    refreshKey: number | string;
    reloadToken: number;
    invalidateToken: number;
  } | null>(null);

  useEffect(() => {
    if (!enabled) {
      seenRef.current = null;
      setState({ data: null, status: "idle", error: null, revalidating: false });
      return undefined;
    }

    const previous = seenRef.current;
    const sameKey = previous?.key === key;
    const forced =
      sameKey &&
      (previous?.refreshKey !== refreshKey ||
        previous?.reloadToken !== reloadToken ||
        previous?.invalidateToken !== invalidateToken);
    seenRef.current = { key, refreshKey, reloadToken, invalidateToken };

    // Captured before the request: a response that lands after the account
    // changed must not be written (cacheWrite) or painted.
    const scope = browseCacheScope();
    const entry = cacheEnabled ? cacheRead<T>(key) : null;

    let data: T | null;
    if (entry) data = entry.data;
    else if (!sameKey) data = seed;
    else data = stateRef.current.data;

    // Paint the cached copy (or the seed) at once; only a request with nothing
    // to show falls back to the full loading state.
    if (!sameKey || entry) {
      setState({
        data,
        status: data !== null ? "ready" : "loading",
        error: null,
        revalidating: false,
      });
    }

    const fresh = entry !== null && cacheIsFresh(entry, cacheMaxAgeMs);
    if (fresh && !forced) return undefined;

    setState((current) =>
      current.data !== null
        ? { ...current, revalidating: true }
        : { ...current, status: "loading", error: null, revalidating: false },
    );

    let cancelled = false;
    void withTimeout(scheduleRequest(() => loadRef.current(() => cancelled)))
      .then((next) => {
        if (cancelled) return;
        if (cacheEnabled) {
          if (scope !== browseCacheScope()) return;
          cacheWrite(scope, key, next);
        }
        setState({ data: next, status: "ready", error: null, revalidating: false });
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        const message = describeEmbyError(reason, fallbackError);
        setState((current) =>
          current.data !== null
            ? { ...current, status: "ready", error: message, revalidating: false }
            : { data: null, status: "error", error: message, revalidating: false },
        );
      });

    return () => {
      cancelled = true;
    };
  }, [
    cacheEnabled,
    cacheMaxAgeMs,
    enabled,
    fallbackError,
    invalidateToken,
    key,
    refreshKey,
    reloadToken,
    seed,
  ]);

  const reload = useCallback(() => setReloadToken((value) => value + 1), []);

  return {
    status: state.status,
    data: state.data,
    error: state.error,
    pending: state.status === "loading" || state.revalidating,
    revalidating: state.revalidating,
    reload,
  };
}
