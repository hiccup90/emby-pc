import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { fetchEpisodeRun } from "./episodes";
import { describeEmbyError, embyItem, embyItems, embyLogin, embyLogout, embyPlaybackTarget, embyResume, embySessionBoot, embySimilar, embyViews, hasTauriRuntime, onEmbySessionEvent, withTimeout, isSessionReason } from "./client";
import type { EmbyCredentials } from "./client";
import type {
  EmbyItem,
  EmbyItemsRequest,
  EmbyPlaybackTarget,
  EmbySession,
  EmbySessionBoot,
  EmbySessionReason,
  EmbySortOrder,
  EmbyView,
} from "./contract";
import { decorateItem, decorateItems, personPhotoUrls, type DecoratedItem } from "./artwork";
import { LIBRARY_MAX_ITEMS, LIBRARY_PAGE_SIZE, RESUME_LIMIT, includeItemTypesForView, pickDefaultView, viewSupportsTypeFilter } from "./library";
import {
  browseCacheScope,
  cacheIsFresh,
  cacheMarkStale,
  cacheRead,
  cacheWrite,
  invalidateBrowseCache,
  setBrowseCacheScope,
  subscribeCacheInvalidation,
} from "./useAsyncResource";
import { scheduleRequest } from "./requestQueue";

/** A raw item plus resolved poster/thumbnail/backdrop URLs. */
export type EmbyLibraryItem = DecoratedItem<EmbyItem>;

export type EmbyLoadStatus = "idle" | "loading" | "ready" | "error";

/** A local `UserData` change, applied on top of the server's copy. */
export interface UserDataPatch {
  played?: boolean;
  favorite?: boolean;
}

/** Apply a session patch to one item; used by every screen that renders items. */
export function withUserData<T extends EmbyLibraryItem>(
  item: T,
  patch: UserDataPatch | undefined,
): T {
  if (!patch) return item;
  if (patch.played === undefined && patch.favorite === undefined) return item;
  const played = patch.played ?? item.userData.played;
  return {
    ...item,
    userData: {
      ...item.userData,
      ...(patch.played === undefined ? {} : { played: patch.played }),
      ...(patch.favorite === undefined ? {} : { favorite: patch.favorite }),
      // A watched series has nothing left to watch: the rail's unplayed badge
      // reads this count, not `played`, so it has to move with it.
      ...(patch.played === undefined
        ? {}
        : { unplayedItemCount: played ? 0 : item.userData.unplayedItemCount }),
    },
  };
}

export interface EmbyLibraryState {
  status: EmbyLoadStatus;
  /** Load state of the library list itself, independent of the current page. */
  viewsStatus: EmbyLoadStatus;
  /** Why the library list failed; only set while `viewsStatus` is "error". */
  viewsError: string | null;
  view: EmbyView | null;
  views: EmbyView[];
  items: EmbyLibraryItem[];
  resumable: EmbyLibraryItem[];
  /** Session watched/favorite patches, already applied to `items`/`resumable`. */
  userData: Record<string, UserDataPatch>;
  totalItems: number;
  loadingMore: boolean;
  hasMore: boolean;
  error: string | null;
  /** A background refresh of the loaded pages (SWR) is in flight. */
  refreshing: boolean;
  /** Why the last background refresh failed; the loaded pages stay visible. */
  refreshError: string | null;
}

export interface EmbyLibraryController extends EmbyLibraryState {
  /** True only for views the server marks as mixed content (movies + series). */
  supportsTypeFilter: boolean;
  /** Continue-watching load state; the row is best-effort and may stay empty. */
  resumeStatus: EmbyLoadStatus;
  /** Why the continue-watching row is empty, when it is a failure, not a fact. */
  resumeError: string | null;
  selectView: (viewId: string, query?: EmbyLibraryQuery) => void;
  loadMore: () => void;
  reload: () => void;
  /** Re-read the continue-watching row after its request failed. */
  retryResume: () => void;
  refreshResume: () => void;
  /**
   * Record a watched/favorite change for one item. Every screen reads the same
   * map, so a mark made on the detail page shows up in the library grid and the
   * home rows without a refetch.
   */
  applyUserData: (itemId: string, patch: UserDataPatch) => void;
}

/** Emby `SortBy` values offered by the library toolbar. */
export type EmbyLibrarySortBy =
  | "SortName"
  | "ProductionYear"
  | "DateCreated"
  | "CommunityRating";

/** Item type restriction; `"all"` keeps whatever the view contains. */
export type EmbyLibraryItemType = "all" | "Movie" | "Series";

/**
 * Everything the toolbar controls. The hook sends it to the server and keys
 * its page cache by it, so two different queries never share loaded items.
 */
export interface EmbyLibraryQuery {
  sortBy: EmbyLibrarySortBy;
  sortOrder: EmbySortOrder;
  /** Server-side `Filters=IsUnplayed`. */
  unplayedOnly: boolean;
  /** Server-side `Filters=IsFavorite`. */
  favoriteOnly: boolean;
  /** Only applied to genuinely mixed views (see `supportsTypeFilter`). */
  itemType: EmbyLibraryItemType;
  /** Genre ids (`GenreIds`); values in one group are ORed, groups are ANDed. */
  genres: string[];
  /** Tag ids (`TagIds`). */
  tags: string[];
  /** Production years (`Years`). */
  years: number[];
  /** Official rating values (`OfficialRatings`). */
  officialRatings: string[];
}

export const DEFAULT_LIBRARY_QUERY: EmbyLibraryQuery = {
  sortBy: "SortName",
  sortOrder: "Ascending",
  unplayedOnly: false,
  favoriteOnly: false,
  itemType: "all",
  genres: [],
  tags: [],
  years: [],
  officialRatings: [],
};

/**
 * Fill in defaults for a partial/older persisted query. Settings written by an
 * older build do not have the filter arrays, and a persisted query must never
 * make the toolbar read undefined.
 */
export function normalizeLibraryQuery(
  query: Partial<EmbyLibraryQuery> | null | undefined,
): EmbyLibraryQuery {
  if (!query) {
    return {
      ...DEFAULT_LIBRARY_QUERY,
      genres: [],
      tags: [],
      years: [],
      officialRatings: [],
    };
  }
  return {
    sortBy: query.sortBy ?? DEFAULT_LIBRARY_QUERY.sortBy,
    sortOrder: query.sortOrder ?? DEFAULT_LIBRARY_QUERY.sortOrder,
    unplayedOnly: query.unplayedOnly === true,
    favoriteOnly: query.favoriteOnly === true,
    itemType: query.itemType ?? DEFAULT_LIBRARY_QUERY.itemType,
    genres: Array.isArray(query.genres) ? [...query.genres] : [],
    tags: Array.isArray(query.tags) ? [...query.tags] : [],
    years: Array.isArray(query.years)
      ? query.years.filter((year) => Number.isFinite(year))
      : [],
    officialRatings: Array.isArray(query.officialRatings) ? [...query.officialRatings] : [],
  };
}

export function isDefaultLibraryQuery(query: EmbyLibraryQuery): boolean {
  return (
    query.sortBy === DEFAULT_LIBRARY_QUERY.sortBy &&
    query.sortOrder === DEFAULT_LIBRARY_QUERY.sortOrder &&
    query.unplayedOnly === DEFAULT_LIBRARY_QUERY.unplayedOnly &&
    query.favoriteOnly === DEFAULT_LIBRARY_QUERY.favoriteOnly &&
    query.itemType === DEFAULT_LIBRARY_QUERY.itemType &&
    query.genres.length === 0 &&
    query.tags.length === 0 &&
    query.years.length === 0 &&
    query.officialRatings.length === 0
  );
}

/** True when any filter (as opposed to the sort order) narrows the grid. */
export function hasActiveLibraryFilters(query: EmbyLibraryQuery): boolean {
  return (
    query.unplayedOnly ||
    query.favoriteOnly ||
    query.itemType !== "all" ||
    query.genres.length > 0 ||
    query.tags.length > 0 ||
    query.years.length > 0 ||
    query.officialRatings.length > 0
  );
}

/** Number shown on the toolbar's filter badge: one per active condition. */
export function countActiveLibraryFilters(query: EmbyLibraryQuery): number {
  return (
    (query.unplayedOnly ? 1 : 0) +
    (query.favoriteOnly ? 1 : 0) +
    (query.itemType !== "all" ? 1 : 0) +
    query.genres.length +
    query.tags.length +
    query.years.length +
    query.officialRatings.length
  );
}

export interface EmbyLibraryOptions {
  query?: EmbyLibraryQuery;
  /** Items per page; comes from `AppSettings.pageSize`. */
  pageSize?: number;
  /** Persisted toolbar query per view, applied when the boot selects a view. */
  storedQueries?: Record<string, EmbyLibraryQuery>;
  /** Reports the query restored for the boot-selected view. */
  onRestoredQuery?: (query: EmbyLibraryQuery) => void;
}

/**
 * Emby's "mixed content" library. Emby (and Jellyfin) represent it as a view
 * *without* a collection type — the library picker's "Mixed content" entry —
 * while a few servers echo "mixed". Those are the only views whose item types
 * are unknown, which is exactly why the Movie/Series filter exists.
 *
 * An unrecognised collection type (books, photos, musicvideos, boxsets, plugin
 * libraries) is NOT mixed: those views have a known content type of their own.
 */
/** `IncludeItemTypes` for one page request, honouring the mixed-view filter. */
export function includeItemTypesForQuery(
  view: EmbyView,
  itemType: EmbyLibraryItemType,
): string | undefined {
  if (itemType !== "all" && viewSupportsTypeFilter(view)) return itemType;
  // "All" always means "whatever the view holds": a mixed library may contain
  // more than movies and series, and fixed-type views ignore the filter.
  return includeItemTypesForView(view);
}

/** Parameters derived from the toolbar query for one `emby_items` request. */
export type EmbyLibraryRequestParams = Pick<
  EmbyItemsRequest,
  | "includeItemTypes"
  | "filters"
  | "genreIds"
  | "tagIds"
  | "years"
  | "officialRatings"
  | "enableTotalRecordCount"
>;

/**
 * Map the toolbar query to Emby's item query.
 *
 * Emby ORs values within one group and ANDs the groups. `Filters` stays a
 * comma-separated list (IsUnplayed, IsFavorite); the id groups are sent as
 * comma-separated strings and the Rust layer turns official ratings into the
 * `|`-joined form Emby's own web client sends.
 */
export function libraryRequestParams(
  query: EmbyLibraryQuery,
  view: EmbyView,
  enableTotalRecordCount: boolean,
): EmbyLibraryRequestParams {
  const includeItemTypes = includeItemTypesForQuery(view, query.itemType);
  const filters = [
    query.unplayedOnly ? "IsUnplayed" : null,
    query.favoriteOnly ? "IsFavorite" : null,
  ].filter((value): value is string => value !== null);
  return {
    ...(includeItemTypes ? { includeItemTypes } : {}),
    ...(filters.length > 0 ? { filters: filters.join(",") } : {}),
    ...(query.genres.length > 0 ? { genreIds: query.genres.join(",") } : {}),
    ...(query.tags.length > 0 ? { tagIds: query.tags.join(",") } : {}),
    ...(query.years.length > 0 ? { years: query.years.join(",") } : {}),
    ...(query.officialRatings.length > 0
      ? { officialRatings: query.officialRatings.join(",") }
      : {}),
    enableTotalRecordCount,
  };
}

function normalizePageSize(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return LIBRARY_PAGE_SIZE;
  const size = Math.floor(value);
  return size > 0 ? size : LIBRARY_PAGE_SIZE;
}

/** Stable string for one query + page size; used as the cache key prefix. */
function libraryQuerySignature(query: EmbyLibraryQuery, pageSize: number): string {
  // Arrays are compared as sets: the order the user clicked them never changes
  // which results the server returns.
  return JSON.stringify([
    query.sortBy,
    query.sortOrder,
    query.unplayedOnly,
    query.favoriteOnly,
    query.itemType,
    [...query.genres].sort(),
    [...query.tags].sort(),
    [...query.years].sort((a, b) => a - b),
    [...query.officialRatings].sort(),
    pageSize,
  ]);
}

function cacheKeyFor(viewId: string, signature: string): string {
  return `${viewId}::${signature}`;
}

/** How long a cached library page / detail is served without revalidating. */
const BROWSE_CACHE_MAX_AGE_MS = 30_000;

interface LibrarySnapshot {
  items: EmbyLibraryItem[];
  total: number;
}

function librarySnapshotKey(viewId: string, signature: string): string {
  return `lib:${viewId}:${signature}`;
}

/** Cache keys whose content can change when played/favorite changes. */
function isUserStateCacheKey(key: string): boolean {
  return (
    key.startsWith("detail:") ||
    key.startsWith("lib:") ||
    key.startsWith("home:") ||
    key.startsWith("search:")
  );
}

/**
 * Mark everything that depends on watched/favorite/progress state stale.
 * Used when leaving playback and after a played/favorite change elsewhere:
 * mounted cached hooks and the library grid revalidate, while every screen
 * still paints the stale copy it already had.
 */
export function invalidateUserStateCaches(): void {
  invalidateBrowseCache(isUserStateCacheKey);
}

/** Single boot/session state machine shared by the shell and the login page. */
export type EmbySessionState =
  | { status: "booting" }
  | { status: "signedIn"; session: EmbySession }
  | {
      status: "signedOut";
      reason: EmbySessionReason;
      lastServer: string | null;
      lastUserName: string | null;
    };

/** One shape for "not signed in", used everywhere the state is set. */
function signedOut(
  reason: EmbySessionReason,
  lastServer: string | null = null,
  lastUserName: string | null = null,
): EmbySessionState {
  return { status: "signedOut", reason, lastServer, lastUserName };
}

export interface EmbySessionController {
  state: EmbySessionState;
  /** Convenience for screens that only render while signed in. */
  session: EmbySession | null;
  loginPending: boolean;
  logoutPending: boolean;
  loginError: string | null;
  signIn: (credentials: EmbyCredentials) => Promise<boolean>;
  signOut: () => Promise<void>;
  /** Retry the startup boot with force=true (bypasses the backend's cache). */
  retryBoot: () => Promise<void>;
  clearLoginError: () => void;
}

export interface EmbyDetailState {
  item: EmbyLibraryItem | null;
  /** Cast/crew photo URLs by person id; filled after the item has loaded. */
  photos: Record<string, string>;
  /** No item to show yet and the first read is in flight. */
  loading: boolean;
  /** The item is on screen and a background refresh is in flight. */
  refreshing: boolean;
  error: string | null;
  reload: () => void;
}

export interface EmbyEpisodesState {
  items: EmbyLibraryItem[];
  loading: boolean;
  error: string | null;
  reload: () => void;
}

export interface PlaybackLauncher {
  pending: boolean;
  error: string | null;
  launch: (itemId: string, startSeconds?: number, signal?: AbortSignal) => Promise<EmbyPlaybackTarget | null>;
  clearError: () => void;
}

interface ViewCache {
  items: EmbyLibraryItem[];
  total: number;
  status: EmbyLoadStatus;
  /** Blocking/append error; a failed background refresh uses `refreshError`. */
  error: string | null;
  refreshError: string | null;
  loadingMore: boolean;
  refreshing: boolean;
}

function readyCache(items: EmbyLibraryItem[], total: number): ViewCache {
  return {
    items,
    total,
    status: "ready",
    error: null,
    refreshError: null,
    loadingMore: false,
    refreshing: false,
  };
}

interface LibraryStore {
  views: EmbyView[];
  viewsStatus: EmbyLoadStatus;
  viewsError: string | null;
  viewId: string | null;
  /** Cache is keyed by view id + query signature (see `cacheKeyFor`). */
  cache: Record<string, ViewCache>;
  /** Signature of the query the cached pages belong to. */
  queryKey: string;
  resumable: EmbyLibraryItem[];
  resumeStatus: EmbyLoadStatus;
  resumeError: string | null;
  /**
   * Watched/favorite changes made in this session, by item id. One map for the
   * whole app: the detail page writes it, every screen reads it, so a mark is
   * visible in the library grid and the home rows without a refetch.
   */
  userData: Record<string, UserDataPatch>;
}

function emptyStore(): LibraryStore {
  return {
    views: [],
    viewsStatus: "idle",
    viewsError: null,
    viewId: null,
    cache: {},
    queryKey: "",
    resumable: [],
    userData: {},
    resumeStatus: "idle",
    resumeError: null,
  };
}

function plainLibraryItem(item: EmbyItem): EmbyLibraryItem {
  return decorateItem(item);
}

/** Map a structured command error to a session reason; unknown errors are server errors. */
function sessionReasonFromError(error: unknown): EmbySessionReason {
  if (typeof error !== "object" || error === null) return "server_error";
  const reason = (error as { reason?: unknown }).reason;
  return isSessionReason(reason) ? reason : "server_error";
}

export function useEmbySession(): EmbySessionController {
  const desktop = hasTauriRuntime();
  const [state, setState] = useState<EmbySessionState>(() =>
    desktop
      ? { status: "booting" }
      : signedOut("none", null, null),
  );
  const authPending = useRef(false);
  const [loginPending, setLoginPending] = useState(false);
  const [logoutPending, setLogoutPending] = useState(false);
  const [loginError, setLoginError] = useState<string | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;

  const applyBootResult = useCallback((result: EmbySessionBoot) => {
    if (result.status === "signedIn" && result.session) {
      // Cache entries are namespaced by server+user; switching the signed-in
      // account drops the previous user's entries before any hook reads them.
      setBrowseCacheScope(`${result.session.serverUrl}|${result.session.userId}`);
      setState({ status: "signedIn", session: result.session });
      return;
    }
    setBrowseCacheScope("signed-out");
    setState(signedOut(result.reason, result.lastServer ?? null, result.lastUserName ?? null));
  }, []);

  // One startup boot: the backend owns retry/backoff and single-flight; the UI
  // shows BootScreen until it resolves.
  useEffect(() => {
    if (!desktop) {
      setState(signedOut("none", null, null));
      return undefined;
    }

    let cancelled = false;
    setState({ status: "booting" });
    void embySessionBoot()
      .then((result) => {
        if (!cancelled) applyBootResult(result);
      })
      .catch((reason: unknown) => {
        if (cancelled) return;
        setBrowseCacheScope("signed-out");
        setState(signedOut(sessionReasonFromError(reason), null, null));
      });
    return () => {
      cancelled = true;
    };
  }, [applyBootResult, desktop]);

  // The backend emits this only after a running command confirmed the token is
  // rejected. Keep prefill hints from the in-memory session before dropping it.
  useEffect(() => {
    if (!desktop) return undefined;
    let disposed = false;
    let stop: (() => void) | null = null;
    void onEmbySessionEvent((event) => {
      if (disposed) return;
      const current = stateRef.current;
      const session = current.status === "signedIn" ? current.session : null;
      setBrowseCacheScope("signed-out");
      setState({
        status: "signedOut",
        reason: event.reason,
        lastServer:
          session?.serverUrl ??
          (current.status === "signedOut" ? current.lastServer : null),
        lastUserName:
          session?.userName ??
          (current.status === "signedOut" ? current.lastUserName : null),
      });
      setLoginError(event.reason === "storage_error" ? event.message : null);
      // An explicit logout may still be clearing local credentials. Its
      // own finally block releases the login/retry guard.
    })
      .then((unlisten) => {
        if (disposed) unlisten();
        else stop = unlisten;
      })
      .catch((reason: unknown) => {
        console.warn("[emby] could not subscribe to session events", reason);
      });
    return () => {
      disposed = true;
      stop?.();
    };
  }, [desktop]);

  const retryBoot = useCallback(async (): Promise<void> => {
    if (!desktop || authPending.current || stateRef.current.status !== "signedOut") return;
    authPending.current = true;
    const previous = stateRef.current;
    const lastServer = previous.status === "signedOut" ? previous.lastServer : null;
    const lastUserName = previous.status === "signedOut" ? previous.lastUserName : null;
    setState({ status: "booting" });
    setLoginError(null);
    try {
      applyBootResult(await embySessionBoot(true));
    } catch (reason) {
      setBrowseCacheScope("signed-out");
      setState({
        status: "signedOut",
        reason: sessionReasonFromError(reason),
        lastServer,
        lastUserName,
      });
    } finally {
      authPending.current = false;
    }
  }, [applyBootResult, desktop]);

  const signIn = useCallback(
    async (credentials: EmbyCredentials): Promise<boolean> => {
      if (authPending.current || stateRef.current.status !== "signedOut") return false;
      setLoginError(null);
      if (!hasTauriRuntime()) {
        setLoginError("预览模式：需要 Tauri 桌面环境连接 Emby。");
        return false;
      }

      authPending.current = true;
      setLoginPending(true);
      try {
        const next = await embyLogin(credentials);
        setBrowseCacheScope(`${next.serverUrl}|${next.userId}`);
        setState({ status: "signedIn", session: next });
        return true;
      } catch (reason) {
        setLoginError(
          describeEmbyError(reason, "登录失败，请检查服务器地址与凭据。"),
        );
        return false;
      } finally {
        authPending.current = false;
        setLoginPending(false);
      }
    },
    [],
  );

  const signOut = useCallback(async (): Promise<void> => {
    if (authPending.current) return;
    authPending.current = true;
    setLogoutPending(true);
    const previous = stateRef.current;
    const session = previous.status === "signedIn" ? previous.session : null;
    try {
      if (hasTauriRuntime()) await embyLogout();
      setBrowseCacheScope("signed-out");
      setState(signedOut("none", session?.serverUrl ?? null, session?.userName ?? null));
      setLoginError(null);
    } catch (reason) {
      setBrowseCacheScope("signed-out");
      setState(signedOut(sessionReasonFromError(reason), session?.serverUrl ?? null, session?.userName ?? null));
      setLoginError("未能确认本地登录凭据已删除，重启后可能自动登录。请检查文件权限后重试。");
    } finally {
      authPending.current = false;
      setLogoutPending(false);
    }
  }, []);

  const clearLoginError = useCallback(() => setLoginError(null), []);

  return {
    state,
    session: state.status === "signedIn" ? state.session : null,
    loginPending,
    logoutPending,
    loginError,
    signIn,
    signOut,
    retryBoot,
    clearLoginError,
  };
}

export function useEmbyLibrary(
  session: EmbySession | null,
  enabled: boolean,
  options: EmbyLibraryOptions = {},
): EmbyLibraryController {
  const desktop = hasTauriRuntime();
  const [store, setStore] = useState<LibraryStore>(emptyStore);
  const storeRef = useRef<LibraryStore>(store);
  const generationRef = useRef(0);
  const requestsRef = useRef<Set<string>>(new Set());
  const resumeRequestRef = useRef(0);
  const [reloadToken, setReloadToken] = useState(0);

  const query = options.query ?? DEFAULT_LIBRARY_QUERY;
  const pageSize = normalizePageSize(options.pageSize);
  const querySignature = libraryQuerySignature(query, pageSize);
  const queryRef = useRef({ query, pageSize });
  queryRef.current = { query, pageSize };
  const querySignatureRef = useRef(querySignature);
  querySignatureRef.current = querySignature;
  const storedQueriesRef = useRef(options.storedQueries ?? {});
  storedQueriesRef.current = options.storedQueries ?? {};
  const onRestoredQueryRef = useRef(options.onRestoredQuery);
  onRestoredQueryRef.current = options.onRestoredQuery;

  const updateStore = useCallback(
    (updater: (current: LibraryStore) => LibraryStore) => {
      setStore((current) => {
        const next = updater(current);
        storeRef.current = next;
        return next;
      });
    },
    [],
  );

  /**
   * Load one range of the current query.
   *
   * `replace` fetches a fresh first page (boot, forced reload), `append` adds
   * the next page and `revalidate` refreshes the already loaded range in place
   * (SWR and user-state invalidation) so the grid keeps its items and scroll.
   * A non-forced `replace` first paints the cached snapshot and only refreshes
   * it when stale.
   */
  const fetchViewPage = useCallback(
    async (
      view: EmbyView,
      mode: "replace" | "append" | "revalidate",
      queryOverride?: EmbyLibraryQuery,
      pageSizeOverride?: number,
      force = false,
    ) => {
      const { query: currentQuery, pageSize: currentPageSize } = queryRef.current;
      const activeQuery = queryOverride ?? currentQuery;
      const activePageSize = pageSizeOverride ?? currentPageSize;
      const signature = libraryQuerySignature(activeQuery, activePageSize);
      const key = cacheKeyFor(view.id, signature);
      const snapshotKey = librarySnapshotKey(view.id, signature);
      const scope = browseCacheScope();
      const generation = generationRef.current;
      const requestKey = `${generation}:${key}`;
      if (requestsRef.current.has(requestKey)) return;

      const existing = storeRef.current.cache[key];
      let effectiveMode = mode;
      let baseItems = existing?.items ?? [];
      let baseTotal = existing?.total ?? 0;

      if (mode === "replace" && !force) {
        // Re-entering a view or re-applying a query: show the pages this
        // session already loaded, and refresh them in the background only
        // when they are stale.
        const snapshot = cacheRead<LibrarySnapshot>(snapshotKey);
        if (snapshot) {
          baseItems = snapshot.data.items;
          baseTotal = snapshot.data.total;
          updateStore((current) => ({
            ...current,
            cache: { ...current.cache, [key]: readyCache(baseItems, baseTotal) },
          }));
          if (cacheIsFresh(snapshot, BROWSE_CACHE_MAX_AGE_MS)) return;
          effectiveMode = "revalidate";
        } else if (existing?.status === "ready" && existing.items.length > 0) {
          baseItems = existing.items;
          baseTotal = existing.total;
          effectiveMode = "revalidate";
        }
      }

      const startIndex = effectiveMode === "append" ? existing?.items.length ?? 0 : 0;
      if (effectiveMode === "append") {
        if (!existing || existing.status !== "ready" || existing.loadingMore || existing.refreshing) return;
        baseItems = existing.items;
        baseTotal = existing.total;
        if (startIndex >= Math.min(baseTotal, LIBRARY_MAX_ITEMS)) return;
      } else if (effectiveMode === "revalidate" && existing?.loadingMore) {
        return;
      }

      requestsRef.current.add(requestKey);
      updateStore((current) => {
        const previous = current.cache[key];
        if (effectiveMode === "append") {
          return {
            ...current,
            cache: {
              ...current.cache,
              [key]: {
                items: previous?.items ?? [],
                total: previous?.total ?? 0,
                status: "ready",
                error: null,
                refreshError: null,
                loadingMore: true,
                refreshing: false,
              },
            },
          };
        }
        if (effectiveMode === "revalidate") {
          return {
            ...current,
            cache: {
              ...current.cache,
              [key]: {
                items: previous?.items ?? [],
                total: previous?.total ?? 0,
                status: "ready",
                error: null,
                refreshError: null,
                loadingMore: false,
                refreshing: true,
              },
            },
          };
        }
        // Forced first page: keep the pages on screen while the new copy loads.
        return {
          ...current,
          cache: {
            ...current.cache,
            [key]: {
              items: previous?.items ?? [],
              total: previous?.total ?? 0,
              status: "loading",
              error: null,
              refreshError: null,
              loadingMore: false,
              refreshing: false,
            },
          },
        };
      });

      try {
        // Revalidate asks for everything already loaded in one request, so a
        // filtered list stays consistent (items that no longer match really
        // disappear) while the loaded pages are kept.
        const limit =
          effectiveMode === "revalidate"
            ? Math.min(LIBRARY_MAX_ITEMS, Math.max(activePageSize, baseItems.length))
            : activePageSize;
        const page = await scheduleRequest(() =>
          embyItems({
            parentId: view.id,
            recursive: true,
            sortBy: activeQuery.sortBy,
            sortOrder: activeQuery.sortOrder,
            limit,
            startIndex,
            ...libraryRequestParams(activeQuery, view, true),
          }),
        );
        // The thumbnail view needs both sources Emby's own client uses:
        // Thumb first, then the 16:9 Backdrop. Never crop the poster.
        const decorated = decorateItems(page.items);
        if (generation !== generationRef.current || scope !== browseCacheScope()) return;

        let items = decorated;
        let total = page.totalRecordCount;
        if (effectiveMode === "append") {
          const seen = new Set(baseItems.map((item) => item.id));
          const merged = [...baseItems];
          for (const item of decorated) {
            if (seen.has(item.id)) continue;
            seen.add(item.id);
            merged.push(item);
          }
          const stalled = merged.length === baseItems.length;
          items = merged;
          total = stalled ? merged.length : page.totalRecordCount;
        }
        cacheWrite(scope, snapshotKey, { items, total });
        updateStore((current) => ({
          ...current,
          cache: { ...current.cache, [key]: readyCache(items, total) },
        }));
      } catch (reason) {
        if (generation !== generationRef.current || scope !== browseCacheScope()) return;
        const message = describeEmbyError(reason, "无法加载媒体库内容。");
        cacheMarkStale(scope, snapshotKey);
        updateStore((current) => {
          const previous = current.cache[key];
          const kept = previous?.items ?? [];
          if (effectiveMode === "append") {
            return {
              ...current,
              cache: {
                ...current.cache,
                [key]: {
                  items: kept,
                  total: previous?.total ?? 0,
                  status: "ready",
                  error: message,
                  refreshError: previous?.refreshError ?? null,
                  loadingMore: false,
                  refreshing: false,
                },
              },
            };
          }
          if (kept.length > 0) {
            // Keep the loaded pages on screen; the notice below the grid offers
            // the retry instead of replacing the page.
            return {
              ...current,
              cache: {
                ...current.cache,
                [key]: {
                  items: kept,
                  total: previous?.total ?? 0,
                  status: "ready",
                  error: null,
                  refreshError: message,
                  loadingMore: false,
                  refreshing: false,
                },
              },
            };
          }
          return {
            ...current,
            cache: {
              ...current.cache,
              [key]: {
                items: [],
                total: 0,
                status: "error",
                error: message,
                refreshError: null,
                loadingMore: false,
                refreshing: false,
              },
            },
          };
        });
      } finally {
        requestsRef.current.delete(requestKey);
      }
    },
    [updateStore],
  );

  useEffect(() => {
    if (!enabled || !session || !desktop) {
      generationRef.current += 1;
      requestsRef.current.clear();
      const empty = emptyStore();
      storeRef.current = empty;
      setStore(empty);
      return;
    }

    const generation = ++generationRef.current;
    requestsRef.current.clear();
    const loading = {
      ...emptyStore(),
      viewsStatus: "loading" as const,
      resumeStatus: "loading" as const,
      queryKey: querySignatureRef.current,
    };
    storeRef.current = loading;
    setStore(loading);

    const load = async () => {
      try {
        const [viewsResult, resumeResult] = await Promise.allSettled([
          withTimeout(scheduleRequest(() => embyViews())),
          withTimeout(scheduleRequest(() => embyResume({ limit: RESUME_LIMIT }))),
        ]);
        if (generation !== generationRef.current) return;
        if (viewsResult.status === "rejected") throw viewsResult.reason;

        let resumable: EmbyLibraryItem[] = [];
        let resumeFailure: string | null = null;
        if (resumeResult.status === "fulfilled") {
          resumable = decorateItems(resumeResult.value.items);
          if (generation !== generationRef.current) return;
        } else {
          console.warn("[emby] continue-watching request failed", resumeResult.reason);
          resumeFailure = describeEmbyError(
            resumeResult.reason,
            "无法读取继续观看列表。",
          );
        }

        const views = viewsResult.value;
        const view = pickDefaultView(views);
        const restoredQuery = view ? storedQueriesRef.current[view.id] : undefined;
        if (restoredQuery) {
          // Resolve the saved query before the first page request. Applying it
          // after boot used to fetch page 0 twice (defaults, then saved).
          const restored = normalizeLibraryQuery(restoredQuery);
          queryRef.current = { query: restored, pageSize };
          querySignatureRef.current = libraryQuerySignature(restored, pageSize);
          onRestoredQueryRef.current?.(restored);
        }
        updateStore((current) => ({
          ...current,
          views,
          viewsStatus: "ready",
          viewsError: null,
          viewId: view?.id ?? null,
          // The first page is fetched with `queryRef`, which may have just
          // been replaced by the stored query; keep the store's signature in
          // sync or the query effect would fetch page 0 again.
          queryKey: querySignatureRef.current,
          resumable,
          resumeStatus: resumeFailure ? "error" : "ready",
          resumeError: resumeFailure,
        }));

        if (view) await fetchViewPage(view, "replace");
      } catch (reason) {
        if (generation !== generationRef.current) return;
        updateStore((current) => ({
          ...current,
          viewsStatus: "error",
          viewsError: describeEmbyError(reason, "无法读取 Emby 媒体库列表。"),
          resumeStatus: "ready",
        }));
      }
    };

    void load();
    return () => {
      if (generationRef.current === generation) generationRef.current += 1;
    };
  }, [desktop, enabled, fetchViewPage, reloadToken, session, updateStore]);

  // A sort/filter/pageSize change is a new server query: drop the pages that
  // were loaded under the old signature and fetch page 0 again. Views are
  // untouched, so the sidebar and the selected tab survive.
  useEffect(() => {
    const current = storeRef.current;
    if (current.queryKey === querySignature) return;
    const view = current.views.find((candidate) => candidate.id === current.viewId) ?? null;
    if (current.viewsStatus !== "ready" || !view) {
      // Boot/reload is still running (settings arrive asynchronously, so a new
      // page size can land mid-boot). Do not touch the in-flight generation —
      // just record the signature: the running boot reads the newest query from
      // the ref when it eventually fetches page 0.
      updateStore((state) => ({ ...state, queryKey: querySignature }));
      return;
    }
    requestsRef.current.clear();
    generationRef.current += 1;
    // Paint the snapshot for the new query at once when this session has one;
    // `fetchViewPage` only refreshes it when it is stale.
    const snapshot = cacheRead<LibrarySnapshot>(
      librarySnapshotKey(view.id, querySignature),
    );
    updateStore((state) => ({
      ...state,
      cache: {
        [cacheKeyFor(view.id, querySignature)]: snapshot
          ? readyCache(snapshot.data.items, snapshot.data.total)
          : {
              items: [],
              total: 0,
              status: "loading",
              error: null,
              refreshError: null,
              loadingMore: false,
              refreshing: false,
            },
      },
      queryKey: querySignature,
    }));
    void fetchViewPage(view, "replace");
  }, [fetchViewPage, querySignature, updateStore]);

  const selectView = useCallback(
    (viewId: string, nextQuery?: EmbyLibraryQuery) => {
      const current = storeRef.current;
      const view = current.views.find((candidate) => candidate.id === viewId);
      if (!view) return;
      const activeQuery = nextQuery ?? queryRef.current.query;
      const activePageSize = nextQuery ? pageSize : queryRef.current.pageSize;
      const signature = libraryQuerySignature(activeQuery, activePageSize);
      if (nextQuery) {
        // The shell sets its query state in the same tick; update the refs now
        // so the fetch below does not read the previous library's query.
        queryRef.current = { query: activeQuery, pageSize: activePageSize };
        querySignatureRef.current = signature;
      }
      updateStore((state) => ({
        ...state,
        viewId,
        ...(nextQuery ? { queryKey: signature } : {}),
      }));
      // `fetchViewPage` paints the cached snapshot immediately and only
      // revalidates when it is stale, so re-entering a view keeps its loaded
      // pages on screen instead of refetching from scratch.
      void fetchViewPage(
        view,
        "replace",
        nextQuery ? activeQuery : undefined,
        nextQuery ? activePageSize : undefined,
      );
    },
    [fetchViewPage, pageSize, updateStore],
  );

  const loadMore = useCallback(() => {
    const current = storeRef.current;
    const view = current.views.find((candidate) => candidate.id === current.viewId);
    const cache = current.viewId
      ? current.cache[cacheKeyFor(current.viewId, querySignatureRef.current)]
      : undefined;
    if (!view || !cache || cache.status !== "ready" || cache.loadingMore || cache.refreshing) {
      return;
    }
    // A failed append keeps the loaded pages and is retried by appending, not
    // by `reload` (which would discard them). Blocking errors have no items
    // and are handled by the page-level reload instead.
    if (cache.error && cache.items.length === 0) return;
    if (!cache.error) {
      if (cache.items.length >= cache.total) return;
      if (cache.items.length >= LIBRARY_MAX_ITEMS) return;
    }
    void fetchViewPage(view, "append");
  }, [fetchViewPage]);

  const reload = useCallback(() => {
    const current = storeRef.current;
    if (current.viewsStatus === "error" || current.views.length === 0) {
      setReloadToken((value) => value + 1);
      return;
    }
    const currentView = current.views.find(
      (candidate) => candidate.id === current.viewId,
    );
    // A user-initiated reload always goes to the server; the grid keeps its
    // current pages while the new copy loads.
    if (currentView) void fetchViewPage(currentView, "replace", undefined, undefined, true);
  }, [fetchViewPage]);

  // A failed continue-watching request is retried through the boot effect, so
  // the row, the views and the current page are re-read together.
  const retryResume = useCallback(() => setReloadToken((value) => value + 1), []);

  const refreshResume = useCallback(() => {
    if (!enabled || !session || !desktop) return;
    const generation = generationRef.current;
    // A newer refresh (e.g. after a delete) always wins over an older response
    // that was already in flight; do not skip the newer request.
    const requestId = ++resumeRequestRef.current;

    void (async () => {
      try {
        const page = await scheduleRequest(() => embyResume({ limit: RESUME_LIMIT }));
        if (generation !== generationRef.current || requestId !== resumeRequestRef.current) {
          return;
        }
        const resumable = decorateItems(page.items);
        if (generation !== generationRef.current || requestId !== resumeRequestRef.current) {
          return;
        }
        updateStore((current) => ({ ...current, resumable }));
      } catch (reason) {
        console.warn(
          "[emby] continue-watching refresh failed; keeping cached items",
          reason,
        );
      }
    })();
  }, [desktop, enabled, session, updateStore]);

  const view = store.views.find((candidate) => candidate.id === store.viewId) ?? null;
  const cache = store.viewId
    ? store.cache[cacheKeyFor(store.viewId, querySignature)]
    : undefined;
  const status: EmbyLoadStatus =
    store.viewsStatus === "loading"
      ? "loading"
      : store.viewsStatus === "error"
        ? "error"
        : cache?.status ?? (store.viewId ? "loading" : "ready");
  const error =
    store.viewsStatus === "error"
      ? store.viewsError
      : cache?.error ?? null;

  const userData = store.userData;
  const applyUserData = useCallback(
    (itemId: string, patch: UserDataPatch) => {
      updateStore((current) => ({
        ...current,
        userData: {
          ...current.userData,
          [itemId]: { ...(current.userData[itemId] ?? {}), ...patch },
        },
      }));
      // The screens already paint the patch from the shared map; everything
      // cached under the old played/favorite state (detail, rows, pages,
      // search hits) is stale now and refreshes in the background.
      invalidateBrowseCache(isUserStateCacheKey);
    },
    [updateStore],
  );
  // A mounted library grid re-reads its current query when one of those
  // user-state caches is invalidated (e.g. after toggling watched/favorite in
  // a card context menu), so a filtered list drops/keeps items correctly.
  useEffect(() => {
    if (!enabled || !session || !desktop) return undefined;
    return subscribeCacheInvalidation(
      (key) => key.startsWith("lib:"),
      () => {
        const current = storeRef.current;
        if (current.viewsStatus !== "ready") return;
        const currentView = current.views.find(
          (candidate) => candidate.id === current.viewId,
        );
        if (!currentView) return;
        const currentCache =
          current.cache[cacheKeyFor(currentView.id, querySignatureRef.current)];
        if (!currentCache || currentCache.status !== "ready") return;
        void fetchViewPage(currentView, "revalidate");
      },
    );
  }, [desktop, enabled, fetchViewPage, session]);

  return {
    status,
    viewsStatus: store.viewsStatus,
    viewsError: store.viewsError,
    view,
    views: store.views,
    items: (cache?.items ?? []).map((item) => withUserData(item, userData[item.id])),
    resumable: store.resumable.map((item) => withUserData(item, userData[item.id])),
    userData,
    totalItems: cache?.total ?? 0,
    loadingMore: cache?.loadingMore ?? false,
    refreshing: cache?.refreshing ?? false,
    refreshError: cache?.refreshError ?? null,
    hasMore: Boolean(
      cache &&
        cache.status === "ready" &&
        cache.error === null &&
        !cache.refreshing &&
        cache.items.length < cache.total &&
        cache.items.length < LIBRARY_MAX_ITEMS,
    ),
    error,
    supportsTypeFilter: viewSupportsTypeFilter(view),
    resumeStatus: store.resumeStatus,
    resumeError: store.resumeError,
    selectView,
    loadMore,
    reload,
    retryResume,
    refreshResume,
    applyUserData,
  };
}

export function useEmbyDetail(
  itemId: string,
  seed: EmbyLibraryItem | null,
  enabled: boolean,
): EmbyDetailState {
  const desktop = hasTauriRuntime();
  const [item, setItem] = useState<EmbyLibraryItem | null>(seed);
  const [photos, setPhotos] = useState<Record<string, string>>({});
  const [loading, setLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const [invalidateToken, setInvalidateToken] = useState(0);
  /** What the last effect run saw; tells a new item from a refresh of it. */
  const seenRef = useRef<{
    itemId: string;
    reloadToken: number;
    invalidateToken: number;
  } | null>(null);
  const itemRef = useRef(item);
  itemRef.current = item;

  // A watched/favorite change (or a player exit) marks this detail's cache
  // stale; refresh what is already on screen.
  useEffect(() => {
    if (!enabled || !desktop) return undefined;
    return subscribeCacheInvalidation(
      (key) => key === `detail:${itemId}`,
      () => setInvalidateToken((value) => value + 1),
    );
  }, [desktop, enabled, itemId]);

  useEffect(() => {
    const key = `detail:${itemId}`;
    const previous = seenRef.current;
    const sameItem = previous?.itemId === itemId;
    const forced =
      sameItem &&
      (previous?.reloadToken !== reloadToken ||
        previous?.invalidateToken !== invalidateToken);
    seenRef.current = { itemId, reloadToken, invalidateToken };

    // Captured before the request: a response that lands after the account
    // changed is neither cached nor painted.
    const scope = browseCacheScope();
    const cached = cacheRead<DetailCache>(key);
    if (!sameItem) {
      // Prefer the cached copy (it has cast, facts, photos the list item never
      // carried) over the list seed; only an item change resets the page.
      setItem(cached?.data.item ?? seed);
      setPhotos(cached?.data.photos ?? {});
    }
    setError(null);

    if (!enabled || !itemId || !desktop) {
      setLoading(false);
      setRefreshing(false);
      return;
    }

    const fresh = cached !== null && cacheIsFresh(cached, BROWSE_CACHE_MAX_AGE_MS);
    if (fresh && !forced) {
      setLoading(false);
      setRefreshing(false);
      return;
    }

    // The item that will be painted for this key: an old item's state must not
    // make a fresh page look "already loaded" while the new read is in flight.
    const onScreenItem = sameItem ? itemRef.current : cached?.data.item ?? seed;
    const hasOnScreenItem = onScreenItem !== null;
    if (hasOnScreenItem) setRefreshing(true);
    else setLoading(true);

    let disposed = false;
    void withTimeout(scheduleRequest(() => embyItem(itemId)))
      .then((next) => {
        if (disposed) return;
        if (scope !== browseCacheScope()) return;
        const decorated = decorateItem(next);
        const nextPhotos = personPhotoUrls(next.people);
        cacheWrite(scope, key, { item: decorated, photos: nextPhotos });
        setItem(decorated);
        setPhotos(nextPhotos);
        setLoading(false);
        setRefreshing(false);
        setError(null);
      })
      .catch((reason: unknown) => {
        if (disposed) return;
        setError(describeEmbyError(reason, "无法加载条目详情。"));
        setLoading(false);
        setRefreshing(false);
        // A failed refresh must keep the loaded item readable so the next
        // attempt goes to the server instead of trusting the old timestamp.
        cacheMarkStale(scope, key);
      });

    return () => {
      disposed = true;
    };
  }, [desktop, enabled, invalidateToken, itemId, reloadToken, seed]);

  const reload = useCallback(() => setReloadToken((value) => value + 1), []);

  return { item, photos, loading, refreshing, error, reload };
}

interface DetailCache {
  item: EmbyLibraryItem;
  photos: Record<string, string>;
}

export interface EmbySimilarState {
  items: EmbyLibraryItem[];
}

/** "More like this". Best effort: a failure only leaves the row out. */
export function useEmbySimilar(itemId: string | null, enabled: boolean): EmbySimilarState {
  const desktop = hasTauriRuntime();
  const [items, setItems] = useState<EmbyLibraryItem[]>([]);

  useEffect(() => {
    setItems([]);
    if (!itemId || !enabled || !desktop) return;
    let disposed = false;
    void scheduleRequest(() => embySimilar(itemId, 12))
      .then((page) => decorateItems(page.items))
      .then((decorated) => {
        if (!disposed) setItems(decorated);
      })
      .catch((reason: unknown) => {
        console.warn("[emby] could not load similar items", reason);
      });
    return () => {
      disposed = true;
    };
  }, [desktop, enabled, itemId]);

  return { items };
}

export function useEmbyEpisodes(
  seriesId: string | null,
  session: EmbySession | null,
): EmbyEpisodesState {
  const desktop = hasTauriRuntime();
  const [items, setItems] = useState<EmbyLibraryItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const seriesRef = useRef<string | null>(null);

  useEffect(() => {
    // A refresh after marking an episode watched must not empty the list: the
    // rows stay on screen while the new copy lands. Clearing here made the
    // section unmount, which scrolled the page and flashed the list.
    const sameSeries = seriesRef.current === seriesId;
    seriesRef.current = seriesId;
    if (!sameSeries) setItems([]);
    setError(null);

    if (!seriesId || !session || !desktop) {
      setLoading(false);
      return;
    }

    let disposed = false;
    setLoading(true);

    void fetchEpisodeRun(session, seriesId, reloadToken > 0)
      .then((items) => {
        if (disposed) return;
        setItems(items.map(plainLibraryItem));
        setLoading(false);
      })
      .catch((reason: unknown) => {
        if (disposed) return;
        setError(describeEmbyError(reason, "无法读取剧集列表。"));
        setLoading(false);
      });

    return () => {
      disposed = true;
    };
  }, [desktop, session, reloadToken, seriesId]);

  const reload = useCallback(() => setReloadToken((value) => value + 1), []);

  return { items, loading, error, reload };
}

export function usePlaybackLauncher(scope: object | null): PlaybackLauncher {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const request = useRef(0);

  // Navigating away (including logout) invalidates the launch, not just its
  // banner. A slow PlaybackInfo must never reopen the player over a new page.
  useLayoutEffect(() => {
    setPending(false);
    setError(null);
    return () => { request.current++; };
  }, [scope]);

  const launch = useCallback(
    async (itemId: string, startSeconds?: number, signal?: AbortSignal): Promise<EmbyPlaybackTarget | null> => {
      const id = ++request.current;
      setPending(true);
      setError(null);
      try {
        // Two sequential backend HTTP requests, each with a 15 s timeout.
        const target = await withTimeout(embyPlaybackTarget(itemId, startSeconds), 35_000);
        if (id !== request.current || signal?.aborted) return null;
        if (!target.url.trim()) {
          throw new Error("服务器没有返回可播放的直链。");
        }
        return target;
      } catch (reason) {
        if (id !== request.current || signal?.aborted) return null;
        setError(
          describeEmbyError(
            reason,
            "无法开始播放。该条目可能需要转码，当前不支持。",
          ),
        );
        return null;
      } finally {
        if (id === request.current) setPending(false);
      }
    },
    [],
  );

  const clearError = useCallback(() => setError(null), []);

  return { pending, error, launch, clearError };
}
