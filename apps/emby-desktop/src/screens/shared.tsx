import { useEffect, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent, ReactNode, RefObject } from "react";

export type IconName =
  | "arrow-left"
  | "play"
  | "refresh"
  | "alert"
  | "film"
  | "tv"
  | "camera"
  | "music"
  | "clapperboard"
  | "headphones"
  | "layers"
  | "folder"
  | "chevron-left"
  | "chevron-right"
  | "chevron-up"
  | "chevron-down"
  | "info"
  | "more"
  | "check"
  | "filter"
  | "heart"
  | "select"
  | "identify"
  | "trash"
  | "logout"
  | "home"
  | "search"
  | "settings"
  | "gear";

export function Icon({ name, size = 18 }: { name: IconName; size?: number }) {
  const shared = {
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.7,
    strokeLinecap: "round" as const,
    strokeLinejoin: "round" as const,
  };
  const paths: Record<IconName, ReactNode> = {
    home: (
      <>
        <path d="M4 10.5 12 4l8 6.5V19a1 1 0 0 1-1 1h-4.5v-5h-5v5H5a1 1 0 0 1-1-1z" />
      </>
    ),
    search: (
      <>
        <circle cx="11" cy="11" r="6.5" />
        <path d="M16 16l4 4" />
      </>
    ),
    settings: (
      <>
        <circle cx="12" cy="12" r="3" />
        <path d="M12 3v2.2M12 18.8V21M3 12h2.2M18.8 12H21M5.6 5.6l1.6 1.6M16.8 16.8l1.6 1.6M18.4 5.6l-1.6 1.6M7.2 16.8l-1.6 1.6" />
      </>
    ),
    // A real cog: the old "circle + long rays" glyph read as a sun at 22px.
    gear: (
      <>
        <circle cx="12" cy="12" r="3.2" />
        <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15 1.65 1.65 0 0 0 3.17 14H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68 1.65 1.65 0 0 0 10 3.17V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
      </>
    ),
    "arrow-left": (
      <>
        <path d="m11 18-6-6 6-6" />
        <path d="M5 12h14" />
      </>
    ),
    play: <path d="M8 5.2v13.6a.8.8 0 0 0 1.2.7l10.4-6.8a.8.8 0 0 0 0-1.4L9.2 4.5a.8.8 0 0 0-1.2.7z" fill="currentColor" stroke="none" />,
    refresh: (
      <>
        <path d="M20 7v5h-5" />
        <path d="M4 17v-5h5" />
        <path d="M6.1 9a7 7 0 0 1 11.5-2L20 12M4 12l2.4 5a7 7 0 0 0 11.5-2" />
      </>
    ),
    alert: (
      <>
        <path d="M12 4 3 20h18z" />
        <path d="M12 9v5" />
        <path d="M12 17.2v.1" />
      </>
    ),
    film: (
      <>
        <rect x="3.5" y="4" width="17" height="16" rx="2" />
        <path d="M7.5 4v16M16.5 4v16M3.5 9h4M3.5 15h4M16.5 9h4M16.5 15h4" />
      </>
    ),
    tv: (
      <>
        <rect x="3" y="7" width="18" height="12.5" rx="2" />
        <path d="m8.5 3 3.5 4 3.5-4" />
      </>
    ),
    camera: (
      <>
        <rect x="3" y="6.5" width="13" height="11" rx="2" />
        <path d="m16 10.5 5-3v9l-5-3" />
      </>
    ),
    music: (
      <>
        <path d="M9 17.5V6l11-2v11.5" />
        <circle cx="6.5" cy="17.5" r="2.5" />
        <circle cx="17.5" cy="15.5" r="2.5" />
      </>
    ),
    // Documentaries: Emby reports them as collectionType "movies", so the
    // rail tells them apart by the slanted clapper top.
    clapperboard: (
      <>
        <rect x="3.2" y="5.6" width="17.6" height="13.6" rx="2" />
        <path d="M3.2 10h17.6" />
        <path d="m6.6 5.6 1.7 4.4M11.2 5.6l1.7 4.4M15.8 5.6l1.7 4.4" />
      </>
    ),
    headphones: (
      <>
        <path d="M4 14v-2a8 8 0 0 1 16 0v2" />
        <rect x="2.8" y="13.5" width="4.4" height="6.5" rx="1.6" />
        <rect x="16.8" y="13.5" width="4.4" height="6.5" rx="1.6" />
      </>
    ),
    layers: (
      <>
        <path d="m12 3.5 9 5-9 5-9-5z" />
        <path d="m3 12.5 9 5 9-5" />
        <path d="m3 16.5 9 5 9-5" />
      </>
    ),
    folder: <path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z" />,
    "chevron-left": <path d="m14.5 18-6-6 6-6" />,
    "chevron-right": <path d="m9.5 18 6-6-6-6" />,
    "chevron-up": <path d="m6 14.5 6-6 6 6" />,
    "chevron-down": <path d="m6 9.5 6 6 6-6" />,
    info: (
      <>
        <circle cx="12" cy="12" r="9" />
        <path d="M12 11v5M12 8h.01" />
      </>
    ),
    more: (
      <>
        <circle cx="5" cy="12" r="1.4" fill="currentColor" stroke="none" />
        <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
        <circle cx="19" cy="12" r="1.4" fill="currentColor" stroke="none" />
      </>
    ),
    check: <path d="m5 12.5 4.5 4.5L19 7.5" />,
    filter: <path d="M4 5h16l-6 7.6V19l-4-2v-4.4z" />,
    heart: (
      <path d="M20.8 6.6a5.5 5.5 0 0 0-7.8 0L12 7.6l-1-1a5.5 5.5 0 0 0-7.8 7.8l1 1L12 23l7.8-7.6 1-1a5.5 5.5 0 0 0 0-7.8z" />
    ),
    select: (
      <>
        <rect x="3.5" y="3.5" width="17" height="17" rx="2.5" strokeDasharray="3 2.5" />
        <path d="m8 12 2.7 2.7L16.5 9" />
      </>
    ),
    identify: (
      <>
        <circle cx="10.5" cy="10.5" r="6" />
        <path d="m15 15 4.5 4.5M10.5 7.5v6M7.5 10.5h6" />
      </>
    ),
    trash: (
      <>
        <path d="M4.5 7h15M9 7V4.5h6V7M6.5 7l.8 12.5h9.4L17.5 7" />
        <path d="M10 11v5M14 11v5" />
      </>
    ),
    logout: (
      <>
        <path d="M14.5 4h3.5a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-3.5" />
        <path d="m9.5 16.5-4.5-4.5 4.5-4.5" />
        <path d="M5 12h11" />
      </>
    ),
  };

  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24" {...shared}>
      {paths[name]}
    </svg>
  );
}

/** Close the current screen on Escape unless something else already handled it. */
export function useEscape(handler: () => void): void {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        handler();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handler]);
}

/** App wordmark. `drag` keeps it part of the title bar drag region. */
export function BrandMark({ drag = false, large = false }: { drag?: boolean; large?: boolean }) {
  const dragProps = drag ? { "data-tauri-drag-region": "true" } : {};
  return (
    <span className={`brand-mark${large ? " brand-mark--large" : ""}`} {...dragProps}>
      Emby
      <span className="brand-mark__accent" {...dragProps}>
        PC
      </span>
    </span>
  );
}

interface MediaArtworkProps {
  src: string | null | undefined;
  alt: string;
  title: string;
  className?: string;
  loading?: "lazy" | "eager";
  /** Placeholder text when there is no image; defaults to the item title. */
  fallbackLabel?: string;
}

/**
 * Real Emby image with a deterministic local fallback. A failed image request
 * must never leave an empty frame behind.
 */
export function MediaArtwork({
  src,
  alt,
  title,
  className = "",
  loading = "lazy",
  fallbackLabel,
}: MediaArtworkProps) {
  // Keyed by URL instead of reset in an effect: a fast (cached) load must not
  // be undone by a reset that runs after it.
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const usable = Boolean(src) && failedSrc !== src;
  const loaded = usable && loadedSrc === src;

  return (
    <span className={`media-artwork ${className}`.trim()} data-loaded={loaded ? "true" : "false"}>
      {!usable && (
        <span className="media-artwork__fallback" aria-hidden="true">
          <span>{fallbackLabel ?? (title.trim() || "·")}</span>
        </span>
      )}
      {src && usable && (
        <img
          src={src}
          alt={alt}
          loading={loading}
          decoding="async"
          onLoad={() => setLoadedSrc(src)}
          onError={() => setFailedSrc(src)}
        />
      )}
    </span>
  );
}

const URL_IN_TEXT = /https?:\/\/[^\s）)]+/i;
const CJK_TEXT = /[\u4e00-\u9fff]/;

/**
 * Split one error line into the sentence a person reads and the raw backend
 * text behind it.
 *
 * The backend classifies errors (`reason`) and keeps the redacted request URL
 * inside messages that describe an HTTP status ("Emby 服务器出错（HTTP 500）：
 * http://emby.home:8096/..."). That URL is the only diagnostic a user can pass
 * on, so it stays available behind the folded "详情" line instead of being
 * shown inline. This split lives here, once, for every ErrorNotice.
 */
function splitErrorText(message: string): { text: string; detail: string | null } {
  if (!URL_IN_TEXT.test(message)) {
    return CJK_TEXT.test(message)
      ? { text: message, detail: null }
      : { text: "读取失败，请稍后重试。", detail: message };
  }
  const stripped = message
    .replace(new RegExp(URL_IN_TEXT, "gi"), "")
    .replace(/[\s（(：:，,]+$/u, "")
    .trim();
  return {
    text: CJK_TEXT.test(stripped) ? stripped : "读取失败，请稍后重试。",
    detail: message.trim(),
  };
}

interface ErrorNoticeProps {
  message: string;
  onRetry?: () => void;
  retryLabel?: string;
}

export function ErrorNotice({
  message,
  onRetry,
  retryLabel = "重试",
}: ErrorNoticeProps) {
  const { text, detail } = splitErrorText(message);
  return (
    <div className="error-notice" role="alert">
      <span className="error-notice__icon" aria-hidden="true">
        <Icon name="alert" size={17} />
      </span>
      <div className="error-notice__message">
        <span>{text}</span>
        {detail && (
          <details className="error-notice__details">
            <summary>详情</summary>
            <code>{detail}</code>
          </details>
        )}
      </div>
      {onRetry && (
        <button className="error-notice__retry" type="button" onClick={onRetry}>
          <Icon name="refresh" size={13} />
          {retryLabel}
        </button>
      )}
    </div>
  );
}

interface PageHeaderProps {
  title: string;
  /** Anchor id, so a section can point `aria-labelledby` at the heading. */
  titleId?: string;
  subtitle?: string;
  /** Secondary fact on the same line (item count, save state). */
  aside?: ReactNode;
}

/** One page heading for every top-level screen: 22px, optional subtitle. */
export function PageHeader({ title, titleId, subtitle, aside }: PageHeaderProps) {
  return (
    <header className="page-head">
      <div className="page-head__text">
        <h1 className="page-head__title" id={titleId}>
          {title}
        </h1>
        {subtitle && <p className="page-head__subtitle">{subtitle}</p>}
      </div>
      {aside && <div className="page-head__aside">{aside}</div>}
    </header>
  );
}

interface EmptyStateProps {
  icon?: IconName;
  title: string;
  description?: string;
  /** Buttons under the text ("清空搜索"). */
  children?: ReactNode;
}

/** Shared "nothing to show" block: search idle, no results, empty library. */
export function EmptyState({ icon = "search", title, description, children }: EmptyStateProps) {
  return (
    <div className="empty-block">
      <span className="empty-block__icon" aria-hidden="true">
        <Icon name={icon} size={30} />
      </span>
      <p className="empty-block__title">{title}</p>
      {description && <p className="empty-block__text">{description}</p>}
      {children && <div className="empty-block__actions">{children}</div>}
    </div>
  );
}

interface LoadingNoticeProps {
  label: string;
  /** Shown once the request has been silent for `delayMs`. */
  onRetry?: () => void;
  delayMs?: number;
}

/**
 * Visible loading line above a skeleton. A dark skeleton alone reads as a
 * stuck window; after a few seconds it also offers the only way out.
 */
export function LoadingNotice({ label, onRetry, delayMs = 6000 }: LoadingNoticeProps) {
  const [slow, setSlow] = useState(false);

  useEffect(() => {
    setSlow(false);
    const timer = window.setTimeout(() => setSlow(true), delayMs);
    return () => window.clearTimeout(timer);
  }, [delayMs, label]);

  return (
    <p className="loading-notice" role="status" aria-live="polite">
      <span className="spinner spinner--small" aria-hidden="true" />
      <span className="loading-notice__label">{label}</span>
      {slow && onRetry && (
        <button type="button" className="loading-notice__retry" onClick={onRetry}>
          重试
        </button>
      )}
    </p>
  );
}

/** Thumb height in px: proportional to how much of the content is visible. */
function thumbSize(node: HTMLElement): number {
  return Math.max(32, Math.round((node.clientHeight / node.scrollHeight) * node.clientHeight));
}

/** How close to the right edge the pointer must be to reveal the thumb. */
const SCROLL_REVEAL_PX = 16;

interface ScrollBarMetrics {
  top: number;
  height: number;
  on: boolean;
}

/**
 * Thin overlay scrollbar for a scroll container. The native rail is hidden
 * because it reserves a 10px gutter; this thumb floats over the content, only
 * appears while scrolling or hovering the edge, and can be dragged.
 */
export function ScrollOverlay({ target }: { target: RefObject<HTMLElement | null> }) {
  const [bar, setBar] = useState<ScrollBarMetrics>({ top: 0, height: 0, on: false });
  const [hover, setHover] = useState(false);
  const [scrolling, setScrolling] = useState(false);
  const hideTimer = useRef<number | null>(null);
  const dragRef = useRef<{ pointerId: number; startY: number; startScroll: number } | null>(null);

  useEffect(() => {
    const node = target.current;
    if (!node) return undefined;
    let frame = 0;

    const measure = () => {
      frame = 0;
      const overflow = node.scrollHeight - node.clientHeight;
      if (overflow <= 2) {
        setBar((current) => (current.on ? { top: 0, height: 0, on: false } : current));
        return;
      }
      const height = thumbSize(node);
      const top = Math.round((node.scrollTop / overflow) * (node.clientHeight - height));
      setBar((current) =>
        current.on && current.top === top && current.height === height
          ? current
          : { top, height, on: true },
      );
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(measure);
    };
    const onScroll = () => {
      schedule();
      setScrolling(true);
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
      hideTimer.current = window.setTimeout(() => setScrolling(false), 1200);
    };
    // The band sits over the page's right edge, so it stays pointer-events:none
    // (`scroll-overlay` in styles.css): hero buttons and the wheel there belong
    // to the page, not to a permanent hit strip. The thumb only takes the
    // pointer while it is visible; watching the window (not the scroller)
    // keeps that reveal stable once the visible thumb itself is under the
    // pointer, which used to fire pointerleave and make the thumb flicker.
    let edge = { right: 0, top: 0, bottom: 0 };
    const readEdge = () => {
      const rect = node.getBoundingClientRect();
      edge = { right: rect.right, top: rect.top, bottom: rect.bottom };
    };
    const onPointerMove = (event: PointerEvent) => {
      const nearEdge =
        event.clientX >= edge.right - SCROLL_REVEAL_PX &&
        event.clientY >= edge.top &&
        event.clientY <= edge.bottom;
      setHover((current) => (current === nearEdge ? current : nearEdge));
    };

    measure();
    readEdge();
    node.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pointermove", onPointerMove, { passive: true });
    // Content height changes (a page swap, a skeleton filling in) move the
    // thumb without a scroll event; watch the box and its children.
    const box = new ResizeObserver(() => {
      readEdge();
      schedule();
    });
    box.observe(node);
    const tree = new MutationObserver(schedule);
    tree.observe(node, { childList: true, subtree: true });
    return () => {
      node.removeEventListener("scroll", onScroll);
      window.removeEventListener("pointermove", onPointerMove);
      box.disconnect();
      tree.disconnect();
      if (frame) cancelAnimationFrame(frame);
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
    };
  }, [target]);

  const endDrag = (event: ReactPointerEvent<HTMLSpanElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  };

  if (!bar.on) return null;
  const visible = hover || scrolling;

  return (
    <div className="scroll-overlay" aria-hidden="true">
      <span
        className="scroll-overlay__thumb"
        data-visible={visible ? "true" : "false"}
        style={{ top: `${bar.top}px`, height: `${bar.height}px` }}
        onPointerDown={(event) => {
          const node = target.current;
          if (!node) return;
          dragRef.current = {
            pointerId: event.pointerId,
            startY: event.clientY,
            startScroll: node.scrollTop,
          };
          event.currentTarget.setPointerCapture?.(event.pointerId);
          event.stopPropagation();
        }}
        onPointerMove={(event) => {
          const node = target.current;
          const drag = dragRef.current;
          if (!node || !drag || drag.pointerId !== event.pointerId) return;
          const span = Math.max(1, node.clientHeight - thumbSize(node));
          const delta = ((event.clientY - drag.startY) / span) * (node.scrollHeight - node.clientHeight);
          node.scrollTop = drag.startScroll + delta;
        }}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
      />
    </div>
  );
}

/** Thin amber watch-progress bar (0..1). */
export function ProgressBar({ value, className = "" }: { value: number; className?: string }) {
  const percent = Math.round(Math.min(1, Math.max(0, value)) * 100);
  return (
    <span className={`progress-bar ${className}`.trim()} aria-hidden="true">
      <span style={{ width: `${percent}%` }} />
    </span>
  );
}
