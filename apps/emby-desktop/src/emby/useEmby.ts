import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { fetchEpisodeRun } from "./episodes";
import { describeEmbyError, embyItem, embyItems, embyLogin, embyLogout, embyPlaybackTarget, embyResume, embySessionBoot, embySimilar, embyViews, hasTauriRuntime, onEmbySessionEvent, withTimeout, isSessionReason } from "./client";
import type { EmbyCredentials } from "./client";
import type {
  EmbyItem,
  EmbyPlaybackTarget,
  EmbySession,
  EmbySessionBoot,
  EmbySessionReason,
  EmbySortOrder,
  EmbyView,
} from "./contract";
import { decorateItem, decorateItems, personPhotoUrls, type DecoratedItem } from "./artwork";
import { LIBRARY_MAX_ITEMS, LIBRARY_PAGE_SIZE, RESUME_LIMIT, includeItemTypesForView, pickDefaultView, viewSupportsTypeFilter } from "./library";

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
  /** Only applied to genuinely mixed views (see `supportsTypeFilter`). */
  itemType: EmbyLibraryItemType;
}

export const DEFAULT_LIBRARY_QUERY: EmbyLibraryQuery = {
  sortBy: "SortName",
  sortOrder: "Ascending",
  unplayedOnly: false,
  itemType: "all",
};

export function isDefaultLibraryQuery(query: EmbyLibraryQuery): boolean {
  return (
    query.sortBy === DEFAULT_LIBRARY_QUERY.sortBy &&
    query.sortOrder === DEFAULT_LIBRARY_QUERY.sortOrder &&
    query.unplayedOnly === DEFAULT_LIBRARY_QUERY.unplayedOnly &&
    query.itemType === DEFAULT_LIBRARY_QUERY.itemType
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
function includeItemTypesForQuery(
  view: EmbyView,
  itemType: EmbyLibraryItemType,
): string | undefined {
  if (itemType !== "all" && viewSupportsTypeFilter(view)) return itemType;
  // "All" always means "whatever the view holds": a mixed library may contain
  // more than movies and series, and fixed-type views ignore the filter.
  return includeItemTypesForView(view);
}

function normalizePageSize(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return LIBRARY_PAGE_SIZE;
  const size = Math.floor(value);
  return size > 0 ? size : LIBRARY_PAGE_SIZE;
}

/** Stable string for one query + page size; used as the cache key prefix. */
function libraryQuerySignature(query: EmbyLibraryQuery, pageSize: number): string {
  return [
    query.sortBy,
    query.sortOrder,
    query.unplayedOnly ? "unplayed" : "all",
    query.itemType,
    pageSize,
  ].join("|");
}

function cacheKeyFor(viewId: string, signature: string): string {
  return `${viewId}::${signature}`;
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
  loading: boolean;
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
  error: string | null;
  loadingMore: boolean;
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
      setState({ status: "signedIn", session: result.session });
      return;
    }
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
      setState(signedOut("none", session?.serverUrl ?? null, session?.userName ?? null));
      setLoginError(null);
    } catch (reason) {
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

  const fetchViewPage = useCallback(
    async (
      view: EmbyView,
      mode: "replace" | "append",
      queryOverride?: EmbyLibraryQuery,
      pageSizeOverride?: number,
    ) => {
      const { query: currentQuery, pageSize: currentPageSize } = queryRef.current;
      const activeQuery = queryOverride ?? currentQuery;
      const activePageSize = pageSizeOverride ?? currentPageSize;
      const key = cacheKeyFor(view.id, libraryQuerySignature(activeQuery, activePageSize));
      const generation = generationRef.current;
      const requestKey = `${generation}:${key}`;
      if (requestsRef.current.has(requestKey)) return;

      const existing = storeRef.current.cache[key];
      const startIndex = mode === "append" ? existing?.items.length ?? 0 : 0;
      if (mode === "append") {
        if (!existing || existing.status !== "ready" || existing.loadingMore) return;
        if (startIndex >= Math.min(existing.total, LIBRARY_MAX_ITEMS)) return;
      }

      requestsRef.current.add(requestKey);
      updateStore((current) => {
        const previous = current.cache[key];
        return {
          ...current,
          cache: {
            ...current.cache,
            [key]: {
              items: mode === "replace" ? [] : previous?.items ?? [],
              total: previous?.total ?? 0,
              status: mode === "replace" ? "loading" : "ready",
              error: null,
              loadingMore: mode === "append",
            },
          },
        };
      });

      try {
        const includeItemTypes = includeItemTypesForQuery(view, activeQuery.itemType);
        const page = await embyItems({
          parentId: view.id,
          recursive: true,
          sortBy: activeQuery.sortBy,
          sortOrder: activeQuery.sortOrder,
          limit: activePageSize,
          startIndex,
          ...(includeItemTypes ? { includeItemTypes } : {}),
          ...(activeQuery.unplayedOnly ? { filters: "IsUnplayed" } : {}),
        });
        // The thumbnail view needs both sources Emby's own client uses:
        // Thumb first, then the 16:9 Backdrop. Never crop the poster.
        const decorated = decorateItems(page.items);
        if (generation !== generationRef.current) return;

        updateStore((current) => {
          const previous = current.cache[key];
          const base = mode === "append" ? previous?.items ?? [] : [];
          const seen = new Set(base.map((item) => item.id));
          const merged = [...base];
          for (const item of decorated) {
            if (seen.has(item.id)) continue;
            seen.add(item.id);
            merged.push(item);
          }
          const stalled = mode === "append" && merged.length === base.length;
          return {
            ...current,
            cache: {
              ...current.cache,
              [key]: {
                items: merged,
                total: stalled ? merged.length : page.totalRecordCount,
                status: "ready",
                error: null,
                loadingMore: false,
              },
            },
          };
        });
      } catch (reason) {
        if (generation !== generationRef.current) return;
        const message = describeEmbyError(reason, "无法加载媒体库内容。");
        updateStore((current) => {
          const previous = current.cache[key];
          if (mode === "append") {
            return {
              ...current,
              cache: {
                ...current.cache,
                [key]: {
                  items: previous?.items ?? [],
                  total: previous?.total ?? 0,
                  status: "ready",
                  error: message,
                  loadingMore: false,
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
                loadingMore: false,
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
          withTimeout(embyViews()),
          withTimeout(embyResume({ limit: RESUME_LIMIT })),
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
          queryRef.current = { query: restoredQuery, pageSize };
          querySignatureRef.current = libraryQuerySignature(restoredQuery, pageSize);
          onRestoredQueryRef.current?.(restoredQuery);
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
    updateStore((state) => ({
      ...state,
      cache: {
        [cacheKeyFor(view.id, querySignature)]: {
          items: [],
          total: 0,
          status: "loading",
          error: null,
          loadingMore: false,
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
      const key = cacheKeyFor(viewId, signature);
      updateStore((state) => ({
        ...state,
        viewId,
        ...(nextQuery ? { queryKey: signature } : {}),
      }));
      const cache = current.cache[key];
      if (!cache || cache.status === "error") {
        void fetchViewPage(
          view,
          "replace",
          nextQuery ? activeQuery : undefined,
          nextQuery ? activePageSize : undefined,
        );
      }
    },
    [fetchViewPage, pageSize, updateStore],
  );

  const loadMore = useCallback(() => {
    const current = storeRef.current;
    const view = current.views.find((candidate) => candidate.id === current.viewId);
    const cache = current.viewId
      ? current.cache[cacheKeyFor(current.viewId, querySignatureRef.current)]
      : undefined;
    if (!view || !cache || cache.status !== "ready" || cache.loadingMore) return;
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
    if (currentView) void fetchViewPage(currentView, "replace");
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
        const page = await embyResume({ limit: RESUME_LIMIT });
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
    },
    [updateStore],
  );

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
    hasMore: Boolean(
      cache &&
        cache.status === "ready" &&
        cache.error === null &&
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
  const [error, setError] = useState<string | null>(null);
  const [reloadToken, setReloadToken] = useState(0);
  const seededItemRef = useRef<string | null>(null);

  useEffect(() => {
    // A reload of the same item must keep the current title/cast/photos on
    // screen while the request runs; only an item change resets the seed.
    if (seededItemRef.current !== itemId) {
      seededItemRef.current = itemId;
      setItem(seed);
      setPhotos({});
    }
    setError(null);

    if (!enabled || !itemId || !desktop) {
      setLoading(false);
      return;
    }

    let disposed = false;
    setLoading(true);

    void embyItem(itemId)
      .then((next) => {
        if (disposed) return;
        setItem(decorateItem(next));
        setLoading(false);
        setPhotos(personPhotoUrls(next.people));
      })
      .catch((reason: unknown) => {
        if (disposed) return;
        setError(describeEmbyError(reason, "无法加载条目详情。"));
        setLoading(false);
      });

    return () => {
      disposed = true;
    };
  }, [desktop, enabled, itemId, reloadToken, seed]);

  const reload = useCallback(() => setReloadToken((value) => value + 1), []);

  return { item, photos, loading, error, reload };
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
    void embySimilar(itemId, 12)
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
