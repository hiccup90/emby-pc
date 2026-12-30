import { useEffect, useRef } from "react";
import type { EmbySession } from "../emby/contract";
import type {
  EmbyLibraryController,
  EmbyLibraryItem,
  EmbyLibraryQuery,
} from "../emby/useEmby";
import { hasActiveLibraryFilters, includeItemTypesForQuery } from "../emby/useEmby";
import { collectionTypeOf } from "../emby/library";
import type { LibraryViewMode } from "../settings/tauri";
import { ErrorNotice, LoadingNotice, PageHeader } from "./shared";
import { PosterCard } from "./cards";
import LibraryToolbar from "./LibraryToolbar";

export interface LibraryScreenProps {
  session: EmbySession | null;
  desktop: boolean;
  library: EmbyLibraryController;
  onOpen: (item: EmbyLibraryItem) => void;
  /** Start playback directly from a library card's hover action. */
  onPlay: (item: EmbyLibraryItem) => void;
  /** Toolbar value; the query itself lives in the library data layer. */
  query: EmbyLibraryQuery;
  onQueryChange: (query: EmbyLibraryQuery) => void;
  /** Persisted per-view card shape, keyed by Emby view id. */
  viewModes: Record<string, LibraryViewMode>;
  onViewModeChange: (mode: LibraryViewMode) => void;
}

const SKELETON_COUNT = 14;

function LibrarySkeleton({ landscape }: { landscape: boolean }) {
  return (
    <div className={`poster-grid${landscape ? " poster-grid--landscape" : ""}`} aria-hidden="true">
      {Array.from({ length: SKELETON_COUNT }, (_, index) => (
        <span className="skeleton-card" key={index}>
          <span className={`skeleton-block${landscape ? " skeleton-block--landscape" : ""}`} />
          <span className="skeleton-line" />
          <span className="skeleton-line skeleton-line--short" />
        </span>
      ))}
    </div>
  );
}

export default function LibraryScreen({
  session,
  desktop,
  library,
  onOpen,
  onPlay,
  query,
  onQueryChange,
  viewModes,
  onViewModeChange,
}: LibraryScreenProps) {
  const previewMode = !session || !desktop;
  const sentinelRef = useRef<HTMLDivElement>(null);
  const { hasMore, loadMore, loadingMore, status, view } = library;
  // Home videos have always been landscape; every other library defaults to
  // posters. A stored per-library choice wins over both.
  const defaultViewMode: LibraryViewMode =
    collectionTypeOf(view) === "homevideos" ? "thumbnail" : "poster";
  const viewMode = (view ? viewModes[view.id] : undefined) ?? defaultViewMode;
  const landscape = viewMode === "thumbnail";

  useEffect(() => {
    const node = sentinelRef.current;
    if (!node || !hasMore) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) loadMore();
      },
      { rootMargin: "480px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMore, loadMore, library.items.length, status, view?.id]);

  if (previewMode) {
    return (
      <main className="page">
        <div className="notice" role="status">
          预览模式：浏览器中不会连接 Emby。请在 Tauri 桌面客户端中登录后浏览媒体库。
        </div>
        <p className="empty-state">当前仅展示界面结构。登录、媒体库、详情与播放需要在 Tauri 桌面环境使用。</p>
      </main>
    );
  }

  const blockingError = status === "error" ? library.error : null;
  const appendError = status === "ready" ? library.error : null;
  /** First paint: no view is known yet, so the whole page is a skeleton. */
  const booting = status === "loading" && library.views.length === 0;
  /** A new sort/filter is being fetched; the toolbar and title stay usable. */
  const refetching = status === "loading" && library.views.length > 0;
  /** "Nothing here" and "nothing matched" are different messages. */
  const filtering = hasActiveLibraryFilters(query);
  const emptyLabel = filtering
    ? "没有符合当前筛选条件的内容。"
    : view
      ? `「${view.name}」中暂无内容。`
      : "当前媒体库暂无内容。";

  return (
    <main className="page">
      {booting ? (
        <>
          <PageHeader title={view?.name ?? "媒体库"} />
          <LoadingNotice
            label={view ? `正在读取「${view.name}」…` : "正在读取媒体库…"}
            onRetry={library.reload}
          />
          <LibrarySkeleton landscape={landscape} />
        </>
      ) : blockingError ? (
        <div className="page-message">
          <ErrorNotice message={blockingError} onRetry={library.reload} retryLabel="重新读取" />
        </div>
      ) : library.views.length === 0 ? (
        <p className="empty-state">服务器没有返回可用的媒体库。</p>
      ) : (
        <section aria-labelledby="library-title">
          <PageHeader
            title={view?.name ?? "媒体库"}
            titleId="library-title"
            aside={
              library.refreshing || library.totalItems > 0 ? (
                <>
                  {library.refreshing && (
                    <span
                      className="spinner spinner--small"
                      role="status"
                      aria-label="正在刷新媒体库"
                    />
                  )}
                  {library.totalItems > 0 && (
                    <span className="page-count">{library.totalItems} 项</span>
                  )}
                </>
              ) : undefined
            }
          />

          <LibraryToolbar
            value={query}
            onChange={onQueryChange}
            showTypeFilter={library.supportsTypeFilter}
            viewMode={viewMode}
            onViewModeChange={onViewModeChange}
            busy={refetching || library.refreshing}
            viewId={view?.id ?? null}
            includeItemTypes={view ? includeItemTypesForQuery(view, query.itemType) : undefined}
          />

          {refetching && library.items.length === 0 ? (
            <>
              <LoadingNotice label="正在按新的排序与筛选重新读取…" onRetry={library.reload} />
              <LibrarySkeleton landscape={landscape} />
            </>
          ) : library.items.length === 0 ? (
            <p className="empty-state">{emptyLabel}</p>
          ) : (
            <div className={`poster-grid${landscape ? " poster-grid--landscape" : ""}`}>
              {library.items.map((item) => (
                <PosterCard
                  key={item.id}
                  item={item}
                  landscape={landscape}
                  onSelect={onOpen}
                  onPlay={onPlay}
                />
              ))}
            </div>
          )}

          {appendError && (
            <div className="page-message">
              <ErrorNotice message={appendError} onRetry={library.loadMore} retryLabel="重试加载更多" />
            </div>
          )}

          {library.refreshError && (
            <div className="page-message page-message--inline">
              <ErrorNotice
                message={`${library.refreshError} 当前显示已加载的内容。`}
                onRetry={library.reload}
                retryLabel="重新读取"
              />
            </div>
          )}

          {hasMore && (
            <div className="load-sentinel" ref={sentinelRef} aria-live="polite">
              {loadingMore ? <span className="spinner spinner--small" aria-label="正在加载更多" /> : "滚动以加载更多"}
            </div>
          )}
        </section>
      )}
    </main>
  );
}
