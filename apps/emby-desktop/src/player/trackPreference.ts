export interface TrackChoice {
  lang: string | null;
  title: string;
}

/** Remembered per-series track choice (the ids change per file). */
export interface TrackPreference {
  audio?: TrackChoice;
  /** null means the user explicitly turned subtitles off. */
  subtitle?: TrackChoice | null;
}

const TRACK_PREF_KEY = "emby.track-preference.";

export function readTrackPreference(scope: string): TrackPreference | null {
  try {
    const raw = window.localStorage.getItem(TRACK_PREF_KEY + scope);
    if (!raw) return null;
    const value = JSON.parse(raw) as unknown;
    return value && typeof value === "object" ? (value as TrackPreference) : null;
  } catch {
    return null;
  }
}

export function writeTrackPreference(scope: string, value: TrackPreference) {
  try {
    window.localStorage.setItem(TRACK_PREF_KEY + scope, JSON.stringify(value));
  } catch {
    // Storage may be unavailable; remembering the choice is best effort.
  }
}

/** Labels differ between Emby streams and mpv ("国语 AAC 5.1" vs "国语 · AAC 5.1"). */
function normalizeTrackText(value: string | null | undefined): string {
  return (value ?? "")
    .toLowerCase()
    .replace(/[（(][^）)]*[）)]/g, "")
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

/**
 * Find the track matching a remembered choice. The id is not stable across
 * files, so match the label first and fall back to a unique language.
 */
export function findTrackIndexByChoice<T extends { lang: string | null; title: string }>(
  tracks: readonly T[],
  choice: TrackChoice,
): number {
  const wantedTitle = normalizeTrackText(choice.title);
  if (wantedTitle) {
    const exact = tracks.findIndex(
      (track) =>
        (track.lang ?? null) === (choice.lang ?? null) &&
        normalizeTrackText(track.title) === wantedTitle,
    );
    if (exact >= 0) return exact;
    const titleMatches = tracks
      .map((track, index) => ({ track, index }))
      .filter(({ track }) => normalizeTrackText(track.title) === wantedTitle);
    if (titleMatches.length === 1) return titleMatches[0].index;
  }
  const wantedLang = choice.lang ?? null;
  if (wantedLang) {
    const langMatches = tracks
      .map((track, index) => ({ track, index }))
      .filter(({ track }) => (track.lang ?? null) === wantedLang);
    if (langMatches.length === 1) return langMatches[0].index;
  }
  return -1;
}

/**
 * ISO 639 variants that name the same language. Emby and mpv disagree on the
 * code for a language (`chi` vs `zho` vs `zh`), and a user's preferred
 * language list may use any of them.
 */
const LANGUAGE_GROUPS: Record<string, string> = {
  zh: "zh",
  zho: "zh",
  chi: "zh",
  chs: "zh",
  cht: "zh",
  en: "en",
  eng: "en",
  ja: "ja",
  jpn: "ja",
  ko: "ko",
  kor: "ko",
  fr: "fr",
  fra: "fr",
  fre: "fr",
  de: "de",
  deu: "de",
  ger: "de",
  es: "es",
  spa: "es",
  it: "it",
  ita: "it",
  ru: "ru",
  rus: "ru",
  pt: "pt",
  por: "pt",
  th: "th",
  tha: "th",
};

function canonicalLanguage(code: string): string {
  const base = code.trim().toLowerCase().split(/[-_]/)[0];
  return LANGUAGE_GROUPS[base] ?? base;
}

/** "chi,zh,zho" → ["chi", "zh", "zho"]; `off` is not a language. */
export function parseLanguagePreference(value: string | null | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((code) => code.trim().toLowerCase())
    .filter((code) => code.length > 0 && code !== "off");
}

/** Case-insensitive, variant- and region-tolerant language match. */
export function languageMatches(trackLang: string | null, wanted: string): boolean {
  if (!trackLang) return false;
  const track = canonicalLanguage(trackLang);
  const want = canonicalLanguage(wanted);
  if (!track || !want) return false;
  return track === want || track.startsWith(want) || want.startsWith(track);
}

/**
 * First track matching the user's preferred language list, in list order.
 * For subtitles a non-forced track wins over a forced one of the same language.
 */
export function findPreferredTrackIndex<T extends { lang: string | null; forced?: boolean }>(
  tracks: readonly T[],
  preferred: readonly string[],
  preferNonForced = false,
): number {
  for (const wanted of preferred) {
    let forcedMatch = -1;
    for (let index = 0; index < tracks.length; index += 1) {
      const track = tracks[index];
      if (!languageMatches(track.lang, wanted)) continue;
      if (!preferNonForced || !track.forced) return index;
      if (forcedMatch < 0) forcedMatch = index;
    }
    if (forcedMatch >= 0) return forcedMatch;
  }
  return -1;
}
