// Wire contract between the transparent overlay window (`controls.html`) and
// the main window. The Rust side owns the window geometry and forwards events;
// every user intent travels back as an `overlay-action` payload so playback
// state (and Emby progress reporting) stays in the main window.

import type { PlaybackMeta, PlayerSnapshot, PlayerStats } from "../player/contract";

/**
 * Top-left return/logo strip in logical pixels. The controls window covers the
 * whole video rectangle now; its window region exposes this corner plus the
 * bottom bar. Mirrors `TOP_BAND_HEIGHT` in `src-tauri/src/overlay.rs`.
 */
export const OVERLAY_TOP_BAND_HEIGHT = 88;
/** Widest the exposed top-left corner gets (the rest of the top edge is video). */
export const OVERLAY_TOP_BAND_MAX_WIDTH = 620;

export type OverlayAction =
  | { type: "toggle-play" }
  | { type: "previous" }
  | { type: "next" }
  | { type: "seek"; seconds: number }
  /** Relative seek from the current position (keyboard ±10/30 s). */
  | { type: "seek-by"; seconds: number }
  | { type: "set-volume"; value: number }
  /** Relative volume change (keyboard ±5 %). */
  | { type: "volume-step"; delta: number }
  | { type: "toggle-mute" }
  | { type: "set-track"; kind: "audio" | "subtitle"; id: number | "no" }
  /** Advance to the next audio/subtitle track (subtitles wrap through off). */
  | { type: "cycle-track"; kind: "audio" | "subtitle" }
  /** Jump to the previous/next chapter start; no-op without chapters. */
  | { type: "chapter-step"; delta: -1 | 1 }
  | { type: "set-speed"; speed: number }
  | { type: "set-delay"; kind: "subtitle" | "audio"; seconds: number }
  | { type: "toggle-fullscreen" }
  | { type: "back" }
  | { type: "retry" };

/** Menu currently open above the control bar. */
export type OverlayMenu = "audio" | "subtitle" | "chapters" | "info" | "speed";

/** Overlay-owned panels, mirrored to the player page so Esc can close them. */
export interface OverlayPanels {
  menu: OverlayMenu | null;
  help: boolean;
}

/** Main window -> controls window UI commands (keyboard help/escape). */
export type OverlayCommand = { type: "toggle-help" } | { type: "escape" };

/** Transient on-screen message (volume, speed, delay, track, seek...). */
export interface OverlayOsd {
  /** Monotonic id so repeating the same text restarts the 2 s timer. */
  id: number;
  text: string;
}

export type OverlayUiMode = "player" | "app";

/**
 * `overlay-state` payload (main -> controls): the whole player surface in one
 * message, so the overlay never has to poll and can never show a mix of two
 * snapshots. `stamp` grows with every send and the overlay drops anything that
 * is not newer — a single ordering latch for snapshot, meta, stats and error.
 *
 * `null` means "no value for this field" (`snapshot` before the first
 * `player_subscribe` delivery, `meta` outside the player page, `stats` unless
 * the info panel asked for them, `error` and `notice` when clean).
 */
export interface OverlayState {
  stamp: number;
  snapshot: PlayerSnapshot | null;
  meta: PlaybackMeta | null;
  stats: PlayerStats | null;
  /** Playback failure the main window could not resolve (player_open, seek...). */
  error: string | null;
  /** Status line for states that are not failures (ended, auto-play pending). */
  notice: string | null;
  /** Transient OSD text, shown even while the control bar is faded out. */
  osd: OverlayOsd | null;
}

/** What the player page hands to `publishOverlayState`; the stamp is added there. */
export type OverlayStateInput = Omit<OverlayState, "stamp">;

/**
 * `overlay-request` payload (controls -> main). Every request also makes the
 * main window resend the current state, so a freshly (re)loaded controls window
 * synchronises with one round trip.
 */
export interface OverlayRequest {
  /**
   * `true`/`false` starts/stops the live mpv statistics stream (the info panel is
   * open/closed); `null` leaves the stream alone and only asks for a resend.
   */
  stats: boolean | null;
}
