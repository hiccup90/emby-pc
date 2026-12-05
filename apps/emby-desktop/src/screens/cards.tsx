import { useCallback, useEffect, useRef, useState } from "react";
import type {
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from "react";
import type { EmbyLibraryItem } from "../emby/useEmby";
import {
  formatRemainingTicks,
  itemEpisodeLabel,
  itemProgress,
  itemYearLabel,
} from "../emby/format";
import { isPlayableItemType } from "../emby/library";
import { useItemActions } from "./ItemActions";
import { artworkFor } from "../emby/artwork";
import { Icon, MediaArtwork, ProgressBar } from "./shared";

/** Context-menu key or Shift+F10 opens the same menu as a right click. */
function isContextMenuKey(event: ReactKeyboardEvent): boolean {
  return event.key === "ContextMenu" || (event.shiftKey && event.key === "F10");
}

/** 2:3 (or 16:9) poster with Plex-style badges; used by the library and detail rows. */
export function PosterCard({
  item,
  landscape,
  onSelect,
  onPlay,
  subtitle: subtitleOverride,
}: {
  item: EmbyLibraryItem;
  landscape: boolean;
  onSelect: (item: EmbyLibraryItem) => void;
  /** When provided, playable items get a hover play action on the artwork. */
  onPlay?: (item: EmbyLibraryItem) => void;
  /** Overrides the default year line (e.g. series + episode for search hits). */
  subtitle?: string | null;
}) {
  const progress = itemProgress(item);
  const isSeries = item.type === "Series";
  const unplayedCount = isSeries ? item.userData.unplayedItemCount ?? 0 : 0;
  const unwatched = !isSeries && !item.userData.played && progress === 0 && item.type !== "Video";
  // The title already shows whether it is a movie or a series; only add a
  // year when the server supplied one.
  const subtitle = subtitleOverride ?? itemYearLabel(item);
  const actions = useItemActions();
  const selecting = actions?.selection.active ?? false;
  const selected = selecting && (actions?.selection.ids.has(item.id) ?? false);

  const handleClick = () => {
    if (selecting && actions) {
      actions.selection.toggle(item);
      return;
    }
    onSelect(item);
  };

  const canPlay = Boolean(onPlay) && !selecting && isPlayableItemType(item.type);

  return (
    <div
      className={`poster-card${landscape ? " poster-card--landscape" : ""}${subtitle ? "" : " poster-card--bare"}${selecting ? " is-selecting" : ""}${selected ? " is-selected" : ""}`}
      onContextMenu={(event) => {
        if (!actions) return;
        event.preventDefault();
        actions.openMenu(item, event.clientX, event.clientY);
      }}
    >
      <button
        type="button"
        className="poster-card__open"
        onClick={handleClick}
        onKeyDown={(event) => {
          if (!actions || !isContextMenuKey(event)) return;
          event.preventDefault();
          const rect = event.currentTarget.getBoundingClientRect();
          actions.openMenu(item, rect.left + rect.width / 2, rect.top + 8);
        }}
        aria-label={selecting ? `选择《${item.name}》` : `查看《${item.name}》详情`}
        aria-pressed={selecting ? selected : undefined}
      >
        <span className="poster-card__frame">
          <MediaArtwork
            // Match Emby's own thumbnail view: use the 16:9 Thumb when the
            // server has one, otherwise its 16:9 Backdrop. A poster is 2:3 and
            // must never be cropped into this card.
            src={landscape ? artworkFor(item, "landscape") : item.posterUrl}
            alt=""
            title={item.name}
            fallbackLabel="无图"
            loading="lazy"
          />
          {unwatched && <span className="badge-unwatched" aria-hidden="true" />}
          {unplayedCount > 0 && (
            <span className="badge-count" aria-hidden="true">
              {unplayedCount > 99 ? "99+" : unplayedCount}
            </span>
          )}
          {progress > 0 && <ProgressBar value={progress} className="poster-card__progress" />}
          {selecting && (
            <span className="poster-card__select" aria-hidden="true">
              {selected && <Icon name="check" size={14} />}
            </span>
          )}
        </span>
        <span className="poster-card__title">{item.name}</span>
        {subtitle && <span className="poster-card__meta">{subtitle}</span>}
      </button>
      {canPlay && (
        <button
          type="button"
          className="poster-card__play"
          onClick={() => onPlay?.(item)}
          aria-label={`播放《${item.name}》`}
          title="播放"
        >
          <Icon name="play" size={18} />
        </button>
      )}
    </div>
  );
}

/**
 * 16:9 continue-watching card: backdrop with the amber progress bar, the series
 * name for episodes and the resume point underneath. Clicking anywhere opens
 * the detail page; the centred play button resumes playback.
 */
export function ContinueCard({
  item,
  onPlay,
  onDetails,
}: {
  item: EmbyLibraryItem;
  onPlay: (item: EmbyLibraryItem) => void;
  onDetails: (item: EmbyLibraryItem) => void;
}) {
  const progress = itemProgress(item);
  const episode = item.type === "Episode";
  const title = episode && item.seriesName ? item.seriesName : item.name;
  const lead = episode ? itemEpisodeLabel(item) : itemYearLabel(item);
  const remaining = formatRemainingTicks(item);
  const metaMain = (episode ? [lead, item.name] : [lead]).filter(Boolean).join(" · ");
  const label = episode
    ? `继续观看《${title}》${lead ? ` ${lead}` : ""} ${item.name}`
    : `继续观看《${title}》`;
  const actions = useItemActions();
  const selecting = actions?.selection.active ?? false;
  const selected = selecting && (actions?.selection.ids.has(item.id) ?? false);

  return (
    <div
      className={`continue-card${selecting ? " is-selecting" : ""}${selected ? " is-selected" : ""}`}
      onContextMenu={(event) => {
        if (!actions) return;
        event.preventDefault();
        actions.openMenu(item, event.clientX, event.clientY);
      }}
      onClickCapture={(event) => {
        if (!selecting || !actions) return;
        event.preventDefault();
        event.stopPropagation();
        actions.selection.toggle(item);
      }}
    >
      {/* The card body resumes playback (Plex's continue card does the same);
          "详情" is the secondary action that appears on hover/focus. */}
      <button
        type="button"
        className="continue-card__open"
        onClick={() => onPlay(item)}
        onKeyDown={(event) => {
          if (!actions || !isContextMenuKey(event)) return;
          event.preventDefault();
          const rect = event.currentTarget.getBoundingClientRect();
          actions.openMenu(item, rect.left + rect.width / 2, rect.top + 8);
        }}
        aria-label={selecting ? `选择《${title}》` : label}
        aria-pressed={selecting ? selected : undefined}
      >
        <span className="continue-card__frame">
          <MediaArtwork src={artworkFor(item)} alt="" title={title} loading="lazy" />
          <ProgressBar value={progress} className="continue-card__progress" />
          {selecting && (
            <span className="continue-card__select" aria-hidden="true">
              {selected && <Icon name="check" size={14} />}
            </span>
          )}
        </span>
        <span className="continue-card__title">{title}</span>
        <span className="continue-card__meta">
          <span className="continue-card__meta-main">{metaMain || "继续观看"}</span>
          {remaining && <span className="continue-card__remaining">{remaining}</span>}
        </span>
      </button>
      {/* Decorative: the whole card already plays, so this must not be a
          second control with the same action. */}
      <span className="continue-card__play" aria-hidden="true">
        <Icon name="play" size={20} />
      </span>
      {!selecting && (
        <button
          type="button"
          className="continue-card__details"
          onClick={() => onDetails(item)}
          aria-label={`查看《${title}》详情`}
          title="查看详情"
        >
          <Icon name="info" size={16} />
        </button>
      )}
    </div>
  );
}

/** Horizontal hub row. Drag with the mouse (or use the wheel) to pan. */
type HubVariant = "landscape" | "poster" | "person";

export function HubRow({
  title,
  meta,
  variant = "landscape",
  children,
}: {
  title: string;
  /** Muted suffix after the title, e.g. "最近入库". */
  meta?: ReactNode;
  /** Card shape, sets the column width: 16:9 cards, 2:3 posters or people. */
  variant?: HubVariant;
  children: ReactNode;
}) {
  const trackRef = useRef<HTMLDivElement>(null);
  /** Whether the row can still page back/forward; drives the arrow buttons. */
  const [edges, setEdges] = useState({ back: false, forward: false });
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startScroll: number;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);

  // Horizontal wheel / touchpad gestures pan a hub row; vertical wheel and
  // vertical touchpad scroll stay with the page. Wheel events do not expose
  // whether they came from a mouse or a touchpad, so vertical-to-horizontal
  // conversion is limited to Shift+wheel (the standard mouse gesture).
  // The listener must be non-passive to be able to preventDefault.
  const updateEdges = useCallback(() => {
    const track = trackRef.current;
    if (!track) return;
    const max = track.scrollWidth - track.clientWidth;
    const next = { back: track.scrollLeft > 2, forward: max > 2 && track.scrollLeft < max - 2 };
    setEdges((current) =>
      current.back === next.back && current.forward === next.forward ? current : next,
    );
  }, []);

  // The row is rebuilt when its items change, so re-measure after every
  // render that produced new children (a fetch settling, a resize).
  useEffect(() => {
    updateEdges();
    const track = trackRef.current;
    if (!track) return undefined;
    const observer = new ResizeObserver(updateEdges);
    observer.observe(track);
    return () => observer.disconnect();
  }, [children, updateEdges]);

  const page = (direction: -1 | 1) => {
    const track = trackRef.current;
    if (!track) return;
    const max = Math.max(0, track.scrollWidth - track.clientWidth);
    const left = Math.min(max, Math.max(0, track.scrollLeft + direction * track.clientWidth * 0.85));
    track.scrollTo({ left, behavior: "smooth" });
  };

  useEffect(() => {
    const track = trackRef.current;
    if (!track) return undefined;
    const onWheel = (event: WheelEvent) => {
      const max = track.scrollWidth - track.clientWidth;
      if (max <= 0) return;
      // Line/page deltas (some Windows drivers) are scaled to pixels.
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? track.clientWidth : 1;
      const dx = event.deltaX * unit;
      const dy = event.deltaY * unit;
      // A horizontal touchpad swipe carries a little vertical drift; ignore a
      // gesture that is actually more vertical than horizontal. Shift+wheel is
      // the standard mouse gesture for horizontal scrolling.
      if (!event.shiftKey && Math.abs(dx) <= Math.abs(dy)) return;
      const delta = event.shiftKey && Math.abs(dy) > Math.abs(dx) ? dy : dx;
      if (delta === 0) return;
      const atStart = track.scrollLeft <= 0;
      const atEnd = track.scrollLeft >= max - 1;
      if ((delta < 0 && atStart) || (delta > 0 && atEnd)) return;
      event.preventDefault();
      track.scrollLeft = Math.min(max, Math.max(0, track.scrollLeft + delta));
    };
    track.addEventListener("wheel", onWheel, { passive: false });
    return () => track.removeEventListener("wheel", onWheel);
  }, []);

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    const track = event.currentTarget;
    if (track.scrollWidth <= track.clientWidth) return;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startScroll: track.scrollLeft,
      moved: false,
    };
    suppressClickRef.current = false;
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const track = event.currentTarget;
    const delta = event.clientX - drag.startX;
    if (!drag.moved) {
      // A few pixels of hand tremor must not turn a click into a drag; past
      // that the row follows the pointer and the click is swallowed below.
      if (Math.abs(delta) < 6) return;
      drag.moved = true;
      track.classList.add("is-dragging");
      // Capture only after the drag threshold: a plain click must still reach
      // the card button underneath.
      track.setPointerCapture?.(event.pointerId);
    }
    event.preventDefault();
    track.scrollLeft = drag.startScroll - delta;
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const track = event.currentTarget;
    if (track.hasPointerCapture?.(event.pointerId)) {
      track.releasePointerCapture(event.pointerId);
    }
    track.classList.remove("is-dragging");
    if (drag.moved) {
      // The click event follows pointerup; swallow exactly that one so a drag
      // does not open the card under the pointer.
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 0);
    }
    dragRef.current = null;
  };

  const onClickCapture = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (!suppressClickRef.current) return;
    suppressClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  };

  return (
    <section className="hub" aria-label={title}>
      <div className="hub__header">
        <div className="hub__heading">
          <h2 className="hub__title">{title}</h2>
          {meta && <span className="hub__meta">{meta}</span>}
        </div>
      </div>
      <div className="hub__viewport">
        <button
          type="button"
          className="hub__arrow hub__arrow--back"
          onClick={() => page(-1)}
          disabled={!edges.back}
          aria-label={`${title}：向前翻一页`}
        >
          <Icon name="chevron-left" size={18} />
        </button>
        <button
          type="button"
          className="hub__arrow hub__arrow--forward"
          onClick={() => page(1)}
          disabled={!edges.forward}
          aria-label={`${title}：向后翻一页`}
        >
          <Icon name="chevron-right" size={18} />
        </button>
      <div
        className={[
          "hub__track",
          `hub__track--${variant}`,
          !edges.back && "is-at-start",
          !edges.forward && "is-at-end",
        ]
          .filter(Boolean)
          .join(" ")}
        ref={trackRef}
        onScroll={updateEdges}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onClickCapture={onClickCapture}
        onDragStart={(event) => event.preventDefault()}
      >
          {children}
        </div>
      </div>
    </section>
  );
}
