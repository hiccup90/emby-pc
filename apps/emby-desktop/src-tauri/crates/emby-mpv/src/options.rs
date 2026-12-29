//! All libmpv options set **before** `mpv_initialize()`.
//!
//! The renderer is mpv's own default: on this libmpv build that is
//! `gpu-next`/libplacebo. Pinning `vo=gpu` to match Emby Theater's ancient
//! mpv 0.35 measured *worse* on an AMD 780M (3D engine 20 % → 32 %), so it is
//! left alone; mpv.conf can force any VO. `gpu-api`, `gpu-context` and
//! `gpu-sw` stay unset so the embedded D3D11 path is chosen by libmpv itself.
//!
//! The quality profile is supplied by the caller (`base_options`): the
//! low-overhead preset uses `profile=fast`, which on the same 780M took GPU use
//! from ~25 % to Emby Theater's level. It switches the scalers to bilinear and
//! turns off dithering, linear-light downscaling and deband. The "default"
//! preset passes `None`, leaving mpv's own quality defaults untouched.
//! Individual options can be overridden in mpv.conf (later options win).
//!
//! `log-file` is opt-in ([`LOG_ENV_VAR`]). mpv forces at least `-v -v` for a
//! file log and writes the full stream URL ("Playing: <url>"); Emby stream URLs
//! carry `api_key`, so an always-on log would leave a token on disk for every
//! run.

use std::path::Path;

/// Set to `1`/`true`/`yes`/`on` to make libmpv write a file log.
pub const LOG_ENV_VAR: &str = "EMBY_MPV_LOG";

/// Whether a `LOG_ENV_VAR` value enables the file log. Pure so it can be
/// tested without touching the process environment.
pub fn log_enabled_from(value: Option<&str>) -> bool {
    matches!(
        value.map(|value| value.trim().to_ascii_lowercase()).as_deref(),
        Some("1" | "true" | "yes" | "on")
    )
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MpvOption {
    pub name: String,
    pub value: String,
}

impl MpvOption {
    fn new(name: &str, value: impl Into<String>) -> Self {
        Self {
            name: name.to_string(),
            value: value.into(),
        }
    }
}

/// Options every session must have, in a stable order (index-based diffs help
/// when diagnosing a log). `host_hwnd` is the parent `HWND` for `--wid`.
/// `log_path` is `None` unless the user opted in via [`LOG_ENV_VAR`].
/// `profile` is the optional mpv quality profile: `Some("fast")` for the
/// low-overhead preset, `None` for mpv's own default quality.
pub fn base_options(
    host_hwnd: u64,
    log_path: Option<&Path>,
    profile: Option<&str>,
) -> Vec<MpvOption> {
    let mut options = vec![
        MpvOption::new("config", "no"),
        MpvOption::new("terminal", "no"),
        MpvOption::new("input-default-bindings", "no"),
        MpvOption::new("input-vo-keyboard", "no"),
        MpvOption::new("osc", "no"),
        MpvOption::new("osd-bar", "no"),
        MpvOption::new("load-scripts", "no"),
        // --wid expects the HWND in decimal.
        MpvOption::new("wid", host_hwnd.to_string()),
        // D3D11VA hardware decoding without -copy: frames stay on the GPU.
        MpvOption::new("hwdec", "auto-safe"),
    ];
    // The cheap scaling/dithering path is opt-in: the low-overhead preset
    // passes `Some("fast")` (it cost ~10 points of 3D engine time on an AMD
    // 780M iGPU); the default quality preset passes `None` so mpv keeps its
    // own defaults. mpv.conf overrides still win (appended later).
    if let Some(profile) = profile.map(str::trim).filter(|value| !value.is_empty()) {
        options.push(MpvOption::new("profile", profile));
    }
    // Cover art must not be decoded as a video stream (Emby Theater does the same).
    options.push(MpvOption::new("audio-display", "no"));
    options.push(MpvOption::new("keep-open", "yes"));
    options.push(MpvOption::new("idle", "yes"));
    if let Some(path) = log_path {
        options.push(MpvOption::new("log-file", path.to_string_lossy().into_owned()));
    }
    options
}

/// Like [`base_options`], but appends `extra` (the user's `mpv.conf`). Only
/// valid for a freshly created handle (pre-initialize). Later values win in
/// mpv, so user options override the built-in ones.
pub fn build_initial_options(
    host_hwnd: u64,
    log_path: Option<&Path>,
    profile: Option<&str>,
    extra: &[MpvOption],
) -> Vec<MpvOption> {
    let mut options = base_options(host_hwnd, log_path, profile);
    options.extend(extra.iter().cloned());
    options
}

/// Parses the user's `mpv.conf`: one `name=value` per line, `#` or `;` starts a
/// comment, a leading `--` and one pair of surrounding quotes are accepted.
/// Invalid lines are reported instead of failing playback.
pub fn parse_user_options(text: &str) -> (Vec<MpvOption>, Vec<String>) {
    let mut options = Vec::new();
    let mut warnings = Vec::new();
    for (index, raw) in text.lines().enumerate() {
        let line = raw.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        let (name, value) = match line.split_once('=') {
            Some(parts) => parts,
            None => {
                warnings.push(format!("line {}: expected name=value", index + 1));
                continue;
            }
        };
        let name = name.trim().trim_start_matches('-');
        let mut value = value.trim();
        if value.len() >= 2 {
            let quoted = (value.starts_with('"') && value.ends_with('"'))
                || (value.starts_with('\'') && value.ends_with('\''));
            if quoted {
                value = &value[1..value.len() - 1];
            }
        }
        if name.is_empty() || name.chars().any(|c| c.is_whitespace() || c.is_control()) {
            warnings.push(format!("line {}: invalid option name", index + 1));
            continue;
        }
        options.push(MpvOption::new(name, value));
    }
    (options, warnings)
}
