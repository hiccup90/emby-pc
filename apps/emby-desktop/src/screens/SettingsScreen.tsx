import { useCallback, useEffect, useRef, useState } from "react";
import { getVersion } from "@tauri-apps/api/app";
import type { EmbyView } from "../emby/contract";
import { describeEmbyError, hasTauriRuntime } from "../emby/client";
import { collectionTypeOf, defaultHomeViewIds } from "../emby/library";
import { DEFAULT_APP_SETTINGS, getSettings, saveSettings } from "../settings/tauri";
import type {
  AppSettings,
  LoudnessNormalization,
  SubtitleStyle,
  VideoQuality,
} from "../settings/tauri";
import type { SkipIntroMode } from "../player/contract";
import { useAsyncResource } from "../emby/useAsyncResource";
import { ErrorNotice, Icon, PageHeader, useEscape } from "./shared";
import "./SettingsScreen.css";

interface SettingsScreenProps {
  /** Emby libraries available for the home page configuration. */
  views: EmbyView[];
  onBack: () => void;
  /** Lets the shell react immediately after a setting is persisted. */
  onSettingsChange?: (settings: AppSettings) => void;
}

function homeViewKind(view: EmbyView): string {
  switch (collectionTypeOf(view)) {
    case "movies":
      return "电影";
    case "tvshows":
      return "电视剧";
    case "homevideos":
      return "家庭视频";
    case "music":
      return "音乐";
    default:
      return "媒体库";
  }
}

const QUALITY_OPTIONS: Array<{ value: VideoQuality; label: string; title: string }> = [
  { value: "default", label: "默认", title: "原始画质，优先直接播放" },
  { value: "low", label: "低开销", title: "降低解码与渲染开销，适合低配设备" },
];

const SKIP_INTRO_OPTIONS: Array<{ value: SkipIntroMode; label: string; title: string }> = [
  { value: "off", label: "关闭", title: "不显示按钮，也不自动跳过" },
  { value: "button", label: "按钮", title: "片头期间显示「跳过片头」按钮" },
  { value: "auto", label: "自动", title: "进入片头后自动跳到片头结束" },
];

const LOUDNESS_OPTIONS: Array<{ value: LoudnessNormalization; label: string; title: string }> = [
  { value: "off", label: "关闭", title: "不做处理，保留原始动态" },
  { value: "-16", label: "-16", title: "目标 -16 LUFS，最响，动态范围收得最多" },
  { value: "-18", label: "-18", title: "目标 -18 LUFS，响度与动态较均衡" },
  { value: "-20", label: "-20", title: "目标 -20 LUFS，较温和" },
];

/** Track language presets; the empty value follows the video's default. */
const LANGUAGE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "", label: "默认（跟随视频）" },
  { value: "chi,zh,zho", label: "中文" },
  { value: "eng,en", label: "English" },
  { value: "jpn,ja", label: "日本語" },
  { value: "kor,ko", label: "한국어" },
];

/** Subtitle language presets; `off` disables subtitles. */
const SUBTITLE_LANGUAGE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
  { value: "", label: "默认（跟随视频）" },
  { value: "off", label: "关闭字幕" },
  ...LANGUAGE_OPTIONS.slice(1),
];

/** Subtitle style applied to an item when its override is switched on. */
const SUBTITLE_STYLE_DEFAULTS = {
  fontSize: 48,
  color: "#FFFFFF",
  borderSize: 2,
  backgroundColor: "#000000",
  position: 90,
} as const;

/** Every item `null`: mpv's defaults and the user's mpv.conf stay authoritative. */
const EMPTY_SUBTITLE_STYLE: SubtitleStyle = {
  fontSize: null,
  color: null,
  borderSize: null,
  backgroundColor: null,
  position: null,
};

const PAGE_SIZE_OPTIONS: readonly number[] = [60, 120, 240];
/** Shown in 关于; the player reads this exact file (see settings.rs). */
const MPV_CONF_PATH = "%APPDATA%\\com.ember.emby-desktop\\mpv.conf";
const COPIED_NOTICE_MS = 1800;
const SAVED_NOTICE_MS = 2400;

function pageSizeOptionsFor(pageSize: number): readonly number[] {
  const current =
    Number.isFinite(pageSize) && pageSize > 0 ? pageSize : DEFAULT_APP_SETTINGS.pageSize;
  return PAGE_SIZE_OPTIONS.includes(current)
    ? PAGE_SIZE_OPTIONS
    : [...PAGE_SIZE_OPTIONS, current].sort((a, b) => a - b);
}

/**
 * Keeps a stored value outside the presets (hand-edited settings.json)
 * selectable instead of silently showing another option.
 */
function languageOptions(
  presets: ReadonlyArray<{ value: string; label: string }>,
  current: string,
): ReadonlyArray<{ value: string; label: string }> {
  return presets.some((option) => option.value === current)
    ? presets
    : [...presets, { value: current, label: `自定义（${current}）` }];
}

function formatSubtitleNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

interface SubtitleRangeRowProps {
  id: string;
  label: string;
  hint: string;
  value: number | null;
  fallback: number;
  min: number;
  max: number;
  step: number;
  busy: boolean;
  onToggle: (enabled: boolean) => void;
  onCommit: (value: number) => void;
}

/**
 * One optional numeric subtitle value. The checkbox switches the override on
 * and off; dragging only previews locally and the value is persisted when the
 * gesture ends (native `change`), so a drag does not write settings per pixel.
 */
function SubtitleRangeRow({
  id,
  label,
  hint,
  value,
  fallback,
  min,
  max,
  step,
  busy,
  onToggle,
  onCommit,
}: SubtitleRangeRowProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const enabled = value !== null;
  const shown = draft === null ? (value ?? fallback) : Number(draft);

  const commit = useCallback(
    (raw: string) => {
      setDraft(null);
      if (value === null) return;
      const parsed = Number(raw);
      if (!Number.isFinite(parsed)) return;
      const next = Math.min(max, Math.max(min, Math.round(parsed / step) * step));
      if (next !== value) onCommit(next);
    },
    [value, min, max, step, onCommit],
  );

  useEffect(() => {
    const input = inputRef.current;
    if (!input) return undefined;
    const handleChange = () => commit(input.value);
    input.addEventListener("change", handleChange);
    return () => input.removeEventListener("change", handleChange);
  }, [commit]);

  return (
    <div className="settings-row">
      <label className="settings-row__text" htmlFor={id}>
        <span className="settings-row__label">{label}</span>
        <span className="settings-row__hint">{hint}</span>
      </label>
      <span className="settings-row__controls">
        <label className="settings-override">
          <input
            type="checkbox"
            checked={enabled}
            disabled={busy}
            aria-label={`自定义${label}`}
            onChange={(event) => onToggle(event.target.checked)}
          />
          <span>自定义</span>
        </label>
        <input
          ref={inputRef}
          id={id}
          type="range"
          className="settings-range"
          min={min}
          max={max}
          step={step}
          value={shown}
          disabled={busy || !enabled}
          onChange={(event) => setDraft(event.target.value)}
          onBlur={() => setDraft(null)}
        />
        <span
          className={`settings-range__value${enabled ? "" : " settings-range__value--default"}`}
        >
          {enabled ? formatSubtitleNumber(shown) : "默认"}
        </span>
      </span>
    </div>
  );
}

interface SubtitleColorRowProps {
  id: string;
  label: string;
  hint: string;
  value: string | null;
  fallback: string;
  busy: boolean;
  onToggle: (enabled: boolean) => void;
  onCommit: (value: string) => void;
}

/**
 * One optional `#RRGGBB` subtitle color. The checkbox carries the
 * "use mpv default" state, so a default never has to be faked as a color.
 */
function SubtitleColorRow({
  id,
  label,
  hint,
  value,
  fallback,
  busy,
  onToggle,
  onCommit,
}: SubtitleColorRowProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const enabled = value !== null;
  const shown = (draft ?? value ?? fallback).toUpperCase();

  const commit = useCallback(
    (raw: string) => {
      setDraft(null);
      if (value === null) return;
      const next = raw.toUpperCase();
      if (next !== value) onCommit(next);
    },
    [value, onCommit],
  );

  // React's onChange previews while the picker is open; the native `change`
  // fires when the picker closes, which is when the color is persisted.
  useEffect(() => {
    const input = inputRef.current;
    if (!input) return undefined;
    const handleChange = () => commit(input.value);
    input.addEventListener("change", handleChange);
    return () => input.removeEventListener("change", handleChange);
  }, [commit]);

  return (
    <div className="settings-row">
      <label className="settings-row__text" htmlFor={id}>
        <span className="settings-row__label">{label}</span>
        <span className="settings-row__hint">{hint}</span>
      </label>
      <span className="settings-row__controls">
        <label className="settings-override">
          <input
            type="checkbox"
            checked={enabled}
            disabled={busy}
            aria-label={`自定义${label}`}
            onChange={(event) => onToggle(event.target.checked)}
          />
          <span>自定义</span>
        </label>
        <input
          ref={inputRef}
          id={id}
          type="color"
          className="settings-color"
          value={shown}
          disabled={busy || !enabled}
          onChange={(event) => setDraft(event.target.value.toUpperCase())}
          onBlur={() => setDraft(null)}
        />
        <span
          className={`settings-color__value${enabled ? "" : " settings-color__value--default"}`}
        >
          {enabled ? shown : "默认"}
        </span>
      </span>
    </div>
  );
}

export default function SettingsScreen({ views, onBack, onSettingsChange }: SettingsScreenProps) {
  const [settings, setSettings] = useState<AppSettings>(() => ({ ...DEFAULT_APP_SETTINGS }));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [version, setVersion] = useState("0.1.0");
  const [copied, setCopied] = useState(false);
  const [copyFailed, setCopyFailed] = useState(false);
  const copyTimerRef = useRef<number | null>(null);
  const savedTimerRef = useRef<number | null>(null);
  const onSettingsChangeRef = useRef(onSettingsChange);
  const load = useAsyncResource<AppSettings>(() => getSettings(), "settings", {
    fallbackError: "读取设置失败，已恢复默认值。",
  });

  useEffect(() => {
    onSettingsChangeRef.current = onSettingsChange;
  }, [onSettingsChange]);

  // Mirror the async resource into the editable form state; a failed read
  // falls back to the defaults, matching the previous behaviour.
  useEffect(() => {
    if (load.data) {
      setSettings(load.data);
      setSaved(false);
      onSettingsChangeRef.current?.(load.data);
    } else if (load.status === "error") {
      setSettings({ ...DEFAULT_APP_SETTINGS });
    }
  }, [load.data, load.status]);

  useEffect(() => {
    if (!hasTauriRuntime()) return undefined;
    let cancelled = false;
    void getVersion()
      .then((value) => {
        if (!cancelled && value.trim()) setVersion(value.trim());
      })
      .catch(() => {
        // Keep the bundled fallback version.
      });
    return () => {
      cancelled = true;
    };
  }, []);

  useEscape(onBack);

  const copyMpvPath = useCallback(async () => {
    try {
      await navigator.clipboard.writeText(MPV_CONF_PATH);
      setCopyFailed(false);
      setCopied(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopied(false);
        setCopyFailed(false);
        copyTimerRef.current = null;
      }, COPIED_NOTICE_MS);
    } catch {
      // Clipboard access can be denied by the webview: say so, the path itself
      // stays selectable.
      setCopied(false);
      setCopyFailed(true);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        setCopyFailed(false);
        copyTimerRef.current = null;
      }, COPIED_NOTICE_MS);
    }
  }, []);

  useEffect(
    () => () => {
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const persist = useCallback(async (next: AppSettings) => {
    setSaving(true);
    setSaveError(null);
    setSaved(false);
    try {
      const stored = await saveSettings(next);
      setSettings(stored);
      setSaved(true);
      onSettingsChangeRef.current?.(stored);
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
      savedTimerRef.current = window.setTimeout(() => {
        setSaved(false);
        savedTimerRef.current = null;
      }, SAVED_NOTICE_MS);
    } catch (reason: unknown) {
      setSaveError(describeEmbyError(reason, "保存设置失败，请稍后重试。"));
    } finally {
      setSaving(false);
    }
  }, []);

  const loading = load.status === "loading";
  const loadError = load.error;
  const busy = loading || saving;
  const pageSizes = pageSizeOptionsFor(settings.pageSize);
  const audioLanguageOptions = languageOptions(
    LANGUAGE_OPTIONS,
    settings.preferredAudioLanguage,
  );
  const subtitleLanguageOptions = languageOptions(
    SUBTITLE_LANGUAGE_OPTIONS,
    settings.preferredSubtitleLanguage,
  );

  const update = (patch: Partial<AppSettings>) => {
    if (busy) return;
    const next = { ...settings, ...patch };
    setSettings(next);
    void persist(next);
  };

  const subtitleStyle = settings.subtitleStyle;
  const subtitleStyleIsDefault =
    subtitleStyle.fontSize === null &&
    subtitleStyle.color === null &&
    subtitleStyle.borderSize === null &&
    subtitleStyle.backgroundColor === null &&
    subtitleStyle.position === null;

  const updateSubtitleStyle = (patch: Partial<SubtitleStyle>) => {
    update({ subtitleStyle: { ...subtitleStyle, ...patch } });
  };

  const resetSubtitleStyle = () => {
    update({ subtitleStyle: { ...EMPTY_SUBTITLE_STYLE } });
  };

  const selectedHomeIds = settings.homeViewIds ?? defaultHomeViewIds(views);
  const viewById = new Map(views.map((view) => [view.id, view]));
  const selectedHomeViews: EmbyView[] = [];
  const selectedSet = new Set<string>();
  for (const id of selectedHomeIds) {
    const view = viewById.get(id);
    if (view && !selectedSet.has(id)) {
      selectedSet.add(id);
      selectedHomeViews.push(view);
    }
  }
  const unselectedHomeViews = views.filter((view) => !selectedSet.has(view.id));

  const toggleHomeView = (view: EmbyView) => {
    const ordered = selectedHomeViews.map((selected) => selected.id);
    update({
      homeViewIds: selectedSet.has(view.id)
        ? ordered.filter((id) => id !== view.id)
        : [...ordered, view.id],
    });
  };

  const moveHomeView = (index: number, delta: -1 | 1) => {
    const next = selectedHomeViews.map((selected) => selected.id);
    const target = index + delta;
    if (target < 0 || target >= next.length) return;
    [next[index], next[target]] = [next[target], next[index]];
    update({ homeViewIds: next });
  };

  return (
    <main className="page settings-page">
      <PageHeader
        title="设置"
        subtitle="播放与浏览偏好保存在本机，重启应用后仍然生效。"
        aside={
          <span
            className={`settings-status${saved ? " settings-status--saved" : ""}`}
            role="status"
            aria-live="polite"
          >
            {saving ? (
              <>
                <span className="spinner spinner--small" aria-hidden="true" />
                正在保存…
              </>
            ) : saved ? (
              <>
                <Icon name="check" size={15} />
                已保存
              </>
            ) : null}
          </span>
        }
      />

      {loadError && (
        <div className="settings-alert">
          <ErrorNotice
            message={loadError}
            onRetry={load.reload}
            retryLabel="重新读取"
          />
        </div>
      )}
      {saveError && (
        <div className="settings-alert">
          <ErrorNotice
            message={saveError}
            onRetry={() => void persist(settings)}
            retryLabel="重试保存"
          />
        </div>
      )}

      {loading ? (
        <p className="settings-loading" role="status" aria-live="polite">
          <span className="spinner spinner--small" aria-hidden="true" />
          正在读取设置…
        </p>
      ) : (
        <>
          <section className="settings-section" aria-labelledby="settings-home-title">
            <h2 className="settings-section__title" id="settings-home-title">
              首页
            </h2>
            <div className="settings-card">
              <div className="settings-row settings-row--stacked">
                <span className="settings-row__text">
                  <span className="settings-row__label">首页媒体库</span>
                  <span className="settings-row__hint">
                    选择首页要显示「最近入库」的媒体库并调整顺序；每行显示多少个由窗口宽度决定，更多内容点该行右上角的「查看全部」。
                  </span>
                </span>
              </div>
              {views.length === 0 ? (
                <div className="settings-row">
                  <span className="settings-row__hint">媒体库读取完成后即可配置。</span>
                </div>
              ) : (
                <>
                  {selectedHomeViews.map((view, index) => (
                    <div className="settings-row settings-home-row" key={view.id}>
                      <span className="settings-row__text">
                        <span className="settings-row__label">{view.name}</span>
                        <span className="settings-row__hint">{homeViewKind(view)} · 已显示</span>
                      </span>
                      <span className="settings-home-row__actions">
                        <button
                          type="button"
                          className="settings-order"
                          title="上移"
                          aria-label={`上移 ${view.name}`}
                          disabled={busy || index === 0}
                          onClick={() => moveHomeView(index, -1)}
                        >
                          <Icon name="chevron-up" size={16} />
                        </button>
                        <button
                          type="button"
                          className="settings-order"
                          title="下移"
                          aria-label={`下移 ${view.name}`}
                          disabled={busy || index === selectedHomeViews.length - 1}
                          onClick={() => moveHomeView(index, 1)}
                        >
                          <Icon name="chevron-down" size={16} />
                        </button>
                        <button
                          type="button"
                          role="switch"
                          aria-checked={true}
                          aria-label={`在首页隐藏 ${view.name}`}
                          disabled={busy}
                          className="settings-toggle settings-toggle--on"
                          onClick={() => toggleHomeView(view)}
                        >
                          <span className="settings-toggle__thumb" aria-hidden="true" />
                          <span className="visually-hidden">已显示</span>
                        </button>
                      </span>
                    </div>
                  ))}
                  {unselectedHomeViews.map((view) => (
                    <div className="settings-row settings-home-row" key={view.id}>
                      <span className="settings-row__text">
                        <span className="settings-row__label">{view.name}</span>
                        <span className="settings-row__hint">{homeViewKind(view)} · 未显示</span>
                      </span>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={false}
                        aria-label={`在首页显示 ${view.name}`}
                        disabled={busy}
                        className="settings-toggle"
                        onClick={() => toggleHomeView(view)}
                      >
                        <span className="settings-toggle__thumb" aria-hidden="true" />
                        <span className="visually-hidden">未显示</span>
                      </button>
                    </div>
                  ))}
                </>
              )}
            </div>
          </section>

          <section className="settings-section" aria-labelledby="settings-playback-title">
            <h2 className="settings-section__title" id="settings-playback-title">
              播放
            </h2>
            <div className="settings-card">
              <div className="settings-row">
                <span className="settings-row__text" id="settings-quality-label">
                  <span className="settings-row__label">播放器画质档</span>
                  <span className="settings-row__hint">
                    默认使用服务端提供的原始画质；低开销会减少解码与渲染占用。
                  </span>
                </span>
                <span className="settings-segmented" role="radiogroup" aria-labelledby="settings-quality-label">
                  {QUALITY_OPTIONS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={settings.videoQuality === option.value}
                      title={option.title}
                      disabled={busy}
                      className={`settings-segmented__option${
                        settings.videoQuality === option.value ? " settings-segmented__option--active" : ""
                      }`}
                      onClick={() => update({ videoQuality: option.value })}
                    >
                      {option.label}
                    </button>
                  ))}
                </span>
              </div>

              <div className="settings-row">
                <span className="settings-row__text" id="settings-loudness-label">
                  <span className="settings-row__label">响度归一化</span>
                  <span className="settings-row__hint">
                    把偏小声的片源调到所选整体响度（LUFS）；关闭保持原始动态，切换会重建当前播放会话。
                  </span>
                </span>
                <span
                  className="settings-segmented"
                  role="radiogroup"
                  aria-labelledby="settings-loudness-label"
                >
                  {LOUDNESS_OPTIONS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={settings.loudnessNormalization === option.value}
                      title={option.title}
                      disabled={busy}
                      className={`settings-segmented__option${
                        settings.loudnessNormalization === option.value
                          ? " settings-segmented__option--active"
                          : ""
                      }`}
                      onClick={() => update({ loudnessNormalization: option.value })}
                    >
                      {option.label}
                    </button>
                  ))}
                </span>
              </div>

              <div className="settings-row">
                <span className="settings-row__text">
                  <span className="settings-row__label" id="settings-autoplay-label">
                    自动连播
                  </span>
                  <span className="settings-row__hint">剧集播放结束后自动播放下一集。</span>
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.autoPlay}
                  aria-labelledby="settings-autoplay-label"
                  disabled={busy}
                  className={`settings-toggle${settings.autoPlay ? " settings-toggle--on" : ""}`}
                  onClick={() => update({ autoPlay: !settings.autoPlay })}
                >
                  <span className="settings-toggle__thumb" aria-hidden="true" />
                  <span className="visually-hidden">{settings.autoPlay ? "已开启" : "已关闭"}</span>
                </button>
              </div>

              <div className="settings-row">
                <span className="settings-row__text" id="settings-skip-intro-label">
                  <span className="settings-row__label">跳过片头</span>
                  <span className="settings-row__hint">
                    需要 Emby 已生成片头标记；无标记的条目不显示也不跳过。
                  </span>
                </span>
                <span
                  className="settings-segmented"
                  role="radiogroup"
                  aria-labelledby="settings-skip-intro-label"
                >
                  {SKIP_INTRO_OPTIONS.map((option) => (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={settings.skipIntro === option.value}
                      title={option.title}
                      disabled={busy}
                      className={`settings-segmented__option${
                        settings.skipIntro === option.value ? " settings-segmented__option--active" : ""
                      }`}
                      onClick={() => update({ skipIntro: option.value })}
                    >
                      {option.label}
                    </button>
                  ))}
                </span>
              </div>

              <div className="settings-row">
                <label className="settings-row__text" htmlFor="settings-page-size">
                  <span className="settings-row__label">每页条目数</span>
                  <span className="settings-row__hint">媒体库每次加载的条目数量。</span>
                </label>
                <select
                  id="settings-page-size"
                  className="settings-select"
                  value={settings.pageSize}
                  disabled={busy}
                  onChange={(event) => update({ pageSize: Number(event.target.value) })}
                >
                  {pageSizes.map((size) => (
                    <option key={size} value={size}>
                      {size} 项
                    </option>
                  ))}
                </select>
              </div>

              <div className="settings-row">
                <label className="settings-row__text" htmlFor="settings-preferred-audio">
                  <span className="settings-row__label">首选音轨语言</span>
                  <span className="settings-row__hint">
                    播放时优先选择该语言的音轨；按条目记忆的轨道选择优先于此项，未匹配时保持播放器默认。下次播放生效。
                  </span>
                </label>
                <select
                  id="settings-preferred-audio"
                  className="settings-select"
                  value={settings.preferredAudioLanguage}
                  disabled={busy}
                  onChange={(event) => update({ preferredAudioLanguage: event.target.value })}
                >
                  {audioLanguageOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="settings-row">
                <label className="settings-row__text" htmlFor="settings-preferred-subtitle">
                  <span className="settings-row__label">首选字幕语言</span>
                  <span className="settings-row__hint">
                    播放时优先选择该语言的字幕；按条目记忆的轨道选择优先于此项，未匹配时保持播放器默认。下次播放生效。
                  </span>
                </label>
                <select
                  id="settings-preferred-subtitle"
                  className="settings-select"
                  value={settings.preferredSubtitleLanguage}
                  disabled={busy}
                  onChange={(event) => update({ preferredSubtitleLanguage: event.target.value })}
                >
                  {subtitleLanguageOptions.map((option) => (
                    <option key={option.value} value={option.value}>
                      {option.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          </section>

          <section className="settings-section" aria-labelledby="settings-subtitle-title">
            <h2 className="settings-section__title" id="settings-subtitle-title">
              字幕样式
            </h2>
            <div className="settings-card">
              <div className="settings-row">
                <span className="settings-row__text">
                  <span className="settings-row__label">自定义字幕样式</span>
                  <span className="settings-row__hint">
                    勾选要覆盖的项目，未勾选的项目跟随 mpv 默认（mpv.conf 中的设置优先）。仅作用于普通文本字幕，ASS 特效字幕保留自身样式；下次播放生效。
                  </span>
                </span>
                <button
                  type="button"
                  className="button button--secondary settings-subtitle__reset"
                  disabled={busy || subtitleStyleIsDefault}
                  onClick={resetSubtitleStyle}
                >
                  恢复默认
                </button>
              </div>

              <SubtitleRangeRow
                id="settings-subtitle-font-size"
                label="字号"
                hint="20–120"
                value={subtitleStyle.fontSize}
                fallback={SUBTITLE_STYLE_DEFAULTS.fontSize}
                min={20}
                max={120}
                step={1}
                busy={busy}
                onToggle={(enabled) =>
                  updateSubtitleStyle({
                    fontSize: enabled ? SUBTITLE_STYLE_DEFAULTS.fontSize : null,
                  })
                }
                onCommit={(fontSize) => updateSubtitleStyle({ fontSize })}
              />

              <SubtitleColorRow
                id="settings-subtitle-color"
                label="文字颜色"
                hint="#RRGGBB，默认白色"
                value={subtitleStyle.color}
                fallback={SUBTITLE_STYLE_DEFAULTS.color}
                busy={busy}
                onToggle={(enabled) =>
                  updateSubtitleStyle({ color: enabled ? SUBTITLE_STYLE_DEFAULTS.color : null })
                }
                onCommit={(color) => updateSubtitleStyle({ color })}
              />

              <SubtitleRangeRow
                id="settings-subtitle-border-size"
                label="描边宽度"
                hint="0–10，步进 0.5"
                value={subtitleStyle.borderSize}
                fallback={SUBTITLE_STYLE_DEFAULTS.borderSize}
                min={0}
                max={10}
                step={0.5}
                busy={busy}
                onToggle={(enabled) =>
                  updateSubtitleStyle({
                    borderSize: enabled ? SUBTITLE_STYLE_DEFAULTS.borderSize : null,
                  })
                }
                onCommit={(borderSize) => updateSubtitleStyle({ borderSize })}
              />

              <SubtitleColorRow
                id="settings-subtitle-background-color"
                label="背景色"
                hint="启用后显示背景框；不勾选即无背景"
                value={subtitleStyle.backgroundColor}
                fallback={SUBTITLE_STYLE_DEFAULTS.backgroundColor}
                busy={busy}
                onToggle={(enabled) =>
                  updateSubtitleStyle({
                    backgroundColor: enabled ? SUBTITLE_STYLE_DEFAULTS.backgroundColor : null,
                  })
                }
                onCommit={(backgroundColor) => updateSubtitleStyle({ backgroundColor })}
              />

              <SubtitleRangeRow
                id="settings-subtitle-position"
                label="位置"
                hint="0–100，100 为画面底部"
                value={subtitleStyle.position}
                fallback={SUBTITLE_STYLE_DEFAULTS.position}
                min={0}
                max={100}
                step={1}
                busy={busy}
                onToggle={(enabled) =>
                  updateSubtitleStyle({
                    position: enabled ? SUBTITLE_STYLE_DEFAULTS.position : null,
                  })
                }
                onCommit={(position) => updateSubtitleStyle({ position })}
              />
            </div>
          </section>

          <section className="settings-section" aria-labelledby="settings-window-title">
            <h2 className="settings-section__title" id="settings-window-title">
              窗口
            </h2>
            <div className="settings-card">
              <div className="settings-row">
                <span className="settings-row__text">
                  <span className="settings-row__label" id="settings-always-on-top-label">
                    窗口置顶
                  </span>
                  <span className="settings-row__hint">主窗口保持在其它窗口之上。</span>
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.alwaysOnTop}
                  aria-labelledby="settings-always-on-top-label"
                  disabled={busy}
                  className={`settings-toggle${settings.alwaysOnTop ? " settings-toggle--on" : ""}`}
                  onClick={() => update({ alwaysOnTop: !settings.alwaysOnTop })}
                >
                  <span className="settings-toggle__thumb" aria-hidden="true" />
                  <span className="visually-hidden">{settings.alwaysOnTop ? "已开启" : "已关闭"}</span>
                </button>
              </div>

              <div className="settings-row">
                <span className="settings-row__text">
                  <span className="settings-row__label" id="settings-minimize-to-tray-label">
                    最小化到托盘
                  </span>
                  <span className="settings-row__hint">
                    关闭主窗口时最小化到系统托盘，从托盘菜单退出。
                  </span>
                </span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={settings.minimizeToTray}
                  aria-labelledby="settings-minimize-to-tray-label"
                  disabled={busy}
                  className={`settings-toggle${settings.minimizeToTray ? " settings-toggle--on" : ""}`}
                  onClick={() => update({ minimizeToTray: !settings.minimizeToTray })}
                >
                  <span className="settings-toggle__thumb" aria-hidden="true" />
                  <span className="visually-hidden">
                    {settings.minimizeToTray ? "已开启" : "已关闭"}
                  </span>
                </button>
              </div>
            </div>
          </section>

          <section className="settings-section" aria-labelledby="settings-about-title">
            <h2 className="settings-section__title" id="settings-about-title">
              关于
            </h2>
            <div className="settings-card">
              <div className="settings-row">
                <span className="settings-row__text">
                  <span className="settings-row__label">应用版本</span>
                  <span className="settings-row__hint">Emby PC</span>
                </span>
                <span className="settings-value">v{version}</span>
              </div>
              <div className="settings-row settings-row--stacked">
                <span className="settings-row__text">
                  <span className="settings-row__label">mpv 配置文件</span>
                  <span className="settings-row__hint">
                    播放器高级参数保存在此文件中，修改后重启播放器生效。
                  </span>
                </span>
                <div className="settings-path-row">
                  <code className="settings-path">{MPV_CONF_PATH}</code>
                  <button
                    type="button"
                    className="button button--secondary settings-path__copy"
                    onClick={() => void copyMpvPath()}
                  >
                    {copied ? "已复制" : "复制路径"}
                  </button>
                  {copyFailed && (
                    <span className="settings-path__error" role="alert">
                      复制失败，请手动选中
                    </span>
                  )}
                </div>
              </div>
            </div>
          </section>
        </>
      )}
    </main>
  );
}
