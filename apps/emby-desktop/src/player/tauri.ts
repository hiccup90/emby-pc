import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  OpenRequest,
  PlayerCommandError,
  PlayerErrorReason,
  PlayerSnapshot,
  PlayerStats,
  PlayerTrack,
  VideoSync,
} from "./contract";

export { hasTauriRuntime } from "../emby/client";

/** One sentence per backend reason; the UI never parses the message text. */
const PLAYER_ERROR_TEXT: Record<PlayerErrorReason, string> = {
  unavailable: "播放器组件不可用：原生视频嵌入仅支持 Windows。",
  library: "播放器组件缺失或无法加载，请确认 libmpv-2.dll 与程序在同一目录。",
  shuttingDown: "应用正在退出，播放请求已取消。",
  notStarted: "播放器尚未载入媒体。",
  workerGone: "播放进程已停止，请重试。",
  timeout: "播放器没有及时响应，请重试。",
  invalidInput: "播放地址或参数无效，请重试。",
  internal: "播放器内部错误，请重试。",
};

function asPlayerCommandError(error: unknown): PlayerCommandError | null {
  if (typeof error !== "object" || error === null) return null;
  const value = error as { reason?: unknown; message?: unknown };
  if (typeof value.reason !== "string" || !(value.reason in PLAYER_ERROR_TEXT)) return null;
  return {
    reason: value.reason as PlayerErrorReason,
    message: typeof value.message === "string" ? value.message : "",
  };
}

/**
 * One line for a rejected player command.
 *
 * The backend classifies every failure into `PlayerErrorReason`, so this only
 * maps the reason; the raw message is diagnostic and never shown as-is (it is
 * English Rust text). Errors raised before IPC (preview mode, a bad URL typed
 * in the preview field) carry no reason and keep their own readable message.
 */
export function describeError(error: unknown, fallback: string): string {
  const typed = asPlayerCommandError(error);
  if (typed) {
    if (typed.message) console.warn(`[player] ${typed.reason}: ${typed.message}`);
    return PLAYER_ERROR_TEXT[typed.reason] ?? fallback;
  }
  if (error instanceof Error && error.message.trim()) return error.message.trim();
  if (typeof error === "string" && error.trim()) return error.trim();
  return fallback;
}

export async function invokeVideoSync(req: VideoSync): Promise<void> {
  await invoke<void>("video_sync", { req });
}

export async function invokePlayerOpen(req: OpenRequest): Promise<PlayerSnapshot> {
  return invoke<PlayerSnapshot>("player_open", { req });
}

export async function invokePlayerSetPaused(paused: boolean): Promise<void> {
  await invoke<void>("player_set_paused", { paused });
}

export async function invokePlayerSeek(seconds: number, exact: boolean): Promise<void> {
  await invoke<void>("player_seek", { seconds, exact });
}

export async function invokePlayerSetVolume(volume: number): Promise<void> {
  await invoke<void>("player_set_volume", { volume });
}

export async function invokePlayerSetMuted(muted: boolean): Promise<void> {
  await invoke<void>("player_set_muted", { muted });
}

export async function invokePlayerSetTrack(kind: PlayerTrack["type"], id: number): Promise<void> {
  await invoke<void>("player_set_track", { kind, id });
}

export async function invokePlayerSetSpeed(speed: number): Promise<void> {
  await invoke<void>("player_set_speed", { speed });
}

/** `seconds` is the absolute audio/subtitle delay within ±10 s. */
export async function invokePlayerSetDelay(
  kind: "audio" | "subtitle",
  seconds: number,
): Promise<void> {
  await invoke<void>("player_set_delay", { kind, seconds });
}

export async function invokePlayerStop(): Promise<void> {
  await invoke<void>("player_stop");
}

export async function invokePlayerStats(): Promise<PlayerStats> {
  return invoke<PlayerStats>("player_stats");
}

export async function invokePlayerToggleFullscreen(): Promise<boolean> {
  return invoke<boolean>("player_toggle_fullscreen");
}


export function createPlayerChannel(onEvent: (snapshot: PlayerSnapshot) => void): Channel<PlayerSnapshot> {
  const channel = new Channel<PlayerSnapshot>();
  channel.onmessage = onEvent;
  return channel;
}

export async function invokePlayerSubscribe(channel: Channel<PlayerSnapshot>): Promise<void> {
  await invoke<void>("player_subscribe", { onEvent: channel });
}
