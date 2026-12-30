import type { PlayerTrack } from "./contract";

/** Readable names for the ISO 639 codes mpv reports when a track has no title. */
export const LANGUAGE_NAMES: Record<string, string> = {
  chi: "中文",
  zho: "中文",
  zh: "中文",
  chs: "简体中文",
  cht: "繁體中文",
  eng: "English",
  en: "English",
  jpn: "日本語",
  ja: "日本語",
  kor: "한국어",
  ko: "한국어",
  fre: "Français",
  fra: "Français",
  fr: "Français",
  ger: "Deutsch",
  deu: "Deutsch",
  de: "Deutsch",
  spa: "Español",
  es: "Español",
  ita: "Italiano",
  it: "Italiano",
  rus: "Русский",
  ru: "Русский",
  por: "Português",
  pt: "Português",
  tha: "ไทย",
  th: "ไทย",
};

/** Row label for a track: its own title, else the language, else a number. */
export function trackLabel(
  track: Pick<PlayerTrack, "id" | "title" | "lang">,
  fallback: string,
): { title: string; detail: string | null } {
  const title = (track.title ?? "").trim();
  const code = track.lang?.trim().toLowerCase() || null;
  const language = code ? LANGUAGE_NAMES[code] ?? null : null;
  if (title) return { title, detail: code ? code.toUpperCase() : null };
  if (language) return { title: language, detail: null };
  if (code) return { title: code.toUpperCase(), detail: null };
  return { title: `${fallback} ${track.id}`, detail: null };
}

export interface TrackChoice {
  /** mpv track id, or `"no"` for subtitles off. */
  id: number | "no";
  track: PlayerTrack | null;
}

/**
 * The next track in the keyboard cycle: audio loops through its tracks;
 * subtitles loop through off plus every subtitle track (off first).
 */
export function nextTrackChoice(
  kind: "audio" | "subtitle",
  tracks: readonly PlayerTrack[],
): TrackChoice | null {
  if (tracks.length === 0) return null;
  const selected = tracks.findIndex((track) => track.selected);
  if (kind === "audio") {
    const track = tracks[(selected + 1) % tracks.length];
    return { id: track.id, track };
  }
  // Options are [off, ...tracks]; a currently selected track sits at
  // `selected + 1`, and "off" at 0. No selection means "off".
  const currentOption = selected + 1;
  const nextOption = (currentOption + 1) % (tracks.length + 1);
  if (nextOption === 0) return { id: "no", track: null };
  const track = tracks[nextOption - 1];
  return { id: track.id, track };
}
