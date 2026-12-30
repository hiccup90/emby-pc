import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import { Window as TauriWindow } from "@tauri-apps/api/window";
import type { PlaybackMeta, PlayerSnapshot, PlayerStats } from "../player/contract";
import type {
  OverlayCommand,
  OverlayAction,
  OverlayPanels,
  OverlayRequest,
  OverlayState,
  OverlayStateInput,
  OverlayUiMode,
} from "./contract";

type ResizeDirection = Parameters<TauriWindow["startResizeDragging"]>[0];

export { hasTauriRuntime } from "../emby/client";

/**
 * Main window: enter/leave the borderless player mode. Idempotent on the Rust
 * side so StrictMode's mount/unmount/mount cycle is harmless.
 */
export async function invokePlayerUiMode(mode: OverlayUiMode): Promise<void> {
  await invoke<void>("player_ui_mode", { mode });
}

/** CSS-pixel rectangle in the controls window's viewport. */
export interface OverlayRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Overlay window: update the exposed panel and any floating controls. */
export async function setOverlayExpanded(
  expanded: boolean,
  rects: OverlayRect[],
): Promise<void> {
  await invoke<void>("overlay_set_expanded", { expanded, rects });
}

/** Overlay window: when false the cursor passes through to the video. */
export async function setOverlayInteractive(interactive: boolean): Promise<void> {
  await invoke<void>("overlay_set_interactive", { interactive });
}

/** Overlay window: start moving the main window from a blank bar area. */
export async function dragOverlayWindow(): Promise<void> {
  await invoke<void>("overlay_drag_window");
}

export type ResizeEdge =
  | "top"
  | "right"
  | "bottom"
  | "left"
  | "top-left"
  | "bottom-left"
  | "bottom-right";

const RESIZE_DIRECTION: Record<ResizeEdge, ResizeDirection> = {
  top: "North",
  bottom: "South",
  left: "West",
  right: "East",
  "top-left": "NorthWest",
  "bottom-left": "SouthWest",
  "bottom-right": "SouthEast",
};

/** Overlay window: start a native resize of the main window from an edge. */
export async function resizeOverlayWindow(edge: ResizeEdge): Promise<void> {
  const main = await TauriWindow.getByLabel("main");
  if (!main) throw new Error("main window not found");
  // The player bar stays visible in fullscreen; resizing there would fight
  // the fullscreen window state, so only windowed/maximized-free resizes run.
  if ((await main.isFullscreen()) || (await main.isMaximized())) return;
  await main.startResizeDragging(RESIZE_DIRECTION[edge]);
}

/** Overlay window: hand a player intent to the main window. */
export async function sendOverlayAction(action: OverlayAction): Promise<void> {
  await emitTo("main", "overlay-action", action);
}

/** Overlay window: ask Rust to hide/show the native video/mpv cursor. */
export async function setPlayerCursorHidden(hidden: boolean): Promise<void> {
  await invoke<void>("player_set_cursor_hidden", { hidden });
}

/**
 * Overlay window: mirror the bar's visibility. The cursor belongs to the
 * WebView under the mouse-transparent video host, so the main page has to set
 * `cursor: none` itself; a Win32 `SetCursor` on our window thread never
 * reaches the WebView's cursor.
 */
export async function publishOverlayVisibility(visible: boolean): Promise<void> {
  await emitTo("main", "overlay-visible", visible);
}

/** Overlay window: Rust forwards cursor activity over the video as a wake. */
export async function onOverlayWake(handler: () => void): Promise<() => void> {
  return listen("overlay-wake", () => handler());
}

// ---- unified player state (main -> controls) --------------------------------

const STATE_EVENT = "overlay-state";
const REQUEST_EVENT = "overlay-request";

let lastStateStamp = 0;

/** Grows across sends and across reloads of either window (wall clock based). */
function nextStateStamp(): number {
  lastStateStamp = Math.max(Date.now(), lastStateStamp + 1);
  return lastStateStamp;
}

/**
 * Main window: broadcast the whole player surface to the controls window. One
 * message carries snapshot, meta, stats and error, so the overlay keeps a
 * single ordering latch instead of merging three independent streams.
 */
export async function publishOverlayState(input: OverlayStateInput): Promise<void> {
  const message: OverlayState = { stamp: nextStateStamp(), ...input };
  await emitTo("controls", STATE_EVENT, message);
}

/** Overlay window: the single subscription for every piece of player state. */
export async function onOverlayState(
  handler: (state: OverlayState) => void,
): Promise<() => void> {
  return listen<OverlayState>(STATE_EVENT, (event) => handler(event.payload));
}

/**
 * Overlay window: ask the player page to resend the state, and to start/stop the
 * statistics stream. Sent on mount and whenever the info panel opens/closes.
 */
export async function requestOverlayState(request: OverlayRequest): Promise<void> {
  await emitTo("main", REQUEST_EVENT, request);
}

/** Main window: a controls window (re)loaded, or its stats demand changed. */
export async function onOverlayRequest(
  handler: (request: OverlayRequest) => void,
): Promise<() => void> {
  return listen<OverlayRequest>(REQUEST_EVENT, (event) => handler(event.payload));
}

// ---- overlay-owned panels and main-window UI commands -----------------------

const PANELS_EVENT = "overlay-panels";
const COMMAND_EVENT = "overlay-command";

/** Overlay window: report which menu/help panel is open (main closes it on Esc). */
export async function publishOverlayPanels(panels: OverlayPanels): Promise<void> {
  await emitTo("main", PANELS_EVENT, panels);
}

export async function onOverlayPanels(
  handler: (panels: OverlayPanels) => void,
): Promise<() => void> {
  return listen<OverlayPanels>(PANELS_EVENT, (event) => handler(event.payload));
}

/** Main window: ask the overlay to toggle help or close its open panel. */
export async function sendOverlayCommand(command: OverlayCommand): Promise<void> {
  await emitTo("controls", COMMAND_EVENT, command);
}

export async function onOverlayCommand(
  handler: (command: OverlayCommand) => void,
): Promise<() => void> {
  return listen<OverlayCommand>(COMMAND_EVENT, (event) => handler(event.payload));
}

// ---- browser-only preview ----------------------------------------------------------

/** `controls.html?preview=<state>` when opened with Vite, without Tauri. */
export type PreviewState = "playing" | "paused" | "loading" | "buffering" | "error";

const PREVIEW_STATES: readonly PreviewState[] = [
  "playing",
  "paused",
  "loading",
  "buffering",
  "error",
];

function previewParams(): URLSearchParams {
  if (typeof window === "undefined") return new URLSearchParams();
  return new URLSearchParams(window.location.search);
}

export function readPreviewState(): PreviewState {
  const value = previewParams().get("preview");
  return PREVIEW_STATES.find((state) => state === value) ?? "playing";
}

/**
 * Browser-only preview state so `controls.html` can be opened alone with Vite.
 * Real states always arrive through `overlay-state`.
 */
export function createPreviewSnapshot(
  state: PreviewState = readPreviewState(),
): PlayerSnapshot {
  const loading = state === "loading";
  return {
    seq: 1,
    status: state === "buffering" ? "playing" : state,
    positionSeconds: loading ? 0 : 21 * 60 + 47,
    durationSeconds: loading ? 0 : 44 * 60 + 12,
    volume: 72,
    muted: false,
    speed: 1,
    audioStreamIndex: 1,
    subtitleStreamIndex: 1,
    subtitleDelay: 0,
    audioDelay: 0,
    buffering: state === "buffering",
    // Preview: the placeholder stream is "buffered" well past the playhead.
    bufferedSeconds: loading ? 0 : 21 * 60 + 47 + 90,
    videoWidth: loading ? 0 : 1920,
    videoHeight: loading ? 0 : 800,
    // mpv reports no tracks until the file is open.
    audioTracks: loading
      ? []
      : [
          { id: 1, type: "audio", title: "国语 · AAC 立体声", lang: "chi", selected: true },
          { id: 2, type: "audio", title: "English · Dolby Digital 5.1", lang: "eng", selected: false },
          { id: 3, type: "audio", title: "导演评论音轨", lang: "chi", selected: false },
          { id: 4, type: "audio", title: "", lang: "jpn", selected: false },
        ],
    subtitleTracks: loading
      ? []
      : [
          { id: 1, type: "subtitle", title: "简体中文", lang: "chi", selected: true },
          { id: 2, type: "subtitle", title: "繁體中文", lang: "chi", selected: false },
          { id: 3, type: "subtitle", title: "English (SDH)", lang: "eng", selected: false },
          { id: 4, type: "subtitle", title: "", lang: "jpn", selected: false },
        ],
    error: state === "error" ? "无法打开媒体：服务器返回 HTTP 404" : null,
  };
}

/**
 * Preview-only wordmark so `controls.html` can show both states without the
 * Tauri runtime. `?logo=0` forces the text fallback; anything else shows it.
 */
function previewLogo(title: string): string | null {
  if (previewParams().get("logo") === "0") return null;
  return wordmarkSvg(title);
}

/** Stand-in for Emby's transparent PNG wordmark (white text + accent rule). */
function wordmarkSvg(title: string): string {
  const width = Array.from(title).reduce(
    (sum, char) => sum + (char.charCodeAt(0) > 0x2e80 ? 1 : 0.56),
    0,
  );
  const size = Math.max(40, Math.min(92, 520 / Math.max(width, 1)));
  const ruleWidth = Math.min(520, width * size * 0.62);
  const svg =
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 640 128">' +
    '<rect x="0" y="12" width="10" height="78" rx="5" fill="#e5a00d"/>' +
    '<text x="26" y="86" font-family="Microsoft YaHei UI, PingFang SC, Noto Sans CJK SC, sans-serif" ' +
    'font-size="' + size.toFixed(0) + '" font-style="italic" font-weight="700" letter-spacing="4" fill="#ffffff">' +
    title.replace(/[&<>"']/g, (char) => "&#" + char.charCodeAt(0) + ";") +
    "</text>" +
    '<rect x="26" y="104" width="' + ruleWidth.toFixed(0) + '" height="7" rx="3.5" fill="#e5a00d"/>' +
    "</svg>";
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}

/**
 * Preview title row; `?title=` / `?subtitle=` override it (empty clears).
 * `?episode=movie` hides the previous/next buttons, and `?prev=0` / `?next=0`
 * disable one of them, so the harness can capture every transport state.
 */
export function createPreviewMeta(): PlaybackMeta {
  const params = previewParams();
  const title = params.get("title") ?? "长安夜话";
  const kind = params.get("episode") ?? "middle";
  const isMovie = kind === "movie";
  const hasPrev = isMovie ? undefined : kind === "first" ? false : params.get("prev") !== "0";
  const hasNext = isMovie ? undefined : kind === "last" ? false : params.get("next") !== "0";
  return {
    title,
    subtitle: params.has("subtitle")
      ? params.get("subtitle") || null
      : isMovie
        ? "2021"
        : "S1 · E8 — 上元灯会",
    logoUrl: previewLogo(title),
    hasPrevEpisode: hasPrev,
    hasNextEpisode: hasNext,
    chapters: [
      { seconds: 0, title: "开场" },
      { seconds: 420, title: "第一幕" },
      { seconds: 980, title: "第二幕" },
      { seconds: 1500, title: "第三幕" },
      { seconds: 2100, title: "结尾" },
    ],
    // Preview: the last chapter ("结尾" at 35:00) starts the credits prompt.
    creditsStartSeconds: 2000,
    // Preview-only segment: the real one comes from PlaybackInfo markers.
    intro: { startSeconds: 0, endSeconds: 95 },
    skipIntroButton: true,
  };
}

/** Preview statistics for the info panel (the real ones come from mpv). */
export function createPreviewStats(): PlayerStats {
  return {
    hwdec: "d3d11va",
    vo: "gpu-next",
    pixelFormat: "p010",
    videoCodec: "hevc (Main 10)",
    displayFps: 59.94,
    videoFps: 23.976,
    droppedFrames: 0,
    bitrate: 18_400_000,
  };
}
