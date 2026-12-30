/**
 * Shared keyboard map for the player page and the controls window. Both
 * windows listen to the same physical keys; the controls window can hold
 * focus, so it must run the exact same action table.
 */
import type { OverlayAction } from "../controls/contract";
import type { PlayerSnapshot } from "./contract";
import { DELAY_STEP, SPEED_STEP, stepDelay, stepSpeed } from "./playerMath";

export type PlayerKeyAction =
  | "toggle-play"
  | "seek-back-10"
  | "seek-forward-10"
  | "seek-back-30"
  | "seek-forward-30"
  | "volume-up"
  | "volume-down"
  | "toggle-mute"
  | "toggle-fullscreen"
  | "escape"
  | "cycle-audio"
  | "cycle-subtitle"
  | "chapter-prev"
  | "chapter-next"
  | "speed-down"
  | "speed-up"
  | "audio-delay-down"
  | "audio-delay-up"
  | "subtitle-delay-down"
  | "subtitle-delay-up"
  | "toggle-help";

export interface PlayerKeyEvent {
  key: string;
  code: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
}

/** Pure key → action mapping (no DOM, no state). */
export function resolveKeyAction(event: PlayerKeyEvent): PlayerKeyAction | null {
  if (event.ctrlKey || event.metaKey) return null;
  const key = event.key;
  const code = event.code;
  const lower = key.toLowerCase();
  if (key === "F1" || key === "?") return "toggle-help";
  if (event.altKey) {
    if (code === "KeyA" || lower === "a") {
      return event.shiftKey ? "audio-delay-up" : "audio-delay-down";
    }
    if (code === "KeyS" || lower === "s") {
      return event.shiftKey ? "subtitle-delay-up" : "subtitle-delay-down";
    }
    return null;
  }
  if (key === "Escape") return "escape";
  if (code === "Space" || key === " ") return "toggle-play";
  if (key === "ArrowLeft") return event.shiftKey ? "seek-back-30" : "seek-back-10";
  if (key === "ArrowRight") return event.shiftKey ? "seek-forward-30" : "seek-forward-10";
  if (key === "ArrowUp") return "volume-up";
  if (key === "ArrowDown") return "volume-down";
  if (key === "PageUp") return "chapter-prev";
  if (key === "PageDown") return "chapter-next";
  if (key === "F11") return "toggle-fullscreen";
  if (key === "[" || code === "BracketLeft") return "speed-down";
  if (key === "]" || code === "BracketRight") return "speed-up";
  if (lower === "m") return "toggle-mute";
  if (lower === "f") return "toggle-fullscreen";
  if (lower === "a") return "cycle-audio";
  if (lower === "l") return "cycle-subtitle";
  return null;
}

const REPEATABLE_ACTIONS: ReadonlySet<PlayerKeyAction> = new Set<PlayerKeyAction>([
  "seek-back-10",
  "seek-forward-10",
  "seek-back-30",
  "seek-forward-30",
  "volume-up",
  "volume-down",
  "chapter-prev",
  "chapter-next",
  "speed-down",
  "speed-up",
  "audio-delay-down",
  "audio-delay-up",
  "subtitle-delay-down",
  "subtitle-delay-up",
]);

export type ResolvedPlayerKey =
  | { kind: "overlay"; action: OverlayAction; repeatable: boolean }
  | { kind: "help"; repeatable: false }
  | { kind: "escape"; repeatable: false };

/**
 * Resolve a key event into an overlay action (or the help/escape UI intents).
 * Speed/delay steps read the current values from the snapshot; without a
 * snapshot they do nothing.
 */
export function resolvePlayerKey(
  event: PlayerKeyEvent,
  snapshot: PlayerSnapshot | null,
): ResolvedPlayerKey | null {
  const name = resolveKeyAction(event);
  if (!name) return null;
  if (name === "toggle-help") return { kind: "help", repeatable: false };
  if (name === "escape") return { kind: "escape", repeatable: false };
  const repeatable = REPEATABLE_ACTIONS.has(name);
  const wrap = (action: OverlayAction): ResolvedPlayerKey => ({
    kind: "overlay",
    action,
    repeatable,
  });
  switch (name) {
    case "toggle-play":
      return wrap({ type: "toggle-play" });
    case "seek-back-10":
      return wrap({ type: "seek-by", seconds: -10 });
    case "seek-forward-10":
      return wrap({ type: "seek-by", seconds: 10 });
    case "seek-back-30":
      return wrap({ type: "seek-by", seconds: -30 });
    case "seek-forward-30":
      return wrap({ type: "seek-by", seconds: 30 });
    case "volume-up":
      return wrap({ type: "volume-step", delta: 5 });
    case "volume-down":
      return wrap({ type: "volume-step", delta: -5 });
    case "toggle-mute":
      return wrap({ type: "toggle-mute" });
    case "toggle-fullscreen":
      return wrap({ type: "toggle-fullscreen" });
    case "cycle-audio":
      return wrap({ type: "cycle-track", kind: "audio" });
    case "cycle-subtitle":
      return wrap({ type: "cycle-track", kind: "subtitle" });
    case "chapter-prev":
      return wrap({ type: "chapter-step", delta: -1 });
    case "chapter-next":
      return wrap({ type: "chapter-step", delta: 1 });
    case "speed-down":
      return snapshot
        ? wrap({ type: "set-speed", speed: stepSpeed(snapshot.speed, -SPEED_STEP) })
        : null;
    case "speed-up":
      return snapshot
        ? wrap({ type: "set-speed", speed: stepSpeed(snapshot.speed, SPEED_STEP) })
        : null;
    case "audio-delay-down":
      return snapshot
        ? wrap({ type: "set-delay", kind: "audio", seconds: stepDelay(snapshot.audioDelay, -DELAY_STEP) })
        : null;
    case "audio-delay-up":
      return snapshot
        ? wrap({ type: "set-delay", kind: "audio", seconds: stepDelay(snapshot.audioDelay, DELAY_STEP) })
        : null;
    case "subtitle-delay-down":
      return snapshot
        ? wrap({
            type: "set-delay",
            kind: "subtitle",
            seconds: stepDelay(snapshot.subtitleDelay, -DELAY_STEP),
          })
        : null;
    case "subtitle-delay-up":
      return snapshot
        ? wrap({
            type: "set-delay",
            kind: "subtitle",
            seconds: stepDelay(snapshot.subtitleDelay, DELAY_STEP),
          })
        : null;
    default:
      return null;
  }
}

/** Typing, buttons and open menus keep their own keyboard behaviour. */
export function isInteractiveKeyTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest(
      "input, textarea, select, button, a, [contenteditable='true'], [role='menu'], [role='menuitemradio']",
    ),
  );
}

/** Text-entry fields only: help keys still work from a focused button. */
export function isTypingKeyTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest("input, textarea, select, [contenteditable='true']"));
}

export interface PlayerKeyHelpRow {
  keys: string;
  label: string;
}

/** The F1/? help panel's key table. */
export const PLAYER_KEY_HELP: readonly PlayerKeyHelpRow[] = [
  { keys: "空格", label: "播放 / 暂停" },
  { keys: "← / →", label: "后退 / 前进 10 秒" },
  { keys: "Shift + ← / →", label: "后退 / 前进 30 秒" },
  { keys: "↑ / ↓", label: "音量 ±5" },
  { keys: "M", label: "静音" },
  { keys: "F / F11", label: "全屏" },
  { keys: "Esc", label: "返回（先关闭菜单或帮助）" },
  { keys: "A", label: "切换音轨" },
  { keys: "L", label: "切换字幕（含关闭）" },
  { keys: "PgUp / PgDn", label: "上一章 / 下一章" },
  { keys: "[ / ]", label: "倍速 -/+ 0.25" },
  { keys: "Alt + A / Alt + Shift + A", label: "音频延迟 -/+ 0.1 秒" },
  { keys: "Alt + S / Alt + Shift + S", label: "字幕延迟 -/+ 0.1 秒" },
  { keys: "F1 / ?", label: "快捷键帮助" },
];
