//! Persisted application settings.
//!
//! The settings file lives next to `mpv.conf` in the Tauri app config directory
//! (`%APPDATA%\com.ember.emby-desktop\settings.json` on Windows). It only
//! contains local preferences, never credentials.
//!
//! A missing, unreadable or corrupt file falls back to [`AppSettings::default`],
//! whose quality preset is the historical low-overhead `profile=fast` so an
//! upgrade does not silently change playback quality.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io;
use std::path::PathBuf;

use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Manager, State};

use emby_api::write_atomic;

use crate::player::PlayerService;

pub const SETTINGS_FILE: &str = "settings.json";
pub const DEFAULT_PAGE_SIZE: u32 = 120;
/// Written to the settings file only. Older files have no version; their
/// known fields are still read one by one (see [`settings_from_value`]) so a
/// new or invalid field never discards the other preferences.
pub const SETTINGS_VERSION: u32 = 2;

/// Player quality preset exposed to the settings page.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum VideoQuality {
    /// mpv's own defaults; no quality profile is forced.
    Default,
    /// Low-overhead preset: `profile=fast` (the old hard-coded behaviour).
    /// Also the first-run/default fallback.
    #[default]
    Low,
}

impl VideoQuality {
    /// mpv profile name, if this preset forces one.
    pub fn mpv_profile(self) -> Option<&'static str> {
        match self {
            Self::Default => None,
            Self::Low => Some("fast"),
        }
    }
}

/// Optional EBU R128 loudness normalization for quiet sources. The numeric
/// variants target that integrated loudness in LUFS; `Off` leaves the audio
/// chain untouched. Serialized as the string the settings page stores.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum LoudnessNormalization {
    #[default]
    #[serde(rename = "off")]
    Off,
    #[serde(rename = "-16")]
    Minus16,
    #[serde(rename = "-18")]
    Minus18,
    #[serde(rename = "-20")]
    Minus20,
}

impl LoudnessNormalization {
    /// Target integrated loudness in LUFS, or `None` while disabled.
    pub fn target_lufs(self) -> Option<&'static str> {
        match self {
            Self::Off => None,
            Self::Minus16 => Some("-16"),
            Self::Minus18 => Some("-18"),
            Self::Minus20 => Some("-20"),
        }
    }
}

/// Card shape chosen for one library view. Stored per Emby view id so each
/// library keeps its own poster/thumbnail choice.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum LibraryViewMode {
    #[default]
    Poster,
    Thumbnail,
}

/// How the player handles Emby's `IntroStart`/`IntroEnd` chapter markers.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SkipIntroMode {
    Off,
    Button,
    #[default]
    Auto,
}

/// One library's persisted sort/filter state. Strings mirror the frontend
/// `EmbyLibraryQuery` wire values; `normalized` rejects values from hand-edited
/// or older settings files.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct LibraryQuerySettings {
    pub sort_by: String,
    pub sort_order: String,
    pub unplayed_only: bool,
    pub item_type: String,
    pub favorite_only: bool,
    pub genres: Vec<String>,
    pub tags: Vec<String>,
    pub years: Vec<u32>,
    pub official_ratings: Vec<String>,
}

impl Default for LibraryQuerySettings {
    fn default() -> Self {
        Self {
            sort_by: "SortName".to_string(),
            sort_order: "Ascending".to_string(),
            unplayed_only: false,
            item_type: "all".to_string(),
            favorite_only: false,
            genres: Vec::new(),
            tags: Vec::new(),
            years: Vec::new(),
            official_ratings: Vec::new(),
        }
    }
}

impl LibraryQuerySettings {
    fn normalized(mut self) -> Self {
        if !matches!(
            self.sort_by.as_str(),
            "SortName" | "ProductionYear" | "DateCreated" | "CommunityRating"
        ) {
            self.sort_by = "SortName".to_string();
        }
        if !matches!(self.sort_order.as_str(), "Ascending" | "Descending") {
            self.sort_order = "Ascending".to_string();
        }
        if !matches!(self.item_type.as_str(), "all" | "Movie" | "Series") {
            self.item_type = "all".to_string();
        }
        self.genres = unique_strings(self.genres);
        self.tags = unique_strings(self.tags);
        self.official_ratings = unique_strings(self.official_ratings);
        self.years = unique_years(self.years);
        self
    }
}

/// Subtitle styling preferences. `None` means "leave mpv's value alone", which
/// also keeps an explicit user `mpv.conf` authoritative.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct SubtitleStyle {
    pub font_size: Option<f64>,
    pub color: Option<String>,
    pub border_size: Option<f64>,
    pub background_color: Option<String>,
    pub position: Option<f64>,
}

impl SubtitleStyle {
    fn normalized(mut self) -> Self {
        self.font_size = finite_in(self.font_size, 20.0, 120.0);
        self.border_size = finite_in(self.border_size, 0.0, 10.0);
        self.position = finite_in(self.position, 0.0, 100.0);
        self.color = normalize_color(self.color);
        self.background_color = normalize_color(self.background_color);
        self
    }
}

/// Settings shared with the frontend through the `settings_*` commands.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct AppSettings {
    pub video_quality: VideoQuality,
    pub auto_play: bool,
    /// Emby intro markers: off, show the button, or skip automatically.
    #[serde(default)]
    pub skip_intro: SkipIntroMode,
    /// Optional loudness normalization; `Off` keeps the source dynamics.
    #[serde(default)]
    pub loudness_normalization: LoudnessNormalization,
    pub page_size: u32,
    /// Per-library card shape. Missing ids use the view's own default in the UI.
    #[serde(default)]
    pub library_view_modes: BTreeMap<String, LibraryViewMode>,
    /// Per-library sort/filter state. Missing ids use the global defaults.
    #[serde(default)]
    pub library_queries: BTreeMap<String, LibraryQuerySettings>,
    /// Ordered Emby view ids shown on the home page. `None` means "use the
    /// default movie/TV libraries"; an explicit (possibly empty) list is the
    /// user's choice, so clearing every row must stay cleared.
    #[serde(default)]
    pub home_view_ids: Option<Vec<String>>,
    /// Keep the main window above other windows.
    #[serde(default)]
    pub always_on_top: bool,
    /// Closing the main window hides it to the tray instead of quitting.
    #[serde(default)]
    pub minimize_to_tray: bool,
    /// Comma-separated ISO language codes; empty follows the media default.
    #[serde(default)]
    pub preferred_audio_language: String,
    /// Comma-separated codes, empty follows the media default, `off` disables.
    #[serde(default)]
    pub preferred_subtitle_language: String,
    #[serde(default)]
    pub subtitle_style: SubtitleStyle,
}

impl Default for AppSettings {
    fn default() -> Self {
        Self {
            video_quality: VideoQuality::default(),
            auto_play: true,
            skip_intro: SkipIntroMode::default(),
            loudness_normalization: LoudnessNormalization::default(),
            page_size: DEFAULT_PAGE_SIZE,
            library_view_modes: BTreeMap::new(),
            library_queries: BTreeMap::new(),
            home_view_ids: None,
            always_on_top: false,
            minimize_to_tray: false,
            preferred_audio_language: String::new(),
            preferred_subtitle_language: String::new(),
            subtitle_style: SubtitleStyle::default(),
        }
    }
}

impl AppSettings {
    /// Replaces nonsensical values left by old or hand-edited JSON.
    pub fn normalized(mut self) -> Self {
        if self.page_size == 0 {
            self.page_size = DEFAULT_PAGE_SIZE;
        }
        self.library_view_modes
            .retain(|view_id, _| !view_id.trim().is_empty());
        self.library_queries
            .retain(|view_id, _| !view_id.trim().is_empty());
        for query in self.library_queries.values_mut() {
            *query = query.clone().normalized();
        }
        if let Some(ids) = self.home_view_ids.take() {
            let mut seen = HashSet::new();
            let mut cleaned = Vec::with_capacity(ids.len());
            for id in ids {
                let id = id.trim();
                if !id.is_empty() && seen.insert(id.to_string()) {
                    cleaned.push(id.to_string());
                }
            }
            self.home_view_ids = Some(cleaned);
        }
        self.preferred_audio_language = normalize_language(&self.preferred_audio_language, false);
        self.preferred_subtitle_language = normalize_language(&self.preferred_subtitle_language, true);
        self.subtitle_style = self.subtitle_style.normalized();
        self
    }
}

fn unique_strings(values: Vec<String>) -> Vec<String> {
    let mut seen = HashSet::new();
    values
        .into_iter()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty() && seen.insert(value.clone()))
        .collect()
}

fn unique_years(years: Vec<u32>) -> Vec<u32> {
    let mut seen = HashSet::new();
    years
        .into_iter()
        .filter(|year| *year > 0 && seen.insert(*year))
        .collect()
}

fn normalize_language(value: &str, allow_off: bool) -> String {
    let trimmed = value.trim();
    if allow_off && trimmed.eq_ignore_ascii_case("off") {
        return "off".to_string();
    }
    let codes = trimmed
        .split(',')
        .map(|code| code.trim().to_ascii_lowercase())
        .collect();
    unique_strings(codes).join(",")
}

fn normalize_color(value: Option<String>) -> Option<String> {
    let value = value?;
    let hex = value.trim().strip_prefix('#')?;
    (hex.len() == 6 && hex.chars().all(|c| c.is_ascii_hexdigit()))
        .then(|| format!("#{}", hex.to_ascii_uppercase()))
}

fn finite_in(value: Option<f64>, min: f64, max: f64) -> Option<f64> {
    value
        .filter(|value| value.is_finite())
        .map(|value| value.clamp(min, max))
}

/// Reads one known field; an invalid value logs and keeps the caller's default
/// instead of discarding the whole settings file.
fn field<T: DeserializeOwned>(
    object: &serde_json::Map<String, Value>,
    key: &str,
    fallback: T,
) -> T {
    let Some(value) = object.get(key) else {
        return fallback;
    };
    match serde_json::from_value::<T>(value.clone()) {
        Ok(parsed) => parsed,
        Err(err) => {
            eprintln!("[settings] ignoring invalid {key}: {err}");
            fallback
        }
    }
}

fn query_settings_from_value(value: &Value) -> LibraryQuerySettings {
    let mut query = LibraryQuerySettings::default();
    let Some(object) = value.as_object() else {
        eprintln!("[settings] ignoring invalid libraryQueries entry");
        return query;
    };
    query.sort_by = field(object, "sortBy", std::mem::take(&mut query.sort_by));
    query.sort_order = field(object, "sortOrder", std::mem::take(&mut query.sort_order));
    query.unplayed_only = field(object, "unplayedOnly", std::mem::take(&mut query.unplayed_only));
    query.item_type = field(object, "itemType", std::mem::take(&mut query.item_type));
    query.favorite_only = field(object, "favoriteOnly", std::mem::take(&mut query.favorite_only));
    query.genres = field(object, "genres", std::mem::take(&mut query.genres));
    query.tags = field(object, "tags", std::mem::take(&mut query.tags));
    query.years = field(object, "years", std::mem::take(&mut query.years));
    query.official_ratings = field(
        object,
        "officialRatings",
        std::mem::take(&mut query.official_ratings),
    );
    query
}

fn subtitle_style_from_value(value: Option<&Value>) -> SubtitleStyle {
    let mut style = SubtitleStyle::default();
    let Some(object) = value.and_then(Value::as_object) else {
        return style;
    };
    style.font_size = field(object, "fontSize", std::mem::take(&mut style.font_size));
    style.color = field(object, "color", std::mem::take(&mut style.color));
    style.border_size = field(object, "borderSize", std::mem::take(&mut style.border_size));
    style.background_color = field(
        object,
        "backgroundColor",
        std::mem::take(&mut style.background_color),
    );
    style.position = field(object, "position", std::mem::take(&mut style.position));
    style
}

/// Reads every known field independently so a missing field (older file), a
/// future field, or one malformed value keeps the remaining preferences.
fn settings_from_value(value: &Value) -> AppSettings {
    let mut settings = AppSettings::default();
    let Some(object) = value.as_object() else {
        eprintln!("[settings] settings root is not an object; using defaults");
        return settings;
    };
    settings.video_quality = field(
        object,
        "videoQuality",
        std::mem::take(&mut settings.video_quality),
    );
    settings.auto_play = field(object, "autoPlay", std::mem::take(&mut settings.auto_play));
    settings.skip_intro = field(object, "skipIntro", std::mem::take(&mut settings.skip_intro));
    settings.loudness_normalization = field(
        object,
        "loudnessNormalization",
        std::mem::take(&mut settings.loudness_normalization),
    );
    settings.page_size = field(object, "pageSize", std::mem::take(&mut settings.page_size));
    settings.always_on_top = field(
        object,
        "alwaysOnTop",
        std::mem::take(&mut settings.always_on_top),
    );
    settings.minimize_to_tray = field(
        object,
        "minimizeToTray",
        std::mem::take(&mut settings.minimize_to_tray),
    );
    settings.preferred_audio_language = field(
        object,
        "preferredAudioLanguage",
        std::mem::take(&mut settings.preferred_audio_language),
    );
    settings.preferred_subtitle_language = field(
        object,
        "preferredSubtitleLanguage",
        std::mem::take(&mut settings.preferred_subtitle_language),
    );
    settings.subtitle_style = subtitle_style_from_value(object.get("subtitleStyle"));
    if let Some(Value::Object(modes)) = object.get("libraryViewModes") {
        for (view, value) in modes {
            match serde_json::from_value::<LibraryViewMode>(value.clone()) {
                Ok(mode) => {
                    settings.library_view_modes.insert(view.clone(), mode);
                }
                Err(err) => eprintln!("[settings] ignoring invalid libraryViewModes entry for {view}: {err}"),
            }
        }
    }
    if let Some(Value::Object(queries)) = object.get("libraryQueries") {
        for (view, value) in queries {
            settings
                .library_queries
                .insert(view.clone(), query_settings_from_value(value));
        }
    }
    settings.home_view_ids = field(object, "homeViewIds", None);
    settings
}

/// JSON reader/writer for the app config directory.
#[derive(Debug, Clone)]
pub struct SettingsStore {
    dir: PathBuf,
}

impl SettingsStore {
    pub fn new(dir: impl Into<PathBuf>) -> Self {
        Self { dir: dir.into() }
    }

    pub fn path(&self) -> PathBuf {
        self.dir.join(SETTINGS_FILE)
    }

    /// Reads the settings file. Missing or corrupt files yield the defaults
    /// instead of blocking playback; I/O errors are reported and also fall back
    /// so the app stays usable.
    pub fn load(&self) -> AppSettings {
        let path = self.path();
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(err) if err.kind() == io::ErrorKind::NotFound => {
                return AppSettings::default();
            }
            Err(err) => {
                eprintln!("[settings] could not read {}: {err}", path.display());
                return AppSettings::default();
            }
        };
        match serde_json::from_slice::<Value>(&bytes) {
            Ok(value) => settings_from_value(&value).normalized(),
            Err(err) => {
                eprintln!(
                    "[settings] {} is corrupt ({err}); using defaults",
                    path.display()
                );
                AppSettings::default()
            }
        }
    }

    /// Writes the settings file, creating the config directory if needed.
    pub fn save(&self, settings: &AppSettings) -> io::Result<()> {
        fs::create_dir_all(&self.dir)?;
        let mut value = serde_json::to_value(settings)
            .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
        if let Some(object) = value.as_object_mut() {
            object.insert("version".to_string(), Value::from(SETTINGS_VERSION));
        }
        let bytes = serde_json::to_vec_pretty(&value)
            .map_err(|err| io::Error::new(io::ErrorKind::InvalidData, err))?;
        write_atomic(&self.path(), &bytes)
    }
}

/// Reads the persisted settings (defaults when the file is missing/corrupt).
///
/// Deliberately **not** an async command: the work is one `fs::read` of a ~100
/// byte JSON file (page-cached after the first call, so microseconds) plus a
/// `serde_json` parse, and nothing hidden behind it waits on mpv or on I/O
/// that can block. It is called when a page mounts (`App` and `SettingsScreen`
/// each read it once) and from `player_open`, not per frame — moving it to the
/// thread pool would add a dispatch hop to protect against a stall that cannot
/// happen here.
///
/// (`player_stats` and `player_open` are async for the opposite reason: both
/// wait on mpv with a bounded timeout, and a timeout that expires on the main
/// thread freezes the window for its whole duration.)
#[tauri::command]
pub fn settings_get(state: State<'_, PlayerService>) -> Result<AppSettings, String> {
    Ok(state.current_settings())
}

/// Persists settings and returns the normalized value the app now uses.
///
/// Async on purpose: changing the quality preset retires the running mpv
/// session, and `PlayerService::rebuild_session` waits up to `SHUTDOWN_TIMEOUT`
/// (2 s) for the worker to quit. On the main thread that wait would freeze the
/// whole window — including the settings page that issued the call — for as
/// long as mpv takes to terminate.
///
/// Why `(async)` and not `(async)` + `spawn_blocking` (verified in the
/// dependency sources, not assumed): `#[tauri::command(async)]` on a
/// *synchronous* fn makes the macro wrap the call in
/// `respond_async_serialized(async move { path(...) })`, and that future is
/// handed to `tauri::async_runtime::spawn` -> tokio `Runtime::new()` =
/// `new_multi_thread()` with one worker per core. The shutdown therefore
/// already runs off the UI thread, which is the actual defect being fixed.
///
/// A `spawn_blocking` wrapper would be *marginally* better for tokio (a blocked
/// multi-thread worker is unavailable to other commands until it finishes), but
/// it needs a `'static` closure: the command would have to take `AppHandle` and
/// re-acquire `State` inside, so the argument type and the state plumbing both
/// change. For a path a single user triggers at most once per settings change,
/// occupying one of (cores-1) spare workers for tens of milliseconds is not a
/// problem worth that indirection. Revisit if this ever becomes a per-frame or
/// long-running call, or if the wait grows past a few hundred milliseconds.
///
/// Lock discipline: `save_settings` contains no `.await` at all, so a guard
/// cannot be held across a suspension point by construction. The one wait it
/// performs, `rebuild_session`, takes the session out of the map under the
/// mutex, **releases the mutex**, and only then shuts the worker down.
#[tauri::command(async)]
pub fn settings_set(
    app: AppHandle,
    settings: AppSettings,
    state: State<'_, PlayerService>,
) -> Result<AppSettings, String> {
    let saved = state.save_settings(settings)?;
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.set_always_on_top(saved.always_on_top);
    }
    Ok(saved)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn old_settings_keep_known_fields_and_default_new_ones() {
        let old = serde_json::json!({
            "videoQuality": "default",
            "autoPlay": false,
            "pageSize": 60,
            "libraryQueries": {
                "lib1": {
                    "sortBy": "ProductionYear",
                    "sortOrder": "Descending",
                    "unplayedOnly": true,
                    "itemType": "Movie"
                }
            }
        });
        let settings = settings_from_value(&old).normalized();
        assert_eq!(settings.video_quality, VideoQuality::Default);
        assert!(!settings.auto_play);
        assert_eq!(settings.page_size, 60);
        assert_eq!(settings.skip_intro, SkipIntroMode::default());
        assert_eq!(
            settings.loudness_normalization,
            LoudnessNormalization::Off
        );
        assert!(!settings.always_on_top);
        assert_eq!(settings.subtitle_style, SubtitleStyle::default());
        let query = settings.library_queries.get("lib1").expect("kept query");
        assert_eq!(query.sort_by, "ProductionYear");
        assert!(query.unplayed_only);
        assert!(query.genres.is_empty());
    }

    #[test]
    fn one_invalid_field_does_not_discard_the_rest() {
        let raw = serde_json::json!({
            "autoPlay": "not-a-bool",
            "pageSize": 50,
            "subtitleStyle": {
                "fontSize": 9999,
                "color": "red",
                "borderSize": 2.5,
                "position": -5
            },
            "preferredSubtitleLanguage": " OFF ",
            "preferredAudioLanguage": " CHI, zh, ,chi "
        });
        let settings = settings_from_value(&raw).normalized();
        // The invalid field falls back to its default; the rest survive.
        assert!(settings.auto_play);
        assert_eq!(settings.page_size, 50);
        assert_eq!(settings.subtitle_style.font_size, Some(120.0));
        assert_eq!(settings.subtitle_style.color, None);
        assert_eq!(settings.subtitle_style.border_size, Some(2.5));
        assert_eq!(settings.subtitle_style.position, Some(0.0));
        assert_eq!(settings.preferred_subtitle_language, "off");
        assert_eq!(settings.preferred_audio_language, "chi,zh");
    }

    #[test]
    fn save_stamps_version_and_round_trips() {
        let dir = std::env::temp_dir().join(format!(
            "emby-desktop-settings-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|time| time.as_nanos())
                .unwrap_or_default()
        ));
        let store = SettingsStore::new(&dir);
        let mut settings = AppSettings::default();
        settings.page_size = 80;
        settings.always_on_top = true;
        settings.preferred_subtitle_language = "chi".to_string();
        settings.subtitle_style.font_size = Some(50.0);
        settings.loudness_normalization = LoudnessNormalization::Minus18;
        store.save(&settings).expect("save settings");
        let written: Value =
            serde_json::from_slice(&fs::read(store.path()).expect("read settings")).expect("json");
        assert_eq!(written["version"], Value::from(SETTINGS_VERSION));
        assert_eq!(store.load(), settings.normalized());
        let _ = fs::remove_dir_all(&dir);
    }
}
