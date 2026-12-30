import { useEffect, useMemo, useRef, useState } from "react";
import type {
  EmbyLibraryItemType,
  EmbyLibraryQuery,
  EmbyLibrarySortBy,
} from "../emby/useEmby";
import {
  DEFAULT_LIBRARY_QUERY,
  countActiveLibraryFilters,
  isDefaultLibraryQuery,
} from "../emby/useEmby";
import { embyLibraryFilters } from "../emby/client";
import { useAsyncResource } from "../emby/useAsyncResource";
import type { LibraryViewMode } from "../settings/tauri";
import { ErrorNotice, Icon } from "./shared";
import "./LibraryToolbar.css";

const SORT_OPTIONS: ReadonlyArray<{ value: EmbyLibrarySortBy; label: string }> = [
  { value: "SortName", label: "名称" },
  { value: "ProductionYear", label: "年份" },
  { value: "DateCreated", label: "添加时间" },
  { value: "CommunityRating", label: "评分" },
];

const TYPE_OPTIONS: ReadonlyArray<{ value: EmbyLibraryItemType; label: string }> = [
  { value: "all", label: "全部" },
  { value: "Movie", label: "电影" },
  { value: "Series", label: "剧集" },
];

/** Mirrors a subset of `EmbyLibraryQuery`: only the filter fields, no sort. */
interface FilterDraft {
  unplayedOnly: boolean;
  favoriteOnly: boolean;
  itemType: EmbyLibraryItemType;
  genres: string[];
  tags: string[];
  years: number[];
  officialRatings: string[];
}

function draftFromQuery(query: EmbyLibraryQuery, showTypeFilter: boolean): FilterDraft {
  return {
    unplayedOnly: query.unplayedOnly,
    favoriteOnly: query.favoriteOnly,
    itemType: showTypeFilter ? query.itemType : "all",
    genres: [...query.genres],
    tags: [...query.tags],
    years: [...query.years],
    officialRatings: [...query.officialRatings],
  };
}

function toggleValue<T>(values: ReadonlyArray<T>, value: T): T[] {
  return values.includes(value)
    ? values.filter((entry) => entry !== value)
    : [...values, value];
}

function SortArrow({ ascending }: { ascending: boolean }) {
  return (
    <svg
      aria-hidden="true"
      width={14}
      height={14}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {ascending ? <path d="M12 19V5m0 0-5 5m5-5 5 5" /> : <path d="M12 5v14m0 0-5-5m5 5 5-5" />}
    </svg>
  );
}

function ToolbarSelect<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
}) {
  return (
    <label className="library-toolbar__field">
      <span className="library-toolbar__label">{label}</span>
      <span className="library-toolbar__select">
        <select
          value={value}
          aria-label={label}
          onChange={(event) => onChange(event.target.value as T)}
        >
          {options.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        <Icon name="chevron-down" size={14} />
      </span>
    </label>
  );
}

export interface LibraryToolbarProps {
  value: EmbyLibraryQuery;
  onChange: (next: EmbyLibraryQuery) => void;
  /**
   * Only mixed libraries (movies + series in one view) can be narrowed by
   * item type; for every other view the filter stays hidden.
   */
  showTypeFilter: boolean;
  /** Query results are loading; the toolbar stays usable but is marked busy. */
  busy?: boolean;
  /** Current library's card shape. */
  viewMode: LibraryViewMode;
  onViewModeChange: (mode: LibraryViewMode) => void;
  /** Current Emby view; the filter options are loaded per view. */
  viewId: string | null;
  /** `IncludeItemTypes` of the current query, so options match what is listed. */
  includeItemTypes?: string;
}

/** A dialog switch; reuses the toolbar switch's track/thumb styling. */
function FilterSwitch({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      className="library-toolbar__switch filter-dialog__switch"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
    >
      <span className="library-toolbar__switch-track" aria-hidden="true">
        <span className="library-toolbar__switch-thumb" />
      </span>
      <span>{label}</span>
    </button>
  );
}

interface ChoiceOption {
  id: string;
  name: string;
}

/**
 * One multi-select group of filter values. Many options get a small search
 * box; a collapsible group (tags) shows its first few until "更多" is pressed.
 */
function ChoiceGroup({
  title,
  options,
  selected,
  onToggle,
  collapsible = false,
}: {
  title: string;
  options: ReadonlyArray<ChoiceOption>;
  /** Values as they appear in the query; compared to `option.id`. */
  selected: ReadonlyArray<string>;
  onToggle: (value: string) => void;
  collapsible?: boolean;
}) {
  const [search, setSearch] = useState("");
  const [expanded, setExpanded] = useState(!collapsible);
  const needle = search.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!needle) return options;
    return options.filter(
      (option) =>
        option.name.toLowerCase().includes(needle) ||
        option.id.toLowerCase().includes(needle),
    );
  }, [needle, options]);
  const searchable = options.length > 12;
  const collapsedLimit = collapsible ? 8 : Number.POSITIVE_INFINITY;
  const shown = needle ? filtered : filtered.slice(0, expanded ? Number.POSITIVE_INFINITY : collapsedLimit);

  if (options.length === 0) return null;

  return (
    <fieldset className="filter-dialog__group">
      <legend className="filter-dialog__legend">
        <span>{title}</span>
        {selected.length > 0 && (
          <span className="filter-dialog__legend-count">已选 {selected.length}</span>
        )}
      </legend>
      {searchable && (
        <input
          type="search"
          className="filter-dialog__search"
          value={search}
          placeholder={`筛选${title}`}
          aria-label={`筛选${title}`}
          spellCheck={false}
          onChange={(event) => setSearch(event.target.value)}
        />
      )}
      <div className="filter-dialog__chips">
        {shown.length === 0 ? (
          <span className="filter-dialog__empty">没有匹配的{title}</span>
        ) : (
          shown.map((option) => {
            const active = selected.includes(option.id);
            return (
              <button
                key={option.id}
                type="button"
                role="checkbox"
                aria-checked={active}
                className={`filter-chip${active ? " is-selected" : ""}`}
                title={option.name}
                onClick={() => onToggle(option.id)}
              >
                {active && <Icon name="check" size={12} />}
                <span>{option.name}</span>
              </button>
            );
          })
        )}
      </div>
      {collapsible && options.length > collapsedLimit && !needle && (
        <button
          type="button"
          className="filter-dialog__more"
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? "收起" : `更多（${options.length - collapsedLimit}）`}
        </button>
      )}
    </fieldset>
  );
}

function LibraryFilterDialog({
  query,
  viewId,
  includeItemTypes,
  showTypeFilter,
  onApply,
  onClose,
}: {
  query: EmbyLibraryQuery;
  viewId: string;
  includeItemTypes?: string;
  showTypeFilter: boolean;
  onApply: (next: EmbyLibraryQuery) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<FilterDraft>(() => draftFromQuery(query, showTypeFilter));
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  /** The element focused before the dialog opened (the toolbar's 筛选 button). */
  const restoreFocusRef = useRef<HTMLElement | null>(
    document.activeElement instanceof HTMLElement ? document.activeElement : null,
  );

  // Filter options are the same for a view regardless of how often the panel
  // opens; the shared cache keeps them for the view and revalidates in the
  // background only when stale.
  const options = useAsyncResource(
    () =>
      embyLibraryFilters({
        parentId: viewId,
        ...(includeItemTypes ? { includeItemTypes } : {}),
      }),
    `filters:${viewId}:${includeItemTypes ?? ""}`,
    {
      fallbackError: "无法读取筛选项，请稍后重试。",
      cache: true,
      cacheMaxAgeMs: 5 * 60_000,
    },
  );

  useEffect(() => {
    // Escape cancels without changing the query. Capture so a page-level
    // Escape handler (selection, detail back) cannot fire underneath.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current();
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, []);

  useEffect(
    () => () => {
      if (restoreFocusRef.current?.isConnected) restoreFocusRef.current.focus();
    },
    [],
  );

  const clearAll = () =>
    setDraft({
      unplayedOnly: false,
      favoriteOnly: false,
      itemType: "all",
      genres: [],
      tags: [],
      years: [],
      officialRatings: [],
    });

  const apply = () =>
    onApply({
      ...query,
      unplayedOnly: draft.unplayedOnly,
      favoriteOnly: draft.favoriteOnly,
      // The type filter only means something on a mixed library.
      itemType: showTypeFilter ? draft.itemType : query.itemType,
      genres: draft.genres,
      tags: draft.tags,
      years: draft.years,
      officialRatings: draft.officialRatings,
    });

  const filters = options.data;
  const yearOptions: ChoiceOption[] = useMemo(() => {
    if (!filters) return [];
    return filters.years
      .map((option) => {
        const direct = Number(option.id);
        const year = Number.isFinite(direct) && direct > 0 ? direct : Number(option.name);
        return Number.isFinite(year) && year > 0
          ? { id: String(year), name: option.name || String(year) }
          : null;
      })
      .filter((option): option is ChoiceOption => option !== null)
      .sort((a, b) => Number(b.id) - Number(a.id));
  }, [filters]);
  const genreOptions = (filters?.genres ?? []).map((option) => ({
    id: option.id || option.name,
    name: option.name || option.id,
  }));
  const tagOptions = (filters?.tags ?? []).map((option) => ({
    id: option.id || option.name,
    name: option.name || option.id,
  }));
  const ratingOptions = (filters?.officialRatings ?? []).map((option) => ({
    id: option.id || option.name,
    name: option.name || option.id,
  }));
  const noFilterOptions =
    filters !== null &&
    genreOptions.length === 0 &&
    tagOptions.length === 0 &&
    yearOptions.length === 0 &&
    ratingOptions.length === 0;

  return (
    <div
      className="modal-backdrop filter-dialog__backdrop"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="modal filter-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="library-filter-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <div className="filter-dialog__header">
          <h2 className="filter-dialog__title" id="library-filter-title">
            筛选
          </h2>
          <button
            type="button"
            className="filter-dialog__close"
            aria-label="关闭筛选"
            onClick={onClose}
          >
            ×
          </button>
        </div>

        <div className="filter-dialog__body">
          <fieldset className="filter-dialog__group">
            <legend className="filter-dialog__legend">
              <span>观看</span>
            </legend>
            <div className="filter-dialog__switches">
              <FilterSwitch
                label="仅未看"
                checked={draft.unplayedOnly}
                onChange={(checked) => setDraft((current) => ({ ...current, unplayedOnly: checked }))}
              />
              <FilterSwitch
                label="仅收藏"
                checked={draft.favoriteOnly}
                onChange={(checked) => setDraft((current) => ({ ...current, favoriteOnly: checked }))}
              />
            </div>
          </fieldset>

          {showTypeFilter && (
            <fieldset className="filter-dialog__group">
              <legend className="filter-dialog__legend">
                <span>类型</span>
              </legend>
              <div className="filter-dialog__chips" role="group" aria-label="类型">
                {TYPE_OPTIONS.map((option) => {
                  const active = draft.itemType === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      className={`filter-chip${active ? " is-selected" : ""}`}
                      aria-pressed={active}
                      onClick={() =>
                        setDraft((current) => ({ ...current, itemType: option.value }))
                      }
                    >
                      {active && <Icon name="check" size={12} />}
                      <span>{option.label}</span>
                    </button>
                  );
                })}
              </div>
            </fieldset>
          )}

          {options.status === "loading" || options.status === "idle" ? (
            <p className="filter-dialog__loading" role="status" aria-live="polite">
              <span className="spinner spinner--small" aria-hidden="true" />
              正在读取筛选项…
            </p>
          ) : options.status === "error" ? (
            <div className="filter-dialog__error">
              <ErrorNotice
                message={options.error ?? "无法读取筛选项，请稍后重试。"}
                onRetry={options.reload}
                retryLabel="重试"
              />
            </div>
          ) : (
            <>
              <ChoiceGroup
                title="类型/流派"
                options={genreOptions}
                selected={draft.genres}
                onToggle={(value) =>
                  setDraft((current) => ({ ...current, genres: toggleValue(current.genres, value) }))
                }
              />
              <ChoiceGroup
                title="年份"
                options={yearOptions}
                selected={draft.years.map(String)}
                onToggle={(value) => {
                  const year = Number(value);
                  if (!Number.isFinite(year)) return;
                  setDraft((current) => ({ ...current, years: toggleValue(current.years, year) }));
                }}
              />
              <ChoiceGroup
                title="分级"
                options={ratingOptions}
                selected={draft.officialRatings}
                onToggle={(value) =>
                  setDraft((current) => ({
                    ...current,
                    officialRatings: toggleValue(current.officialRatings, value),
                  }))
                }
              />
              <ChoiceGroup
                title="标签"
                options={tagOptions}
                selected={draft.tags}
                collapsible
                onToggle={(value) =>
                  setDraft((current) => ({ ...current, tags: toggleValue(current.tags, value) }))
                }
              />
              {noFilterOptions && (
                <p className="filter-dialog__empty">该媒体库没有可用的筛选选项。</p>
              )}
            </>
          )}
        </div>

        <div className="filter-dialog__footer">
          <button type="button" className="filter-dialog__clear" onClick={clearAll}>
            清除全部
          </button>
          <div className="filter-dialog__actions">
            <button type="button" className="button button--quiet" onClick={onClose}>
              取消
            </button>
            <button type="button" className="button button--primary" onClick={apply}>
              应用
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Plex-style library toolbar: one sort menu, one direction button, an
 * "unplayed only" switch, an optional type menu, the filter panel and the card
 * shape. Presentational only; every change goes straight to the library data
 * layer. The unplayed/type quick controls stay on the toolbar and are shown
 * (and editable) again inside the filter panel.
 */
export default function LibraryToolbar({
  value,
  onChange,
  showTypeFilter,
  busy = false,
  viewMode,
  onViewModeChange,
  viewId,
  includeItemTypes,
}: LibraryToolbarProps) {
  const [filtersOpen, setFiltersOpen] = useState(false);
  const descending = value.sortOrder === "Descending";
  const activeFilterCount = countActiveLibraryFilters(value);
  const patch = (next: Partial<EmbyLibraryQuery>) => onChange({ ...value, ...next });

  // A different library view invalidates the open panel's options.
  useEffect(() => {
    setFiltersOpen(false);
  }, [viewId]);

  return (
    <div
      className={`library-toolbar${busy ? " is-busy" : ""}`}
      role="toolbar"
      aria-label="媒体库筛选与排序"
      aria-busy={busy}
    >
      <div className="library-toolbar__group">
        <ToolbarSelect
          label="排序"
          value={value.sortBy}
          options={SORT_OPTIONS}
          onChange={(sortBy) => patch({ sortBy })}
        />
        <button
          type="button"
          className="library-toolbar__icon"
          aria-label={`排序方向：${descending ? "降序" : "升序"}，点击切换`}
          title={`当前${descending ? "降序" : "升序"}，点击切换`}
          onClick={() => patch({ sortOrder: descending ? "Ascending" : "Descending" })}
        >
          <SortArrow ascending={!descending} />
        </button>
        {showTypeFilter && (
          <ToolbarSelect
            label="类型"
            value={value.itemType}
            options={TYPE_OPTIONS}
            onChange={(itemType) => patch({ itemType })}
          />
        )}
        <button
          type="button"
          className={`library-toolbar__filter${activeFilterCount > 0 ? " is-active" : ""}`}
          aria-haspopup="dialog"
          aria-expanded={filtersOpen}
          disabled={!viewId}
          onClick={() => setFiltersOpen(true)}
        >
          <Icon name="filter" size={15} />
          <span>筛选</span>
          {activeFilterCount > 0 && (
            <span className="library-toolbar__badge" aria-label={`${activeFilterCount} 项筛选已启用`}>
              {activeFilterCount}
            </span>
          )}
        </button>
      </div>

      <button
        type="button"
        className="library-toolbar__switch"
        role="switch"
        aria-checked={value.unplayedOnly}
        onClick={() => patch({ unplayedOnly: !value.unplayedOnly })}
      >
        <span className="library-toolbar__switch-track" aria-hidden="true">
          <span className="library-toolbar__switch-thumb" />
        </span>
        <span>仅未看</span>
      </button>

      <div className="library-toolbar__group library-toolbar__view">
        <span className="library-toolbar__label">视图</span>
        <div className="library-toolbar__segments" role="group" aria-label="卡片视图">
          <button
            type="button"
            className={`library-toolbar__segment${viewMode === "poster" ? " is-active" : ""}`}
            aria-pressed={viewMode === "poster"}
            title="海报（2:3）"
            onClick={() => onViewModeChange("poster")}
          >
            海报
          </button>
          <button
            type="button"
            className={`library-toolbar__segment${viewMode === "thumbnail" ? " is-active" : ""}`}
            aria-pressed={viewMode === "thumbnail"}
            title="缩略图（16:9）"
            onClick={() => onViewModeChange("thumbnail")}
          >
            缩略图
          </button>
        </div>
      </div>

      {!isDefaultLibraryQuery(value) && (
        <button
          type="button"
          className="library-toolbar__reset"
          onClick={() => onChange(DEFAULT_LIBRARY_QUERY)}
        >
          <Icon name="refresh" size={14} />
          重置
        </button>
      )}

      {filtersOpen && viewId && (
        <LibraryFilterDialog
          query={value}
          viewId={viewId}
          includeItemTypes={includeItemTypes}
          showTypeFilter={showTypeFilter}
          onClose={() => setFiltersOpen(false)}
          onApply={(next) => {
            setFiltersOpen(false);
            onChange(next);
          }}
        />
      )}
    </div>
  );
}
