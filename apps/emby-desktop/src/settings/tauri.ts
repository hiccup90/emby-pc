import { invoke } from "@tauri-apps/api/core";
import { hasTauriRuntime } from "../emby/client";
import type { EmbyLibraryQuery } from "../emby/useEmby";
import type { SkipIntroMode } from "../player/contract";

/** Player quality preset; matches the Rust `VideoQuality` enum. */
export type VideoQuality = "default" | "low";

/** Target integrated loudness in LUFS; `off` disables the loudness filter. */
export type LoudnessNormalization = "off" | "-16" | "-18" | "-20";

/** Card shape for one library; matches the Rust `LibraryViewMode` enum. */
export type LibraryViewMode = "poster" | "thumbnail";

/** Subtitle appearance; `null` leaves mpv's value (and `mpv.conf`) alone. */
export interface SubtitleStyle {
  fontSize: number | null;
  color: string | null;
  borderSize: number | null;
  backgroundColor: string | null;
  position: number | null;
}

/** Persisted application settings, shared with the Rust `settings_*` commands. */
export interface AppSettings {
  videoQuality: VideoQuality;
  autoPlay: boolean;
  /** Emby intro markers: off, show the button, or skip automatically. */
  skipIntro: SkipIntroMode;
  /** Optional loudness normalization for quiet sources. */
  loudnessNormalization: LoudnessNormalization;
  pageSize: number;
  /** Per Emby view id; absent means the library's own default. */
  libraryViewModes: Record<string, LibraryViewMode>;
  /** Per Emby view id; absent means the global library query defaults. */
  libraryQueries: Record<string, EmbyLibraryQuery>;
  /**
   * Ordered Emby view ids shown on the home page. `null` means the default
   * movie/TV libraries; an explicit list (even empty) is the user's choice.
   */
  homeViewIds: string[] | null;
  /** Keep the main window above other windows. */
  alwaysOnTop: boolean;
  /** Closing the main window hides it to the tray instead of quitting. */
  minimizeToTray: boolean;
  /** Comma-separated ISO language codes; empty follows the media default. */
  preferredAudioLanguage: string;
  /** Comma-separated codes; empty follows the media default, `off` disables. */
  preferredSubtitleLanguage: string;
  subtitleStyle: SubtitleStyle;
}

/**
 * Defaults match the Rust side: the first run / a broken settings file keeps
 * the historical low-overhead `profile=fast` behaviour and auto-play on.
 */
export const DEFAULT_APP_SETTINGS: AppSettings = {
  videoQuality: "low",
  autoPlay: true,
  skipIntro: "auto",
  loudnessNormalization: "off",
  pageSize: 120,
  libraryViewModes: {},
  libraryQueries: {},
  homeViewIds: null,
  alwaysOnTop: false,
  minimizeToTray: false,
  preferredAudioLanguage: "",
  preferredSubtitleLanguage: "",
  subtitleStyle: {
    fontSize: null,
    color: null,
    borderSize: null,
    backgroundColor: null,
    position: null,
  },
};

/** Reads the persisted settings; browser previews fall back to defaults. */
export async function getSettings(): Promise<AppSettings> {
  if (!hasTauriRuntime()) {
    return {
      ...DEFAULT_APP_SETTINGS,
      subtitleStyle: { ...DEFAULT_APP_SETTINGS.subtitleStyle },
    };
  }
  return invoke<AppSettings>("settings_get");
}

/** Persists settings and returns the normalized value stored by the backend. */
export async function saveSettings(settings: AppSettings): Promise<AppSettings> {
  if (!hasTauriRuntime()) {
    throw new Error("需要 Tauri 桌面环境才能保存设置。");
  }
  return invoke<AppSettings>("settings_set", { settings });
}
