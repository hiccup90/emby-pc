import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { applyPreviewAction } from "../player/preview";
import type {
  CSSProperties,
  KeyboardEvent as ReactKeyboardEvent,
  PointerEvent as ReactPointerEvent,
} from "react";
import type { PlaybackMeta, PlayerSnapshot, PlayerStats } from "../player/contract";
import type { OverlayAction, OverlayMenu, OverlayOsd } from "./contract";
import {
  createPreviewMeta,
  createPreviewSnapshot,
  createPreviewStats,
  dragOverlayWindow,
  hasTauriRuntime,
  resizeOverlayWindow,
  type ResizeEdge,
  onOverlayState,
  onOverlayWake,
  publishOverlayVisibility,
  requestOverlayState,
  setPlayerCursorHidden,
  sendOverlayAction,
  onOverlayCommand,
  publishOverlayPanels,
  setOverlayExpanded,
  setOverlayInteractive,
  type OverlayRect,
} from "./bridge";
import { OverlayIcon } from "./icons";
import {
  DELAY_MAX,
  DELAY_MIN,
  DELAY_STEP,
  SPEED_OPTIONS,
  formatDelay,
  formatSpeed,
  formatTime,
  stepDelay,
} from "../player/playerMath";
import {
  PLAYER_KEY_HELP,
  isInteractiveKeyTarget,
  isTypingKeyTarget,
  resolvePlayerKey,
} from "../player/keymap";
import { trackLabel } from "../player/tracks";
import "./overlay.css";

const AUTO_HIDE_MS = 2500;
const SEEK_HOLD_MS = 900;
const VOLUME_HOLD_MS = 700;

function formatError(reason: unknown): string {
  if (reason instanceof Error) return reason.message;
  if (typeof reason === "string") return reason;
  try {
    return JSON.stringify(reason);
  } catch {
    return String(reason);
  }
}

/**
 * NOACTIVATE windows can drop the composed `click` (focus/capture hand-off),
 * so an action must run on the press itself. The press is also swallowed so a
 * later `click` cannot repeat it and the bar drag handler never sees it.
 */
function actionPointerDown(run: () => void) {
  return (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (event.currentTarget.disabled) return;
    if (event.button !== 0 || !event.isPrimary) return;
    event.preventDefault();
    event.stopPropagation();
    run();
  };
}

/** Keyboard users still get the action once: the native click is suppressed. */
function actionKeyDown(run: () => void) {
  return (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.currentTarget.disabled) return;
    if (event.key !== "Enter" && event.key !== " " && event.key !== "Spacebar") {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    if (event.repeat) return;
    run();
  };
}

function swallowClick(event: { preventDefault: () => void }) {
  event.preventDefault();
}

interface TrackOption {
  key: string;
  id: number | "no";
  title: string;
  /** Muted language code next to the title. */
  detail: string | null;
  /** Added via `sub-add`, not embedded in the container. */
  external: boolean;
  selected: boolean;
}

function trackOptions(
  kind: "audio" | "subtitle" | null,
  snapshot: PlayerSnapshot | null,
): TrackOption[] {
  if (kind === "audio") {
    return (snapshot?.audioTracks ?? []).map((track) => ({
      key: `audio-${track.id}`,
      id: track.id,
      ...trackLabel(track, "音轨"),
      external: track.external === true,
      selected: track.selected,
    }));
  }
  if (kind === "subtitle") {
    const tracks = snapshot?.subtitleTracks ?? [];
    // "Off" first, as in Plex's subtitle list.
    return [
      {
        key: "subtitle-off",
        id: "no",
        title: "关闭字幕",
        detail: null,
        external: false,
        selected: !tracks.some((track) => track.selected),
      },
      ...tracks.map((track) => ({
        key: `subtitle-${track.id}`,
        id: track.id as number | "no",
        ...trackLabel(track, "字幕"),
        external: track.external === true,
        selected: track.selected,
      })),
    ];
  }
  return [];
}

interface SliderProps {
  className?: string;
  label: string;
  valueText: string;
  value: number;
  max: number;
  step?: number;
  disabled?: boolean;
  /** End of the buffered range, in the same unit as `value`/`max`. */
  buffered?: number;
  onChange: (value: number) => void;
  onCommit: (value: number) => void;
  onGestureStart: () => void;
}

const COMMIT_KEYS = [
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
  "PageUp",
  "PageDown",
];

function Slider({
  className,
  label,
  valueText,
  value,
  max,
  step = 1,
  disabled = false,
  buffered = 0,
  onChange,
  onCommit,
  onGestureStart,
}: SliderProps) {
  const upper = max > 0 ? max : 1;
  const bounded = Math.min(Math.max(0, value), upper);
  const percent = (bounded / upper) * 100;
  // One commit per gesture: the pointerup commit must not be repeated by the
  // blur that happens when the user clicks elsewhere a moment later.
  const dirtyRef = useRef(false);
  useEffect(() => {
    if (disabled) dirtyRef.current = false;
  }, [disabled]);

  const commitIfDirty = (input: HTMLInputElement) => {
    // Deduplicate release/blur, not the value: playback can have moved on
    // since a previous gesture sought to exactly the same second.
    if (!dirtyRef.current) return;
    dirtyRef.current = false;
    if (!input.disabled) onCommit(Number(input.value));
  };

  return (
    <span
      className={`ov-slider${className ? ` ${className}` : ""}`}
      style={{ "--ov-p": percent / 100 } as CSSProperties}
      data-no-drag="true"
    >
      <span className="ov-slider__rail" aria-hidden="true" />
      {buffered > 0 && (
        <span
          className="ov-slider__buffered"
          style={{ width: `${(Math.min(buffered, upper) / upper) * 100}%` }}
          aria-hidden="true"
        />
      )}
      <span className="ov-slider__fill" aria-hidden="true" />
      <input
        className="ov-slider__input"
        type="range"
        min={0}
        max={upper}
        step={step}
        value={bounded}
        disabled={disabled}
        aria-label={label}
        aria-valuetext={valueText}
        onChange={(event) => {
          dirtyRef.current = true;
          onChange(Number(event.currentTarget.value));
        }}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary) return;
          // Do not preventDefault: the native range thumb still has to drag.
          event.stopPropagation();
          // Wake before capture so the window cannot turn click-through in the
          // middle of a drag and lose pointermove/pointerup.
          onGestureStart();
          try {
            event.currentTarget.setPointerCapture(event.pointerId);
          } catch {
            // The pointer may already be gone; native dragging still works.
          }
        }}
        onPointerUp={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
          commitIfDirty(event.currentTarget);
        }}
        onPointerCancel={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId)) {
            event.currentTarget.releasePointerCapture(event.pointerId);
          }
          commitIfDirty(event.currentTarget);
        }}
        onKeyUp={(event) => {
          if (COMMIT_KEYS.includes(event.key)) {
            commitIfDirty(event.currentTarget);
          }
        }}
        onBlur={(event) => commitIfDirty(event.currentTarget)}
      />
    </span>
  );
}

export default function Overlay() {
  const [desktop] = useState(hasTauriRuntime);
  const [snapshot, setSnapshot] = useState<PlayerSnapshot | null>(() =>
    hasTauriRuntime() ? null : createPreviewSnapshot(),
  );
  const [visible, setVisible] = useState(true);
  const [menu, setMenu] = useState<OverlayMenu | null>(null);
  /** F1/? key reference; rendered above the bar and kept while it fades. */
  const [help, setHelp] = useState(false);
  /** Transient OSD forwarded by the player page (shown even while faded). */
  const [osd, setOsd] = useState<OverlayOsd | null>(null);
  const [stats, setStats] = useState<PlayerStats | null>(() =>
    hasTauriRuntime() ? null : createPreviewStats(),
  );
  const [seekDraft, setSeekDraft] = useState<number | null>(null);
  /** Hover preview on the seek line: time under the pointer, plus the chapter
      name when the pointer is on one of its ticks. */
  const [seekHover, setSeekHover] = useState<{
    left: number;
    label: string;
  } | null>(null);
  const [volumeDraft, setVolumeDraft] = useState<number | null>(null);
  const [sendError, setSendError] = useState<string | null>(null);
  const [meta, setMeta] = useState<PlaybackMeta | null>(() =>
    hasTauriRuntime() ? null : createPreviewMeta(),
  );
  /** Playback failure reported by the player page (player_open/seek/pause). */
  const [playerError, setPlayerError] = useState<string | null>(null);
  /** Non-failure status line: ended, auto-play hand-off. */
  const [notice, setNotice] = useState<string | null>(null);
  /** A logo URL that failed to load falls back to the plain title text. */
  const [logoFailed, setLogoFailed] = useState(false);

  const snapshotRef = useRef<PlayerSnapshot | null>(snapshot);
  const visibleRef = useRef(true);
  const autoHideTimerRef = useRef<number | null>(null);
  const autoHideAllowedRef = useRef(false);
  const lastInteractiveRef = useRef<boolean | null>(null);
  const errorCardRef = useRef<HTMLDivElement | null>(null);
  const seekRef = useRef<HTMLDivElement | null>(null);
  const sendIdRef = useRef(0);
  const seekDraftRef = useRef<number | null>(null);
  const seekHoldRef = useRef<number | null>(null);
  const volumeHoldRef = useRef<number | null>(null);
  const lastVolumeSentRef = useRef<number | null>(null);

  const expanded = menu !== null || help;

  const clearAutoHide = useCallback(() => {
    if (autoHideTimerRef.current !== null) {
      window.clearTimeout(autoHideTimerRef.current);
      autoHideTimerRef.current = null;
    }
  }, []);

  const hideOverlay = useCallback(() => {
    clearAutoHide();
    if (!visibleRef.current) return;
    visibleRef.current = false;
    setSeekHover(null);
    setVisible(false);
  }, [clearAutoHide]);

  // Only real state changes (playing/buffering/menu and visibility) arm the
  // timer. It lives in a ref so a state broadcast (several per second while
  // playing) cannot rebuild it and restart the fade on every render.
  const scheduleAutoHide = useCallback(() => {
    clearAutoHide();
    if (!visibleRef.current || !autoHideAllowedRef.current) return;
    autoHideTimerRef.current = window.setTimeout(() => {
      autoHideTimerRef.current = null;
      hideOverlay();
    }, AUTO_HIDE_MS);
  }, [clearAutoHide, hideOverlay]);

  const wake = useCallback(() => {
    // Already visible: just push the hide deadline out. Do not touch CSS
    // animation state or remount nodes, so repeated wakes cannot flicker.
    if (!visibleRef.current) {
      visibleRef.current = true;
      setVisible(true);
    }
    scheduleAutoHide();
  }, [scheduleAutoHide]);

  const send = useCallback(
    (action: OverlayAction) => {
      wake();
      if (!desktop) {
        // Standalone preview: mirror the intent locally so the bar still works,
        // and announce it so the screenshot harness can assert the click path.
        window.dispatchEvent(new CustomEvent("overlay-preview-action", { detail: action }));
        setSnapshot((previous) => applyPreviewAction(previous, action));
        return;
      }
      const id = ++sendIdRef.current;
      void sendOverlayAction(action)
        .then(() => {
          if (id === sendIdRef.current) setSendError(null);
        })
        .catch((reason) => {
          if (id !== sendIdRef.current) return;
          console.warn("[overlay] could not forward the player action", reason);
          // Real-machine diagnosis: without a visible hint a dropped IPC looks
          // exactly like a button that does not work.
          setSendError(`控制指令未送达：${formatError(reason)}`);
        });
    },
    [desktop, wake],
  );

  const clearHolds = useCallback(() => {
    if (seekHoldRef.current !== null) window.clearTimeout(seekHoldRef.current);
    if (volumeHoldRef.current !== null) window.clearTimeout(volumeHoldRef.current);
    seekHoldRef.current = null;
    volumeHoldRef.current = null;
    seekDraftRef.current = null;
    lastVolumeSentRef.current = null;
  }, []);
  useEffect(() => clearHolds, [clearHolds]);

  // ---- unified player state ------------------------------------------------
  // One subscription, one ordering latch: the player page broadcasts snapshot,
  // meta, stats, error and notice together, so nothing here is polled and two
  // messages can never be merged into a state that never existed.
  useEffect(() => {
    if (!desktop) return;
    let disposed = false;
    let lastStamp = 0;
    let stop: (() => void) | null = null;
    void onOverlayState((state) => {
      if (disposed || state.stamp <= lastStamp) return;
      lastStamp = state.stamp;
      // The controls webview outlives the player. Closing the menu also
      // releases stats demand and restores the collapsed native region.
      if (state.snapshot === null) {
        setMenu(null);
        setHelp(false);
        setSeekHover(null);
        clearHolds();
        setSeekDraft(null);
        setVolumeDraft(null);
        // A failed open can have no snapshot either. Keep its error below.
        if (state.meta === null && state.error === null) {
          sendIdRef.current += 1;
          setSendError(null);
          clearAutoHide();
        }
      } else if (snapshotRef.current === null) {
        wake();
      }
      snapshotRef.current = state.snapshot;
      setSnapshot(state.snapshot);
      setMeta(state.meta);
      setStats(state.stats);
      setPlayerError(state.error);
      setNotice(state.notice);
      setOsd(state.osd ?? null);
    })
      .then((unlisten) => {
        if (disposed) {
          unlisten();
          return;
        }
        stop = unlisten;
      })
      .catch((reason) => {
        console.warn("[overlay] could not subscribe to the player state", reason);
      });
    return () => {
      disposed = true;
      stop?.();
    };
  }, [desktop, clearHolds, clearAutoHide, wake]);

  // ---- window geometry -----------------------------------------------------

  useEffect(() => {
    if (!desktop) return;
    // `visible` is the real state: skip duplicate IPC when it did not change.
    if (lastInteractiveRef.current === visible) return;
    lastInteractiveRef.current = visible;
    void setOverlayInteractive(visible).catch((reason) => {
      console.warn("[overlay] could not toggle click-through", reason);
    });
    void publishOverlayVisibility(visible).catch((reason) => {
      console.warn("[overlay] could not publish cursor visibility", reason);
    });
    void setPlayerCursorHidden(!visible).catch((reason) => {
      console.warn("[overlay] could not toggle the native cursor", reason);
    });
  }, [desktop, visible]);

  useEffect(() => {
    if (!desktop) return;
    return () => {
      if (autoHideTimerRef.current !== null) {
        window.clearTimeout(autoHideTimerRef.current);
        autoHideTimerRef.current = null;
      }
      lastInteractiveRef.current = null;
      void setOverlayInteractive(false).catch(() => {
        // The window is closing; nothing left to report.
      });
      void setPlayerCursorHidden(false).catch(() => {});
    };
  }, [desktop]);

  // ---- wake sources --------------------------------------------------------
  useEffect(() => {
    wake();
    const onActivity = () => wake();
    const onVisibility = () => {
      if (document.visibilityState === "visible") wake();
      else setSeekHover(null);
    };
    window.addEventListener("pointermove", onActivity, { passive: true });
    window.addEventListener("pointerdown", onActivity, true);
    window.addEventListener("wheel", onActivity, { passive: true });
    window.addEventListener("focus", onActivity);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.removeEventListener("pointermove", onActivity);
      window.removeEventListener("pointerdown", onActivity, true);
      window.removeEventListener("wheel", onActivity);
      window.removeEventListener("focus", onActivity);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [wake]);

  useEffect(() => {
    if (!desktop) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    void onOverlayWake(wake)
      .then((stop) => {
        if (disposed) {
          stop();
          return;
        }
        unlisten = stop;
      })
      .catch((reason) => {
        console.warn("[overlay] could not listen for overlay-wake", reason);
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [desktop, wake]);

  // ---- statistics demand ---------------------------------------------------
  // mpv statistics are only read while the info panel is open: the request both
  // starts and stops the stream in the player page, so nothing polls for a
  // panel nobody is looking at. Every request also makes the player page resend
  // the current state, so the first run doubles as the (re)load sync — that is
  // why the ref starts as "unknown" instead of `false`.
  const statsWantedRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (!desktop) return;
    const wanted = menu === "info";
    if (statsWantedRef.current === wanted) return;
    statsWantedRef.current = wanted;
    void requestOverlayState({ stats: wanted }).catch((reason) => {
      console.warn("[overlay] could not change the statistics demand", reason);
    });
  }, [desktop, menu]);

  // ---- overlay-owned panels ------------------------------------------------
  // The menu/help live in this window; the player page only needs to know
  // whether something is open so Esc can close it before leaving playback.
  useEffect(() => {
    if (!desktop) return;
    void publishOverlayPanels({ menu, help }).catch((reason) => {
      console.warn("[overlay] could not publish the open panels", reason);
    });
  }, [desktop, help, menu]);

  useEffect(() => {
    if (!desktop) return;
    let disposed = false;
    let stop: (() => void) | null = null;
    void onOverlayCommand((command) => {
      if (command.type === "toggle-help") {
        setHelp((current) => !current);
        setMenu(null);
        wake();
        return;
      }
      setHelp(false);
      setMenu(null);
    })
      .then((unlisten) => {
        if (disposed) {
          unlisten();
          return;
        }
        stop = unlisten;
      })
      .catch((reason) => {
        console.warn("[overlay] could not listen for overlay commands", reason);
      });
    return () => {
      disposed = true;
      stop?.();
    };
  }, [desktop, wake]);

  // ---- derived player values ----------------------------------------------
  const status = snapshot?.status ?? "idle";
  const playing = status === "playing" || status === "loading";
  const buffering = snapshot?.buffering ?? false;
  const duration = snapshot?.durationSeconds ?? 0;
  const position = seekDraft ?? snapshot?.positionSeconds ?? 0;
  const boundedPosition = duration > 0 ? Math.min(Math.max(0, position), duration) : 0;
  const volume = volumeDraft ?? snapshot?.volume ?? 72;
  const muted = snapshot?.muted ?? false;
  const speed = snapshot?.speed ?? 1;
  const subtitleDelay = snapshot?.subtitleDelay ?? 0;
  const audioDelay = snapshot?.audioDelay ?? 0;
  const hasMedia =
    snapshot !== null && status !== "idle" && status !== "error";
  const canSeek = hasMedia && duration > 0;
  // Emby `CreditsStart`: the player page announces it once and keeps the
  // button visible from then on; nothing auto-skips or auto-plays.
  const creditsStart = meta?.creditsStartSeconds ?? null;
  const inCredits =
    creditsStart !== null &&
    hasMedia &&
    status !== "loading" &&
    boundedPosition >= creditsStart;
  // A failed open may have no snapshot; a failed seek may still be playing.
  const errorMessage = playerError || (status === "error" ? snapshot?.error || "播放错误" : null);
  const displayError = errorMessage ?? sendError;
  const showPreview = visible && canSeek && menu === null && seekHover !== null;
  useEffect(() => {
    if (!canSeek) setSeekHover(null);
  }, [canSeek]);
  // Track menus only make sense once mpv has read the file.
  const tracksReady = hasMedia && status !== "loading";

  // Keep the bar visible while the intro button is actionable. The Rust
  // overlay only exposes the bottom strip; moving the button into a separate
  // region would need new native geometry, so the controls stay awake instead.
  const intro = meta?.intro ?? null;
  const introEnd =
    intro !== null
      ? Math.min(intro.endSeconds, duration > 0 ? duration : intro.endSeconds)
      : null;
  const skipIntroTarget =
    meta?.skipIntroButton === true &&
    intro !== null &&
    introEnd !== null &&
    canSeek &&
    status !== "ended" &&
    boundedPosition >= intro.startSeconds &&
    boundedPosition < introEnd
      ? introEnd
      : null;
  const autoHideAllowed =
    status === "playing" && !buffering && !expanded && !errorMessage && skipIntroTarget === null;

  useEffect(() => {
    autoHideAllowedRef.current = autoHideAllowed;
    scheduleAutoHide();
  }, [autoHideAllowed, scheduleAutoHide]);

  useEffect(() => {
    if (!desktop) return;
    let frame = 0;
    let lastGeometry = "";
    const updateRegion = () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const rects: OverlayRect[] = [];
        if (help) {
          // Full-window hit area so the help panel and its backdrop are
          // reachable/clickable while open.
          rects.push({ x: 0, y: 0, w: window.innerWidth, h: window.innerHeight });
        }
        if (showPreview && seekRef.current) {
          const seek = seekRef.current.getBoundingClientRect();
          // The bubble moves within this fixed 27px band. Its native region
          // does not need an IPC update for each pointer position.
          rects.push({ x: 0, y: seek.top - 27, w: window.innerWidth, h: 27 });
        }
        if (errorMessage && errorCardRef.current) {
          const card = errorCardRef.current.getBoundingClientRect();
          rects.push({ x: card.left, y: card.top, w: card.width, h: card.height });
        }
        const key = JSON.stringify([expanded, help, rects]);
        if (key === lastGeometry) return;
        lastGeometry = key;
        void setOverlayExpanded(expanded, rects).catch((reason) => {
          console.warn("[overlay] could not update the exposed region", reason);
        });
      });
    };
    updateRegion();
    const observer = errorMessage && errorCardRef.current
      ? new ResizeObserver(updateRegion)
      : null;
    if (observer && errorCardRef.current) observer.observe(errorCardRef.current);
    window.addEventListener("resize", updateRegion);
    return () => {
      if (frame !== 0) window.cancelAnimationFrame(frame);
      observer?.disconnect();
      window.removeEventListener("resize", updateRegion);
    };
  }, [desktop, expanded, errorMessage, help, showPreview]);

  useEffect(() => {
    if (errorMessage) {
      setMenu(null);
      setSeekHover(null);
    }
    if (errorMessage || skipIntroTarget !== null) wake();
  }, [errorMessage, skipIntroTarget, wake]);
  const selectedAudio = snapshot?.audioTracks.find((track) => track.selected);
  const audioTitle = selectedAudio ? trackLabel(selectedAudio, "音轨").title : "默认";
  const selectedSubtitle = snapshot?.subtitleTracks.find((track) => track.selected);
  const subtitleTitle = selectedSubtitle
    ? trackLabel(selectedSubtitle, "字幕").title
    : "关闭";
  const options = useMemo(
    () => trackOptions(menu === "audio" || menu === "subtitle" ? menu : null, snapshot),
    [menu, snapshot],
  );
  const videoSize =
    (snapshot?.videoWidth ?? 0) > 0 ? `${snapshot?.videoWidth}×${snapshot?.videoHeight}` : null;
  const infoRows: Array<{ label: string; value: string }> = stats
    ? [
        { label: "渲染器", value: stats.vo ?? "—" },
        { label: "硬件解码", value: stats.hwdec ?? "软件解码" },
        {
          label: "视频",
          value: [stats.videoCodec ?? null, videoSize, stats.pixelFormat ?? null]
            .filter(Boolean)
            .join(" · ") || "—",
        },
        {
          label: "帧率",
          value: [
            stats.videoFps ? `${stats.videoFps.toFixed(2)} fps` : null,
            stats.displayFps ? `屏 ${stats.displayFps.toFixed(2)} Hz` : null,
          ]
            .filter(Boolean)
            .join(" / ") || "—",
        },
        {
          label: "码率",
          value: stats.bitrate ? `${(stats.bitrate / 1_000_000).toFixed(1)} Mbps` : "—",
        },
        {
          label: "丢帧",
          value: stats.droppedFrames != null ? String(stats.droppedFrames) : "—",
        },
      ]
    : [];

  // ---- slider plumbing -----------------------------------------------------
  const trackSeekHover = (event: ReactPointerEvent<HTMLDivElement>) => {
    // The seek row spans the viewport. Don't measure a moving bubble or
    // force layout of the range on every pointer event.
    const width = window.innerWidth;
    if (!canSeek || menu !== null || width <= 0) return;
    const x = Math.min(width, Math.max(0, event.clientX));
    const seconds = (x / width) * duration;
    const onTick = chapters.find(
      (chapter) => Math.abs((chapter.seconds / duration) * width - x) < 8,
    );
    const time = formatTime(seconds);
    setSeekHover({
      left: Math.min(width - 34, Math.max(34, x)),
      label: onTick && onTick.seconds > 0 ? `${onTick.title} · ${time}` : time,
    });
  };

  const updateSeekDraft = (value: number | null) => {
    // A previous commit's hold must not clear a new drag mid-gesture.
    if (seekHoldRef.current !== null) {
      window.clearTimeout(seekHoldRef.current);
      seekHoldRef.current = null;
    }
    seekDraftRef.current = value;
    setSeekDraft(value);
  };

  const holdSeek = (value: number) => {
    updateSeekDraft(value);
    seekHoldRef.current = window.setTimeout(() => {
      seekHoldRef.current = null;
      updateSeekDraft(null);
    }, SEEK_HOLD_MS);
  };

  const commitSeek = (value: number) => {
    if (seekDraftRef.current === null) return;
    if (!Number.isFinite(value)) {
      updateSeekDraft(null);
      return;
    }
    send({ type: "seek", seconds: value });
    holdSeek(value);
  };

  const changeVolume = (value: number) => {
    const next = Math.round(Math.min(100, Math.max(0, value)));
    setVolumeDraft(next);
    if (lastVolumeSentRef.current !== next) {
      lastVolumeSentRef.current = next;
      send({ type: "set-volume", value: next });
    }
    if (volumeHoldRef.current !== null) window.clearTimeout(volumeHoldRef.current);
    volumeHoldRef.current = window.setTimeout(() => {
      volumeHoldRef.current = null;
      lastVolumeSentRef.current = null;
      setVolumeDraft(null);
    }, VOLUME_HOLD_MS);
  };

  // ---- interactions --------------------------------------------------------
  const toggleMenu = (kind: OverlayMenu) => {
    wake();
    setSeekHover(null);
    setHelp(false);
    setMenu((current) => (current === kind ? null : kind));
  };

  const closeMenu = () => {
    setSeekHover(null);
    setMenu(null);
  };

  const closeHelp = () => setHelp(false);

  const selectTrack = (option: TrackOption) => {
    if (menu !== "audio" && menu !== "subtitle") return;
    send({ type: "set-track", kind: menu, id: option.id });
    closeMenu();
  };

  /** A press on the empty strip above the bar closes the popover (Plex-like). */
  const handlePanelPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    const target = event.target;
    if (target instanceof Element && target.closest(".ov-menu")) return;
    event.preventDefault();
    closeMenu();
  };

  /** Clicking the dimmed backdrop closes the help panel; the card swallows it. */
  const handleHelpPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary) return;
    if (event.target !== event.currentTarget) return;
    event.preventDefault();
    closeHelp();
  };

  const handleDragStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary || event.defaultPrevented) return;
    // Chromium still targets `pointerdown` at a disabled button (only the mouse
    // events are suppressed), hence the `button` selector below.
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (
      target.closest(
        "[data-no-drag], button, input, label, summary, a, select, textarea, [role='menu'], [role='menuitemradio']",
      )
    ) {
      return;
    }
    if (!desktop) return;
    void dragOverlayWindow().catch((reason) => {
      console.warn("[overlay] could not start the window drag", reason);
    });
  };

  const handleResizeStart =
    (edge: ResizeEdge) => (event: ReactPointerEvent<HTMLDivElement>) => {
      if (!desktop || event.button !== 0 || !event.isPrimary) return;
      event.preventDefault();
      event.stopPropagation();
      wake();
      void resizeOverlayWindow(edge).catch((reason) => {
        console.warn("[overlay] could not start the window resize", reason);
      });
    };

  // ---- overlay keyboard ----------------------------------------------------
  // Same shared keymap as the player page: the controls window can hold focus.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      wake();
      const resolved = resolvePlayerKey(event, snapshotRef.current);
      if (!resolved) return;
      if (resolved.kind === "escape") {
        event.preventDefault();
        if (help) {
          closeHelp();
          return;
        }
        if (menu !== null) {
          closeMenu();
          return;
        }
        send({ type: "back" });
        return;
      }
      if (resolved.kind === "help") {
        if (event.repeat || isTypingKeyTarget(event.target)) return;
        event.preventDefault();
        setMenu(null);
        setHelp((current) => !current);
        return;
      }
      // The help panel is modal: other shortcuts wait until it closes.
      if (help) return;
      if (isInteractiveKeyTarget(event.target)) return;
      if (event.repeat && !resolved.repeatable) return;
      event.preventDefault();
      send(resolved.action);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [help, menu, send, wake]);

  const menuLabel =
    menu === "audio"
      ? "音轨"
      : menu === "chapters"
        ? "章节"
        : menu === "info"
          ? "播放信息"
          : menu === "speed"
            ? "倍速"
            : "字幕";
  const delayKind = menu === "audio" || menu === "subtitle" ? menu : null;
  const delayValue =
    delayKind === "audio" ? audioDelay : delayKind === "subtitle" ? subtitleDelay : 0;
  const delayLabel = delayKind === "audio" ? "音频延迟" : "字幕延迟";
  const changeDelay = (seconds: number) => {
    if (delayKind === null) return;
    send({ type: "set-delay", kind: delayKind, seconds });
  };
  const chapters = meta?.chapters ?? [];
  const timeText =
    duration > 0 ? `${formatTime(boundedPosition)} / ${formatTime(duration)}` : null;
  // The player page owns the wording ("播放结束，正在播放下一集…"): the same line
  // exists in the main window but the native video covers it, so the ends of a
  // playback and the auto-play hand-off only ever surface here.
  // Loading carries no text: the play button shows a spinner and the page
  // shows the artwork with its own icon; this line is for notices and buffering.
  const statusText = notice ?? (buffering && status === "playing" ? "缓冲中" : null);
  const busy =
    status === "loading" || (buffering && status === "playing");
  const titleText = meta?.title || null;
  // With a failure card on screen the corner only needs a short state word;
  // the reason and the retry live in the card.
  const secondLine = errorMessage
    ? "播放失败"
    : displayError ?? meta?.subtitle ?? null;
  // The player resolves this once per item; absent means "fall back to text".
  const logoUrl = meta?.logoUrl ?? null;
  const showLogo = Boolean(logoUrl) && !logoFailed;
  // Episode transport replaces the old ±skip buttons. The player page owns the
  // decision (it knows the episode run); the controls never query the server.
  const episodeNav = meta?.hasPrevEpisode != null || meta?.hasNextEpisode != null;
  const hasPrevEpisode = meta?.hasPrevEpisode === true;
  const hasNextEpisode = meta?.hasNextEpisode === true;
  useEffect(() => {
    setLogoFailed(false);
  }, [logoUrl]);
  const volumeIcon =
    muted || volume === 0 ? "volume-off" : volume < 50 ? "volume-low" : "volume";

  return (
    <>
      {/* Help and OSD sit outside `.overlay` so they stay visible after the
          bar fades and do not restart its auto-hide timer. */}
      <div
        className="ov-help"
        data-open={help ? "true" : "false"}
        aria-hidden={!help}
        onPointerDown={handleHelpPointerDown}
      >
        <section
          className="ov-help__card"
          role="dialog"
          aria-modal="true"
          aria-label="快捷键帮助"
          data-no-drag="true"
        >
          <div className="ov-help__head">
            <span className="ov-help__title">快捷键</span>
            <button
              className="ov-menu__close"
              type="button"
              data-no-drag="true"
              onPointerDown={actionPointerDown(closeHelp)}
              onKeyDown={actionKeyDown(closeHelp)}
              onClick={swallowClick}
              aria-label="关闭快捷键帮助"
            >
              <OverlayIcon name="close" size={16} />
            </button>
          </div>
          <div className="ov-help__grid">
            {PLAYER_KEY_HELP.map((row) => (
              <div className="ov-help__row" key={row.keys}>
                <span className="ov-help__keys">{row.keys}</span>
                <span className="ov-help__label">{row.label}</span>
              </div>
            ))}
          </div>
          <p className="ov-help__hint">按 Esc 或 ? 关闭</p>
        </section>
      </div>
      <div
        className="ov-osd"
        data-visible={osd ? "true" : "false"}
        role="status"
        aria-live="polite"
      >
        {osd?.text ?? ""}
      </div>
      <div
        className="overlay"
        data-visible={visible ? "true" : "false"}
        data-expanded={expanded ? "true" : "false"}
        aria-hidden={!visible}
      >
      <div
        className="overlay__panel"
        data-open={expanded ? "true" : "false"}
        aria-hidden={!expanded}
        onPointerDown={handlePanelPointerDown}
      >
        {menu !== null && (
          <section className="ov-menu" data-kind={menu} aria-label={`${menuLabel}选择`} data-no-drag="true">
            <div className="ov-menu__head">
              <span className="ov-menu__heading">{menuLabel}</span>
              <button
                className="ov-menu__close"
                type="button"
                data-no-drag="true"
                onPointerDown={actionPointerDown(closeMenu)}
                onKeyDown={actionKeyDown(closeMenu)}
                onClick={swallowClick}
                aria-label={`关闭${menuLabel}菜单`}
              >
                <OverlayIcon name="close" size={16} />
              </button>
            </div>
            {delayKind !== null && (
              <div className="ov-menu__delays" data-no-drag="true">
                <span className="ov-menu__delays-label">{delayLabel}</span>
                <span className="ov-menu__delays-value">{formatDelay(delayValue)}</span>
                <div className="ov-menu__delays-actions">
                  <button
                    className="ov-menu__delay-btn"
                    type="button"
                    data-no-drag="true"
                    disabled={delayValue <= DELAY_MIN + 0.0001}
                    onPointerDown={actionPointerDown(() =>
                      changeDelay(stepDelay(delayValue, -DELAY_STEP))
                    )}
                    onKeyDown={actionKeyDown(() =>
                      changeDelay(stepDelay(delayValue, -DELAY_STEP))
                    )}
                    onClick={swallowClick}
                    aria-label={`${delayLabel}减少 0.1 秒`}
                    title="减 0.1 秒"
                  >
                    −0.1s
                  </button>
                  <button
                    className="ov-menu__delay-btn"
                    type="button"
                    data-no-drag="true"
                    disabled={Math.abs(delayValue) < 0.0001}
                    onPointerDown={actionPointerDown(() => changeDelay(0))}
                    onKeyDown={actionKeyDown(() => changeDelay(0))}
                    onClick={swallowClick}
                    aria-label={`重置${delayLabel}`}
                    title="重置"
                  >
                    重置
                  </button>
                  <button
                    className="ov-menu__delay-btn"
                    type="button"
                    data-no-drag="true"
                    disabled={delayValue >= DELAY_MAX - 0.0001}
                    onPointerDown={actionPointerDown(() =>
                      changeDelay(stepDelay(delayValue, DELAY_STEP))
                    )}
                    onKeyDown={actionKeyDown(() =>
                      changeDelay(stepDelay(delayValue, DELAY_STEP))
                    )}
                    onClick={swallowClick}
                    aria-label={`${delayLabel}增加 0.1 秒`}
                    title="加 0.1 秒"
                  >
                    +0.1s
                  </button>
                </div>
              </div>
            )}
            <div className="ov-menu__list" role="menu" aria-label={`选择${menuLabel}`}>
              {menu === "info" ? (
                infoRows.length === 0 ? (
                  <span className="ov-menu__empty">
                    {stats === null ? "正在读取播放信息…" : "暂无播放信息"}
                  </span>
                ) : (
                  infoRows.map((row) => (
                    <div className="ov-menu__option ov-menu__option--static" key={row.label}>
                      <span className="ov-menu__title">{row.label}</span>
                      <span className="ov-menu__detail">{row.value}</span>
                    </div>
                  ))
                )
              ) : menu === "speed" ? (
                SPEED_OPTIONS.map((option) => {
                  const selected = Math.abs(speed - option) < 0.01;
                  return (
                    <button
                      key={option}
                      className={`ov-menu__option${selected ? " is-current" : ""}`}
                      type="button"
                      role="menuitemradio"
                      aria-checked={selected}
                      aria-label={`${formatSpeed(option)} 倍速`}
                      data-no-drag="true"
                      onPointerDown={actionPointerDown(() => {
                        send({ type: "set-speed", speed: option });
                        closeMenu();
                      })}
                      onKeyDown={actionKeyDown(() => {
                        send({ type: "set-speed", speed: option });
                        closeMenu();
                      })}
                      onClick={swallowClick}
                    >
                      <span className="ov-menu__title">{formatSpeed(option)}</span>
                      <span className="ov-menu__check" aria-hidden="true">
                        {selected && <OverlayIcon name="check" size={16} />}
                      </span>
                    </button>
                  );
                })
              ) : menu === "chapters" ? (
                chapters.length === 0 ? (
                  <span className="ov-menu__empty">暂无章节</span>
                ) : (
                  chapters.map((chapter, index) => (
                    <button
                      key={`${chapter.seconds}-${index}`}
                      type="button"
                      className="ov-menu__option"
                      role="menuitem"
                      data-no-drag="true"
                      onPointerDown={actionPointerDown(() => {
                        send({ type: "seek", seconds: chapter.seconds });
                        closeMenu();
                      })}
                      onKeyDown={actionKeyDown(() => {
                        send({ type: "seek", seconds: chapter.seconds });
                        closeMenu();
                      })}
                      onClick={swallowClick}
                    >
                      <span className="ov-menu__text">
                        <span className="ov-menu__title">{chapter.title}</span>
                        <span className="ov-menu__detail">{formatTime(chapter.seconds)}</span>
                      </span>
                      <span className="ov-menu__check" aria-hidden="true" />
                    </button>
                  ))
                )
              ) : options.length === 0 ? (
                <span className="ov-menu__empty">暂无可用轨道</span>
              ) : (
                options.map((option) => (
                  <button
                    key={option.key}
                    className={`ov-menu__option${option.selected ? " is-current" : ""}`}
                    type="button"
                    role="menuitemradio"
                    aria-checked={option.selected}
                    aria-label={
                      option.detail ? `${option.title}（${option.detail}）` : option.title
                    }
                    data-no-drag="true"
                    onPointerDown={actionPointerDown(() => selectTrack(option))}
                    onKeyDown={actionKeyDown(() => selectTrack(option))}
                    onClick={swallowClick}
                  >
                    <span className="ov-menu__title">
                      {option.title}
                      {option.external && <span className="ov-menu__badge">外挂</span>}
                    </span>
                    {option.detail && (
                      <span className="ov-menu__detail">{option.detail}</span>
                    )}
                    <span className="ov-menu__check" aria-hidden="true">
                      {option.selected && <OverlayIcon name="check" size={16} />}
                    </span>
                  </button>
                ))
              )}
            </div>
          </section>
        )}
      </div>

      {/* Return + media logo: same DOM tree as the bar, so the existing
          auto-hide group fades both together (no second timer). */}
      <div className="overlay__top" onPointerDown={handleDragStart}>
        <div
          className="ov-resize ov-resize--top"
          data-no-drag="true"
          aria-hidden="true"
          onPointerDown={handleResizeStart("top")}
        />
        <div
          className="ov-resize ov-resize--left"
          data-no-drag="true"
          aria-hidden="true"
          onPointerDown={handleResizeStart("left")}
        />
        <div
          className="ov-resize ov-resize--top-left"
          data-no-drag="true"
          aria-hidden="true"
          onPointerDown={handleResizeStart("top-left")}
        />
        <button
          className="ov-btn ov-btn--back"
          type="button"
          data-no-drag="true"
          onPointerDown={actionPointerDown(() => send({ type: "back" }))}
          onKeyDown={actionKeyDown(() => send({ type: "back" }))}
          onClick={swallowClick}
          aria-label="返回详情"
          title="返回详情"
        >
          <OverlayIcon name="back" size={22} />
        </button>
        <div
          className="ov-top__brand"
          title={[titleText, secondLine].filter(Boolean).join("\n") || undefined}
        >
          {showLogo ? (
            <img
              className="ov-top__logo"
              src={logoUrl ?? undefined}
              alt={titleText ?? ""}
              draggable={false}
              onError={() => setLogoFailed(true)}
            />
          ) : (
            titleText && <span className="ov-top__title">{titleText}</span>
          )}
          {secondLine && (
            <span
              className={`ov-top__sub${displayError ? " is-error" : ""}`}
              role={displayError ? "alert" : undefined}
            >
              {secondLine}
            </span>
          )}
        </div>
      </div>

      {errorMessage && (
        <div ref={errorCardRef} className="ov-error-card" role="alert">
          <span className="ov-error-card__title">无法打开媒体</span>
          <span className="ov-error-card__detail">{errorMessage}</span>
          <button
            className="ov-error-card__retry"
            type="button"
            data-no-drag="true"
            onPointerDown={actionPointerDown(() => send({ type: "retry" }))}
            onKeyDown={actionKeyDown(() => send({ type: "retry" }))}
            onClick={swallowClick}
          >
            重试
          </button>
        </div>
      )}
      <div className="overlay__bar" onPointerDown={handleDragStart}>
        <div
          className="ov-resize ov-resize--bottom"
          data-no-drag="true"
          aria-hidden="true"
          onPointerDown={handleResizeStart("bottom")}
        />
        <div
          className="ov-resize ov-resize--left"
          data-no-drag="true"
          aria-hidden="true"
          onPointerDown={handleResizeStart("left")}
        />
        <div
          className="ov-resize ov-resize--right"
          data-no-drag="true"
          aria-hidden="true"
          onPointerDown={handleResizeStart("right")}
        />
        <div
          className="ov-resize ov-resize--bottom-left"
          data-no-drag="true"
          aria-hidden="true"
          onPointerDown={handleResizeStart("bottom-left")}
        />
        <div
          className="ov-resize ov-resize--bottom-right"
          data-no-drag="true"
          aria-hidden="true"
          onPointerDown={handleResizeStart("bottom-right")}
        />
        <div className="ov-bar__band" aria-hidden="true" />

        <div
          ref={seekRef}
          className="ov-seek"
          onPointerEnter={trackSeekHover}
          onPointerMove={trackSeekHover}
          onPointerLeave={() => setSeekHover(null)}
          onPointerCancel={() => setSeekHover(null)}
        >
          {showPreview && (
            <span
              className="ov-seek__bubble"
              style={{ "--ov-preview-x": `${seekHover.left}px` } as CSSProperties}
              aria-hidden="true"
            >
              {seekHover.label}
            </span>
          )}
          {duration > 0 && chapters.length > 1 && (
            <div className="ov-seek__chapters" aria-hidden="true">
              {chapters.map((chapter, index) => (
                <span
                  key={`${chapter.seconds}-${index}`}
                  className="ov-seek__chapter"
                  style={{ left: `${Math.min(100, (chapter.seconds / duration) * 100)}%` }}
                />
              ))}
            </div>
          )}
          <Slider
            className="ov-slider--seek"
            label="播放进度"
            valueText={`${formatTime(boundedPosition)} / ${formatTime(duration)}`}
            value={boundedPosition}
            max={duration}
            buffered={snapshot?.bufferedSeconds ?? 0}
            disabled={!canSeek}
            onChange={(value) => updateSeekDraft(value)}
            onCommit={commitSeek}
            onGestureStart={wake}
          />
        </div>

        <div className={`ov-controls${skipIntroTarget !== null ? " has-skip" : ""}`}>
          <div className="ov-group ov-group--left">
            {episodeNav && (
              <button
                className="ov-btn"
                type="button"
                data-no-drag="true"
                onPointerDown={actionPointerDown(() => send({ type: "previous" }))}
                onKeyDown={actionKeyDown(() => send({ type: "previous" }))}
                onClick={swallowClick}
                disabled={!hasPrevEpisode}
                aria-label="上一集"
                title="上一集"
              >
                <OverlayIcon name="previous-episode" size={22} />
              </button>
            )}
            {errorMessage ? null : status === "loading" ? (
              // The media is not open yet: a paused glyph here read as "already
              // playing", so show the work in progress instead.
              <button
                key="loading"
                className="ov-btn ov-btn--play"
                type="button"
                data-no-drag="true"
                disabled
                aria-label="正在载入"
                title="正在载入"
              >
                <span className="ov-spinner" aria-hidden="true" />
              </button>
            ) : (
              <button
                key="play"
                className="ov-btn ov-btn--play"
                type="button"
                data-no-drag="true"
                onPointerDown={actionPointerDown(() => send({ type: "toggle-play" }))}
                onKeyDown={actionKeyDown(() => send({ type: "toggle-play" }))}
                onClick={swallowClick}
                disabled={!hasMedia}
                aria-label={playing ? "暂停" : "播放"}
                aria-pressed={playing}
              >
                <OverlayIcon name={playing ? "pause" : "play"} size={22} />
              </button>
            )}
            {episodeNav && (
              <button
                className="ov-btn"
                type="button"
                data-no-drag="true"
                onPointerDown={actionPointerDown(() => send({ type: "next" }))}
                onKeyDown={actionKeyDown(() => send({ type: "next" }))}
                onClick={swallowClick}
                disabled={!hasNextEpisode}
                aria-label="下一集"
                title="下一集"
              >
                <OverlayIcon name="next-episode" size={22} />
              </button>
            )}
          </div>

          <div className="ov-group ov-group--center">
            {timeText && <span className="ov-time">{timeText}</span>}
            {statusText && (
              <span className="ov-status">
                {busy && <span className="ov-spinner" aria-hidden="true" />}
                {statusText}
              </span>
            )}
            {inCredits && (
              <span className="ov-credits" role="status">
                <span className="ov-credits__hint">已进入片尾</span>
                {hasNextEpisode && (
                  <button
                    className="ov-credits__next"
                    type="button"
                    data-no-drag="true"
                    onPointerDown={actionPointerDown(() => send({ type: "next" }))}
                    onKeyDown={actionKeyDown(() => send({ type: "next" }))}
                    onClick={swallowClick}
                    aria-label="下一集"
                    title="下一集"
                  >
                    下一集
                  </button>
                )}
              </span>
            )}
          </div>

          <div className="ov-group ov-group--right">
            {skipIntroTarget !== null && (
              <button
                className="ov-btn ov-btn--skip-intro"
                type="button"
                data-no-drag="true"
                onPointerDown={actionPointerDown(() =>
                  send({ type: "seek", seconds: skipIntroTarget })
                )}
                onKeyDown={actionKeyDown(() =>
                  send({ type: "seek", seconds: skipIntroTarget })
                )}
                onClick={swallowClick}
                aria-label="跳过片头"
                title="跳过片头"
              >
                跳过片头
              </button>
            )}
            <button
              className="ov-btn"
              type="button"
              data-no-drag="true"
              onPointerDown={actionPointerDown(() => send({ type: "toggle-mute" }))}
              onKeyDown={actionKeyDown(() => send({ type: "toggle-mute" }))}
              onClick={swallowClick}
              disabled={!snapshot}
              aria-label={muted ? "取消静音" : "静音"}
              aria-pressed={muted}
            >
              <OverlayIcon name={volumeIcon} />
            </button>
            <Slider
              className="ov-slider--volume"
              label="音量"
              valueText={`${volume}%`}
              value={volume}
              max={100}
              disabled={!snapshot}
              onChange={changeVolume}
              onCommit={changeVolume}
              onGestureStart={wake}
            />
            <span className="ov-cluster">
            <button
              className={`ov-btn ov-btn--speed${menu === "speed" ? " is-active" : ""}`}
              type="button"
              data-no-drag="true"
              onPointerDown={actionPointerDown(() => toggleMenu("speed"))}
              onKeyDown={actionKeyDown(() => toggleMenu("speed"))}
              onClick={swallowClick}
              disabled={!snapshot}
              aria-label={`倍速：${formatSpeed(speed)}`}
              title="倍速"
              aria-haspopup="menu"
              aria-expanded={menu === "speed"}
            >
              {formatSpeed(speed)}
            </button>
            <button
              className={`ov-btn${menu === "audio" ? " is-active" : ""}`}
              type="button"
              data-no-drag="true"
              onPointerDown={actionPointerDown(() => toggleMenu("audio"))}
              onKeyDown={actionKeyDown(() => toggleMenu("audio"))}
              onClick={swallowClick}
              disabled={!tracksReady || (snapshot?.audioTracks.length ?? 0) === 0}
              aria-label={`音轨：${audioTitle}`}
              title="音轨"
              aria-haspopup="menu"
              aria-expanded={menu === "audio"}
            >
              <OverlayIcon name="audio" />
            </button>
            <button
              className={`ov-btn${menu === "subtitle" ? " is-active" : ""}`}
              type="button"
              data-no-drag="true"
              onPointerDown={actionPointerDown(() => toggleMenu("subtitle"))}
              onKeyDown={actionKeyDown(() => toggleMenu("subtitle"))}
              onClick={swallowClick}
              disabled={!tracksReady || (snapshot?.subtitleTracks.length ?? 0) === 0}
              aria-label={`字幕：${subtitleTitle}`}
              title="字幕"
              aria-haspopup="menu"
              aria-expanded={menu === "subtitle"}
            >
              <OverlayIcon name="subtitles" />
            </button>
            <button
              className={`ov-btn${menu === "chapters" ? " is-active" : ""}`}
              type="button"
              data-no-drag="true"
              onPointerDown={actionPointerDown(() => toggleMenu("chapters"))}
              onKeyDown={actionKeyDown(() => toggleMenu("chapters"))}
              onClick={swallowClick}
              disabled={!tracksReady || chapters.length < 2}
              aria-label="章节"
              title="章节"
              aria-haspopup="menu"
              aria-expanded={menu === "chapters"}
            >
              <OverlayIcon name="chapters" />
            </button>
            <button
              className={`ov-btn ov-btn--info${menu === "info" ? " is-active" : ""}`}
              type="button"
              data-no-drag="true"
              onPointerDown={actionPointerDown(() => toggleMenu("info"))}
              onKeyDown={actionKeyDown(() => toggleMenu("info"))}
              onClick={swallowClick}
              disabled={!tracksReady}
              aria-label="播放信息"
              title="播放信息"
              aria-haspopup="menu"
              aria-expanded={menu === "info"}
            >
              <OverlayIcon name="info" />
            </button>
            </span>
            <button
              className="ov-btn"
              type="button"
              data-no-drag="true"
              onPointerDown={actionPointerDown(() => send({ type: "toggle-fullscreen" }))}
              onKeyDown={actionKeyDown(() => send({ type: "toggle-fullscreen" }))}
              onClick={swallowClick}
              aria-label="切换全屏"
              title="切换全屏"
            >
              <OverlayIcon name="fullscreen" />
            </button>
          </div>
        </div>
      </div>
      </div>
    </>
  );
}
