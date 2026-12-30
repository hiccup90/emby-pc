import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { MouseEvent as ReactMouseEvent, ReactNode, RefObject } from "react";
import type { EmbyView } from "../emby/contract";
import { embyItems } from "../emby/client";
import { decorateItems } from "../emby/artwork";
import { HOME_ROW_FETCH, includeItemTypesForView } from "../emby/library";
import {
  displayTitleModifiers,
  formatCommunityRating,
  formatRemainingTicks,
  formatRuntimeTicks,
  itemProgress,
  itemYearLabel,
} from "../emby/format";
import { useAsyncResource } from "../emby/useAsyncResource";
import { artworkFor } from "../emby/artwork";
import { withUserData } from "../emby/useEmby";
import type { EmbyLibraryItem, EmbyLoadStatus, UserDataPatch } from "../emby/useEmby";
import { ContinueCard, HubRow, PosterCard } from "./cards";
import { useItemActions } from "./ItemActions";
import {
  ErrorNotice,
  Icon,
  LoadingNotice,
  MediaArtwork,
  PageHeader,
  ProgressBar,
} from "./shared";
import "./HomeScreen.css";

/** Fetch enough for a wide window; the grid only renders what fits. */
/** Loading placeholder count; the real row is sized after its first layout. */
const HOME_ROW_SKELETON = 8;

/** Whether a library row has data, is empty, or is still deciding. */
type HomeRowState = "pending" | "empty" | "filled";

/** Short "S1E8" label for the hero's secondary line. */
function compactEpisodeLabel(item: EmbyLibraryItem): string {
  const { parentIndexNumber, indexNumber } = item;
  if (parentIndexNumber === null || indexNumber === null) return "";
  return `S${parentIndexNumber}E${indexNumber}`;
}

/**
 * The first continue-watching item, blown up into a full-width still. It is
 * the same item the old continue row put first, so the page opens on what the
 * user was already watching instead of a generic heading.
 */
function HomeHero({
  item,
  onOpen,
  onPlay,
}: {
  item: EmbyLibraryItem;
  onOpen: (item: EmbyLibraryItem) => void;
  onPlay: (item: EmbyLibraryItem) => void;
}) {
  const actions = useItemActions();
  const episode = item.type === "Episode";
  // A portrait poster blown up to a full-width hero is a close-up crop, not a
  // backdrop: after playback the newest resume item often has no backdrop, and
  // its Primary is the 2:3 poster. Only use Primary when Emby reports a wide
  // aspect ratio; otherwise fall back to the hero's dark field.
  // An episode's Primary is a screen grab, often a tight close-up. Its
  // series backdrop is the cinematic art the detail page shows, and Emby
  // already inherits it as ParentBackdrop. Prefer that for the wide hero.
  const aspect = item.primaryImageAspectRatio;
  const widePrimary =
    aspect != null ? aspect >= 1.2 : item.type === "Episode";
  const inherited = episode ? item.parentBackdropUrl : null;
  const artwork = inherited ?? artworkFor(item) ?? (widePrimary ? item.posterUrl : null);
  const episodeLabel = episode ? compactEpisodeLabel(item) : "";
  const title = episode && item.seriesName ? item.seriesName : item.name;
  const subtitle = episode
    ? [episodeLabel, item.name].filter(Boolean).join(" · ")
    : null;
  const progress = itemProgress(item);
  const remaining = formatRemainingTicks(item);
  const runtime = formatRuntimeTicks(item.runTimeTicks);
  const rating = formatCommunityRating(item.communityRating);
  const meta = [
    itemYearLabel(item),
    item.genres.slice(0, 2).join(" / "),
    runtime !== "时长未知" && item.type !== "Series" ? runtime : null,
  ].filter((part): part is string => Boolean(part));

  const openMenu = (event: ReactMouseEvent<HTMLButtonElement>) => {
    if (!actions) return;
    const rect = event.currentTarget.getBoundingClientRect();
    actions.openMenu(item, rect.left, rect.bottom + 8);
  };

  return (
    <section className="home-hero" aria-labelledby="home-hero-title">
      <MediaArtwork
        className="home-hero__art"
        src={artwork}
        alt=""
        title={title}
        loading="eager"
      />
      <div className="home-hero__scrim" aria-hidden="true" />
      {/* Mouse-only surface: the still opens the item, but the visible 「详情」
          pill below is the one accessible entry (one action, one name). */}
      {/* Mouse-only surface; the visible 「详情」 pill is the accessible one. */}
      <div
        className="home-hero__open"
        role="presentation"
        onClick={() => onOpen(item)}
      />
      <div className="home-hero__content">
        <p className="home-hero__kicker">
          <span className="home-hero__kicker-dot" aria-hidden="true" />
          继续观看
        </p>
        <h1 className={`home-hero__title${displayTitleModifiers(title)}`} id="home-hero-title">
          {title}
        </h1>
        {subtitle && <p className="home-hero__subtitle">{subtitle}</p>}
        {(meta.length > 0 || rating || item.officialRating) && (
          <p className="home-hero__meta">
            {meta.length > 0 && <span>{meta.join(" · ")}</span>}
            {rating && (
              <span className="home-hero__rating">
                <span aria-hidden="true">★</span> {rating}
              </span>
            )}
            {item.officialRating && <span className="home-hero__cert">{item.officialRating}</span>}
          </p>
        )}
        {progress > 0 && (
          <div className="home-hero__progress">
            <ProgressBar value={progress} className="home-hero__bar" />
            <div className="home-hero__progress-copy">
              <span>{episode ? `已看 ${Math.round(progress * 100)}%` : "上次看到"}</span>
              {remaining && <span>{remaining}</span>}
            </div>
          </div>
        )}
        <div className="home-hero__actions">
          <button
            type="button"
            className="button button--primary button--large home-hero__play"
            onClick={() => onPlay(item)}
          >
            <Icon name="play" size={18} />
            {progress > 0 ? "继续播放" : "播放"}
          </button>
          <button
            type="button"
            className="home-hero__details"
            onClick={() => onOpen(item)}
            aria-label={`查看《${title}》详情`}
          >
            <Icon name="info" size={16} />
            详情
          </button>
          {actions && (
            <button
              type="button"
              className="home-hero__icon"
              onClick={openMenu}
              aria-label={`更多《${title}》操作`}
              title="更多操作"
            >
              <Icon name="more" size={20} />
            </button>
          )}
        </div>
      </div>
    </section>
  );
}

/** Keeps the hero's height while continue-watching is still loading. */
function HomeHeroSkeleton({ onRetry }: { onRetry?: () => void }) {
  return (
    <div className="home-hero home-hero--skeleton">
      <div className="home-hero__content">
        {/* A visible line, not only the skeleton: a hung server used to look
            like a black window with a few dim bars, and after a few seconds it
            also offers the only action that can recover. */}
        <span className="skeleton-line skeleton-line--kicker" aria-hidden="true" />
        <LoadingNotice label="正在读取媒体库…" onRetry={onRetry} />
        <span className="skeleton-line skeleton-line--title" aria-hidden="true" />
        <span className="skeleton-line skeleton-line--meta" aria-hidden="true" />
        <span className="skeleton-line skeleton-line--button" aria-hidden="true" />
      </div>
    </div>
  );
}

export interface HomeScreenProps {
  /** Changes after delete/identify so every library row re-reads its items. */
  refreshKey?: number;
  /** The app's single scroll pane; lazy rows observe it rather than the window. */
  scrollRoot?: RefObject<HTMLElement | null>;
  /** Continue-watching items (server order, usually most recent first). */
  resume: EmbyLibraryItem[];
  resumeStatus: EmbyLoadStatus;
  resumeError?: string | null;
  /** Libraries selected for the home page, already in display order. */
  views: EmbyView[];
  /** State of the library-list request behind `views`; a failed read must
   * never be rendered as "this library has nothing". */
  viewsStatus: EmbyLoadStatus;
  viewsError?: string | null;
  /** Retry the failed library list; the rows and the hero read again with it. */
  onRetryViews?: () => void;
  /** Session watched/favorite patches, applied to the row items below. */
  userData?: Record<string, UserDataPatch>;
  /** Resets each library row when the signed-in user changes. */
  userId: string;
  onOpen: (item: EmbyLibraryItem) => void;
  onPlay: (item: EmbyLibraryItem) => void;
  /** Jump to the full library view when the home page is empty. */
  onSeeAll: () => void;
  /** Open one library's full grid from its home row header. */
  onSeeLibrary: (viewId: string) => void;
  /** Retry the continue-watching row after a failure. */
  onRetryResume?: () => void;
}

function HomeSkeletonRow({ count }: { count: number }) {
  return (
    <div className="hub__track home-skeleton" aria-hidden="true">
      {Array.from({ length: count }, (_, index) => (
        <span className="skeleton-card" key={index}>
          <span className="skeleton-block skeleton-block--landscape" />
          <span className="skeleton-line" />
          <span className="skeleton-line skeleton-line--short" />
        </span>
      ))}
    </div>
  );
}

function HomeLibrarySkeleton() {
  const ref = useRef<HTMLDivElement>(null);
  const columns = useGridColumns(ref);

  return (
    <div className="home-library-grid home-skeleton" ref={ref} aria-hidden="true">
      {Array.from({ length: columns }, (_, index) => (
        <span className="skeleton-card" key={index}>
          <span className="skeleton-block" />
          <span className="skeleton-line" />
          <span className="skeleton-line skeleton-line--short" />
        </span>
      ))}
    </div>
  );
}

/** How many fixed-width poster columns the grid currently fits. */
function useGridColumns(ref: RefObject<HTMLDivElement | null>): number {
  const [columns, setColumns] = useState(HOME_ROW_SKELETON);

  useLayoutEffect(() => {
    const grid = ref.current;
    if (!grid) return undefined;
    const update = () => {
      // auto-fill exposes one computed track per column, including empty ones,
      // so this is exactly how many cards fit on one line at the current width.
      const tracks = getComputedStyle(grid).gridTemplateColumns.trim().split(/\s+/).length;
      setColumns((current) => (current === tracks ? current : tracks));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(grid);
    return () => observer.disconnect();
  }, [ref]);

  return columns;
}

/** One library row: fixed-size posters, as many as the window fits on one line. */
function HomeLibraryGrid({
  items,
  userData,
  onOpen,
  onPlay,
}: {
  items: EmbyLibraryItem[];
  userData: Record<string, UserDataPatch>;
  onOpen: (item: EmbyLibraryItem) => void;
  onPlay: (item: EmbyLibraryItem) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const columns = useGridColumns(ref);

  return (
    <div className="home-library-grid" ref={ref}>
      {items.slice(0, columns).map((item) => (
        <PosterCard
          key={item.id}
          item={withUserData(item, userData[item.id])}
          landscape={false}
          onSelect={onOpen}
          onPlay={onPlay}
        />
      ))}
    </div>
  );
}

function HomeSection({
  title,
  meta,
  status,
  error,
  onRetry,
  children,
}: {
  title: string;
  meta?: ReactNode;
  status: EmbyLoadStatus;
  error?: string | null;
  onRetry?: () => void;
  children: ReactNode;
}) {
  if (status === "loading" || status === "idle") {
    return (
      <section className="home-hub" aria-label={title} aria-busy="true">
        <div className="hub__header">
          <h2 className="hub__title">{title}</h2>
        </div>
        <HomeSkeletonRow count={4} />
      </section>
    );
  }

  if (status === "error") {
    return (
      <section className="home-hub" aria-label={title}>
        <div className="hub__header">
          <h2 className="hub__title">{title}</h2>
        </div>
        <ErrorNotice
          message={error ?? `无法读取「${title}」。`}
          onRetry={onRetry}
          retryLabel="重试"
        />
      </section>
    );
  }

  return (
    <HubRow title={title} meta={meta} variant="landscape">
      {children}
    </HubRow>
  );
}

/** One selected library's fixed-size "recently added" row. */
function HomeLibrarySection({
  view,
  userId,
  refreshKey,
  scrollRoot,
  onOpen,
  onPlay,
  onSeeLibrary,
  onRowState,
  userData,
}: {
  view: EmbyView;
  userId: string;
  refreshKey: number;
  scrollRoot?: RefObject<HTMLElement | null>;
  onOpen: (item: EmbyLibraryItem) => void;
  onPlay: (item: EmbyLibraryItem) => void;
  onSeeLibrary: (viewId: string) => void;
  onRowState: (viewId: string, state: HomeRowState) => void;
  userData: Record<string, UserDataPatch>;
}) {
  const sectionRef = useRef<HTMLElement>(null);
  const [nearViewport, setNearViewport] = useState(false);

  // Only the rows that approach the viewport are requested; the page scrolls
  // inside `.app-content`, so that element (not the window) is the observer
  // root, and the margin starts the read just before a row slides in.
  useEffect(() => {
    if (nearViewport) return undefined;
    const node = sectionRef.current;
    if (!node) return undefined;
    if (typeof IntersectionObserver === "undefined") {
      setNearViewport(true);
      return undefined;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNearViewport(true);
      },
      { root: scrollRoot?.current ?? null, rootMargin: "480px 0px" },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [nearViewport, scrollRoot]);

  const resource = useAsyncResource(
    () => {
      const includeItemTypes = includeItemTypesForView(view);
      return embyItems({
        parentId: view.id,
        recursive: true,
        sortBy: "DateCreated",
        sortOrder: "Descending",
        limit: HOME_ROW_FETCH,
        ...(includeItemTypes ? { includeItemTypes } : {}),
        // The row only ever shows one line of cards and never paginates, so
        // the server does not need to count the whole library.
        enableTotalRecordCount: false,
      }).then((page) => decorateItems(page.items));
    },
    // The cache key deliberately leaves out `refreshKey`: a delete/identify
    // keeps the previous row on screen while it refreshes.
    `home:${view.id}:${HOME_ROW_FETCH}`,
    {
      enabled: Boolean(userId) && nearViewport,
      fallbackError: `无法读取「${view.name}」的最近入库。`,
      cache: true,
      refreshKey,
    },
  );
  const items = resource.data ?? [];

  // A hidden empty row would otherwise leave the whole page blank when every
  // selected library is empty; the page decides the empty state from this.
  useEffect(() => {
    if (!userId) return;
    onRowState(
      view.id,
      resource.status === "ready" ? (items.length === 0 ? "empty" : "filled") : "pending",
    );
  }, [items.length, onRowState, resource.status, userId, view.id]);

  if (!userId) return null;
  if (resource.status === "ready" && items.length === 0) return null;

  return (
    <section className="home-hub" aria-label={`${view.name} 最近入库`} ref={sectionRef}>
      <div className="hub__header">
        <div className="hub__heading">
          <h2 className="hub__title">{view.name}</h2>
          <span className="hub__meta">最近入库</span>
        </div>
        <button
          type="button"
          className="hub__more"
          onClick={() => onSeeLibrary(view.id)}
          aria-label={`查看「${view.name}」全部`}
        >
          查看全部
          <Icon name="chevron-right" size={14} />
        </button>
      </div>
      {resource.status === "loading" || resource.status === "idle" ? (
        <HomeLibrarySkeleton />
      ) : resource.status === "error" ? (
        <ErrorNotice
          message={resource.error ?? `无法读取「${view.name}」的最近入库。`}
          onRetry={resource.reload}
          retryLabel="重试"
        />
      ) : (
        <>
          <HomeLibraryGrid items={items} userData={userData} onOpen={onOpen} onPlay={onPlay} />
          {resource.error && (
            <ErrorNotice
              message={`${resource.error} 当前显示上次的结果。`}
              onRetry={resource.reload}
              retryLabel="重试"
            />
          )}
        </>
      )}
    </section>
  );
}

/**
 * Home page: "继续观看" followed by one fixed-size "recently added" row per
 * selected Emby library. The rows never scroll horizontally; narrow windows
 * wrap the cards instead.
 */
export default function HomeScreen({
  refreshKey = 0,
  scrollRoot,
  resume,
  resumeStatus,
  resumeError,
  views,
  viewsStatus,
  viewsError,
  onRetryViews,
  userData = {},
  userId,
  onOpen,
  onPlay,
  onSeeAll,
  onSeeLibrary,
  onRetryResume,
}: HomeScreenProps) {
  const [rowStates, setRowStates] = useState<Record<string, HomeRowState>>({});
  const reportRowState = useCallback((viewId: string, state: HomeRowState) => {
    setRowStates((current) =>
      current[viewId] === state ? current : { ...current, [viewId]: state },
    );
  }, []);
  const allRowsEmpty =
    views.length > 0 && views.every((view) => rowStates[view.id] === "empty");
  // A failed library list is not an empty library: showing "还没有可以展示的
  // 内容" here sends the user looking for content that is still on the server.
  const viewsFailed = viewsStatus === "error";
  // Defensive: both states are only meaningful once they answered. The
  // library hook flips views/resume to "ready" together, so this is not
  // currently reachable as a race; it keeps the panel from ever appearing
  // under a still-loading list.
  const empty =
    viewsStatus === "ready" &&
    resumeStatus === "ready" &&
    resume.length === 0 &&
    (views.length === 0 || allRowsEmpty);
  // The hero is the first continue-watching entry. Removing it from the row
  // below keeps the same title from appearing twice on one screen.
  const hero = resume[0] ?? null;
  const resumeRest = hero ? resume.slice(1) : resume;
  const showResumeRow = resumeRest.length > 0 || resumeStatus === "error";

  return (
    <main className="page home-page">
      {hero ? (
        <HomeHero item={hero} onOpen={onOpen} onPlay={onPlay} />
      ) : resumeStatus === "loading" ||
        resumeStatus === "idle" ||
        viewsStatus === "loading" ||
        viewsStatus === "idle" ? (
        // No hero and nothing answered yet: keep the skeleton (and its visible
        // loading line) instead of leaving an empty window above the rows.
        <HomeHeroSkeleton onRetry={onRetryViews} />
      ) : null}
      {!hero && !(resumeStatus === "loading" || resumeStatus === "idle") && (
        // Without a hero the page used to start straight at a library row,
        // with no page identity above it.
        <PageHeader title="首页" />
      )}
      {viewsFailed && (
        <div className="home-page__notice">
          <ErrorNotice
            message={viewsError ?? "无法读取媒体库列表，请检查服务器与网络后重试。"}
            onRetry={onRetryViews}
            retryLabel="重新读取"
          />
        </div>
      )}
      {showResumeRow && (
        <HomeSection
          title="继续观看"
          meta={resume.length > 0 ? `${resume.length} 部未看完` : undefined}
          status={resumeStatus}
          error={resumeError}
          onRetry={onRetryResume}
        >
          {resumeRest.map((item) => (
            <ContinueCard key={item.id} item={item} onPlay={onPlay} onDetails={onOpen} />
          ))}
        </HomeSection>
      )}

      {views.map((view) => (
        <HomeLibrarySection
          key={view.id}
          view={view}
          userId={userId}
          refreshKey={refreshKey}
          scrollRoot={scrollRoot}
          onOpen={onOpen}
          onPlay={onPlay}
          onSeeLibrary={onSeeLibrary}
          onRowState={reportRowState}
          userData={userData}
        />
      ))}

      {empty && (
        <div className="home-page__empty">
          <span className="home-page__empty-icon" aria-hidden="true">
            <Icon name="film" size={26} />
          </span>
          <p>媒体库里还没有可显示的内容</p>
          <button type="button" className="button button--secondary" onClick={onSeeAll}>
            去媒体库看看
          </button>
        </div>
      )}
    </main>
  );
}
