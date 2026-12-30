import { useRef } from "react";
import { withUserData } from "../emby/useEmby";
import type { EmbyLibraryItem, UserDataPatch } from "../emby/useEmby";
import { itemEpisodeLabel } from "../emby/format";
import { useSearch } from "../emby/useSearch";
import { EmptyState, ErrorNotice, Icon, PageHeader } from "./shared";
import { PosterCard } from "./cards";
import "./SearchScreen.css";

interface SearchScreenProps {
  /** Changes after delete/identify so the current results are re-read. */
  refreshKey?: number;
  /** Open the details page for a result. */
  onOpen: (item: EmbyLibraryItem) => void;
  /** Start playback for a playable result (movie/episode/video). */
  onPlay: (item: EmbyLibraryItem) => void;
  /** Starting keyword, used by the shell to restore the field after a detour. */
  initialQuery?: string;
  /** Reports every keyword change so the shell can remember it. */
  onQueryChange?: (query: string) => void;
  /** Session watched/favorite patches, applied to the results like every card. */
  userData?: Record<string, UserDataPatch>;
}

const SKELETON_COUNT = 14;

function SearchSkeleton() {
  return (
    <div className="loading-state" role="status" aria-live="polite">
      <span className="visually-hidden">正在搜索…</span>
      <div className="poster-grid" aria-hidden="true">
        {Array.from({ length: SKELETON_COUNT }, (_, index) => (
          <span className="skeleton-card" key={index}>
            <span className="skeleton-block" />
            <span className="skeleton-line" />
            <span className="skeleton-line skeleton-line--short" />
          </span>
        ))}
      </div>
    </div>
  );
}

export default function SearchScreen({
  refreshKey = 0,
  onOpen,
  onPlay,
  initialQuery = "",
  onQueryChange,
  userData = {},
}: SearchScreenProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const search = useSearch({ initialQuery, onQueryChange, refreshKey });
  const trimmedQuery = search.query.trim();
  const clear = () => {
    search.setQuery("");
    inputRef.current?.focus();
  };

  return (
    <main className="page search-page">
      <PageHeader title="搜索" />
      <div className="search-hero">
        <div className="search-box">
          <span className="search-box__icon" aria-hidden="true">
            <Icon name="search" size={18} />
          </span>
          <input
            ref={inputRef}
            autoFocus
            type="search"
            className="search-box__input"
            value={search.query}
            onChange={(event) => search.setQuery(event.target.value)}
            placeholder="搜索电影、剧集或单集"
            aria-label="搜索 Emby 媒体库"
            spellCheck={false}
            autoComplete="off"
          />
          {(search.pending || search.revalidating) && (
            <span className="search-box__spinner spinner spinner--small" role="status" aria-label="正在搜索" />
          )}
          {trimmedQuery && (
            <button
              type="button"
              className="search-box__clear"
              onClick={clear}
              aria-label="清空搜索"
            >
              <svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round">
                <path d="m6 6 12 12M18 6 6 18" />
              </svg>
            </button>
          )}
        </div>
      </div>

      {search.status === "idle" ? (
        <EmptyState
          icon="search"
          title="输入关键词开始搜索"
          description="搜索整个 Emby 媒体库中的电影、剧集与单集。"
        />
      ) : search.status === "loading" ? (
        <SearchSkeleton />
      ) : search.status === "error" ? (
        <div className="page-message">
          <ErrorNotice
            message={search.error ?? "搜索失败，请稍后重试。"}
            onRetry={search.reload}
            retryLabel="重新搜索"
          />
        </div>
      ) : (
        <section aria-label="搜索结果">
          {search.error && (
            <div className="page-message page-message--inline">
              <ErrorNotice
                message={`${search.error} 当前显示上次的结果。`}
                onRetry={search.reload}
                retryLabel="重新搜索"
              />
            </div>
          )}
          <div className="results-head">
            <h2 className="results-head__title">搜索结果</h2>
            <span className="page-count">
              {search.totalItems > search.items.length
                ? `${search.items.length} / ${search.totalItems} 项`
                : `${search.items.length} 项`}
            </span>
          </div>
          {search.items.length === 0 ? (
            <EmptyState
              icon="search"
              title={`没有找到与「${search.debouncedQuery}」相关的内容`}
              description="试试更短的关键词，或检查有没有错别字。"
            >
              <button type="button" className="button button--secondary" onClick={clear}>
                清空搜索
              </button>
            </EmptyState>
          ) : (
            <div className="poster-grid">
              {search.items.map((item) => {
                const episodeContext =
                  item.type === "Episode"
                    ? [item.seriesName, itemEpisodeLabel(item)].filter(Boolean).join(" · ")
                    : null;
                return (
                  <PosterCard
                    key={item.id}
                    item={withUserData(item, userData[item.id])}
                    landscape={false}
                    onSelect={onOpen}
                    onPlay={onPlay}
                    subtitle={episodeContext}
                  />
                );
              })}
            </div>
          )}
        </section>
      )}
    </main>
  );
}
