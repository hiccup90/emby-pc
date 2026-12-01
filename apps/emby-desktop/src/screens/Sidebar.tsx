import { useEffect, useRef, useState } from "react";
import type { FocusEvent as ReactFocusEvent, MouseEvent as ReactMouseEvent } from "react";
import type { EmbyView } from "../emby/contract";
import { collectionTypeOf } from "../emby/library";
import { Icon } from "./shared";
import type { IconName } from "./shared";

/** The sidebar's only text for a library, revealed on hover/focus. */
interface Flyout {
  label: string;
  /** Vertical centre of the hovered row, in viewport coordinates. */
  top: number;
}

function viewIcon(view: EmbyView): IconName {
  switch (collectionTypeOf(view)) {
    case "movies":
      // Emby reports a documentaries library as collectionType "movies" too;
      // its name is the only signal that separates it from films.
      return /纪录|documentar/i.test(view.name) ? "clapperboard" : "film";
    case "tvshows":
      return "tv";
    case "homevideos":
      return "camera";
    case "music":
      return "music";
    default: {
      // Audiobooks are a "books" library; mixed content has no type at all.
      const raw = view.collectionType?.trim().toLowerCase();
      if (raw === "books") return "headphones";
      if (!raw) return "layers";
      return "folder";
    }
  }
}

interface SidebarProps {
  views: EmbyView[];
  activeViewId: string | null;
  loading: boolean;
  /** One short line when there is nothing to list (preview, error, empty). */
  status: string | null;
  /** A failed library read is red and dotted instead of plain secondary text. */
  statusTone?: "normal" | "error";
  onSelect: (viewId: string) => void;
  activeNav?: "home" | "search" | "settings" | null;
  onHome?: () => void;
  onSearch?: () => void;
  onSettings?: () => void;
}

/**
 * Library navigation: a permanently icon-only left rail whose rows name
 * themselves in a flyout on hover/focus, so six same-ish glyphs stay usable
 * without widening the rail.
 */
export default function Sidebar({
  views,
  activeViewId,
  loading,
  status,
  statusTone = "normal",
  onSelect,
  activeNav = null,
  onHome,
  onSearch,
  onSettings,
}: SidebarProps) {
  const [flyout, setFlyout] = useState<Flyout | null>(null);
  const navRef = useRef<HTMLElement>(null);

  // A row that scrolls out from under the pointer would leave its flyout
  // behind; hide it whenever the rail scrolls.
  useEffect(() => {
    const node = navRef.current;
    if (!node) return undefined;
    const hide = () => setFlyout(null);
    node.addEventListener("scroll", hide, true);
    return () => node.removeEventListener("scroll", hide, true);
  }, []);

  const reveal = (label: string) => (event: ReactMouseEvent | ReactFocusEvent) => {
    const rect = event.currentTarget.getBoundingClientRect();
    setFlyout({ label, top: rect.top + rect.height / 2 });
  };

  const navItem = (
    key: "home" | "search" | "settings",
    label: string,
    icon: IconName,
    onClick?: () => void,
  ) =>
    onClick ? (
      <li>
        <button
          type="button"
          className={`sidebar__item${activeNav === key ? " is-active" : ""}`}
          aria-current={activeNav === key ? "page" : undefined}
          title={label}
          onClick={onClick}
          onMouseEnter={reveal(label)}
          onFocus={reveal(label)}
          onBlur={() => setFlyout(null)}
        >
          <Icon name={icon} size={22} />
          <span className="sidebar__label">{label}</span>
        </button>
      </li>
    ) : null;

  return (
    <nav
      className="sidebar"
      aria-label="媒体库"
      ref={navRef}
      onMouseLeave={() => setFlyout(null)}
    >
      <ul className="sidebar__list">
        {navItem("home", "首页", "home", onHome)}
        {navItem("search", "搜索", "search", onSearch)}
      </ul>

      {/* The only scrollable part: the app's own entries and Settings stay put. */}
      <div className="sidebar__middle">
        {views.length > 0 ? (
          <ul className="sidebar__list sidebar__list--views">
            {views.map((view) => {
              // While Home/Search/Settings is the active nav item, no library
              // should keep its amber selection bar.
              const active = activeNav === null && view.id === activeViewId;
              return (
                <li key={view.id}>
                  <button
                    type="button"
                    className={`sidebar__item${active ? " is-active" : ""}`}
                    aria-current={active ? "page" : undefined}
                    title={view.name}
                    onClick={() => onSelect(view.id)}
                    onMouseEnter={reveal(view.name)}
                    onFocus={reveal(view.name)}
                    onBlur={() => setFlyout(null)}
                  >
                    <Icon name={viewIcon(view)} size={22} />
                    <span className="sidebar__label">{view.name}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          loading && (
            <div className="sidebar__skeleton" aria-hidden="true">
              {Array.from({ length: 6 }, (_, index) => (
                <span key={index} />
              ))}
            </div>
          )
        )}
        {status && (
          <p
            className={`sidebar__status${statusTone === "error" ? " is-error" : ""}`}
            role="status"
            title={status}
          >
            <span className="sidebar__status-dot" aria-hidden="true" />
            <span>{status}</span>
          </p>
        )}
      </div>

      {onSettings && (
        <ul className="sidebar__list sidebar__list--footer">
          {navItem("settings", "设置", "gear", onSettings)}
        </ul>
      )}

      {flyout && (
        <span
          className="sidebar__flyout"
          role="tooltip"
          style={{ top: `${Math.round(flyout.top)}px` }}
        >
          {flyout.label}
        </span>
      )}
    </nav>
  );
}
