import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { emitTo, listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  invokePlayerUiMode,
  onOverlayRequest,
  onOverlayPanels,
  publishOverlayState,
  sendOverlayCommand,
} from "../controls/bridge";
import type { OverlayAction, OverlayOsd, OverlayPanels, OverlayStateInput } from "../controls/contract";
import type { EmbyPlaybackTarget } from "../emby/contract";
import { embyImageUrl, embyItem } from "../emby/client";
import { creditsStartSeconds } from "../emby/format";
import { PlaybackReports } from "../emby/playback";
import type {
  ExternalSubtitle,
  PlaybackMeta,
  PlayerStats,
  PlayerStatus,
  PlayerTrack,
  SkipIntroMode,
} from "./contract";
import { invokePlayerStats, invokePlayerStop } from "./tauri";
import {
  findTrackIndexByChoice,
  findPreferredTrackIndex,
  parseLanguagePreference,
  readTrackPreference,
  writeTrackPreference,
} from "./trackPreference";
import {
  clampDelay,
  clampSpeed,
  formatDelay,
  formatSpeed,
  formatTime,
  chapterTarget,
} from "./playerMath";
import {
  isInteractiveKeyTarget,
  isTypingKeyTarget,
  resolvePlayerKey,
} from "./keymap";
import { nextTrackChoice, trackLabel } from "./tracks";
import { getSettings } from "../settings/tauri";
import { usePlayer } from "./usePlayer";
import { useVideoSync } from "./useVideoSync";

/** Coalescing window for position-only overlay updates (mpv reports several per second). */
const OVERLAY_STATE_THROTTLE_MS = 250;
/** How long a transient OSD message stays on screen. */
const OSD_MS = 2000;
/** Wide enough for the control bar's logo at 4K; the file is a transparent PNG. */
const LOGO_MAX_WIDTH = 520;

// A resolved logo URL includes the login token. Only share lookups while this
// player is mounted (including episode changes and StrictMode's effect replay).
function createLogoLookup() {
  const logos = new Map<string, Promise<string | null>>();
  return (id: string, knownTag: string | null, cancelled: () => boolean) => {
    const key = JSON.stringify([id, knownTag]);
    const cached = logos.get(key);
    if (cached) return cached;
    const pending = (async () => {
      const tag = knownTag ?? (await embyItem(id)).imageTags.Logo;
      if (!tag || cancelled()) return null;
      const url = await embyImageUrl({ itemId: id, imageType: "Logo", maxWidth: LOGO_MAX_WIDTH, tag });
      return url.trim() || null;
    })();
    logos.set(key, pending);
    void pending.catch(() => logos.delete(key));
    return pending;
  };
}

/** Info-panel statistics cadence; runs only while that panel is open. */
const STATS_POLL_MS = 1500;

function statusLabel(status: PlayerStatus): string {
  const labels: Record<PlayerStatus, string> = {
    idle: "尚未载入媒体",
    loading: "正在载入",
    playing: "播放中",
    paused: "已暂停",
    ended: "播放结束",
    error: "播放错误",
  };
  return labels[status];
}

interface PlayerPageProps {
  playback?: EmbyPlaybackTarget;
  /** Title row for the controls overlay. */
  meta?: PlaybackMeta;
  /**
   * Wide artwork for the loading state; the shell resolves it from the item
   * (a series backdrop for episodes). Absent means the page stays black.
   */
  artworkUrl?: string | null;
  /** Series (or movie) id; keys the remembered audio/subtitle choice. */
  trackScope?: string | null;
  /** Start the next episode; resolves false when there is none. */
  onNext?: (signal: AbortSignal) => Promise<boolean>;
  /** Start the previous episode; resolves false when there is none. */
  onPrevious?: (signal: AbortSignal) => Promise<boolean>;
  /**
   * The shell's last launch failure, i.e. it could not obtain a playable URL
   * from the server (PlaybackInfo). Episode stepping bypasses the browsing
   * shell, so the banner that normally shows this is not on screen: without
   * this prop a failed "next episode" would look like a dead button.
   */
  launchError?: string | null;
  /** Whether finishing an episode auto-advances (the "autoplay" setting). */
  autoPlayNext?: boolean;
  /** Emby intro markers: off, show the button, or skip automatically. */
  skipIntro?: SkipIntroMode;
  /**
   * Ordered ids of the current series' episodes, from the shell's queue. Null
   * means "not an episode": the controls then show neither transport button.
   * The player works out the neighbours from this list, and the overlay never
   * queries the server.
   */
  episodeRun?: readonly string[] | null;
  onBack: () => void;
}

/**
 * The playback page is intentionally chrome-free: the native mpv window covers
 * the webview, so every control lives in the transparent `controls.html`
 * overlay window and talks back through `overlay-action`.
 */
export default function PlayerPage({
  playback,
  meta,
  artworkUrl = null,
  trackScope = null,
  onNext,
  onPrevious,
  launchError = null,
  autoPlayNext = false,
  skipIntro = "auto",
  episodeRun = null,
  onBack,
}: PlayerPageProps) {
  const {
    isDesktop,
    snapshot,
    status,
    error,
    isFullscreen,
    open,
    togglePlayback: togglePause,
    seek,
    setVolume,
    toggleMuted,
    selectTrack,
    setSpeed,
    setDelay,
    toggleFullscreen,
  } = usePlayer();

  const pageRef = useRef<HTMLElement>(null);
  const slotRef = useRef<HTMLDivElement>(null);
  const overlayActionRef = useRef<(action: OverlayAction) => void>(() => undefined);
  const [restart, setRestart] = useState<{ target: EmbyPlaybackTarget; seconds: number } | null>(null);
  const run = useMemo(() => {
    if (!isDesktop || !playback) return null;
    return {
      playback,
      seconds: restart?.target === playback ? restart.seconds : playback.startSeconds,
      reports: new PlaybackReports(playback),
    };
  }, [isDesktop, playback, restart]);
  const [openedRun, setOpenedRun] = useState<typeof run>(null);
  const currentRun = run && openedRun === run ? run : null;
  /**
   * Emby's `CreditsStart` marker: announce the end credits once per entry and
   * let the controls offer "下一集". Nothing auto-skips or auto-plays; seeking
   * back before the marker allows the prompt to appear again.
   */
  const creditsStart = useMemo(
    () => (currentRun ? creditsStartSeconds(currentRun.playback.chapters) : null),
    [currentRun],
  );
  const latestRunRef = useRef<typeof run>(run);
  const latestSnapshotRef = useRef(snapshot);
  latestRunRef.current = run;
  latestSnapshotRef.current = snapshot;
  /** Last track indices reported for the current run (to send on change). */
  const reportedTracksRef = useRef<{
    run: typeof run;
    audio: number | null;
    subtitle: number | null;
  } | null>(null);
  /** Current session speed, passed to the next open (not persisted). */
  const speedRef = useRef(1);
  useEffect(() => {
    if (snapshot) speedRef.current = snapshot.speed;
  }, [snapshot?.speed]);
  /** External subtitle streams of the current item, mapped onto Emby indices. */
  const externalSubtitles = useMemo<ExternalSubtitle[]>(() => {
    const streams = playback?.subtitleStreams ?? [];
    return streams
      .filter(
        (stream) =>
          stream.isExternal === true &&
          typeof stream.url === "string" &&
          stream.url.trim().length > 0,
      )
      .map((stream) => ({
        url: (stream.url ?? "").trim(),
        title: stream.title?.trim() || stream.language?.trim() || "外挂字幕",
        lang: stream.language?.trim() || null,
        embyIndex: stream.index,
      }));
  }, [playback]);
  const playbackKey = playback ? `${playback.itemId}:${playback.playSessionId ?? ""}` : null;
  /** Intro key already auto-skipped for the current episode. */
  const autoSkippedRef = useRef<string | null>(null);
  const restoredTracks = useRef({ audio: false, subtitle: false });
  const stepRequest = useRef<AbortController | null>(null);
  const cancelStep = useCallback(() => {
    stepRequest.current?.abort();
    stepRequest.current = null;
  }, []);
  useLayoutEffect(() => cancelStep, [run, cancelStep]);
  const [nextUnavailable, setNextUnavailable] = useState(false);
  /**
   * Label of the last failed previous/next press, or null. The transport
   * buttons live in the controls window, so a rejected step would otherwise
   * have nowhere to report itself: `void onNext()` used to drop the result.
   */
  const [failedStep, setFailedStep] = useState<"previous" | "next" | null>(null);
  /**
   * The controls live in another webview; only it knows when the bar has faded.
   * The page owns the cursor because the native video host is mouse-transparent
   * and the pointer is over this WebView, not over the overlay.
   */
  const [controlsVisible, setControlsVisible] = useState(true);
  /** Transient OSD text; sent to the controls window so it survives bar fade. */
  const [osd, setOsd] = useState<OverlayOsd | null>(null);
  const osdIdRef = useRef(0);
  const osdTimerRef = useRef<number | null>(null);
  const showOsd = useCallback((text: string) => {
    osdIdRef.current += 1;
    setOsd({ id: osdIdRef.current, text });
    if (osdTimerRef.current !== null) window.clearTimeout(osdTimerRef.current);
    osdTimerRef.current = window.setTimeout(() => {
      osdTimerRef.current = null;
      setOsd(null);
    }, OSD_MS);
  }, []);
  useEffect(
    () => () => {
      if (osdTimerRef.current !== null) window.clearTimeout(osdTimerRef.current);
    },
    [],
  );
  /** Overlay-owned panel state, so Esc closes the menu/help before leaving. */
  const panelsRef = useRef<OverlayPanels>({ menu: null, help: false });
  /** Preferred languages from settings; null until the settings read resolves. */
  const [preferredLanguages, setPreferredLanguages] = useState<{
    audio: string;
    subtitle: string;
  } | null>(null);
  useEffect(() => {
    let cancelled = false;
    void getSettings()
      .then((settings) => {
        if (cancelled) return;
        setPreferredLanguages({
          audio: settings.preferredAudioLanguage ?? "",
          subtitle: settings.preferredSubtitleLanguage ?? "",
        });
      })
      .catch((reason: unknown) => {
        console.warn("[player] could not read the preferred languages", reason);
        if (!cancelled) setPreferredLanguages({ audio: "", subtitle: "" });
      });
    return () => {
      cancelled = true;
    };
  }, []);
  /** Credits were already announced for this entry; reset when seeking back. */
  const creditsHintedRef = useRef(false);

  /**
   * Overlay logo. The item's own tag is free (copied by `itemPlaybackMeta`);
   * an episode without one borrows its series' logo through one cached request;
   * no tag at all means no request and the overlay falls back to the title.
   */
  const [logoUrl, setLogoUrl] = useState<string | null>(null);
  const logoTag = meta?.logoTag ?? null;
  const logoSeriesId = meta?.logoSeriesId ?? null;
  const playbackItemId = playback?.itemId ?? null;

  /**
   * Episode navigation, worked out from the shell's ordered episode run: the
   * position of the item on screen decides both neighbours. Null for anything
   * that is not an episode, which is what removes the buttons entirely.
   */
  const episodeIndex = episodeRun && playbackItemId ? episodeRun.indexOf(playbackItemId) : -1;
  const episodeNav = useMemo(
    () =>
      episodeRun && episodeIndex >= 0
        ? { hasPrev: episodeIndex > 0, hasNext: episodeIndex + 1 < episodeRun.length }
        : null,
    [episodeIndex, episodeRun],
  );

  const lookupLogo = useMemo(createLogoLookup, []);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    setLogoUrl(null);
    const id = logoTag ? playbackItemId : logoSeriesId;
    if (!isDesktop || !id) return;
    let cancelled = false;
    void lookupLogo(id, logoTag, () => !mounted.current)
      .then((url) => {
        if (!cancelled) setLogoUrl(url);
      })
      .catch((reason: unknown) => console.warn("[player] could not load the logo", reason));
    return () => { cancelled = true; };
  }, [isDesktop, logoSeriesId, logoTag, lookupLogo, playbackItemId]);

  /**
   * What the controls receive: the title row, the resolved logo URL and the
   * episode neighbours. Only episodes get neighbours, so a movie leaves both
   * flags undefined and the controls render neither transport button.
   */
  const overlayMeta = useMemo(
    () =>
      meta
        ? {
            ...meta,
            logoUrl,
            // Only episodes carry neighbours; a movie has neither key and the
            // controls then render no episode transport at all.
            ...(episodeNav
              ? {
                  hasPrevEpisode: episodeNav.hasPrev && onPrevious !== undefined,
                  hasNextEpisode: episodeNav.hasNext && onNext !== undefined,
                }
              : {}),
            // Auto mode still carries `intro` for the seek, but the controls
            // must not show a manual button that the automatic skip already
            // handles. Off mode carries neither.
            skipIntroButton: skipIntro === "button",
            creditsStartSeconds: creditsStart,
          }
        : null,
    [creditsStart, episodeNav, meta, logoUrl, onNext, onPrevious, skipIntro],
  );

  const isFullscreenRef = useRef(isFullscreen);
  useEffect(() => {
    isFullscreenRef.current = isFullscreen;
  }, [isFullscreen]);

  // While the stream opens the page shows the artwork instead of the native
  // surface; the overlay still follows the page, so the controls (and any
  // error card) remain available throughout the load.
  const videoLoaded = status !== "idle" && status !== "loading";
  useVideoSync(slotRef, isDesktop, videoLoaded);

  // The player page owns the borderless window mode. `player_ui_mode` is
  // idempotent, so StrictMode's mount/unmount/mount cycle is safe.
  useEffect(() => {
    if (!isDesktop) return;
    void invokePlayerUiMode("player").catch((reason) => {
      console.warn("[player] could not enter the borderless player mode", reason);
    });
    return () => {
      void invokePlayerUiMode("app").catch((reason) => {
        console.warn("[player] could not restore the app window chrome", reason);
      });
    };
  }, [isDesktop]);

  useEffect(() => {
    // A page key/unkey in React StrictMode must not enqueue duplicate opens.
    setFailedStep(null);
    setNextUnavailable(false);
    autoSkippedRef.current = null;
    restoredTracks.current = { audio: false, subtitle: false };
    creditsHintedRef.current = false;
    setOsd(null);
    if (!run) return;
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      void open(run.playback.url, run.seconds, {
        subtitles: externalSubtitles,
        speed: speedRef.current,
      }).then((opened) => {
        if (!cancelled && opened) setOpenedRun(run);
      });
    });
    return () => {
      cancelled = true;
    };
  }, [run, open, externalSubtitles]);

  useEffect(() => {
    const stopOnClose = () => {
      const activeRun = latestRunRef.current;
      const latestSnapshot = latestSnapshotRef.current;
      if (!activeRun || !latestSnapshot || openedRun !== activeRun) return;
      activeRun.reports.observe(latestSnapshot);
      activeRun.reports.stop();
    };
    window.addEventListener("beforeunload", stopOnClose);
    return () => window.removeEventListener("beforeunload", stopOnClose);
  }, [openedRun]);

  useEffect(() => {
    if (currentRun && snapshot) currentRun.reports.observe(snapshot);
  }, [currentRun, snapshot]);

  // A track switch changes the Emby stream indices without changing the
  // play/pause state; `observe` only updates its local fields, so send one
  // progress report as soon as the new selection reaches the snapshot.
  useEffect(() => {
    if (!currentRun || !snapshot || !openedRun) return;
    if (snapshot.status !== "playing" && snapshot.status !== "paused") return;
    const next = {
      run: currentRun,
      audio: snapshot.audioStreamIndex,
      subtitle: snapshot.subtitleStreamIndex,
    };
    const previous = reportedTracksRef.current;
    reportedTracksRef.current = next;
    if (!previous || previous.run !== currentRun) return;
    if (previous.audio !== next.audio || previous.subtitle !== next.subtitle) {
      currentRun.reports.progress();
    }
  }, [currentRun, openedRun, snapshot]);

  useEffect(() => {
    if (!currentRun || status !== "playing") return;
    const timer = window.setInterval(() => currentRun.reports.progress(), 10_000);
    return () => window.clearInterval(timer);
  }, [currentRun, status]);

  // Audio and subtitles may arrive in different snapshots. Restore each once;
  // neither a default track nor a restore should overwrite a user's choice.
  // Priority: remembered choice for this item > preferred language setting >
  // mpv's own default.
  useEffect(() => {
    if (!currentRun || !snapshot) return;
    if (snapshot.status !== "playing" && snapshot.status !== "paused") return;
    const saved = trackScope ? readTrackPreference(trackScope) : null;
    for (const kind of ["audio", "subtitle"] as const) {
      const tracks = kind === "audio" ? snapshot.audioTracks : snapshot.subtitleTracks;
      if (restoredTracks.current[kind] || !tracks.length) continue;
      const choice = saved?.[kind];
      if (kind === "subtitle" && choice === null) {
        restoredTracks.current[kind] = true;
        if (tracks.some((track) => track.selected)) void selectTrack(kind, -1);
        continue;
      }
      if (choice) {
        const index = findTrackIndexByChoice(tracks, choice);
        if (index >= 0) {
          restoredTracks.current[kind] = true;
          if (!tracks[index].selected) void selectTrack(kind, tracks[index].id);
          continue;
        }
        // The remembered track is not in this file (another edition or a
        // dropped language): fall through to the language preference.
      }
      // No per-item choice yet: fall back to the preferred-language setting.
      // Wait for the settings read so mpv's default is not left in place when
      // the user configured a language.
      if (!preferredLanguages) continue;
      restoredTracks.current[kind] = true;
      const pref = kind === "audio" ? preferredLanguages.audio : preferredLanguages.subtitle;
      if (kind === "subtitle" && pref.trim().toLowerCase() === "off") {
        if (tracks.some((track) => track.selected)) void selectTrack(kind, -1);
        continue;
      }
      const codes = parseLanguagePreference(pref);
      if (!codes.length) continue;
      const index = findPreferredTrackIndex(tracks, codes, kind === "subtitle");
      if (index >= 0 && !tracks[index].selected) void selectTrack(kind, tracks[index].id);
    }
  }, [currentRun, snapshot, trackScope, selectTrack, preferredLanguages]);

  // mpv statistics exist only while the overlay's info panel is open: the
  // controls window asks for them (overlay-request {stats:true}) and drops the
  // demand when the panel closes, which stops this stream entirely.
  const [statsWanted, setStatsWanted] = useState(false);
  const [stats, setStats] = useState<PlayerStats | null>(null);

  useEffect(() => {
    if (!isDesktop || !playback || !statsWanted) {
      setStats(null);
      return;
    }
    let disposed = false;
    // One request in flight at a time: `player_stats` waits up to 800 ms for
    // mpv, so a 1.5 s timer can otherwise queue overlapping requests.
    let inFlight = false;
    const poll = async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const next = await invokePlayerStats();
        if (!disposed) setStats(next);
      } catch {
        if (!disposed) setStats(null);
      } finally {
        inFlight = false;
      }
    };
    void poll();
    const timer = window.setInterval(() => void poll(), STATS_POLL_MS);
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, [isDesktop, playback, statsWanted]);

  // Auto-play and manual presses share the same single-flight guard. A retry,
  // replay or Back supersedes the pending launch even when the item id is unchanged.
  const runEpisodeStep = useCallback(
    async (direction: "previous" | "next", automatic = false) => {
      const action = direction === "next" ? onNext : onPrevious;
      if (!action || stepRequest.current) return;
      const request = new AbortController();
      stepRequest.current = request;
      setFailedStep(null);
      let started = false;
      try {
        started = await action(request.signal);
      } catch (reason) {
        console.warn("[player] episode switch failed", reason);
      } finally {
        if (stepRequest.current === request) stepRequest.current = null;
      }
      if (started || request.signal.aborted) return;
      if (automatic) setNextUnavailable(true);
      setFailedStep(direction);
    },
    [onNext, onPrevious],
  );

  useEffect(() => {
    if (!currentRun || !autoPlayNext || status !== "ended" || !episodeNav?.hasNext) return;
    const timer = window.setTimeout(() => void runEpisodeStep("next", true), 2000);
    return () => window.clearTimeout(timer);
  }, [autoPlayNext, currentRun, episodeNav, runEpisodeStep, status]);

  useEffect(() => {
    if (!isDesktop) return;
    return () => {
      void invokePlayerStop().catch(() => {
        // The page is already leaving; stop is best-effort teardown.
      });
    };
  }, [isDesktop]);

  useEffect(() => {
    pageRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (isDesktop) return;
    return () => {
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => undefined);
      }
    };
  }, [isDesktop]);

  const leavePlayer = useCallback(() => {
    cancelStep();
    currentRun?.reports.stop();
    if (isDesktop && isFullscreenRef.current) {
      void toggleFullscreen();
    }
    onBack();
  }, [cancelStep, currentRun, isDesktop, onBack, toggleFullscreen]);

  /**
   * The video host is mouse-transparent (`HTTRANSPARENT`), so the click lands on
   * the webview. That does not always activate the Win32 window, which leaves
   * the page focused but the window behind others. Focus it explicitly and wake
   * the separate overlay window so the controls come back with the same click.
   */
  const handleStagePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      if (!isDesktop || event.button !== 0) return;
      void getCurrentWindow()
        .setFocus()
        .catch((reason: unknown) => {
          console.warn("[player] could not focus the window", reason);
        });
      void emitTo("controls", "overlay-wake", null).catch((reason: unknown) => {
        console.warn("[player] could not wake the controls overlay", reason);
      });
    },
    [isDesktop],
  );

  const handleSeek = useCallback(
    (seconds: number) => {
      if (!currentRun || !snapshot || snapshot.durationSeconds <= 0) return;
      const target = Math.min(snapshot.durationSeconds, Math.max(0, seconds));
      void seek(target).then((ok) => {
        if (ok) currentRun.reports.seek(target);
      });
    },
    [currentRun, seek, snapshot],
  );

  /**
   * Auto mode: seek to IntroEnd once per segment. The "skipped" key is cleared
   * only after the playhead leaves the segment on the left (a manual rewind
   * before IntroStart), so a normal seek or a late snapshot cannot loop.
   */
  const intro = meta?.intro ?? null;
  const autoSkipKey =
    intro && playbackKey
      ? `${playbackKey}:${intro.startSeconds}:${intro.endSeconds}`
      : null;
  useEffect(() => {
    if (skipIntro !== "auto" || !intro || !autoSkipKey || !playbackKey) return;
    // A route change leaves the previous episode's snapshot in place until
    // `player_open` resolves; seeking it would hit the old file.
    if (!currentRun) return;
    if (!snapshot || snapshot.status !== "playing" || snapshot.durationSeconds <= 0) return;
    const position = snapshot.positionSeconds;
    if (position < intro.startSeconds) {
      autoSkippedRef.current = null;
      return;
    }
    if (position >= intro.endSeconds) return;
    if (autoSkippedRef.current === autoSkipKey) return;
    autoSkippedRef.current = autoSkipKey;
    handleSeek(Math.min(intro.endSeconds, snapshot.durationSeconds));
  }, [
    autoSkipKey,
    currentRun,
    handleSeek,
    intro,
    playbackKey,
    skipIntro,
    snapshot?.durationSeconds,
    snapshot?.positionSeconds,
    snapshot?.seq,
    snapshot?.status,
  ]);

  useEffect(() => {
    if (!currentRun || creditsStart === null || !snapshot) return;
    if (snapshot.status !== "playing" && snapshot.status !== "paused") return;
    if (snapshot.positionSeconds < creditsStart) {
      creditsHintedRef.current = false;
      return;
    }
    if (creditsHintedRef.current) return;
    creditsHintedRef.current = true;
    showOsd("已进入片尾");
  }, [creditsStart, currentRun, showOsd, snapshot?.positionSeconds, snapshot?.status]);

  const retryPlayback = useCallback(() => {
    if (failedStep) {
      void runEpisodeStep(failedStep);
      return;
    }
    if (!playback || stepRequest.current) return;
    cancelStep();
    currentRun?.reports.stop();
    setRestart({ target: playback, seconds: playback.startSeconds });
  }, [cancelStep, currentRun, failedStep, playback, runEpisodeStep]);

  const togglePlayback = useCallback(() => {
    if (!currentRun || openedRun !== currentRun) return;
    if (status === "ended") {
      cancelStep();
      setRestart({ target: currentRun.playback, seconds: 0 });
    } else if (status === "playing" || status === "paused") {
      void togglePause();
    }
  }, [cancelStep, currentRun, openedRun, status, togglePause]);

  /** Apply a track choice (menu or keyboard cycle) and remember it per item. */
  const applyTrackSelection = useCallback(
    (kind: "audio" | "subtitle", id: number | "no", track: PlayerTrack | null) => {
      if (!currentRun) return;
      restoredTracks.current[kind] = true;
      void selectTrack(kind, typeof id === "number" ? id : -1).then((ok) => {
        if (!ok || !trackScope || latestRunRef.current !== currentRun) return;
        writeTrackPreference(trackScope, {
          ...readTrackPreference(trackScope),
          [kind]: track ? { lang: track.lang, title: track.title } : null,
        });
      });
    },
    [currentRun, selectTrack, trackScope],
  );

  const handleOverlayAction = useCallback(
    (action: OverlayAction) => {
      switch (action.type) {
        case "toggle-play":
          togglePlayback();
          break;
        case "seek": {
          if (!currentRun || !snapshot || snapshot.durationSeconds <= 0) break;
          const target = Math.min(snapshot.durationSeconds, Math.max(0, action.seconds));
          handleSeek(target);
          showOsd(formatTime(target));
          break;
        }
        case "seek-by": {
          if (!currentRun || !snapshot || snapshot.durationSeconds <= 0) break;
          const target = Math.min(
            snapshot.durationSeconds,
            Math.max(0, snapshot.positionSeconds + action.seconds),
          );
          handleSeek(target);
          showOsd(formatTime(target));
          break;
        }
        case "set-volume": {
          const value = Math.round(Math.min(100, Math.max(0, action.value)));
          void setVolume(value);
          showOsd(`音量 ${value}%`);
          break;
        }
        case "volume-step": {
          if (!snapshot) break;
          const value = Math.round(Math.min(100, Math.max(0, snapshot.volume + action.delta)));
          void setVolume(value);
          showOsd(`音量 ${value}%`);
          break;
        }
        case "toggle-mute": {
          if (!snapshot) break;
          const next = !snapshot.muted;
          void toggleMuted();
          showOsd(next ? "已静音" : "取消静音");
          break;
        }
        case "set-track": {
          if (!currentRun || !snapshot) break;
          const { kind, id } = action;
          const tracks = kind === "audio" ? snapshot.audioTracks : snapshot.subtitleTracks;
          const track = tracks.find((entry) => entry.id === id) ?? null;
          if (!track && !(kind === "subtitle" && id === "no")) break;
          applyTrackSelection(kind, id, track);
          const name = track
            ? trackLabel(track, kind === "audio" ? "音轨" : "字幕").title
            : "关闭";
          showOsd(`${kind === "audio" ? "音轨" : "字幕"}：${name}`);
          break;
        }
        case "cycle-track": {
          if (!snapshot) break;
          const tracks =
            action.kind === "audio" ? snapshot.audioTracks : snapshot.subtitleTracks;
          const choice = nextTrackChoice(action.kind, tracks);
          if (!choice) break;
          applyTrackSelection(action.kind, choice.id, choice.track);
          const name = choice.track
            ? trackLabel(choice.track, action.kind === "audio" ? "音轨" : "字幕").title
            : "关闭";
          showOsd(`${action.kind === "audio" ? "音轨" : "字幕"}：${name}`);
          break;
        }
        case "chapter-step": {
          if (!snapshot || snapshot.durationSeconds <= 0) break;
          const target = chapterTarget(
            meta?.chapters ?? [],
            snapshot.positionSeconds,
            action.delta,
          );
          if (!target) break;
          handleSeek(Math.min(target.seconds, snapshot.durationSeconds));
          showOsd(`章节：${target.title || formatTime(target.seconds)}`);
          break;
        }
        case "set-speed": {
          const next = clampSpeed(action.speed);
          void setSpeed(next);
          showOsd(`倍速 ${formatSpeed(next)}`);
          break;
        }
        case "set-delay": {
          const next = clampDelay(action.seconds);
          void setDelay(action.kind, next);
          const label = action.kind === "subtitle" ? "字幕延迟" : "音频延迟";
          showOsd(next === 0 ? `${label} 已重置` : `${label} ${formatDelay(next)}`);
          break;
        }
        case "toggle-fullscreen":
          void toggleFullscreen();
          break;
        case "back":
          leavePlayer();
          break;
        case "previous":
          void runEpisodeStep("previous");
          break;
        case "next":
          void runEpisodeStep("next");
          break;
        case "retry":
          retryPlayback();
          break;
        default:
          break;
      }
    },
    [
      applyTrackSelection,
      currentRun,
      handleSeek,
      leavePlayer,
      meta,
      retryPlayback,
      runEpisodeStep,
      setDelay,
      setSpeed,
      setVolume,
      showOsd,
      snapshot,
      toggleFullscreen,
      toggleMuted,
      togglePlayback,
    ],
  );

  useEffect(() => {
    overlayActionRef.current = handleOverlayAction;
  }, [handleOverlayAction]);

  // ---- unified overlay state ------------------------------------------------
  // The controls window is a separate webview that never polls: this page owns
  // the player state and broadcasts the whole surface (snapshot + meta + stats
  // + error) in one message, so what the controls show can never be a mix of
  // two different instants. Position-only changes are coalesced; anything the
  // user can act on (status, error, meta, tracks, volume) goes out at once.
  // The three ways playback can fail have three distinct sources, so the label
  // below needs no string matching:
  //   launchError        - the shell could not get a playable URL (PlaybackInfo)
  //   error              - `player_open` rejected it (no stream confirmation in
  //                        time, or the mpv worker was gone)
  //   snapshot.error     - mpv took the file and failed later (END_FILE/error)
  // Distinguishing them is what makes a single user report point at one stage.
  const stageError =
    launchError !== null
      ? `取流失败：${launchError}`
      : error !== null
        ? `播放器启动失败：${error}`
        : snapshot?.status === "error" && snapshot.error
          ? `播放中断：${snapshot.error}`
          : null;
  const stepFailure = failedStep === "next" ? "切换到下一集失败" : failedStep ? "切换到上一集失败" : null;
  const errorText = stepFailure
    ? stageError
      ? `${stepFailure}（${stageError}）`
      : `${stepFailure}：没有可播放的剧集，或取流失败`
    : stageError;

  /** Never a failure: "ended" and the auto-play hand-off need a status line too. */
  const notice =
    status === "ended"
      ? autoPlayNext && onNext && !nextUnavailable && episodeNav?.hasNext === true
        ? "播放结束，正在播放下一集…"
        : "播放结束"
      : null;

  const overlayStateRef = useRef<OverlayStateInput>({
    snapshot: null,
    meta: null,
    stats: null,
    error: null,
    notice: null,
    osd: null,
  });
  const lastPublishAtRef = useRef(0);
  const publishTimerRef = useRef<number | null>(null);
  const lastSignatureRef = useRef("");

  const flushOverlayState = useCallback(() => {
    if (publishTimerRef.current !== null) {
      window.clearTimeout(publishTimerRef.current);
      publishTimerRef.current = null;
    }
    lastPublishAtRef.current = Date.now();
    void publishOverlayState(overlayStateRef.current).catch((reason: unknown) => {
      console.warn("[player] could not publish the overlay state", reason);
    });
  }, []);

  /**
   * `urgent` bypasses the throttle. A position tick is not urgent; a play/pause,
   * a track switch or an error is, because the controls window has no other way
   * to learn about it.
   */
  const scheduleOverlayState = useCallback(
    (urgent: boolean) => {
      const now = Date.now();
      const elapsed = now - lastPublishAtRef.current;
      if (urgent || elapsed >= OVERLAY_STATE_THROTTLE_MS) {
        flushOverlayState();
        return;
      }
      if (publishTimerRef.current !== null) return;
      publishTimerRef.current = window.setTimeout(() => {
        publishTimerRef.current = null;
        flushOverlayState();
      }, OVERLAY_STATE_THROTTLE_MS - elapsed);
    },
    [flushOverlayState],
  );

  /** Everything except the position must reach the overlay without delay. */
  const stateSignature = [
    snapshot?.status ?? "idle",
    snapshot?.audioTracks.find((track) => track.selected)?.id ?? "none",
    snapshot?.subtitleTracks.find((track) => track.selected)?.id ?? "none",
    snapshot?.volume ?? 0,
    snapshot?.muted ?? false,
    snapshot?.speed ?? 1,
    snapshot?.subtitleDelay ?? 0,
    snapshot?.audioDelay ?? 0,
    snapshot?.audioTracks.length ?? 0,
    snapshot?.subtitleTracks.length ?? 0,
    snapshot?.durationSeconds ?? 0,
    errorText ?? "",
    notice ?? "",
    meta?.title ?? "",
    meta?.subtitle ?? "",
    meta?.chapters?.length ?? 0,
    meta?.intro?.startSeconds ?? -1,
    meta?.intro?.endSeconds ?? -1,
    creditsStart ?? -1,
    skipIntro === "button" ? 1 : 0,
    logoUrl ?? "",
    episodeNav ? `${episodeNav.hasPrev}:${episodeNav.hasNext}` : "none",
    stats ? 1 : 0,
    osd ? `${osd.id}:${osd.text}` : "",
  ].join("|");

  useEffect(() => {
    if (!isDesktop) return;
    overlayStateRef.current = {
      snapshot: snapshot ?? null,
      // The whole meta, chapters and the resolved logo included — the controls
      // render the chapter menu, the seek markers and the top-left logo from it.
      meta: overlayMeta,
      stats: stats ?? null,
      error: errorText,
      notice,
      osd,
    };
    const urgent = stateSignature !== lastSignatureRef.current;
    lastSignatureRef.current = stateSignature;
    scheduleOverlayState(urgent);
  }, [
    creditsStart,
    episodeNav,
    errorText,
    isDesktop,
    meta,
    notice,
    osd,
    overlayMeta,
    scheduleOverlayState,
    snapshot,
    stateSignature,
    stats,
  ]);

  useEffect(() => {
    return () => {
      if (publishTimerRef.current !== null) {
        window.clearTimeout(publishTimerRef.current);
        publishTimerRef.current = null;
      }
    };
  }, []);

  // A (re)loaded controls window asks once for the current state and states
  // whether it wants the statistics stream; the answer is always a full resend.
  useEffect(() => {
    if (!isDesktop) return;
    let disposed = false;
    let stop: (() => void) | null = null;
    void onOverlayRequest((request) => {
      if (typeof request?.stats === "boolean") setStatsWanted(request.stats);
      scheduleOverlayState(true);
    })
      .then((unlisten) => {
        if (disposed) {
          unlisten();
          return;
        }
        stop = unlisten;
      })
      .catch((reason: unknown) => {
        console.warn("[player] could not listen for overlay requests", reason);
      });
    return () => {
      disposed = true;
      stop?.();
      // Leaving the player clears the controls window: it must not keep the
      // last item's title, chapters or error on screen.
      overlayStateRef.current = {
        snapshot: null,
        meta: null,
        stats: null,
        error: null,
        notice: null,
        osd: null,
      };
      void publishOverlayState(overlayStateRef.current).catch(() => {
        // The controls window may already be hidden or gone.
      });
    };
  }, [isDesktop, scheduleOverlayState]);

  // The overlay window is a separate webview: player intents arrive as events
  // so pause/seek/stop reporting stays in this window.
  useEffect(() => {
    if (!isDesktop) return;
    let disposed = false;
    const stops: Array<() => void> = [];
    void listen<OverlayAction>("overlay-action", (event) => {
      overlayActionRef.current(event.payload);
    })
      .then((stop) => {
        if (disposed) {
          stop();
          return;
        }
        stops.push(stop);
      })
      .catch((reason) => {
        console.warn("[player] could not listen for overlay actions", reason);
      });
    void listen<boolean>("overlay-visible", (event) => {
      setControlsVisible(event.payload);
    })
      .then((stop) => {
        if (disposed) {
          stop();
          return;
        }
        stops.push(stop);
      })
      .catch((reason) => {
        console.warn("[player] could not listen for overlay visibility", reason);
      });
    void onOverlayPanels((panels) => {
      panelsRef.current = panels;
    })
      .then((stop) => {
        if (disposed) {
          stop();
          return;
        }
        stops.push(stop);
      })
      .catch((reason) => {
        console.warn("[player] could not listen for overlay panels", reason);
      });
    // Native stage clicks arrive from the Rust side: the mpv child window eats
    // the real mouse event, so the window implements focus + double-click and
    // forwards the fullscreen intent here.
    void listen("player-toggle-fullscreen", () => {
      overlayActionRef.current({ type: "toggle-fullscreen" });
    })
      .then((stop) => {
        if (disposed) {
          stop();
          return;
        }
        stops.push(stop);
      })
      .catch((reason) => {
        console.warn("[player] could not listen for stage clicks", reason);
      });
    return () => {
      disposed = true;
      for (const stop of stops) stop();
    };
  }, [isDesktop]);

  // Keyboard shortcuts stay on the main window for when the overlay has no
  // focus; the controls window runs the same shared keymap (`src/player/keymap.ts`)
  // for its own window. The listener is registered once and reads current
  // state through refs.
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const leavePlayerRef = useRef(leavePlayer);
  leavePlayerRef.current = leavePlayer;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      const resolved = resolvePlayerKey(event, snapshotRef.current);
      if (!resolved) return;
      if (resolved.kind === "escape") {
        event.preventDefault();
        // Esc closes an open overlay menu/help panel first; only a bare Esc
        // leaves the player.
        if (panelsRef.current.help || panelsRef.current.menu !== null) {
          void sendOverlayCommand({ type: "escape" }).catch((reason: unknown) => {
            console.warn("[player] could not close the overlay panel", reason);
          });
          return;
        }
        leavePlayerRef.current();
        return;
      }
      if (resolved.kind === "help") {
        if (event.repeat || isTypingKeyTarget(event.target)) return;
        event.preventDefault();
        void sendOverlayCommand({ type: "toggle-help" }).catch((reason: unknown) => {
          console.warn("[player] could not toggle help", reason);
        });
        return;
      }
      // The help panel is modal: other shortcuts wait until it closes.
      if (panelsRef.current.help) return;
      if (isInteractiveKeyTarget(event.target)) return;
      if (event.repeat && !resolved.repeatable) return;
      event.preventDefault();
      overlayActionRef.current(resolved.action);
    };

    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // Loading shows no caption: the page paints the artwork and a spinner under
  // the native surface. Errors and notices keep their line; while the video is
  // playing the controls window mirrors the same strings as `error`/`notice`,
  // which is what the user actually sees.
  const hint = !isDesktop
    ? "需要桌面环境"
    : errorText ??
      notice ??
      (status === "error" ? "播放失败" : null);
  // The page's live region already announces the status, so the spinner is
  // decorative for assistive tech.
  const waiting =
    isDesktop &&
    !errorText &&
    !notice &&
    (status === "idle" || status === "loading");

  return (
    <main
      className="player-layout"
      data-cursor={controlsVisible ? "visible" : "hidden"}
      ref={pageRef}
      tabIndex={-1}
      aria-label="播放器"
    >
      <section
        className="player-stage"
        aria-label="播放器画面"
        onPointerDown={handleStagePointerDown}
      >
        <div
          className="player-video-slot"
          ref={slotRef}
          role="region"
          aria-label="视频画面区域，双击切换全屏"
          onDoubleClick={isDesktop ? undefined : () => void toggleFullscreen()}
        >
          {artworkUrl && (
            // Always mounted under the host: the video window covers it while
            // playing, so finishing a load cannot flash a black frame first.
            <div className="player-poster" aria-hidden="true">
              <img src={artworkUrl} alt="" draggable={false} />
            </div>
          )}
          {waiting && <span className="player-spinner spinner" aria-hidden="true" />}
          {hint && (
            <p
              className={`player-hint${errorText ? " player-hint--error" : ""}`}
              role={errorText ? "alert" : undefined}
            >
              {hint}
            </p>
          )}
        </div>
      </section>
      <span className="visually-hidden" aria-live="polite">
        {statusLabel(status)}
        {snapshot?.buffering && status !== "loading" ? " · 缓冲中" : ""}
      </span>
    </main>
  );
}
