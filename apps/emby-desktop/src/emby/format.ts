import type { PlaybackChapter, PlaybackIntro, PlaybackMeta } from "../player/contract";
import type { EmbyChapter, EmbyItem, EmbyMediaStream, EmbySession } from "./contract";
import { recallIntro, rememberIntro } from "./introCache";

const TICKS_PER_SECOND = 10_000_000;

/** Item ids are unique only within a server; preferences also belong to a user. */
export function sessionItemScope(session: EmbySession, itemId: string): string {
  return JSON.stringify([session.serverUrl, session.userId, itemId]);
}

function ticksToSeconds(ticks: number | null | undefined): number {
  if (typeof ticks !== "number" || !Number.isFinite(ticks) || ticks <= 0) return 0;
  return ticks / TICKS_PER_SECOND;
}

export function formatRuntimeTicks(ticks: number | null | undefined): string {
  const totalMinutes = Math.round(ticksToSeconds(ticks) / 60);
  if (totalMinutes <= 0) return "时长未知";
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours <= 0) return `${minutes} 分钟`;
  return minutes > 0 ? `${hours} 小时 ${minutes} 分` : `${hours} 小时`;
}


export function itemProgress(item: EmbyItem): number {
  const position = item.userData?.playbackPositionTicks;
  const duration = item.runTimeTicks;
  if (
    typeof position !== "number" ||
    position <= 0 ||
    typeof duration !== "number" ||
    duration <= 0
  ) {
    return 0;
  }
  return Math.min(1, Math.max(0, position / duration));
}

/** Remaining play time for a Continue Watching card. */
export function formatRemainingTicks(item: EmbyItem): string | null {
  const duration = item.runTimeTicks;
  const position = item.userData?.playbackPositionTicks;
  if (typeof duration !== "number" || duration <= 0) return null;
  const remaining = duration - (typeof position === "number" ? position : 0);
  if (remaining <= 0) return null;
  return `剩余 ${formatRuntimeTicks(remaining)}`;
}


export function itemYearLabel(item: Pick<EmbyItem, "productionYear">): string | null {
  return typeof item.productionYear === "number" && item.productionYear > 0
    ? String(item.productionYear)
    : null;
}

/** "S1 · E3" (Plex style, no zero padding). */
export function itemEpisodeLabel(
  item: Pick<EmbyItem, "parentIndexNumber" | "indexNumber">,
): string | null {
  if (item.parentIndexNumber === null || item.indexNumber === null) return null;
  return `S${item.parentIndexNumber} · E${item.indexNumber}`;
}

/** Player title row for an episode, like Plex Web: series, then "S1 · E3 — name". */
export function episodePlaybackMeta(
  seriesName: string | null | undefined,
  item: Pick<EmbyItem, "name" | "parentIndexNumber" | "indexNumber"> & {
    imageTags?: Record<string, string>;
    seriesId?: string | null;
  },
): PlaybackMeta {
  const label = itemEpisodeLabel(item);
  const name = item.name.trim();
  const series = seriesName?.trim();
  const logo = logoFields(item);
  if (!series) {
    return { title: name || label || "", subtitle: name ? label : null, ...logo };
  }
  const subtitle = [label, name].filter((part): part is string => Boolean(part)).join(" — ");
  return { title: series, subtitle: subtitle || null, ...logo };
}

export function itemPlaybackMeta(item: EmbyItem): PlaybackMeta {
  return item.type === "Episode"
    ? episodePlaybackMeta(item.seriesName, item)
    : { title: item.name, subtitle: itemYearLabel(item), ...logoFields(item) };
}

/**
 * Logo hints copied off the item: the tag is what the player needs to build a
 * URL, and an episode without one borrows its series' logo. Zero requests.
 */
function logoFields(item: {
  imageTags?: Record<string, string>;
  seriesId?: string | null;
}): Pick<PlaybackMeta, "logoTag" | "logoSeriesId"> {
  return {
    logoTag: item.imageTags?.Logo ?? null,
    logoSeriesId: item.seriesId ?? null,
  };
}


/** "2010年9月27日". Read from the string: Emby stores dates as UTC midnight,
 * so going through Date would shift the day in time zones west of UTC. */
export function formatPremiereDate(value: string | null | undefined): string | null {
  const match = value?.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  return `${Number(match[1])}年${Number(match[2])}月${Number(match[3])}日`;
}

function markerKind(chapter: EmbyChapter): string {
  return (chapter.markerType ?? "").trim().toLowerCase();
}

function isNormalChapter(chapter: EmbyChapter): boolean {
  const kind = markerKind(chapter);
  return kind === "" || kind === "chapter";
}

/** Normal chapters for the menu; undefined when there is nothing to show. */
function playbackChapters(
  chapters: EmbyChapter[] | null | undefined,
): PlaybackChapter[] | undefined {
  const rows = (chapters ?? [])
    .filter(
      (chapter) =>
        isNormalChapter(chapter) &&
        Number.isFinite(chapter.startSeconds) &&
        chapter.startSeconds >= 0,
    )
    .map((chapter) => ({ seconds: chapter.startSeconds, title: chapter.name }));
  return rows.length > 1 ? rows : undefined;
}

/**
 * The first `IntroStart` followed by an `IntroEnd`. Emby emits both inside the
 * normal `Chapters` array; an unpaired start (or invalid/duplicate markers) is
 * not a playable segment. Sorted defensively: the server normally sends them
 * in playback order, but a malformed payload must not create a negative span.
 */
export function introSegment(
  chapters: EmbyChapter[] | null | undefined,
): PlaybackIntro | null {
  const ordered = (chapters ?? [])
    .filter((chapter) => Number.isFinite(chapter.startSeconds) && chapter.startSeconds >= 0)
    .slice()
    .sort((a, b) => a.startSeconds - b.startSeconds);
  const startIndex = ordered.findIndex((chapter) => markerKind(chapter) === "introstart");
  if (startIndex < 0) return null;
  const startSeconds = ordered[startIndex].startSeconds;
  for (let index = startIndex + 1; index < ordered.length; index += 1) {
    const chapter = ordered[index];
    if (markerKind(chapter) !== "introend") continue;
    if (chapter.startSeconds > startSeconds) {
      return { startSeconds, endSeconds: chapter.startSeconds };
    }
  }
  return null;
}

/**
 * Emby's `CreditsStart` marker (end credits). The first valid marker in
 * playback order wins; absent when the server sent none.
 */
export function creditsStartSeconds(
  chapters: EmbyChapter[] | null | undefined,
): number | null {
  const marker = (chapters ?? [])
    .filter(
      (chapter) =>
        markerKind(chapter) === "creditsstart" &&
        Number.isFinite(chapter.startSeconds) &&
        chapter.startSeconds > 0,
    )
    .sort((a, b) => a.startSeconds - b.startSeconds)[0];
  return marker ? marker.startSeconds : null;
}

/**
 * Player metadata for one item. `PlaybackInfo` supplies the media source's
 * chapters on every launch (list/continue-watching included); detail responses
 * are the fallback when the server omits them there. When neither list carries
 * an intro marker, the range this item reported earlier is used instead — the
 * server drops those markers when it probes a strm source (`introCache`).
 */
export function playbackMeta(
  item: EmbyItem,
  chapters: EmbyChapter[] | undefined,
  session: EmbySession,
): PlaybackMeta {
  const introScope = sessionItemScope(session, item.id);
  const source = chapters && chapters.length > 0 ? chapters : item.chapters;
  const intro = introSegment(source);
  if (intro) {
    rememberIntro(introScope, intro);
  }
  return {
    ...itemPlaybackMeta(item),
    chapters: playbackChapters(source),
    intro: intro ?? recallIntro(introScope) ?? undefined,
  };
}

export function formatCommunityRating(value: number | null | undefined): string | null {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return null;
  return value.toFixed(1);
}

export function seriesStatusLabel(status: string | null | undefined): string | null {
  switch (status) {
    case "Continuing":
      return "连载中";
    case "Ended":
      return "已完结";
    default:
      return null;
  }
}

const LANGUAGE_NAMES: Record<string, string> = {
  chi: "中文",
  zho: "中文",
  chs: "简体中文",
  cht: "繁体中文",
  eng: "英语",
  jpn: "日语",
  kor: "韩语",
  fre: "法语",
  fra: "法语",
  ger: "德语",
  deu: "德语",
  spa: "西班牙语",
  rus: "俄语",
  ita: "意大利语",
  por: "葡萄牙语",
  tha: "泰语",
};

const CODEC_NAMES: Record<string, string> = {
  h264: "H.264",
  avc: "H.264",
  hevc: "HEVC",
  h265: "HEVC",
  av1: "AV1",
  vp9: "VP9",
  mpeg2video: "MPEG-2",
  aac: "AAC",
  ac3: "AC3",
  eac3: "E-AC3",
  dts: "DTS",
  truehd: "TrueHD",
  flac: "FLAC",
  opus: "Opus",
  mp3: "MP3",
  srt: "SRT",
  subrip: "SRT",
  ass: "ASS",
  ssa: "SSA",
  pgssub: "PGS",
  hdmv_pgs_subtitle: "PGS",
  dvdsub: "VobSub",
  dvd_subtitle: "VobSub",
  mov_text: "MOV Text",
  webvtt: "WebVTT",
};

function codecName(codec: string | null): string | null {
  if (!codec) return null;
  return CODEC_NAMES[codec.toLowerCase()] ?? codec.toUpperCase();
}

function channelLabel(channels: number | null): string | null {
  switch (channels) {
    case 1:
      return "单声道";
    case 2:
      return "立体声";
    case 6:
      return "5.1";
    case 8:
      return "7.1";
    default:
      return channels ? `${channels} 声道` : null;
  }
}

/** Width counts too: a letterboxed 1920x800 film is still 1080p. */
function resolutionLabel(width: number | null, height: number | null): string | null {
  const w = width ?? 0;
  const h = height ?? 0;
  if (w >= 3200 || h >= 2000) return "4K";
  if (w >= 1800 || h >= 1000) return "1080p";
  if (w >= 1200 || h >= 700) return "720p";
  if (h >= 560) return "576p";
  if (h >= 400) return "480p";
  return h > 0 ? `${h}p` : null;
}

function pickStream(streams: EmbyMediaStream[], kind: string) {
  const ofKind = streams.filter((stream) => stream.kind === kind);
  return { chosen: ofKind.find((stream) => stream.isDefault) ?? ofKind[0] ?? null, count: ofKind.length };
}

/** Human label for one media stream (audio/subtitle pickers and summaries). */
export function mediaStreamLabel(stream: EmbyMediaStream): string {
  if (stream.displayTitle) return stream.displayTitle;
  const language = stream.language ? LANGUAGE_NAMES[stream.language.toLowerCase()] ?? stream.language : null;
  const channels = stream.kind === "Audio" ? channelLabel(stream.channels) : null;
  return [language, codecName(stream.codec), channels, stream.title].filter(Boolean).join(" ") || "未知";
}

function withCount(label: string, count: number): string {
  return count > 1 ? `${label}（共 ${count} 条）` : label;
}

/** "1080p (H.264)" for the default (or first) video stream. */
export function videoStreamSummary(streams: EmbyMediaStream[]): string | null {
  const { chosen } = pickStream(streams, "Video");
  if (!chosen) return null;
  const resolution = resolutionLabel(chosen.width, chosen.height);
  const codec = codecName(chosen.codec);
  if (resolution && codec) return `${resolution} (${codec})`;
  return resolution ?? codec ?? chosen.displayTitle;
}

export function audioStreamSummary(streams: EmbyMediaStream[]): string | null {
  const { chosen, count } = pickStream(streams, "Audio");
  return chosen ? withCount(mediaStreamLabel(chosen), count) : null;
}

/** Null without stream info; "无" when there is video but no subtitle. */
export function subtitleStreamSummary(streams: EmbyMediaStream[]): string | null {
  const { chosen, count } = pickStream(streams, "Subtitle");
  if (chosen) return withCount(mediaStreamLabel(chosen), count);
  return streams.some((stream) => stream.kind === "Video") ? "无" : null;
}
/** Count of CJK ideographs (BMP + compatibility block) in a title. */
function cjkGlyphs(text: string): number {
  return text.match(/[\u3400-\u9fff\uf900-\ufaff]/g)?.length ?? 0;
}

/**
 * Extra classes for the big display titles (home hero, detail hero).
 *
 * The 0.84/0.86 leading is tuned for uppercase Latin: stacked CJK glyphs
 * touch stroke to stroke, and a 15+ glyph Chinese name at 90px fills the
 * first screen with unreadable rows. Latin titles keep the tight setting.
 */
export function displayTitleModifiers(text: string): string {
  const glyphs = cjkGlyphs(text);
  if (glyphs === 0) return "";
  if (glyphs >= 15) return " is-title-cjk is-title-xlong";
  if (glyphs >= 9) return " is-title-cjk is-title-long";
  return " is-title-cjk";
}
